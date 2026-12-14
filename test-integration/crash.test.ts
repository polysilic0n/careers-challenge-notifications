// WI-05: sweeper, lane repair, gateway callback, late 202. Needs Postgres: `docker compose up -d postgres`,
// then `npm run test:integration`. Uses its own database (notify_test), recreated on each run. No gateway.
// "Lease expired" is made by moving lease_until into the past: the check is on Postgres's clock.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { confirmDelivery } from "../core/callbacks.js";
import { claim, markOnWire, recordOutcome, type AttemptInfo, type ClaimedDelivery } from "../core/deliveries.js";
import { registerDevice } from "../core/devices.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import type { Notify } from "../core/notify.js";
import type { Action } from "../core/outcome.js";
import { recoverExpiredLeases, repairLanes } from "../core/sweeper.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
const TEST_DB = "notify_test";
let pool: pg.Pool;

const SENT: Action = { status: "sent", kind: "sent" };
const RETRY: Action = { status: "retry_wait", kind: "retry_scheduled", delayMs: 0, reason: "503" };
const info = (outcome = "202"): AttemptInfo => ({ outcome, latencyMs: 12, connectMs: 1, workerId: "test" });

function event(id: string, user: string, priority: Notify["priority"] = "normal"): Notify {
  return { event_id: id, recipient_user_id: user, title: "t", body: "b", priority, occurred_at: "2026-12-13T00:00:00Z" };
}
async function register(user: string, ...tokens: string[]) {
  for (const token of tokens) await registerDevice(pool, { user_id: user, token, platform: "ios" });
}
async function notify(id: string, user: string, priority: Notify["priority"] = "normal") {
  assert.equal((await ingest(pool, event(id, user, priority), { autoProvision: false })).kind, "accepted");
}
async function row(eventId: string, token: string) {
  return (
    await pool.query<{ status: string; ready: boolean; attempts: number; lease_until: Date | null; confirmed_at: Date | null; next_attempt_at: Date; wire_attempt: number | null }>(
      "SELECT status, ready, attempts, lease_until, confirmed_at, next_attempt_at, wire_attempt FROM deliveries WHERE event_id = $1 AND device_token = $2",
      [eventId, token],
    )
  ).rows[0]!;
}
async function kinds(eventId: string, token: string): Promise<string[]> {
  return (
    await pool.query<{ kind: string }>(
      `SELECT l.kind FROM event_log l JOIN deliveries d ON d.id = l.delivery_id
       WHERE d.event_id = $1 AND d.device_token = $2 ORDER BY l.id`,
      [eventId, token],
    )
  ).rows.map((r) => r.kind);
}
async function expireLeases(eventId?: string) {
  await pool.query(
    `UPDATE deliveries SET lease_until = now() - interval '1 second'
     WHERE status = 'in_flight' AND ($1::text IS NULL OR event_id = $1)`,
    [eventId ?? null],
  );
}
const find = (rows: ClaimedDelivery[], eventId: string, token: string) =>
  rows.find((r) => r.event_id === eventId && r.device_token === token)!;
const cb = (event_id: string, device_token: string, delivered_at: number | null = 1765600000.5) => ({
  event_id,
  device_token,
  delivered_at,
});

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

// ---- Claim and sweep never exceed their limit ----

/**
 * Planner settings under which the old `WHERE id IN (subquery … LIMIT … FOR UPDATE SKIP LOCKED)` form put
 * the subquery on the inner side of a nested loop and re-ran it per outer row: 200 rows claimed for limit 5,
 * found by trying every combination of these switches on 200 ready rows.
 */
const NESTED_LOOP_PLAN = "-c enable_hashjoin=off -c enable_material=off -c enable_sort=off -c enable_hashagg=off";

async function withPlanPool<T>(fn: (p: pg.Pool) => Promise<T>): Promise<T> {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  const p = new pg.Pool({ connectionString: url.toString(), max: 4, options: NESTED_LOOP_PLAN });
  try {
    return await fn(p);
  } finally {
    await p.end();
  }
}

