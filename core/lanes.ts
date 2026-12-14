import type pg from "pg";

/** Open statuses (spec "Statuses"); everything else is finished and never reopens (I15). */
export const OPEN_STATUSES = ["queued", "retry_wait", "in_flight"] as const;

/**
 * Takes the user's lane lock: the `user_lanes` row lock that ingest takes for `seq` (I4) and every
 * finishing path takes before it promotes (I7). The upsert also works for a user with no events yet;
 * `next_seq = 1` there matches ingest, which hands out `seq = 1` on the row's first update.
 */
export async function lockLane(client: pg.PoolClient, userId: string): Promise<void> {
  await client.query(
    `INSERT INTO user_lanes (user_id, next_seq) VALUES ($1, 1)
     ON CONFLICT (user_id) DO UPDATE SET next_seq = user_lanes.next_seq`,
    [userId],
  );
}

/**
 * If no open delivery in the lane (user + priority) is ready, marks the earliest open event's rows ready.
 * A no-op while the head event still has an open row, so it is safe to call after any finish (I6, I7).
 * Caller must hold the lane lock (`lockLane`) in the same transaction.
 * Returns the promoted event_id, or null.
 */
export async function promoteLane(client: pg.PoolClient, userId: string, priority: number): Promise<string | null> {
  const res = await client.query<{ event_id: string }>(
    `WITH lane AS (
       SELECT seq, ready FROM deliveries
       WHERE user_id = $1 AND priority = $2 AND status = ANY($3::text[])
     )
     UPDATE deliveries d SET ready = true
     WHERE d.user_id = $1 AND d.priority = $2 AND d.status = ANY($3::text[]) AND NOT d.ready
       AND d.seq = (SELECT min(seq) FROM lane)
       AND NOT EXISTS (SELECT 1 FROM lane WHERE ready)
     RETURNING d.event_id`,
    [userId, priority, OPEN_STATUSES],
  );
  return res.rows[0]?.event_id ?? null;
}
