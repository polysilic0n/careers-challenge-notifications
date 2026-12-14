// Needs Postgres: `docker compose up -d postgres`, then `npm run test:integration`.
// Uses its own database (notify_test), recreated on each run, so dev and storm data are untouched.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { deleteDevice, registerDevice } from "../core/devices.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import { autoTokens, type Notify } from "../core/notify.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
const TEST_DB = "notify_test";

let pool: pg.Pool;
const on = { autoProvision: true };

function event(id: string, user: string, priority: Notify["priority"] = "normal"): Notify {
  return { event_id: id, recipient_user_id: user, title: "t", body: "b", priority, occurred_at: "2026-12-13T00:00:00Z" };
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]!.n);
}

async function device(token: string) {
  return (
    await pool.query<{ user_id: string; platform: string; registered_at: Date; invalidated_at: Date | null }>(
      "SELECT user_id, platform, registered_at, invalidated_at FROM devices WHERE token = $1",
      [token],
    )
  ).rows[0];
}

/** status and ready of each delivery of an event, by token. */
async function rows(eventId: string) {
  return (
    await pool.query<{ device_token: string; status: string; ready: boolean }>(
      "SELECT device_token, status, ready FROM deliveries WHERE event_id = $1 ORDER BY device_token",
      [eventId],
    )
  ).rows;
}

async function register(user: string, ...tokens: string[]) {
  for (const token of tokens) await registerDevice(pool, { user_id: user, token, platform: "ios" });
}

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  await migrate(pool);
});

after(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query("TRUNCATE events, devices, user_lanes, deliveries, event_log RESTART IDENTITY CASCADE");
});

test("POST upserts, bumps registered_at, clears invalidated_at; another user's token is a conflict", async () => {
  assert.deepEqual(await registerDevice(pool, { user_id: "u1", token: "tok", platform: "ios" }), { kind: "created" });
  const first = await device("tok");
  assert.equal(first?.invalidated_at, null);

  await pool.query("UPDATE devices SET invalidated_at = now(), registered_at = now() - interval '1 hour' WHERE token = 'tok'");
  assert.deepEqual(await registerDevice(pool, { user_id: "u1", token: "tok", platform: "android" }), { kind: "updated" });
  const again = await device("tok");
  assert.equal(again?.invalidated_at, null, "re-registering clears invalidated_at");
  assert.equal(again?.platform, "android");
  assert.ok(again!.registered_at > new Date(Date.now() - 60_000), "registered_at bumped");
  assert.equal(await count("devices"), 1);

  // I13 depends on registered_at moving forward on every POST.
  const before = again!.registered_at;
  await registerDevice(pool, { user_id: "u1", token: "tok", platform: "android" });
  assert.ok((await device("tok"))!.registered_at > before);

  // A live token never changes owner.
  assert.deepEqual(await registerDevice(pool, { user_id: "u2", token: "tok", platform: "ios" }), { kind: "conflict" });
  assert.equal((await device("tok"))?.user_id, "u1");
});

test("I5: an invalidated token still never changes owner, so its old owner gets no stand-ins", async () => {
  await register("u1", "tok");
  await ingest(pool, event("e1", "u1"), on);
  await deleteDevice(pool, "tok");
  assert.deepEqual(await registerDevice(pool, { user_id: "u2", token: "tok", platform: "ios" }), { kind: "conflict" });
  assert.equal((await device("tok"))?.user_id, "u1");
  assert.ok((await device("tok"))?.invalidated_at instanceof Date, "the conflict does not revive the token");
  const r = await ingest(pool, event("e2", "u1"), on);
  assert.equal((r as { deliveries: number }).deliveries, 0, "u1 had a device: no_devices, not auto tokens");
  assert.equal(await count("devices WHERE user_id = 'u1'"), 1);
  assert.equal(await count("event_log WHERE event_id = 'e2' AND kind = 'no_devices'"), 1);
});

test("DELETE: unknown token is not_found; sets invalidated_at once, idempotently", async () => {
  assert.deepEqual(await deleteDevice(pool, "nope"), { kind: "not_found" });
  await register("u1", "tok");
  assert.deepEqual(await deleteDevice(pool, "tok"), { kind: "invalidated", cancelled: 0 });
  const at = (await device("tok"))!.invalidated_at;
  assert.ok(at instanceof Date);
  assert.deepEqual(await deleteDevice(pool, "tok"), { kind: "invalidated", cancelled: 0 });
  assert.deepEqual((await device("tok"))!.invalidated_at, at, "a second DELETE keeps the first timestamp");
});

