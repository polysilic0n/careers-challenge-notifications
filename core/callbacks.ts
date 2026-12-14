import type pg from "pg";
import { withTx } from "./db.js";
import { lockLane, promoteLane } from "./lanes.js";

/**
 * The gateway's delivery callback. The mock sends `event_id`, `device_token`, `delivered_at` (epoch seconds,
 * `time.time()`) and `status` (mock_gateway/server.py:184-189), once, and swallows any error (server.py:91).
 */
export interface GatewayCallback {
  event_id: string;
  device_token: string;
  /** Epoch seconds, or null if absent or unreadable (then confirmed_at = now()). */
  delivered_at: number | null;
}

export type ParsedCallback = { ok: true; value: GatewayCallback } | { ok: false; error: string };

/** Lenient: only `event_id` and `device_token` are required; a bad `delivered_at` falls back to now(). */
export function parseCallback(raw: string): ParsedCallback {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, error: "malformed JSON" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "not an object" };
  const b = body as Record<string, unknown>;
  if (typeof b.event_id !== "string" || b.event_id === "") return { ok: false, error: "event_id missing" };
  if (typeof b.device_token !== "string" || b.device_token === "") return { ok: false, error: "device_token missing" };
  let deliveredAt: number | null = null;
  if (typeof b.delivered_at === "number" && Number.isFinite(b.delivered_at) && b.delivered_at > 0) {
    deliveredAt = b.delivered_at;
  } else if (typeof b.delivered_at === "string" && /^\d+(\.\d+)?$/.test(b.delivered_at.trim())) {
    deliveredAt = Number(b.delivered_at);
  }
  return { ok: true, value: { event_id: b.event_id, device_token: b.device_token, delivered_at: deliveredAt } };
}

export type ConfirmResult =
  | { kind: "unknown" }
  /** The row exists but is finished other than `sent` (already confirmed, expired, cancelled, dead). */
  | { kind: "not_applied"; status: string }
  | { kind: "confirmed"; previous_status: string; promoted: string | null; user_id: string; delivery_id: string };

/**
 * Confirms a delivery from the gateway's callback (spec "Failure handling", Callback; I14).
 * The spec's UPDATE, under the user's lane lock (I7), with its `confirmed` event_log row in the same
 * transaction (I16). Confirming `in_flight` or `retry_wait` finishes the row, so the lane is promoted;
 * confirming `sent` promotes nothing, because the lane already moved on. A second callback for the same
 * row matches nothing (`confirmed` is not in the guard), so it is idempotent. Never reopens a row (I15).
 */
export async function confirmDelivery(pool: pg.Pool, cb: GatewayCallback): Promise<ConfirmResult> {
  // A delivery's user never changes, so reading it before the lock is safe.
  const owner = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM deliveries WHERE event_id = $1 AND device_token = $2",
    [cb.event_id, cb.device_token],
  );
  const userId = owner.rows[0]?.user_id;
  if (userId === undefined) return { kind: "unknown" };

  return withTx(pool, async (client): Promise<ConfirmResult> => {
    await lockLane(client, userId);
    // The row lock pins the previous status: the claim and the sweeper don't take the lane lock.
    const prev = await client.query<{ id: string; status: string; priority: number }>(
      "SELECT id, status, priority FROM deliveries WHERE event_id = $1 AND device_token = $2 FOR UPDATE",
      [cb.event_id, cb.device_token],
    );
    const row = prev.rows[0]!;

    const u = await client.query(
      `WITH u AS (
         UPDATE deliveries
         SET status = 'confirmed', confirmed_at = COALESCE(to_timestamp($3::float8), now()), lease_until = NULL
         WHERE event_id = $1 AND device_token = $2 AND status IN ('in_flight', 'retry_wait', 'sent')
         RETURNING id, event_id, confirmed_at)
       INSERT INTO event_log (event_id, delivery_id, kind, detail)
       SELECT event_id, id, 'confirmed',
              jsonb_build_object('previous_status', $4::text, 'device_token', $2::text, 'delivered_at', $3::float8)
       FROM u`,
      [cb.event_id, cb.device_token, cb.delivered_at, row.status],
    );
    if (u.rowCount !== 1) return { kind: "not_applied", status: row.status };

    const finished = row.status === "in_flight" || row.status === "retry_wait";
    const promoted = finished ? await promoteLane(client, userId, row.priority) : null;
    return { kind: "confirmed", previous_status: row.status, promoted, user_id: userId, delivery_id: row.id };
  });
}
