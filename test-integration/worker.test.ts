// Needs Postgres: `docker compose up -d postgres`, then `npm run test:integration`.
// Uses its own database (notify_test), recreated on each run. No gateway: outcomes are fed in directly.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { claim, markOnWire, recordOutcome, type AttemptInfo, type ClaimedDelivery } from "../core/deliveries.js";
import { deleteDevice, registerDevice } from "../core/devices.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import type { Notify } from "../core/notify.js";
import type { Action } from "../core/outcome.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
const TEST_DB = "notify_test";
let pool: pg.Pool;

const SENT: Action = { status: "sent", kind: "sent" };
const RETRY = (delayMs = 0): Action => ({ status: "retry_wait", kind: "retry_scheduled", delayMs, reason: "503" });
const GONE: Action = { status: "expired", kind: "token_expired", reason: "410" };
const DEAD: Action = { status: "dead", kind: "dead", reason: "400" };
const info = (outcome = "202"): AttemptInfo => ({ outcome, latencyMs: 12, connectMs: 1, workerId: "test" });

function event(id: string, user: string, priority: Notify["priority"] = "normal"): Notify {
  return { event_id: id, recipient_user_id: user, title: "t", body: "b", priority, occurred_at: "2026-12-13T00:00:00Z" };
}

async function register(user: string, ...tokens: string[]) {
  for (const token of tokens) await registerDevice(pool, { user_id: user, token, platform: "ios" });
}

async function notify(id: string, user: string, priority: Notify["priority"] = "normal") {
  const r = await ingest(pool, event(id, user, priority), { autoProvision: false });
  assert.equal(r.kind, "accepted");
}

