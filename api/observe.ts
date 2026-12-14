import express from "express";
import type pg from "pg";
import { errFields, log } from "../core/log.js";

// WI-08: GET /events/:id and GET /metrics.
//
// Both are read-only and computed from the database on each request. The API and the worker are separate
// processes, so in-process counters would only ever see one of them. Every read is a single pool.query:
// no transaction is opened and no pooled client is held between reads.

// ---------------------------------------------------------------------------------------------------------
// Shared SQL pieces
// ---------------------------------------------------------------------------------------------------------

/** Statuses of a delivery that has not finished yet. */
const OPEN = "('queued', 'retry_wait', 'in_flight')";

/** The percentiles reported for every latency: p50, p95, p99. */
const QS = [0.5, 0.95, 0.99];

/** All three percentiles in one aggregate. Append the expression to rank, then ")". */
const PCT = `percentile_cont(ARRAY[${QS.join(",")}]::float8[]) WITHIN GROUP (ORDER BY`;

/** event_log kinds counted since the last reset (notify_log_events_total). */
const COUNTED_KINDS = [
  "retry_scheduled",
  "rate_limited",
  "token_expired",
  "lease_recovered",
  "ambiguous_resend",
  "lane_repaired",
];

/** Gateway attempts in the last 5 minutes. */
const RECENT_ATTEMPTS = "event_log WHERE kind = 'attempt' AND at > now() - interval '5 minutes'";

// ---------------------------------------------------------------------------------------------------------
// GET /events/:id
// ---------------------------------------------------------------------------------------------------------

/**
 * One event's whole story: the event, its event-level log rows (received, fanned_out, …), and each delivery
 * with its own timeline. Null if the event is unknown.
 */
export async function eventTimeline(pool: pg.Pool, id: string): Promise<object | null> {
  const ev = await pool.query("SELECT * FROM events WHERE event_id = $1", [id]);
  if (ev.rowCount === 0) return null;

  const deliveries = await pool.query("SELECT * FROM deliveries WHERE event_id = $1 ORDER BY id", [id]);

  // Ordered by id (insert order): `at` is a transaction's start time, so it can misorder rows.
  const rows = (
    await pool.query("SELECT delivery_id, at, kind, detail FROM event_log WHERE event_id = $1 ORDER BY id", [id])
  ).rows;

  // Rows for one delivery (or, with null, for the event itself), without the now-redundant delivery_id.
  const rowsOf = (deliveryId: string | null) =>
    rows.filter((r) => r.delivery_id === deliveryId).map(({ delivery_id, ...r }) => r);

  return {
    event: ev.rows[0],
    event_log: rowsOf(null),
    deliveries: deliveries.rows.map((d) => ({ ...d, timeline: rowsOf(d.id) })),
  };
}

// ---------------------------------------------------------------------------------------------------------
// GET /metrics: Prometheus text format, written by hand (no metrics library)
// ---------------------------------------------------------------------------------------------------------

/** Label values must escape backslashes, quotes and newlines. */
const esc = (v: unknown) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Postgres returns counts as strings and empty percentiles as NULL. Rounded to ms; NaN means "no data". */
const num = (v: unknown) => (v === null || v === undefined ? "NaN" : String(Math.round(Number(v) * 1000) / 1000));

