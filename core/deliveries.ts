import type pg from "pg";
import { withTx } from "./db.js";
import { cancelTokenRows, type CancelledRow } from "./devices.js";
import { lockLane, promoteLane } from "./lanes.js";
import type { Action } from "./outcome.js";

/** A claimed delivery with what the push needs. `claimed_at` is Postgres's clock at the claim. */
export interface ClaimedDelivery {
  id: string;
  event_id: string;
  user_id: string;
  device_token: string;
  seq: string;
  priority: number;
  attempts: number;
  title: string;
  body: string;
  claimed_at: Date;
}

export const CLAIM_BATCH = 50;

/**
 * The spec's claim statement ("Delivery flow", Claim), plus one `claimed` event_log row per claimed row in
 * the same statement (I16). Only ready rows (lane heads) are taken, high priority first (I6, I8). The row
 * locks last only for this statement; the 8 s lease is the ownership.
 * The rows are locked in their own CTE, which Postgres runs once. In the `WHERE id IN (… LIMIT … FOR UPDATE
 * SKIP LOCKED)` form, a plan that puts the subquery on the inner side of a nested loop re-runs it per outer
 * row and claims past the limit: 200 rows for limit 5 (test-integration/crash.test.ts, "never exceeds").
 * `highOnly` restricts the claim to high-priority rows: the worker uses it when the gate's queue is full, so
 * backpressure never holds a fall back (spec "Worker loop" step 2).
 */
export async function claim(
  pool: pg.Pool,
  limit: number,
  workerId: string,
  highOnly = false,
): Promise<ClaimedDelivery[]> {
  const res = await pool.query<ClaimedDelivery>(
    `WITH due AS (
       SELECT d.id FROM deliveries d
       WHERE d.ready
         AND d.status IN ('queued', 'retry_wait')
         AND d.next_attempt_at <= now()
         AND d.priority >= $3::smallint  -- 1 with highOnly: falls past a full gate queue (WI-06b)
       ORDER BY d.priority DESC, d.next_attempt_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ), c AS (
       UPDATE deliveries
       SET status = 'in_flight',
           lease_until = now() + interval '8 seconds',
           attempts = deliveries.attempts + 1
       FROM due
       WHERE deliveries.id = due.id
       RETURNING deliveries.*
     ), logged AS (
       INSERT INTO event_log (event_id, delivery_id, kind, detail)
       SELECT event_id, id, 'claimed',
              jsonb_build_object('attempt', attempts, 'device_token', device_token,
                                 'worker_id', $2::text, 'lease_until', lease_until)
       FROM c
     )
     SELECT c.id, c.event_id, c.user_id, c.device_token, c.seq, c.priority, c.attempts,
            e.title, e.body, now() AS claimed_at
     FROM c JOIN events e ON e.event_id = c.event_id
     ORDER BY c.priority DESC, c.next_attempt_at`,
    [limit, workerId, highOnly ? 1 : 0],
  );
  return res.rows;
}

/** The lease the claim and `markOnWire` start: `interval '8 seconds'` in their SQL (I11). */
export const LEASE_MS = 8000;

/**
 * Runs after the gate grants a slot and before the connection opens: records that this attempt may reach the
 * gateway (`wire_attempt = attempts`) and restarts the lease, so the lease covers the whole gateway call however
 * long the gate and this write took (I11). The sweeper logs `ambiguous_resend` only for recoveries of marked
 * attempts. Guarded like a failure write (I10): false means the row is no longer this claim's (finished,
 * cancelled, or requeued and perhaps claimed again), and the caller must not send. Not a status change, so no
 * event_log row.
 */
export async function markOnWire(pool: pg.Pool, id: string, attempts: number): Promise<boolean> {
  const res = await pool.query(
    `UPDATE deliveries SET wire_attempt = attempts, lease_until = now() + interval '8 seconds'
     WHERE id = $1 AND attempts = $2 AND status = 'in_flight'`,
    [id, attempts],
  );
  return res.rowCount === 1;
}

/** What the gateway said, for the `attempt` timeline row and logs. */
export interface AttemptInfo {
  /** "202", "503", "timeout", "connect_timeout", "connect_error: ECONNREFUSED", … */
  outcome: string;
  latencyMs: number;
  connectMs: number | null;
  workerId: string;
}

export interface RecordResult {
  /** The status write matched the row. False: a callback, a cancel or a newer claim got there first. */
  applied: boolean;
  /** 410 only: whether the token was invalidated (false if it was re-registered after the claim). */
  invalidated: boolean;
  cancelled: CancelledRow[];
  promoted: { event_id: string; priority: number }[];
}

/**
 * Records one gateway outcome in one short transaction (spec "Worker loop" step 4): the user's lane lock,
 * the `attempt` row, the guarded status write with its event_log row in the same statement (I16), the 410
 * token handling (I13), then promotion of every lane a finish touched (I7).
 */
