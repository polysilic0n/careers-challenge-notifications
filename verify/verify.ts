// `make verify SCENARIO=<name> [GATEWAY=<settings>]` (WI-07): after the drain, joins our deliveries (the submitted
// pairs; an event the API refused is invisible) with the gateway's /_stats, prints, and appends a RESULTS.md row.
import { execSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fetchStats, fmt, percentile, pool as makePool, waitForDrain } from "./common.js";
import { deliveryRate, pairKey } from "./rate.js";

const SCENARIO = process.env.SCENARIO;
const GATEWAY = process.env.GATEWAY || "defaults";
const sh = (cmd: string) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

// WI-04's Done-when query: a later seq in a lane was first claimed before an earlier seq had finished.
const ORDERING = `
WITH fin AS (SELECT delivery_id, min(at) AS finished_at FROM event_log
             WHERE kind IN ('sent','confirmed','token_expired','cancelled','dead') GROUP BY delivery_id),
     clm AS (SELECT delivery_id, min(at) AS first_claimed FROM event_log WHERE kind = 'claimed' GROUP BY delivery_id)
SELECT count(*)::int AS n FROM deliveries a
JOIN deliveries b ON b.user_id = a.user_id AND b.priority = a.priority AND b.seq > a.seq
JOIN clm c ON c.delivery_id = b.id LEFT JOIN fin f ON f.delivery_id = a.id
WHERE f.finished_at IS NULL OR c.first_claimed < f.finished_at`;

// From verify/priority.ts: a fall whose device got an earlier-seq normal event after the fall.
const OVERTAKES = `
WITH f AS (SELECT event_id, user_id, device_token, seq, COALESCE(sent_at, confirmed_at) AS at
           FROM deliveries WHERE priority = 1 AND status IN ('sent', 'confirmed'))
SELECT count(DISTINCT f.event_id)::int AS falls,
       count(DISTINCT f.event_id) FILTER (WHERE EXISTS (
         SELECT 1 FROM deliveries n WHERE n.user_id = f.user_id AND n.device_token = f.device_token
           AND n.priority = 0 AND n.seq < f.seq AND COALESCE(n.sent_at, n.confirmed_at) > f.at))::int AS overtook
FROM f`;

async function main(): Promise<void> {
  if (!SCENARIO) throw new Error("usage: make verify SCENARIO=<smoke|baseline|burst|adversarial> [GATEWAY=...]");
  const db = makePool();
  const open = await waitForDrain(db, "%");
  const stats = await fetchStats();
  const { rows: pairs } = await db.query<{ event_id: string; token: string; status: string; priority: number; recv: number }>(
    `SELECT d.event_id, d.device_token AS token, d.status, e.priority, extract(epoch FROM e.received_at)::float8 AS recv
     FROM deliveries d JOIN events e USING (event_id)`);
  const ordering = (await db.query<{ n: number }>(ORDERING)).rows[0]!.n;
  const ot = (await db.query<{ falls: number; overtook: number }>(OVERTAKES)).rows[0]!;
  await db.end();
  const r = deliveryRate(pairs, stats.attempts, stats.expired_tokens);
  const hits = new Map<string, { st: (number | string)[]; first202?: number }>();
  for (const a of stats.attempts.sort((x, y) => x.received_at - y.received_at)) {
    const h = hits.get(pairKey(a.event_id, a.token)) ?? { st: [] };
    h.st.push(a.status);
    if (a.status === 202) h.first202 ??= a.received_at;
    hits.set(pairKey(a.event_id, a.token), h);
  }
  const ours = new Map(pairs.map((p) => [pairKey(p.event_id, p.token), p]));
  const lines = [...new Set([...ours.keys(), ...hits.keys()])]
    .filter((k) => hits.get(k)?.first202 === undefined)
    .map((k) => ({ k, st: hits.get(k)?.st.join(",") ?? "(no attempts)", ours: ours.get(k)?.status ?? "not in db" }))
    .map((l) => ({ ...l, expected: l.st.endsWith("410") || l.ours === "cancelled" }));
  const lat = (prio: number) =>
    [...ours].flatMap(([k, p]) => (p.priority === prio && hits.get(k)?.first202 ? [(hits.get(k)!.first202! - p.recv) * 1000] : []))
      .sort((a, b) => a - b);
  const pct = (ms: number[]) => `${fmt(percentile(ms, 50))}/${fmt(percentile(ms, 95))}/${fmt(percentile(ms, 99))} (n=${ms.length})`;
  const side = sh("docker compose ps --status running -q api || true") ? "Docker" : "host";
  const pc = (x: number) => `${(x * 100).toFixed(2)}%`;
  const summary = [
    `duplicate pairs ${r.duplicates}`,
    `delivery rate ${pc(r.rate)} (${r.delivered}/${r.counted}, expired tokens excluded); eval's figure on drained /_stats ${pc(r.evalRate)} (${r.evalDelivered}/${r.evalPairs})`,
    `pairs without a 202: ${lines.length} (${lines.filter((l) => l.expected).length} ending in 410 or cancelled (token invalidated), ${lines.filter((l) => !l.expected).length} other)`,
    `ordering violations per lane ${ordering}`,
    `falls that overtook an earlier normal event ${ot.overtook} of ${ot.falls} (not a violation)`,
    `notify→202 arrival p50/p95/p99: high ${pct(lat(1))}; normal ${pct(lat(0))}`,
    ...(open ? [`DRAIN TIMED OUT: ${open} deliveries still open`] : []),
  ];
  console.log(`\n=== verify: ${SCENARIO}, app on ${side}, gateway ${GATEWAY} ===`);
  for (const s of summary) console.log(`  ${s}`);
  console.log("\n  pairs without a 202 (event, token: gateway statuses → our status):");
  for (const l of lines) console.log(`  ${l.expected ? " " : "!"} ${l.k.replace("\u0000", ", ")}: ${l.st} → ${l.ours}`);
  const commit = sh("git rev-parse --short HEAD") + (sh("git status --porcelain") ? " + uncommitted" : "");
  const date = new Date().toLocaleDateString("sv"); // local YYYY-MM-DD
  appendFileSync("RESULTS.md", `| ${date} | ${commit} | ${SCENARIO} · app: ${side} · \`make verify\` | ${GATEWAY} | ${summary.join("; ")} |\n`);
  process.exitCode = r.duplicates || ordering || open ? 1 : 0;
}

main().catch((err) => (console.error(err), process.exit(1)));