async function manyReady(n: number) {
  await pool.query(
    "INSERT INTO events (event_id, recipient_user_id, priority, payload_hash) VALUES ('bulk', 'ub', 0, 'h')",
  );
  await pool.query(
    `INSERT INTO deliveries (event_id, user_id, device_token, seq, priority, ready, status)
     SELECT 'bulk', 'ub', 't' || g, 1, 0, true, 'queued' FROM generate_series(1, $1::int) g`,
    [n],
  );
  await pool.query("ANALYZE deliveries");
}

test("the claim never exceeds its limit, under the default plan and under a forced nested-loop plan", async () => {
  await manyReady(200);
  let returned = 0;
  for (const limit of [1, 5, 50]) {
    const n = (await claim(pool, limit, "w1")).length;
    assert.equal(n, limit, `default plan, limit ${limit}`);
    returned += n;
  }
  await withPlanPool(async (p) => {
    for (const limit of [1, 5, 50]) {
      const n = (await claim(p, limit, "w2")).length;
      assert.equal(n, limit, `nested-loop plan, limit ${limit}`);
      returned += n;
    }
    // Concurrent claims under the same plan: each within its limit, no row twice.
    const batches = await Promise.all([1, 2, 3, 4].map((n) => claim(p, 10, `c${n}`)));
    for (const b of batches) assert.ok(b.length <= 10, `claimed ${b.length}`);
    const ids = batches.flat().map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    returned += ids.length;
  });
  // Nothing was moved to in_flight without being returned to a caller (who would never send it).
  const claimed = await pool.query("SELECT count(*)::int AS n FROM deliveries WHERE status = 'in_flight'");
  const logged = await pool.query("SELECT count(*)::int AS n FROM event_log WHERE kind = 'claimed'");
  assert.equal(claimed.rows[0].n, returned);
  assert.equal(logged.rows[0].n, returned);
});

test("the sweep never exceeds its limit under the forced nested-loop plan", async () => {
  await manyReady(200);
  await claim(pool, 200, "w1");
  await expireLeases();
  await withPlanPool(async (p) => {
    assert.equal((await recoverExpiredLeases(p, "s", 5)).length, 5);
  });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM deliveries WHERE status = 'retry_wait'")).rows[0].n, 5);
});

// ---- Sweeper: lease recovery ----

test("the sweeper requeues only expired leases, logs lease_recovered and ambiguous_resend, and keeps the lane head", async () => {
  await register("u1", "a");
  await register("u2", "b");
  await notify("e1", "u1");
  await notify("e2", "u1");
  await notify("f1", "u2");
  const claimed = await claim(pool, 50, "w1");
  const e1 = find(claimed, "e1", "a");
  assert.equal(await markOnWire(pool, e1.id, e1.attempts), true);
  await expireLeases("e1");

  const rec = await recoverExpiredLeases(pool, "sweeper");
  assert.deepEqual(rec.map((r) => r.event_id), ["e1"]);
  assert.equal(rec[0]!.ambiguous, true);
  const r = await row("e1", "a");
  assert.equal(r.status, "retry_wait");
  assert.equal(r.lease_until, null);
  assert.equal(r.ready, true, "still the lane head");
  assert.ok(r.next_attempt_at.getTime() <= Date.now() + 1000);
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "lease_recovered", "ambiguous_resend"]);
  assert.equal((await row("f1", "b")).status, "in_flight", "an unexpired lease is left alone");
  assert.equal((await row("e2", "a")).ready, false, "the next event is not promoted");

  assert.deepEqual(await recoverExpiredLeases(pool, "sweeper"), [], "a second sweep is a no-op");

  const again = await claim(pool, 50, "w2");
  assert.deepEqual(again.map((x) => x.event_id), ["e1"]);
  assert.equal(again[0]!.attempts, 2);
});

