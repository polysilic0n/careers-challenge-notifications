import type pg from "pg";
import { withTx } from "./db.js";
import { lockLane, OPEN_STATUSES, promoteLane } from "./lanes.js";

export const SWEEP_BATCH = 1000;

export interface RecoveredRow {
  id: string;
  event_id: string;
  user_id: string;
  device_token: string;
  attempts: number;
  /** The recovered attempt was marked as reaching the wire (`wire_attempt = attempts`). */
  ambiguous: boolean;
}

/**
 * Moves `in_flight` rows whose lease ran out back to `retry_wait` (spec "Crashes": worker killed), with a
 * `lease_recovered` event_log row each in the same statement (I16), plus `ambiguous_resend` when the attempt was
 * marked as reaching the wire. For those the sweeper can't tell "no 202" from "202 whose callback was lost", and
 * resends. An unmarked attempt never left the connection gate, so its resend can't duplicate anything. The mark
 * is committed before any byte is sent (`markOnWire`), so the count can over-state but never under-state.
 *
 * The rows are locked in a CTE, which Postgres evaluates once. As `WHERE id IN (subquery … LIMIT … SKIP LOCKED)`
 * the planner put the subquery on the inner side of a nested loop and re-ran it per outer row, so the LIMIT
 * didn't hold (2 rows recovered with limit 1; test-integration/crash.test.ts).
 * The guard `status = 'in_flight' AND lease_until < now()` is re-checked when the row lock is taken, so it
 * serialises with `markOnWire` and with outcome writes: whichever commits first wins, and the other matches
 * nothing. Only open-to-open (I15). Nothing finishes, so there is no lane lock and no promotion: the row keeps
 * `ready` and stays its lane's head (I6, I7). Row locks only, with SKIP LOCKED, so no lock cycle with
 * `recordOutcome` (lane lock, then row) or with another worker's sweep.
 */
export async function recoverExpiredLeases(
  pool: pg.Pool,
  workerId: string,
  limit: number = SWEEP_BATCH,
): Promise<RecoveredRow[]> {
  const res = await pool.query<RecoveredRow>(
    `WITH due AS (
       SELECT id FROM deliveries
       WHERE status = 'in_flight' AND lease_until < now()
       ORDER BY lease_until
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ), r AS (
       UPDATE deliveries d
       SET status = 'retry_wait', lease_until = NULL, next_attempt_at = now(), last_error = 'lease_expired'
       FROM due
       WHERE d.id = due.id AND d.status = 'in_flight'
       RETURNING d.id, d.event_id, d.user_id, d.device_token, d.attempts,
                 d.wire_attempt IS NOT DISTINCT FROM d.attempts AS ambiguous
     ), logged AS (
       INSERT INTO event_log (event_id, delivery_id, kind, detail)
       SELECT r.event_id, r.id, k.kind,
              jsonb_build_object('attempt', r.attempts, 'device_token', r.device_token, 'worker_id', $2::text,
                                 'reached_wire', r.ambiguous)
       FROM r JOIN (VALUES ('lease_recovered', false), ('ambiguous_resend', true)) AS k(kind, needs_wire)
         ON NOT k.needs_wire OR r.ambiguous
     )
     SELECT id, event_id, user_id, device_token, attempts, ambiguous FROM r`,
    [limit, workerId],
  );
  return res.rows;
}

export interface RepairedLane {
  user_id: string;
  priority: number;
  event_id: string;
  deliveries: number;
}

/**
 * Lane repair (spec "Lane repair"): a lane (user + priority) with open deliveries but none ready gets its
 * earliest open event marked ready, logged `lane_repaired`. Should never fire.
 *
 * Candidates are read without a lock; each is then repaired in its own short transaction under the user's
 * lane lock (I7), where `promoteLane` re-checks with a fresh snapshot, so a lane that a concurrent finish
 * already promoted is left alone.
 */
export async function repairLanes(pool: pg.Pool, workerId: string): Promise<RepairedLane[]> {
  const candidates = await pool.query<{ user_id: string; priority: number }>(
    `SELECT user_id, priority FROM deliveries
     WHERE status = ANY($1::text[])
     GROUP BY user_id, priority
     HAVING NOT bool_or(ready)
     LIMIT $2`,
    [OPEN_STATUSES, SWEEP_BATCH],
  );

  const repaired: RepairedLane[] = [];
  for (const { user_id, priority } of candidates.rows) {
    const r = await withTx(pool, async (client) => {
      await lockLane(client, user_id);
      const eventId = await promoteLane(client, user_id, priority);
      if (eventId === null) return null;
      const logged = await client.query(
        `INSERT INTO event_log (event_id, delivery_id, kind, detail)
         SELECT event_id, id, 'lane_repaired',
                jsonb_build_object('device_token', device_token, 'seq', seq, 'priority', priority,
                                   'worker_id', $4::text)
         FROM deliveries
         WHERE event_id = $1 AND user_id = $2 AND priority = $3 AND ready AND status = ANY($5::text[])`,
        [eventId, user_id, priority, workerId, OPEN_STATUSES],
      );
      return { user_id, priority, event_id: eventId, deliveries: logged.rowCount ?? 0 };
    });
    if (r) repaired.push(r);
  }
  return repaired;
}
