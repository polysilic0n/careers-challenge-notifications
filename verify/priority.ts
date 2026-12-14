/**
 * Priority scenario (spec "Scenarios", WI-06): flood 10,000 normal events for 50 users, inject high events for
 * other users and for the flooded users themselves, then report notify → sent p95 per group and the number of
 * falls that overtook an earlier normal event for the same user. Run with the worker's MAX_IN_FLIGHT at 50.
 *
 *   npm run priority
 *
 * Event and user ids carry a per-run prefix, so only this run's rows are measured. Latency is per delivery,
 * `COALESCE(sent_at, confirmed_at) − events.received_at`, both on Postgres's clock (a callback that closes an
 * in_flight row sets only confirmed_at, from the gateway's delivered_at).
 *
 * Env: SERVICE_URL (http://localhost:8080), DATABASE_URL (postgres://postgres:postgres@127.0.0.1:5433/postgres),
 * FLOOD_EVENTS (10000), FLOOD_USERS (50), HIGH_PER_GROUP (100), HIGH_RATE (4 per second), CONCURRENCY (32),
 * DRAIN_TIMEOUT_S (900).
 */
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const env = process.env;
const SERVICE_URL = env.SERVICE_URL ?? "http://localhost:8080";
const DATABASE_URL = env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
const FLOOD_EVENTS = Number(env.FLOOD_EVENTS ?? 10_000);
const FLOOD_USERS = Number(env.FLOOD_USERS ?? 50);
const HIGH_PER_GROUP = Number(env.HIGH_PER_GROUP ?? 100);
const HIGH_RATE = Number(env.HIGH_RATE ?? 4);
const CONCURRENCY = Number(env.CONCURRENCY ?? 32);
const DRAIN_TIMEOUT_S = Number(env.DRAIN_TIMEOUT_S ?? 900);
const TARGET_MS = 5000;

const run = `prio-${Date.now().toString(36)}`;
const floodUser = (i: number) => `${run}-flood-${i}`;
const otherUser = (i: number) => `${run}-other-${i}`;

type Group = "normal_flood" | "high_other" | "high_flooded";

async function post(eventId: string, userId: string, priority: "high" | "normal"): Promise<void> {
  const body = JSON.stringify({
    event_id: eventId,
    recipient_user_id: userId,
    title: priority === "high" ? "Fall detected" : "Update",
    body: eventId,
    priority,
    occurred_at: new Date().toISOString(),
  });
  // Ingest is idempotent by event_id (I2), so a retry after a lost answer is safe.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${SERVICE_URL}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      await res.arrayBuffer();
      if (res.status >= 200 && res.status < 300) return;
      if (res.status < 500 || attempt >= 5) throw new Error(`POST /notify ${eventId}: ${res.status}`);
    } catch (err) {
      if (attempt >= 5) throw err;
    }
    await sleep(100 * attempt);
  }
}

async function flood(): Promise<number> {
  const started = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (;;) {
        const i = next++;
        if (i >= FLOOD_EVENTS) return;
        await post(`${run}-n-${i}`, floodUser(i % FLOOD_USERS), "normal");
      }
    }),
  );
  return performance.now() - started;
}

/** Alternates the two high groups at HIGH_RATE per second, starting once the backlog has begun to build. */
async function injectHighs(): Promise<void> {
  await sleep(2000);
  const gapMs = 1000 / HIGH_RATE;
  const pending: Promise<void>[] = [];
  for (let k = 0; k < HIGH_PER_GROUP * 2; k++) {
    const i = Math.floor(k / 2);
    pending.push(
      k % 2 === 0
        ? post(`${run}-ho-${i}`, otherUser(i % FLOOD_USERS), "high")
        : post(`${run}-hf-${i}`, floodUser(i % FLOOD_USERS), "high"),
    );
    await sleep(gapMs);
  }
  await Promise.all(pending);
}

const OPEN = "('queued','retry_wait','in_flight')";

