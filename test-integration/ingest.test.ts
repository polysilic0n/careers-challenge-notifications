// Needs Postgres: `docker compose up -d postgres`, then `npm run test:integration`.
// Uses its own database (notify_test), recreated on each run, so dev and storm data are untouched.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { createApp } from "../api/app.js";
import { ingest, type IngestResult } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import { autoTokens, type Notify } from "../core/notify.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
const TEST_DB = "notify_test";

let pool: pg.Pool;
const on = { autoProvision: true };
const off = { autoProvision: false };

function event(id: string, user: string, over: Partial<Notify> = {}): Notify {
  return {
    event_id: id,
    recipient_user_id: user,
    title: "t",
    body: "b",
    priority: "normal",
    occurred_at: "2026-12-13T00:00:00Z",
    ...over,
  };
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]!.n);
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

test("I1: a failing COMMIT gives 503 and leaves no rows", async () => {
  const failing = new pg.Pool({ connectionString: (pool as unknown as { options: { connectionString: string } }).options.connectionString, max: 1 });
  const realConnect = failing.connect.bind(failing);
  (failing as unknown as { connect: () => Promise<pg.PoolClient> }).connect = async () => {
    const client = await realConnect();
    const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = (...a: unknown[]) =>
      a[0] === "COMMIT" ? Promise.reject(new Error("simulated commit failure")) : realQuery(...a);
    return client;
  };
  const server = createApp({ checkDb: async () => {}, ingest: (n) => ingest(failing, n, on), registerDevice: async () => { throw new Error("unused"); }, deleteDevice: async () => { throw new Error("unused"); }, confirmCallback: async () => { throw new Error("unused"); } }).listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event("evt_commit_fails", "u1")),
    });
    assert.equal(res.status, 503);
    await res.body?.cancel();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await failing.end();
  }
  assert.equal(await count("events"), 0);
  assert.equal(await count("deliveries"), 0);
  assert.equal(await count("event_log"), 0);
  assert.equal(await count("user_lanes"), 0);
});

test("I2/I3: concurrent duplicates dedup by the constraint; 409 on a different payload", async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => ingest(pool, event("evt_dup", "u1"), on)));
  const kinds = results.map((r) => r.kind).sort();
  assert.deepEqual(kinds, ["accepted", ...Array(9).fill("duplicate")]);
  const devices = autoTokens("u1").length;
  assert.equal(await count("events"), 1);
  assert.equal(await count("deliveries"), devices);
  assert.equal(await count("(SELECT 1 FROM deliveries GROUP BY event_id, device_token HAVING count(*) > 1) x"), 0);
  assert.equal(await count("event_log WHERE kind = 'duplicate_notify'"), 9);

  const conflict = await ingest(pool, event("evt_dup", "u1", { title: "different" }), on);
  assert.equal(conflict.kind, "conflict");
  assert.equal(await count("events"), 1);
  assert.equal(await count("deliveries"), devices);
  assert.equal(
    await count("event_log WHERE kind = 'duplicate_notify' AND (detail->>'payload_mismatch')::boolean"),
    1,
  );
});

test("I4: concurrent notifies for one user take seq 1..N with no gaps or repeats", async () => {
  const N = 50;
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) => ingest(pool, event(`evt_seq_${i}`, "u1"), on)),
  );
  const seqs = results.map((r) => (r as Extract<IngestResult, { kind: "accepted" }>).seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: N }, (_, i) => i + 1));
  // Every delivery of an event carries that event's seq.
  assert.equal(await count("(SELECT event_id FROM deliveries GROUP BY event_id HAVING count(DISTINCT seq) > 1) x"), 0);

  // Sequential notifies get increasing seq; another user's lane is independent.
  const a = await ingest(pool, event("evt_seq_a", "u1"), on);
  const b = await ingest(pool, event("evt_seq_b", "u1"), on);
  const c = await ingest(pool, event("evt_seq_c", "u2"), on);
  assert.equal((a as { seq: number }).seq, N + 1);
  assert.equal((b as { seq: number }).seq, N + 2);
  assert.equal((c as { seq: number }).seq, 1);
});

