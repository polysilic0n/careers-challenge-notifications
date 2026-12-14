import type pg from "pg";
import { withTx } from "./db.js";
import { lockLane, OPEN_STATUSES, promoteLane } from "./lanes.js";
import { log } from "./log.js";

/** A validated POST /devices body (README shape). */
export interface DeviceRegistration {
  user_id: string;
  token: string;
  platform: string;
}

export type DeviceParseResult = { ok: true; value: DeviceRegistration } | { ok: false; errors: string[] };

export function parseDevice(raw: unknown): DeviceParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["body must be a JSON object"] };
  }
  const b = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const f of ["user_id", "token", "platform"] as const) {
    if (typeof b[f] !== "string" || (b[f] as string).length === 0) errors.push(`${f} must be a non-empty string`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { user_id: b.user_id as string, token: b.token as string, platform: b.platform as string } };
}

/** created: new token; updated: re-registered by its owner; conflict: the token belongs to another user. */
export type RegisterResult = { kind: "created" } | { kind: "updated" } | { kind: "conflict" };

/**
 * Upserts the token, bumps `registered_at` (what a later 410 compares against, I13) and clears
 * `invalidated_at`. A token never changes owner, even once invalidated: another user's token is a conflict.
 * So a token's open deliveries always belong to its owner, and a user who once had a device keeps its row,
 * which is what stops ingest auto-provisioning them (I5). No lane lock: no delivery changes, and fan-out is
 * a snapshot.
 */
export async function registerDevice(pool: pg.Pool, d: DeviceRegistration): Promise<RegisterResult> {
  const res = await pool.query<{ created: boolean }>(
    `INSERT INTO devices (token, user_id, platform) VALUES ($1, $2, $3)
     ON CONFLICT (token) DO UPDATE
       SET platform = EXCLUDED.platform, registered_at = now(), invalidated_at = NULL
       WHERE devices.user_id = EXCLUDED.user_id
     RETURNING (xmax = 0) AS created`,
    [d.token, d.user_id, d.platform],
  );
  const row = res.rows[0];
  if (!row) {
    log("warn", "device_conflict", { device_token: d.token, user_id: d.user_id });
    return { kind: "conflict" };
  }
  log("info", row.created ? "device_registered" : "device_reregistered", { device_token: d.token, user_id: d.user_id });
  return { kind: row.created ? "created" : "updated" };
}

export type DeleteResult = { kind: "not_found" } | { kind: "invalidated"; cancelled: number };

export interface CancelledRow {
  id: string;
  event_id: string;
  priority: number;
}

/**
 * Cancels every open delivery of the token, writing one `cancelled` event_log row each in the same
 * statement (I16). Used by DELETE /devices and by a 410 (I13). Caller must hold the owner's lane lock and
 * then promote each returned priority's lane (I7).
 * A worker still sending a cancelled row can't reopen it: its failure write needs status = 'in_flight',
 * and a 202 closes only open rows (I10, I15).
 */
export async function cancelTokenRows(
  client: pg.PoolClient,
  token: string,
  userId: string,
  reason: string,
): Promise<CancelledRow[]> {
  const res = await client.query<CancelledRow>(
    `WITH c AS (
       UPDATE deliveries SET status = 'cancelled'
       WHERE device_token = $1 AND user_id = $2 AND status = ANY($3::text[])
       RETURNING id, event_id, priority
     ), logged AS (
       INSERT INTO event_log (event_id, delivery_id, kind, detail)
       SELECT event_id, id, 'cancelled', jsonb_build_object('reason', $4::text, 'device_token', $1::text)
       FROM c
     )
     SELECT id, event_id, priority FROM c`,
    [token, userId, OPEN_STATUSES, reason],
  );
  return res.rows;
}

/**
 * Invalidates the token and, in the same transaction, cancels its open deliveries, writing one `cancelled`
 * event_log row per delivery (I16), then promotes each lane where the cancel finished the head (I7).
 * Holds the owner's lane lock from before the invalidation, so a concurrent notify for that user reads the
 * device only after this commits and never fans out to the deleted token (I5).
 */
export async function deleteDevice(pool: pg.Pool, token: string): Promise<DeleteResult> {
  const done = await withTx(pool, async (client) => {
    // The owner never changes (registerDevice), so reading it before the lock is safe.
    const owner = await client.query<{ user_id: string }>("SELECT user_id FROM devices WHERE token = $1", [token]);
    const userId = owner.rows[0]?.user_id;
    if (userId === undefined) return null;

    await lockLane(client, userId);
    // Repeated DELETEs keep the first timestamp.
    await client.query("UPDATE devices SET invalidated_at = COALESCE(invalidated_at, now()) WHERE token = $1", [token]);

    const cancelled = await cancelTokenRows(client, token, userId, "device_deleted");

    const promoted: { event_id: string; priority: number }[] = [];
    for (const priority of new Set(cancelled.map((r) => r.priority))) {
      const eventId = await promoteLane(client, userId, priority);
      if (eventId) promoted.push({ event_id: eventId, priority });
    }
    return { userId, cancelled, promoted };
  });

  if (done === null) return { kind: "not_found" };
  // Logged after COMMIT, so a log line never describes a change that rolled back.
  const { userId, cancelled, promoted } = done;
  for (const d of cancelled) {
    log("info", "cancelled", {
      event_id: d.event_id,
      delivery_id: Number(d.id),
      user_id: userId,
      device_token: token,
      reason: "device_deleted",
    });
  }
  for (const p of promoted) log("info", "lane_promoted", { ...p, user_id: userId });
  log("info", "device_invalidated", { device_token: token, user_id: userId, cancelled: cancelled.length });
  return { kind: "invalidated", cancelled: cancelled.length };
}