async function waitForDrain(pool: pg.Pool): Promise<number> {
  const deadline = Date.now() + DRAIN_TIMEOUT_S * 1000;
  let last = 0;
  for (;;) {
    const { rows } = await pool.query<{ open: number; open_high: number }>(
      `SELECT count(*)::int AS open, count(*) FILTER (WHERE priority = 1)::int AS open_high
       FROM deliveries WHERE event_id LIKE $1 AND status IN ${OPEN}`,
      [`${run}-%`],
    );
    const { open, open_high } = rows[0]!;
    if (open === 0) return 0;
    if (Date.now() > deadline) return open;
    if (Date.now() - last > 15_000) {
      console.log(`  waiting: ${open} deliveries open (${open_high} high)`);
      last = Date.now();
    }
    await sleep(1000);
  }
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const fmt = (ms: number | null) => (ms === null ? "n/a" : `${Math.round(ms)} ms`);

async function main(): Promise<void> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  console.log(`priority scenario: run ${run}`);
  console.log(
    `  flood ${FLOOD_EVENTS} normal events over ${FLOOD_USERS} users; ${HIGH_PER_GROUP} high for other users and ` +
      `${HIGH_PER_GROUP} for flooded users at ${HIGH_RATE}/s, from 2 s after the flood starts`,
  );
  const t0 = performance.now();
  const [floodMs] = await Promise.all([flood(), injectHighs()]);
  console.log(`  submitted in ${(floodMs / 1000).toFixed(1)} s (flood); highs done at ${((performance.now() - t0) / 1000).toFixed(1)} s`);

  const stillOpen = await waitForDrain(pool);
  console.log(`  drained at ${((performance.now() - t0) / 1000).toFixed(1)} s${stillOpen ? ` — TIMED OUT, ${stillOpen} open` : ""}`);

  const groupOf = `CASE WHEN e.event_id LIKE $2 THEN 'high_other' WHEN e.event_id LIKE $3 THEN 'high_flooded' ELSE 'normal_flood' END`;
  const params = [`${run}-%`, `${run}-ho-%`, `${run}-hf-%`];

  const lat = await pool.query<{ grp: Group; ms: number }>(
    `SELECT ${groupOf} AS grp,
            extract(epoch FROM COALESCE(d.sent_at, d.confirmed_at) - e.received_at) * 1000 AS ms
     FROM deliveries d JOIN events e USING (event_id)
     WHERE e.event_id LIKE $1 AND d.status IN ('sent', 'confirmed')`,
    params,
  );
  const statuses = await pool.query<{ grp: Group; status: string; n: number }>(
    `SELECT ${groupOf} AS grp, d.status, count(*)::int AS n
     FROM deliveries d JOIN events e USING (event_id) WHERE e.event_id LIKE $1 GROUP BY 1, 2`,
    params,
  );
  const noDevices = await pool.query<{ grp: Group; n: number }>(
    `SELECT ${groupOf} AS grp, count(*)::int AS n FROM events e
     WHERE e.event_id LIKE $1 AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.event_id)
     GROUP BY 1`,
    params,
  );
  // A fall overtook an earlier normal event when, on the same device, a normal delivery with a lower seq was sent
  // after the fall was. "Not yet sent" also counts the earlier normals that never went out (token expired first).
  const overtakes = await pool.query<{ delivered_later: number; not_yet_sent: number; falls: number }>(
    `WITH f AS (
       SELECT d.event_id, d.user_id, d.device_token, d.seq, COALESCE(d.sent_at, d.confirmed_at) AS at
       FROM deliveries d WHERE d.event_id LIKE $1 AND d.priority = 1 AND d.status IN ('sent', 'confirmed')
     )
     SELECT
       count(DISTINCT f.event_id)::int AS falls,
       count(DISTINCT f.event_id) FILTER (WHERE EXISTS (
         SELECT 1 FROM deliveries n WHERE n.user_id = f.user_id AND n.device_token = f.device_token
           AND n.priority = 0 AND n.seq < f.seq AND COALESCE(n.sent_at, n.confirmed_at) > f.at))::int AS delivered_later,
       count(DISTINCT f.event_id) FILTER (WHERE EXISTS (
         SELECT 1 FROM deliveries n WHERE n.user_id = f.user_id AND n.device_token = f.device_token
           AND n.priority = 0 AND n.seq < f.seq
           AND (COALESCE(n.sent_at, n.confirmed_at) IS NULL OR COALESCE(n.sent_at, n.confirmed_at) > f.at)))::int AS not_yet_sent
     FROM f WHERE f.event_id LIKE $2`,
    [`${run}-%`, `${run}-hf-%`],
  );
  await pool.end();

  const groups: Group[] = ["high_other", "high_flooded", "normal_flood"];
  const results = new Map<Group, { n: number; p50: number | null; p95: number | null; max: number | null }>();
  for (const g of groups) {
    const ms = lat.rows.filter((r) => r.grp === g).map((r) => Number(r.ms)).sort((a, b) => a - b);
    results.set(g, { n: ms.length, p50: percentile(ms, 50), p95: percentile(ms, 95), max: ms.at(-1) ?? null });
  }

  console.log("\n=== notify → sent, per delivery ===");
  for (const g of groups) {
    const r = results.get(g)!;
    const mark = g === "normal_flood" ? "" : r.p95 !== null && r.p95 < TARGET_MS ? "  PASS (< 5 s)" : "  MISS (target < 5 s)";
    const st = statuses.rows.filter((s) => s.grp === g).map((s) => `${s.status} ${s.n}`).join(", ");
    const nd = noDevices.rows.find((x) => x.grp === g)?.n ?? 0;
    console.log(
      `  ${g.padEnd(13)} n=${String(r.n).padEnd(6)} p50 ${fmt(r.p50).padEnd(9)} p95 ${fmt(r.p95).padEnd(9)} max ${fmt(r.max).padEnd(9)}${mark}`,
    );
    console.log(`  ${"".padEnd(13)} deliveries: ${st || "none"}; events with no devices: ${nd}`);
  }
  const o = overtakes.rows[0]!;
  console.log("\n=== falls to flooded users that overtook an earlier normal event on the same device ===");
  console.log(`  ${o.delivered_later} of ${o.falls} delivered falls: an earlier normal event reached that device after the fall`);
  console.log(`  ${o.not_yet_sent} of ${o.falls}: an earlier normal event had not reached that device when the fall did (including ones never sent)`);

  const miss = (["high_other", "high_flooded"] as const).some((g) => {
    const p = results.get(g)!.p95;
    return p === null || p >= TARGET_MS;
  });
  process.exitCode = miss || stillOpen ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