export async function renderMetrics(pool: pg.Pool): Promise<string> {
  const out: string[] = [];

  /** Starts a metric family: a blank line (after the first), then its HELP and TYPE lines. */
  const family = (name: string, type: string, help: string) => {
    if (out.length > 0) out.push("");
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  };

  /** One sample: name{labels} value */
  const line = (name: string, labels: Record<string, unknown>, v: unknown) => {
    const l = Object.entries(labels)
      .map(([k, x]) => `${k}="${esc(x)}"`)
      .join(",");
    out.push(`${name}${l ? `{${l}}` : ""} ${num(v)}`);
  };

  /** The p50, p95 and p99 samples from one PCT result. */
  const quantiles = (name: string, labels: Record<string, unknown>, qs: unknown[] | null) =>
    QS.forEach((q, i) => line(name, { ...labels, quantile: q }, qs?.[i] ?? null));

  // --- Is anything waiting to be sent right now? ---------------------------------------------------------
  family(
    "notify_deliveries_open",
    "gauge",
    "Is anything waiting to be sent right now? Open deliveries by status and priority (1 = fall). No lines means nothing is open.",
  );
  const open = await pool.query(
    `SELECT status, priority, count(*) AS n
     FROM deliveries
     WHERE status IN ${OPEN}
     GROUP BY 1, 2
     ORDER BY 1, 2`,
  );
  for (const r of open.rows) line("notify_deliveries_open", { status: r.status, priority: r.priority }, r.n);

  // --- What did the gateway answer? ---------------------------------------------------------------------
  family(
    "notify_gateway_responses_5m",
    "gauge",
    "What did the gateway answer? Attempts by outcome, last 5 min: 202 accepted, 410 dead token, 5xx/timeout retried, 429 slow down.",
  );
  const responses = await pool.query(
    `SELECT detail->>'outcome' AS o, count(*) AS n
     FROM ${RECENT_ATTEMPTS}
     GROUP BY 1
     ORDER BY 1`,
  );
  for (const r of responses.rows) line("notify_gateway_responses_5m", { outcome: r.o }, r.n);

  // --- How long does the gateway take to answer, and to connect? ----------------------------------------
  // One query for both. connect_ms is null when the connection never opened; percentiles skip nulls.
  const g = (
    await pool.query(
      `SELECT ${PCT} (detail->>'latency_ms')::float8 / 1000) AS lat,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY (detail->>'connect_ms')::float8 / 1000) AS conn
       FROM ${RECENT_ATTEMPTS}`,
    )
  ).rows[0];

  family(
    "notify_gateway_latency_seconds",
    "summary",
    "How long does the gateway take to answer? Seconds per attempt, last 5 min (the mock waits 0-4 s on purpose).",
  );
  quantiles("notify_gateway_latency_seconds", {}, g.lat);

  family(
    "notify_gateway_connect_seconds",
    "summary",
    "How long does opening a gateway connection take? Seconds, p95, last 5 min. Milliseconds is healthy.",
  );
  line("notify_gateway_connect_seconds", { quantile: 0.95 }, g.conn);

  // --- How long until the gateway accepted the alert? ---------------------------------------------------
  // COALESCE: when the callback confirms a row before the worker records the 202, sent_at stays NULL.
  // The VALUES list keeps both priorities in the output (as NaN) when one has no data.
  family(
    "notify_sent_latency_seconds",
    "summary",
    "How long until the gateway accepted the alert? POST /notify to the gateway's 202 (or the callback, if it came first), by priority (1 = fall), last 5 min.",
  );
  const sent = await pool.query(
    `SELECT p.priority,
            ${PCT} extract(epoch FROM COALESCE(d.sent_at, d.confirmed_at) - e.received_at)) AS q
     FROM (VALUES (0), (1)) p(priority)
     LEFT JOIN deliveries d
       ON d.priority = p.priority
      AND COALESCE(d.sent_at, d.confirmed_at) > now() - interval '5 minutes'
     LEFT JOIN events e ON e.event_id = d.event_id
     GROUP BY 1
     ORDER BY 1`,
  );
  for (const r of sent.rows) quantiles("notify_sent_latency_seconds", { priority: r.priority }, r.q);

  // --- How long from alert to final answer per device? --------------------------------------------------
  // Each delivery has exactly one finishing row (a finished delivery never reopens, I15).
  // `sent` is not final: the callback is still pending.
  family(
    "notify_end_to_end_seconds",
    "summary",
    "How long from alert to final answer per device? POST /notify to the row that finished the delivery (confirmed callback, token_expired, cancelled, dead), by priority (1 = fall) and outcome, finished in the last 5 min.",
  );
  const e2e = await pool.query(
    `SELECT d.priority, l.kind,
            ${PCT} extract(epoch FROM l.at - e.received_at)) AS q
     FROM event_log l
     JOIN deliveries d ON d.id = l.delivery_id
     JOIN events e ON e.event_id = d.event_id
     WHERE l.kind IN ('confirmed', 'token_expired', 'cancelled', 'dead')
       AND l.at > now() - interval '5 minutes'
     GROUP BY 1, 2
     ORDER BY 1 DESC, 2`,
  );
  for (const r of e2e.rows) {
    quantiles("notify_end_to_end_seconds", { priority: r.priority, outcome: r.kind }, r.q);
  }

  // --- How often did things go wrong? -------------------------------------------------------------------
  // Counted over the whole table, so they behave as Prometheus counters (reset by `make reset`).
  // The LEFT JOIN prints 0 for a kind that never happened.
  family(
    "notify_log_events_total",
    "counter",
    "How often did things go wrong? Since the last reset: retries, 429s, dead tokens, crash recoveries, unsure resends, lane repairs.",
  );
  const kinds = await pool.query(
    `SELECT k AS kind, count(e.id) AS n
     FROM unnest($1::text[]) k
     LEFT JOIN event_log e ON e.kind = k
     GROUP BY k
     ORDER BY k`,
    [COUNTED_KINDS],
  );
  for (const r of kinds.rows) line("notify_log_events_total", { kind: r.kind }, r.n);

  // --- Is anything stuck? Are callbacks reaching us? ----------------------------------------------------
  // Three counts in one round trip. Only callbacks that confirm a row reach the database (duplicates and
  // unknown ones are only logged), so the ratio is confirmed rows per 202.
  const s = (
    await pool.query(
      `SELECT
         (SELECT count(*) FROM deliveries
          WHERE status IN ${OPEN} AND created_at < now() - interval '60 seconds') AS stuck,
         (SELECT count(*) FROM event_log
          WHERE kind = 'confirmed' AND at > now() - interval '5 minutes') AS confirmed,
         (SELECT count(*) FROM ${RECENT_ATTEMPTS} AND detail->>'outcome' = '202') AS accepted`,
    )
  ).rows[0];

  family(
    "notify_deliveries_stuck",
    "gauge",
    "Is anything stuck? Deliveries still open more than 60 s after the alert arrived. Should be 0.",
  );
  line("notify_deliveries_stuck", {}, s.stuck);

  family(
    "notify_callbacks_per_202_5m",
    "gauge",
    "Are the gateway's delivery callbacks reaching us? Callbacks per accepted push, last 5 min. About 1 is healthy; near 0 means callbacks are lost.",
  );
  const accepted = Number(s.accepted);
  line("notify_callbacks_per_202_5m", {}, accepted > 0 ? Number(s.confirmed) / accepted : null);

  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------

export function observeRouter(pool: pg.Pool): express.Router {
  const r = express.Router();

  r.get("/events/:id", async (req, res) => {
    try {
      const timeline = await eventTimeline(pool, req.params.id);
      if (timeline) {
        res.json(timeline);
      } else {
        res.status(404).json({ error: "unknown event", event_id: req.params.id });
      }
    } catch (err) {
      log("error", "timeline failed", { event_id: req.params.id, ...errFields(err) });
      res.status(503).json({ error: "database unavailable" });
    }
  });

  r.get("/metrics", async (_req, res) => {
    try {
      res.type("text/plain; version=0.0.4").send(await renderMetrics(pool));
    } catch (err) {
      log("error", "metrics failed", errFields(err));
      res.status(503).type("text/plain").send("# database unavailable\n");
    }
  });

  return r;
}