test("the sweeper never touches open rows other than in_flight, or finished rows", async () => {
  await register("u1", "a", "b", "c");
  await notify("e1", "u1");
  const rows = await claim(pool, 50, "w1");
  await recordOutcome(pool, find(rows, "e1", "a"), SENT, info());
  await recordOutcome(pool, find(rows, "e1", "b"), RETRY, info("503"));
  // Even with a stale lease_until on a finished or retry_wait row, nothing moves (I15).
  await pool.query("UPDATE deliveries SET lease_until = now() - interval '1 second'");
  await pool.query("UPDATE deliveries SET status = 'in_flight' WHERE device_token = 'c'");
  const rec = await recoverExpiredLeases(pool, "sweeper");
  assert.deepEqual(rec.map((r) => r.device_token), ["c"]);
  assert.equal((await row("e1", "a")).status, "sent");
  assert.equal((await row("e1", "b")).status, "retry_wait");
});

test("sweeper vs lease extension: whichever commits first wins, the other matches nothing", async () => {
  await register("u1", "a", "b");
  await notify("e1", "u1");
  const rows = await claim(pool, 50, "w1");
  await expireLeases();
  // a: the sweeper wins, so the extension fails and the worker drops its send.
  await recoverExpiredLeases(pool, "sweeper", 1);
  const swept = (await row("e1", "a")).status === "retry_wait" ? "a" : "b";
  const other = swept === "a" ? "b" : "a";
  assert.equal(await markOnWire(pool, find(rows, "e1", swept).id, 1), false);
  // the other: the extension wins, so the next sweep leaves it alone.
  assert.equal(await markOnWire(pool, find(rows, "e1", other).id, 1), true);
  assert.deepEqual(await recoverExpiredLeases(pool, "sweeper"), []);
  assert.equal((await row("e1", other)).status, "in_flight");
});

test("ambiguous_resend only for an attempt marked as reaching the wire (WI-06)", async () => {
  await register("u1", "a", "b", "c");
  await notify("e1", "u1");
  const rows = await claim(pool, 50, "w1");
  // a: marked, so it may have reached the gateway. b: never left the gate. c: marked on an earlier attempt only.
  await markOnWire(pool, find(rows, "e1", "a").id, 1);
  await markOnWire(pool, find(rows, "e1", "c").id, 1);
  await recordOutcome(pool, find(rows, "e1", "c"), RETRY, info("503"));
  await pool.query("UPDATE deliveries SET next_attempt_at = now() WHERE device_token = 'c'");
  const [c2] = await claim(pool, 50, "w2");
  assert.equal(c2!.device_token, "c");
  assert.equal(c2!.attempts, 2);
  await expireLeases();

  const rec = await recoverExpiredLeases(pool, "sweeper");
  const byToken = Object.fromEntries(rec.map((r) => [r.device_token, r.ambiguous]));
  assert.deepEqual(byToken, { a: true, b: false, c: false });
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "lease_recovered", "ambiguous_resend"]);
  assert.deepEqual(await kinds("e1", "b"), ["claimed", "lease_recovered"]);
  const cKinds = await kinds("e1", "c");
  assert.equal(cKinds.filter((k) => k === "ambiguous_resend").length, 0, "attempt 1's mark doesn't cover attempt 2");
  const detail = await pool.query(
    "SELECT detail->>'reached_wire' AS w FROM event_log WHERE kind = 'lease_recovered' AND detail->>'device_token' = 'b'",
  );
  assert.equal(detail.rows[0].w, "false");
});

test("a wire mark after the sweeper took the row back matches nothing", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");
  await expireLeases();
  await recoverExpiredLeases(pool, "sweeper");
  assert.equal(await markOnWire(pool, d!.id, d!.attempts), false, "the worker must not send");
  assert.equal((await row("e1", "a")).wire_attempt, null);
});