test("DELETE cancels only that token's open rows, writes event_log, and leaves finished rows alone", async () => {
  await register("u1", "a", "b");
  await ingest(pool, event("e1", "u1"), on);
  await ingest(pool, event("e2", "u1"), on);
  await ingest(pool, event("e3", "u1"), on);
  // e1 on a already went out; e2 on a is mid-send.
  await pool.query("UPDATE deliveries SET status = 'sent' WHERE event_id = 'e1' AND device_token = 'a'");
  await pool.query("UPDATE deliveries SET status = 'in_flight' WHERE event_id = 'e2' AND device_token = 'a'");

  assert.deepEqual(await deleteDevice(pool, "a"), { kind: "invalidated", cancelled: 2 });
  assert.ok((await device("a"))!.invalidated_at instanceof Date);
  assert.deepEqual(
    (await pool.query("SELECT event_id, status FROM deliveries WHERE device_token = 'a' ORDER BY event_id")).rows,
    [
      { event_id: "e1", status: "sent" },
      { event_id: "e2", status: "cancelled" },
      { event_id: "e3", status: "cancelled" },
    ],
  );
  assert.equal(await count("deliveries WHERE device_token = 'b' AND status = 'queued'"), 3, "other device untouched");

  const log = (
    await pool.query(
      `SELECT l.event_id, l.kind, l.detail->>'reason' AS reason, d.device_token
       FROM event_log l JOIN deliveries d ON d.id = l.delivery_id WHERE l.kind = 'cancelled' ORDER BY l.event_id`,
    )
  ).rows;
  assert.deepEqual(log, [
    { event_id: "e2", kind: "cancelled", reason: "device_deleted", device_token: "a" },
    { event_id: "e3", kind: "cancelled", reason: "device_deleted", device_token: "a" },
  ]);

  // I5: a later notify never fans out to the deleted token.
  await ingest(pool, event("e4", "u1"), on);
  assert.deepEqual((await rows("e4")).map((r) => r.device_token), ["b"]);
});

test("I7: DELETE promotes the lane's next event when the cancel finished the head, not before", async () => {
  await register("u1", "a", "b");
  await ingest(pool, event("e1", "u1"), on);
  await ingest(pool, event("e2", "u1"), on);
  assert.deepEqual((await rows("e2")).map((r) => r.ready), [false, false]);

  // Head e1 still has b open: deleting a must not promote e2.
  await deleteDevice(pool, "a");
  assert.deepEqual((await rows("e2")).map((r) => r.ready), [false, false]);

  // Fresh lane where the cancel does finish the head.
  await pool.query("TRUNCATE events, devices, user_lanes, deliveries, event_log RESTART IDENTITY CASCADE");
  await register("u1", "a", "b");
  await ingest(pool, event("e1", "u1"), on);
  await ingest(pool, event("e2", "u1"), on);
  await ingest(pool, event("e3", "u1"), on);
  await pool.query("UPDATE deliveries SET status = 'sent' WHERE event_id = 'e1' AND device_token = 'b'");
  // e1's last open row is a's: cancelling it finishes the head, so e2 becomes ready on b (a's e2 is cancelled).
  await deleteDevice(pool, "a");
  assert.deepEqual(await rows("e2"), [
    { device_token: "a", status: "cancelled", ready: false },
    { device_token: "b", status: "queued", ready: true },
  ]);
  assert.deepEqual((await rows("e3")).map((r) => r.ready), [false, false], "only the next event, not the whole lane");
});

test("I7: when every device of a user is deleted, nothing is left to promote", async () => {
  await register("u1", "a", "b");
  await ingest(pool, event("e1", "u1"), on);
  await ingest(pool, event("e2", "u1"), on);
  await deleteDevice(pool, "a");
  await deleteDevice(pool, "b");
  assert.equal(await count("deliveries WHERE status <> 'cancelled'"), 0);
  assert.equal(await count("event_log WHERE kind = 'cancelled'"), 4);
});

test("I8: DELETE promotes per lane; the high and normal lanes advance independently", async () => {
  await register("u1", "a", "b");
  await ingest(pool, event("n1", "u1"), on);
  await ingest(pool, event("n2", "u1"), on);
  await ingest(pool, event("h1", "u1", "high"), on);
  await ingest(pool, event("h2", "u1", "high"), on);
  // Normal head n1 is finished on b; high head h1 is still open on b.
  await pool.query("UPDATE deliveries SET status = 'sent' WHERE event_id = 'n1' AND device_token = 'b'");

  await deleteDevice(pool, "a");
  assert.deepEqual((await rows("n2")).find((r) => r.device_token === "b")?.ready, true, "normal lane advanced");
  assert.deepEqual((await rows("h2")).find((r) => r.device_token === "b")?.ready, false, "high head still open");
  assert.deepEqual((await rows("h1")).find((r) => r.device_token === "b"), { device_token: "b", status: "queued", ready: true });
});

test("DELETE for a user with no events yet creates no deliveries and leaves seq starting at 1", async () => {
  await register("u1", "a", "b");
  await deleteDevice(pool, "a");
  const r = await ingest(pool, event("e1", "u1"), on);
  assert.equal((r as { seq: number }).seq, 1);
  assert.deepEqual((await rows("e1")).map((x) => x.device_token), ["b"]);
});

test("I5: an auto token someone else already registered is not fanned out to", async () => {
  const [first] = autoTokens("victim");
  await registerDevice(pool, { user_id: "squatter", token: first!, platform: "ios" });
  const r = await ingest(pool, event("e1", "victim"), on);
  const tokens = autoTokens("victim");
  assert.equal((r as { deliveries: number }).deliveries, tokens.length - 1);
  assert.equal(await count("deliveries WHERE device_token = $1", [first]), 0);
});

test("I5: concurrent DELETE and notify for one user never leave an open row on the deleted token", async () => {
  for (let i = 0; i < 20; i++) {
    await pool.query("TRUNCATE events, devices, user_lanes, deliveries, event_log RESTART IDENTITY CASCADE");
    await register("u1", "a", "b");
    await Promise.all([ingest(pool, event(`e${i}`, "u1"), on), deleteDevice(pool, "a")]);
    assert.equal(await count("deliveries WHERE device_token = 'a' AND status <> 'cancelled'"), 0, `round ${i}`);
    assert.equal(await count("deliveries WHERE device_token = 'b' AND status = 'queued'"), 1);
  }
});