async function row(eventId: string, token: string) {
  return (
    await pool.query<{ status: string; ready: boolean; attempts: number; lease_until: Date | null; next_attempt_at: Date; sent_at: Date | null; last_error: string | null; wire_attempt: number | null }>(
      "SELECT status, ready, attempts, lease_until, next_attempt_at, sent_at, last_error, wire_attempt FROM deliveries WHERE event_id = $1 AND device_token = $2",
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

/** Lanes (user + priority) with open rows but none ready: the stuck-lane bug. */
async function stuckLanes(): Promise<number> {
  const r = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM (
       SELECT user_id, priority FROM deliveries WHERE status IN ('queued','retry_wait','in_flight')
       GROUP BY user_id, priority HAVING NOT bool_or(ready)) s`,
  );
  return Number(r.rows[0]!.n);
}

const find = (rows: ClaimedDelivery[], eventId: string, token: string) =>
  rows.find((r) => r.event_id === eventId && r.device_token === token)!;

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

test("claim takes only lane heads, high priority first, starts an 8 s lease and logs `claimed`", async () => {
  await register("u1", "a", "b");
  await register("u2", "c");
  await notify("n1", "u1");
  await notify("n2", "u1"); // behind n1 in u1's normal lane
  await notify("h1", "u1", "high"); // its own lane: ready at once (I8)
  await notify("n3", "u2");

  const rows = await claim(pool, 50, "w1");
  assert.deepEqual(
    rows.map((r) => `${r.event_id}/${r.device_token}`).sort(),
    ["h1/a", "h1/b", "n1/a", "n1/b", "n3/c"],
  );
  assert.deepEqual(rows.slice(0, 2).map((r) => r.event_id), ["h1", "h1"], "high first");
  for (const r of rows) {
    assert.equal(r.attempts, 1);
    assert.equal(r.title, "t");
    const db = await row(r.event_id, r.device_token);
    assert.equal(db.status, "in_flight");
    const lease = db.lease_until!.getTime() - r.claimed_at.getTime();
    assert.ok(Math.abs(lease - 8000) < 50, `lease ${lease} ms`);
    assert.deepEqual(await kinds(r.event_id, r.device_token), ["claimed"]);
  }
  assert.equal((await row("n2", "a")).status, "queued");
  assert.deepEqual(await claim(pool, 50, "w1"), [], "nothing else is ready");
});

test("claim respects the limit and skips rows another claim holds", async () => {
  await register("u1", "a");
  for (let i = 0; i < 6; i++) {
    await register(`v${i}`, `t${i}`);
    await notify(`e${i}`, `v${i}`);
  }
  const [x, y] = await Promise.all([claim(pool, 3, "w1"), claim(pool, 3, "w2")]);
  const ids = [...x, ...y].map((r) => r.id);
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, 6, "no row claimed twice");
});

test("a 202 sends the row; the lane moves only when every device of the head event finished (I7)", async () => {
  await register("u1", "a", "b");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const rows = await claim(pool, 50, "w1");

  const r1 = await recordOutcome(pool, find(rows, "e1", "a"), SENT, info());
  assert.deepEqual(r1, { applied: true, invalidated: false, cancelled: [], promoted: [] });
  const a = await row("e1", "a");
  assert.equal(a.status, "sent");
  assert.ok(a.sent_at);
  assert.equal(a.lease_until, null);
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "attempt", "sent"]);
  assert.equal((await row("e2", "a")).ready, false, "e1/b still open");

  const r2 = await recordOutcome(pool, find(rows, "e1", "b"), SENT, info());
  assert.deepEqual(r2.promoted, [{ event_id: "e2", priority: 0 }]);
  assert.equal((await row("e2", "a")).ready, true);
  assert.equal((await row("e2", "b")).ready, true);
  assert.equal(await stuckLanes(), 0);
});

test("a failure write is guarded by id, attempts and in_flight (I10)", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");

  const stale = { ...d!, attempts: d!.attempts - 1 };
  for (const action of [RETRY(), DEAD, GONE]) {
    const r = await recordOutcome(pool, stale, action, info("503"));
    assert.equal(r.applied, false, action.status);
  }
  assert.equal((await row("e1", "a")).status, "in_flight");
  // Zero rows matched means nothing else happens: a stale 410 doesn't touch the token either.
  assert.equal((await pool.query("SELECT invalidated_at FROM devices WHERE token = 'a'")).rows[0].invalidated_at, null);
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "attempt", "attempt", "attempt"], "attempts logged, no status rows");

  await recordOutcome(pool, d!, SENT, info());
  for (const action of [RETRY(), DEAD]) {
    assert.equal((await recordOutcome(pool, d!, action, info("503"))).applied, false, "finished never reopens (I15)");
  }
  assert.equal((await row("e1", "a")).status, "sent");
});

test("retry_wait: back-off sets next_attempt_at, and the row is claimed again only when due", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");
  const r = await recordOutcome(pool, d!, RETRY(400), info("503"));
  assert.equal(r.applied, true);
  assert.deepEqual(r.promoted, [], "a retry doesn't finish anything");
  const db = await row("e1", "a");
  assert.equal(db.status, "retry_wait");
  assert.equal(db.last_error, "503");
  assert.equal(db.lease_until, null);
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "attempt", "retry_scheduled"]);

  assert.deepEqual(await claim(pool, 50, "w1"), [], "not due yet");
  await new Promise((res) => setTimeout(res, 450));
  const again = await claim(pool, 50, "w1");
  assert.equal(again.length, 1);
  assert.equal(again[0]!.attempts, 2);

  const rl: Action = { status: "retry_wait", kind: "rate_limited", delayMs: 1000, reason: "429" };
  await recordOutcome(pool, again[0]!, rl, info("429"));
  assert.deepEqual((await kinds("e1", "a")).slice(-2), ["attempt", "rate_limited"]);
});

test("other 4xx: dead, and the lane moves on", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const [d] = await claim(pool, 50, "w1");
  const r = await recordOutcome(pool, d!, DEAD, info("400"));
  assert.deepEqual(r.promoted, [{ event_id: "e2", priority: 0 }]);
  assert.equal((await row("e1", "a")).status, "dead");
  assert.equal((await row("e1", "a")).last_error, "400");
});

test("410: expires the row, invalidates that token, cancels its other open rows in both lanes; other devices carry on (I13)", async () => {
  await register("u1", "a", "b");
  await notify("e1", "u1");
  await notify("e2", "u1");
  await notify("h1", "u1", "high");
  await notify("h2", "u1", "high");
  const rows = await claim(pool, 50, "w1"); // e1/a, e1/b, h1/a, h1/b

  const r = await recordOutcome(pool, find(rows, "e1", "a"), GONE, info("410"));
  assert.equal(r.applied, true);
  assert.equal(r.invalidated, true);
  assert.deepEqual(r.cancelled.map((c) => c.event_id).sort(), ["e2", "h1", "h2"]);
  assert.equal((await row("e1", "a")).status, "expired");
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "attempt", "token_expired"]);
  for (const e of ["e2", "h1", "h2"]) {
    assert.equal((await row(e, "a")).status, "cancelled", e);
    assert.deepEqual((await kinds(e, "a")).slice(-1), ["cancelled"]);
  }
  const dev = await pool.query("SELECT invalidated_at FROM devices WHERE token = 'a'");
  assert.ok(dev.rows[0].invalidated_at);
  for (const e of ["e1", "h1"]) assert.equal((await row(e, "b")).status, "in_flight", `${e}/b untouched`);

  // h1/a was in flight; its late 202 can't reopen the cancelled row (I15).
  assert.equal((await recordOutcome(pool, find(rows, "h1", "a"), SENT, info())).applied, false);
  assert.equal((await row("h1", "a")).status, "cancelled");

  // The lanes still move once b finishes.
  await recordOutcome(pool, find(rows, "e1", "b"), SENT, info());
  await recordOutcome(pool, find(rows, "h1", "b"), SENT, info());
  assert.equal((await row("e2", "b")).ready, true);
  assert.equal((await row("h2", "b")).ready, true);
  assert.equal(await stuckLanes(), 0);
  // No new event fans out to the dead token.
  await notify("e3", "u1");
  assert.equal((await pool.query("SELECT 1 FROM deliveries WHERE event_id = 'e3' AND device_token = 'a'")).rowCount, 0);
});

test("410 after a re-registration: the row expires but the token and its other rows stay (I13)", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  await notify("e2", "u1");
  const [d] = await claim(pool, 50, "w1");
  await new Promise((res) => setTimeout(res, 5));
  await register("u1", "a"); // fresh POST /devices after the attempt started

  const r = await recordOutcome(pool, d!, GONE, info("410"));
  assert.equal(r.applied, true);
  assert.equal(r.invalidated, false);
  assert.deepEqual(r.cancelled, []);
  assert.equal((await row("e1", "a")).status, "expired");
  assert.equal((await pool.query("SELECT invalidated_at FROM devices WHERE token = 'a'")).rows[0].invalidated_at, null);
  assert.equal((await row("e2", "a")).status, "queued");
  assert.equal((await row("e2", "a")).ready, true, "lane moved on");
});

test("a 202 after DELETE /devices cancelled the row changes nothing", async () => {
  await register("u1", "a", "b");
  await notify("e1", "u1");
  const rows = await claim(pool, 50, "w1");
  await deleteDevice(pool, "a");
  const r = await recordOutcome(pool, find(rows, "e1", "a"), SENT, info());
  assert.equal(r.applied, false);
  assert.equal((await row("e1", "a")).status, "cancelled");
  assert.deepEqual(await kinds("e1", "a"), ["claimed", "cancelled", "attempt"], "the attempt is still on the timeline");
});

test("the wire mark and lease extension are guarded by id, attempts and in_flight", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");
  const before = (await row("e1", "a")).lease_until!;
  await new Promise((res) => setTimeout(res, 20));

  assert.equal(await markOnWire(pool, d!.id, d!.attempts), true);
  const extended = (await row("e1", "a")).lease_until!;
  assert.ok(extended > before, "lease restarted from now");
  assert.equal((await row("e1", "a")).wire_attempt, d!.attempts, "marked as reaching the wire");

  assert.equal(await markOnWire(pool, d!.id, d!.attempts - 1), false, "stale attempts");
  assert.equal(await markOnWire(pool, d!.id, d!.attempts + 1), false, "a later claim's attempts");
  assert.equal((await row("e1", "a")).lease_until!.getTime(), extended.getTime());

  // Requeued (as the WI-05 sweeper will) and claimed again: the old claim can't extend.
  await pool.query("UPDATE deliveries SET status = 'retry_wait', next_attempt_at = now() WHERE id = $1", [d!.id]);
  assert.equal(await markOnWire(pool, d!.id, d!.attempts), false, "not in_flight");
  const [again] = await claim(pool, 50, "w2");
  assert.equal(await markOnWire(pool, d!.id, d!.attempts), false, "the row is the new claim's now");
  assert.equal(await markOnWire(pool, again!.id, again!.attempts), true);

  await recordOutcome(pool, again!, SENT, info());
  assert.equal(await markOnWire(pool, again!.id, again!.attempts), false, "finished");
});

test("every wire mark restarts the lease from its own now(), however soon after the claim (I11)", async () => {
  await register("u1", "a");
  await notify("e1", "u1");
  const [d] = await claim(pool, 50, "w1");
  const before = (await row("e1", "a")).lease_until!;
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(await markOnWire(pool, d!.id, d!.attempts), true);
  const r = await row("e1", "a");
  assert.ok(r.lease_until!.getTime() > before.getTime(), "the time spent before the mark doesn't shorten the lease");
  assert.equal(r.wire_attempt, 1);
});

test("a highOnly claim takes falls only, even with older normal rows ready (WI-06b)", async () => {
  await register("u1", "a");
  await register("u2", "b");
  await notify("n1", "u1", "normal");
  await notify("h1", "u2", "high");
  const high = await claim(pool, 50, "w1", true);
  assert.deepEqual(high.map((r) => r.event_id), ["h1"]);
  assert.equal((await row("n1", "a")).status, "queued", "the normal row stays queued, unowned");
  const rest = await claim(pool, 50, "w1");
  assert.deepEqual(rest.map((r) => r.event_id), ["n1"]);
});

test("race: concurrent ingest and finishes never leave a lane stuck, and order holds", async () => {
  const users = ["r1", "r2", "r3"];
  for (const u of users) await register(u, `${u}a`, `${u}b`);
  const N = 15;

  let ingesting = true;
  const ingestAll = (async () => {
    await Promise.all(
      users.map(async (u) => {
        for (let i = 0; i < N; i++) {
          await notify(`${u}_n${i}`, u, i % 4 === 0 ? "high" : "normal");
          if (i % 3 === 0) await new Promise((res) => setImmediate(res));
        }
      }),
    );
    ingesting = false;
  })();

  // Two "workers" finishing everything they claim, some by retry first.
  const work = async (w: string) => {
    for (;;) {
      const rows = await claim(pool, 10, w);
      if (rows.length === 0) {
        const open = await pool.query("SELECT 1 FROM deliveries WHERE status IN ('queued','retry_wait','in_flight') LIMIT 1");
        if (!ingesting && open.rowCount === 0) return;
        await new Promise((res) => setTimeout(res, 2));
        continue;
      }
      await Promise.all(
        rows.map((r) => recordOutcome(pool, r, r.attempts === 1 && Number(r.id) % 5 === 0 ? RETRY(0) : SENT, info())),
      );
    }
  };
  const deadline = setTimeout(() => {
    throw new Error("a lane got stuck: work never drained");
  }, 20_000);
  await Promise.all([ingestAll, work("w1"), work("w2")]);
  clearTimeout(deadline);

  assert.equal(await stuckLanes(), 0);
  const total = await pool.query("SELECT count(*) AS n, count(*) FILTER (WHERE status = 'sent') AS sent FROM deliveries");
  assert.equal(Number(total.rows[0].n), users.length * N * 2);
  assert.equal(total.rows[0].sent, total.rows[0].n);

  // The work item's strict ordering check: no later seq claimed before every earlier seq in its lane finished.
  const violations = await pool.query(`
    WITH fin AS (
      SELECT delivery_id, min(at) AS finished_at FROM event_log
      WHERE kind IN ('sent','confirmed','token_expired','cancelled','dead') GROUP BY delivery_id),
    clm AS (
      SELECT delivery_id, min(at) AS first_claimed FROM event_log WHERE kind = 'claimed' GROUP BY delivery_id)
    SELECT a.id FROM deliveries a
    JOIN deliveries b ON b.user_id = a.user_id AND b.priority = a.priority AND b.seq > a.seq
    JOIN clm c ON c.delivery_id = b.id
    LEFT JOIN fin f ON f.delivery_id = a.id
    WHERE f.finished_at IS NULL OR c.first_claimed < f.finished_at`);
  assert.equal(violations.rowCount, 0);
});