test("concurrent sweeps recover each row once", async () => {
  for (let i = 0; i < 40; i++) {
    await register(`u${i}`, `t${i}`);
    await notify(`e${i}`, `u${i}`);
  }
  await claim(pool, 50, "w1");
  await pool.query("UPDATE deliveries SET wire_attempt = attempts WHERE status = 'in_flight'");
  await expireLeases();
  const results = await Promise.all([1, 2, 3, 4].map((n) => recoverExpiredLeases(pool, `s${n}`)));
  const ids = results.flat().map((r) => r.id);
  assert.equal(ids.length, 40);
  assert.equal(new Set(ids).size, 40);
  const logs = await pool.query("SELECT count(*)::int AS n FROM event_log WHERE kind = 'ambiguous_resend'");
  assert.equal(logs.rows[0].n, 40);
});

// ---- A 202 after the lease expired (I10) ----

test("a late 202 closes a row the sweeper requeued, and promotes", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const [d] = await claim(pool, 50, "w1");
  await expireLeases();
  await recoverExpiredLeases(pool, "sweeper");
  const r = await recordOutcome(pool, d!, SENT, info());
  assert.equal(r.applied, true);
  assert.equal((await row("e1", "a")).status, "sent");
  assert.deepEqual(r.promoted.map((p) => p.event_id), ["e2"]);
  const sentLog = await pool.query(
    "SELECT detail FROM event_log WHERE event_id = 'e1' AND kind = 'sent'",
  );
  assert.equal(sentLog.rows[0].detail.previous_status, "retry_wait");
});

test("a late 202 closes a row another worker claimed again; that worker's failure write is then a no-op", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [old] = await claim(pool, 50, "w1");
  await expireLeases();
  await recoverExpiredLeases(pool, "sweeper");
  const [fresh] = await claim(pool, 50, "w2");
  assert.equal(fresh!.attempts, 2);

  assert.equal((await recordOutcome(pool, old!, SENT, info())).applied, true, "the 202 is a fact");
  assert.equal((await recordOutcome(pool, fresh!, RETRY, info("503"))).applied, false);
  assert.equal((await row("e1", "a")).status, "sent");
  // A stale failure from the first claim can't reopen it either (I15).
  assert.equal((await recordOutcome(pool, old!, RETRY, info("timeout"))).applied, false);
  assert.equal((await row("e1", "a")).status, "sent");
});

test("a stale failure write can't undo a sweep: attempts guard after re-claim", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [old] = await claim(pool, 50, "w1");
  await expireLeases();
  await recoverExpiredLeases(pool, "sweeper");
  const [fresh] = await claim(pool, 50, "w2");
  assert.equal((await recordOutcome(pool, old!, RETRY, info("timeout"))).applied, false);
  const r = await row("e1", "a");
  assert.equal(r.status, "in_flight");
  assert.equal(r.attempts, fresh!.attempts);
});

// ---- Callback (I14) ----

test("a callback for an in_flight row confirms it, writes confirmed_at from delivered_at, and promotes", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await notify("e2", "u1");
  await claim(pool, 50, "w1");
  const r = await confirmDelivery(pool, cb("e1", "a"));
  assert.equal(r.kind, "confirmed");
  assert.equal(r.kind === "confirmed" && r.previous_status, "in_flight");
  assert.equal(r.kind === "confirmed" && r.promoted, "e2");
  const db = await row("e1", "a");
  assert.equal(db.status, "confirmed");
  assert.equal(db.lease_until, null);
  assert.equal(db.confirmed_at!.getTime(), 1765600000500);
  assert.equal((await row("e2", "a")).ready, true);
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "confirmed"]);
  // The dead worker's lease runs out later: nothing to recover.
  await expireLeases();
  assert.deepEqual(await recoverExpiredLeases(pool, "sweeper"), []);
});