test("I5: auto-provision only for users who never had a device row", async () => {
  // Never-seen user, flag on: deterministic 1–3 tokens, reused on the next event.
  const r1 = await ingest(pool, event("e1", "fresh"), on);
  const tokens = autoTokens("fresh");
  assert.equal((r1 as { deliveries: number }).deliveries, tokens.length);
  await ingest(pool, event("e2", "fresh"), on);
  const got = (await pool.query("SELECT device_token FROM deliveries WHERE event_id = 'e2' ORDER BY 1")).rows.map(
    (r) => r.device_token,
  );
  assert.deepEqual(got, [...tokens].sort());
  assert.equal(await count("devices WHERE user_id = 'fresh'"), tokens.length);

  // Flag off: no stand-ins, no_devices logged.
  const r2 = await ingest(pool, event("e3", "unknown"), off);
  assert.equal((r2 as { deliveries: number }).deliveries, 0);
  assert.equal(await count("devices WHERE user_id = 'unknown'"), 0);
  assert.equal(await count("event_log WHERE event_id = 'e3' AND kind = 'no_devices'"), 1);

  // All devices invalidated: no stand-ins even with the flag on.
  await pool.query(
    "INSERT INTO devices (token, user_id, platform, invalidated_at) VALUES ('dead1', 'gone', 'ios', now()), ('dead2', 'gone', 'ios', now())",
  );
  const r3 = await ingest(pool, event("e4", "gone"), on);
  assert.equal((r3 as { deliveries: number }).deliveries, 0);
  assert.equal(await count("devices WHERE user_id = 'gone'"), 2);
  assert.equal(await count("deliveries WHERE event_id = 'e4'"), 0);
  assert.equal(await count("event_log WHERE event_id = 'e4' AND kind = 'no_devices'"), 1);

  // Mixed: only the active token gets a delivery.
  await pool.query(
    "INSERT INTO devices (token, user_id, platform, invalidated_at) VALUES ('live', 'mixed', 'ios', NULL), ('stale', 'mixed', 'ios', now())",
  );
  await ingest(pool, event("e5", "mixed"), on);
  const mixed = (await pool.query("SELECT device_token FROM deliveries WHERE event_id = 'e5'")).rows;
  assert.deepEqual(mixed, [{ device_token: "live" }]);
});

test("I6/I8: ready only when the user's lane of that priority has nothing open", async () => {
  const ready = async (id: string) =>
    (await pool.query<{ r: boolean[] }>("SELECT array_agg(DISTINCT ready) AS r FROM deliveries WHERE event_id = $1", [id]))
      .rows[0]!.r;

  await ingest(pool, event("n1", "u1"), on);
  await ingest(pool, event("n2", "u1"), on);
  await ingest(pool, event("h1", "u1", { priority: "high" }), on);
  await ingest(pool, event("h2", "u1", { priority: "high" }), on);
  await ingest(pool, event("other", "u2"), on);
  assert.deepEqual(await ready("n1"), [true]);
  assert.deepEqual(await ready("n2"), [false]);
  assert.deepEqual(await ready("h1"), [true], "a fall does not wait behind normal events");
  assert.deepEqual(await ready("h2"), [false]);
  assert.deepEqual(await ready("other"), [true], "lanes are per user");

  // Once every open normal row is finished, the next normal event heads its lane.
  await pool.query("UPDATE deliveries SET status = 'sent' WHERE priority = 0 AND user_id = 'u1'");
  await ingest(pool, event("n3", "u1"), on);
  assert.deepEqual(await ready("n3"), [true]);
});

test("I16: received plus fanned_out or no_devices for every accepted event", async () => {
  await ingest(pool, event("a", "u1"), on);
  await ingest(pool, event("b", "nobody"), off);
  const kinds = (await pool.query("SELECT event_id, kind FROM event_log ORDER BY id")).rows;
  assert.deepEqual(kinds, [
    { event_id: "a", kind: "received" },
    { event_id: "a", kind: "fanned_out" },
    { event_id: "b", kind: "received" },
    { event_id: "b", kind: "no_devices" },
  ]);
});