export async function recordOutcome(
  pool: pg.Pool,
  d: ClaimedDelivery,
  action: Action,
  info: AttemptInfo,
): Promise<RecordResult> {
  return withTx(pool, async (client) => {
    await lockLane(client, d.user_id);

    await client.query(
      `INSERT INTO event_log (event_id, delivery_id, kind, detail) VALUES ($1, $2, 'attempt', $3)`,
      [
        d.event_id,
        d.id,
        {
          attempt: d.attempts,
          outcome: info.outcome,
          latency_ms: Math.round(info.latencyMs),
          connect_ms: info.connectMs === null ? null : Math.round(info.connectMs),
          worker_id: info.workerId,
        },
      ],
    );

    let applied: boolean;
    let invalidated = false;
    let cancelled: CancelledRow[] = [];
    if (action.status === "expired") {
      ({ applied, invalidated } = await writeExpired(client, d, action, info));
      if (invalidated) cancelled = await cancelTokenRows(client, d.device_token, d.user_id, "token_expired");
    } else {
      applied = await writeStatus(client, d, action, info);
    }

    const lanes = new Set<number>(cancelled.map((r) => r.priority));
    if (applied && action.status !== "retry_wait") lanes.add(d.priority);
    const promoted: { event_id: string; priority: number }[] = [];
    for (const priority of lanes) {
      const eventId = await promoteLane(client, d.user_id, priority);
      if (eventId) promoted.push({ event_id: eventId, priority });
    }
    return { applied, invalidated, cancelled, promoted };
  });
}

/**
 * The status write and its event_log row in one statement. A failure write matches id, attempts and
 * in_flight (I10). A 202 matches id and an open status other than queued (in_flight or retry_wait), with no
 * attempts guard, because a 202 is a fact, not a claim: it closes the row even after the sweeper requeued it
 * (retry_wait) or another worker claimed it again (in_flight, newer attempts); that worker's own outcome
 * write then matches nothing. No open status is ever written over a finished row (I15).
 */
async function writeStatus(
  client: pg.PoolClient,
  d: ClaimedDelivery,
  action: Exclude<Action, { status: "expired" }>,
  info: AttemptInfo,
): Promise<boolean> {
  const base = { attempt: d.attempts, worker_id: info.workerId };
  let res: pg.QueryResult;
  switch (action.status) {
    case "sent":
      res = await client.query(
        `WITH u AS (
           UPDATE deliveries d SET status = 'sent', sent_at = now(), lease_until = NULL
           FROM (SELECT id, status, attempts FROM deliveries WHERE id = $1 FOR UPDATE) prev
           WHERE d.id = prev.id AND d.status IN ('in_flight', 'retry_wait')
           RETURNING d.id, d.event_id, prev.status AS previous_status, prev.attempts AS row_attempts)
         INSERT INTO event_log (event_id, delivery_id, kind, detail)
         SELECT event_id, id, 'sent',
                $2::jsonb || jsonb_build_object('previous_status', previous_status, 'row_attempts', row_attempts)
         FROM u`,
        [d.id, base],
      );
      break;
    case "retry_wait":
      res = await client.query(
        `WITH u AS (
           UPDATE deliveries
           SET status = 'retry_wait', next_attempt_at = now() + $3::float8 * interval '1 millisecond',
               lease_until = NULL, last_error = $4
           WHERE id = $1 AND attempts = $2 AND status = 'in_flight'
           RETURNING id, event_id)
         INSERT INTO event_log (event_id, delivery_id, kind, detail)
         SELECT event_id, id, $5::text, $6::jsonb FROM u`,
        [
          d.id,
          d.attempts,
          Math.round(action.delayMs),
          action.reason,
          action.kind,
          { ...base, delay_ms: Math.round(action.delayMs), reason: action.reason },
        ],
      );
      break;
    case "dead":
      res = await client.query(
        `WITH u AS (
           UPDATE deliveries SET status = $3::text, lease_until = NULL, last_error = $4
           WHERE id = $1 AND attempts = $2 AND status = 'in_flight'
           RETURNING id, event_id)
         INSERT INTO event_log (event_id, delivery_id, kind, detail)
         SELECT event_id, id, $5::text, $6::jsonb FROM u`,
        [
          d.id,
          d.attempts,
          action.status,
          action.reason,
          action.kind,
          { ...base, reason: action.reason },
        ],
      );
      break;
  }
  return res.rowCount === 1;
}

/**
 * A 410 (I13), in three statements under the lane lock, so the timeline row can say whether the token was
 * invalidated (I16: same transaction). Guarded like any failure write (I10): if the row is no longer this
 * claim's, nothing else happens, not even to the token; its next send gets the 410 again.
 * The token is kept if it was registered again after the attempt started. registered_at and claimed_at are
 * both Postgres's clock; the claim precedes the attempt, so a registration in between also keeps the token.
 */
async function writeExpired(
  client: pg.PoolClient,
  d: ClaimedDelivery,
  action: Extract<Action, { status: "expired" }>,
  info: AttemptInfo,
): Promise<{ applied: boolean; invalidated: boolean }> {
  const u = await client.query(
    `UPDATE deliveries SET status = 'expired', lease_until = NULL, last_error = $3
     WHERE id = $1 AND attempts = $2 AND status = 'in_flight'`,
    [d.id, d.attempts, action.reason],
  );
  if (u.rowCount !== 1) return { applied: false, invalidated: false };

  const inv = await client.query(
    `UPDATE devices SET invalidated_at = COALESCE(invalidated_at, now())
     WHERE token = $1 AND user_id = $2 AND registered_at <= $3`,
    [d.device_token, d.user_id, d.claimed_at],
  );
  const invalidated = inv.rowCount === 1;

  await client.query(
    `INSERT INTO event_log (event_id, delivery_id, kind, detail) VALUES ($1, $2, 'token_expired', $3)`,
    [d.event_id, d.id, { attempt: d.attempts, worker_id: info.workerId, token_invalidated: invalidated }],
  );
  return { applied: true, invalidated };
}