test("a callback for a retry_wait row confirms it, so it is never claimed again", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await claim(pool, 50, "w1");
  await expireLeases();
  await recoverExpiredLeases(pool, "sweeper");
  const r = await confirmDelivery(pool, cb("e1", "a", null));
  assert.equal(r.kind === "confirmed" && r.previous_status, "retry_wait");
  const db = await row("e1", "a");
  assert.equal(db.status, "confirmed");
  assert.ok(db.confirmed_at, "now() when delivered_at is missing");
  assert.deepEqual(await claim(pool, 50, "w2"), []);
});

test("a callback for a sent row confirms it and promotes nothing; a second callback is a no-op", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const [d] = await claim(pool, 50, "w1");
  await recordOutcome(pool, d!, SENT, info());
  const [d2] = await claim(pool, 50, "w1");
  assert.equal(d2!.event_id, "e2");

  const r = await confirmDelivery(pool, cb("e1", "a"));
  assert.equal(r.kind === "confirmed" && r.previous_status, "sent");
  assert.equal(r.kind === "confirmed" && r.promoted, null);
  assert.equal((await row("e1", "a")).status, "confirmed");

  const again = await confirmDelivery(pool, cb("e1", "a"));
  assert.deepEqual(again, { kind: "not_applied", status: "confirmed" });
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "attempt", "sent", "confirmed"]);
  // And the worker's 202 after a callback already confirmed the row matches nothing (I15).
  assert.equal((await recordOutcome(pool, d!, SENT, info())).applied, false);
  assert.equal((await row("e1", "a")).status, "confirmed");
});

test("a callback for an unknown pair or a finished row changes nothing", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");
  await recordOutcome(pool, d!, { status: "dead", kind: "dead", reason: "400" }, info("400"));
  assert.deepEqual(await confirmDelivery(pool, cb("nope", "a")), { kind: "unknown" });
  assert.deepEqual(await confirmDelivery(pool, cb("e1", "a")), { kind: "not_applied", status: "dead" });
  assert.equal((await row("e1", "a")).status, "dead");
});

test("a callback racing the worker's 202: one wins, the lane promotes once, and the row ends confirmed", async () => {
  await register("u1", "a", "b");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const rows = await claim(pool, 50, "w1");
  const [x] = await Promise.all([
    recordOutcome(pool, find(rows, "e1", "a"), SENT, info()),
    confirmDelivery(pool, cb("e1", "a")),
    recordOutcome(pool, find(rows, "e1", "b"), SENT, info()),
    confirmDelivery(pool, cb("e1", "b")),
  ]);
  void x;
  for (const t of ["a", "b"]) {
    const s = (await row("e1", t)).status;
    assert.ok(s === "confirmed", `e1/${t} ${s}`);
    assert.equal((await row("e2", t)).ready, true);
  }
  const promotions = await claim(pool, 50, "w1");
  assert.deepEqual(promotions.map((p) => p.event_id).sort(), ["e2", "e2"]);
});

// ---- Lane repair ----

test("lane repair fixes a lane with open rows but none ready, logs lane_repaired, and leaves healthy lanes alone", async () => {
  await register("u1", "a", "b");
  await register("u2", "c");
  await notify("e1", "u1");
  await notify("e2", "u1");
  await notify("h1", "u1", "high");
  await notify("f1", "u2");
  assert.deepEqual(await repairLanes(pool, "sweeper"), [], "healthy: nothing to repair");

  // Break u1's normal lane by hand: the head loses its ready flag.
  await pool.query("UPDATE deliveries SET ready = false WHERE event_id = 'e1'");
  const fixed = await repairLanes(pool, "sweeper");
  assert.deepEqual(fixed, [{ user_id: "u1", priority: 0, event_id: "e1", deliveries: 2 }]);
  assert.equal((await row("e1", "a")).ready, true);
  assert.equal((await row("e1", "b")).ready, true);
  assert.equal((await row("e2", "a")).ready, false);
  assert.deepEqual(await kinds("e1", "a"), ["lane_repaired"]);
  assert.deepEqual(await repairLanes(pool, "sweeper"), [], "a second sweep is a no-op");
});
