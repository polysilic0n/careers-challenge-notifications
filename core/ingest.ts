import type pg from "pg";
import { log } from "./log.js";
import { autoTokens, payloadHash, priorityValue, type Notify } from "./notify.js";

export type IngestResult =
  | { kind: "accepted"; seq: number; deliveries: number; ready: boolean }
  | { kind: "duplicate" }
  | { kind: "conflict" };

export interface IngestOptions {
  autoProvision: boolean;
}

const OPEN_STATUSES = ["queued", "retry_wait", "in_flight"];

/**
 * Commits the event and its deliveries in one transaction (spec "Ingest flow").
 * Resolves only after COMMIT succeeds; throws on any database error, so the caller never acks
 * uncommitted work (I1).
 */
export async function ingest(pool: pg.Pool, n: Notify, opts: IngestOptions): Promise<IngestResult> {
  const client = await pool.connect();
  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    try {
      const result = await ingestInTx(client, n, opts);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        // The connection is likely broken; destroy it instead of returning it to the pool.
        releaseErr = rollbackErr as Error;
      }
      throw err;
    }
  } finally {
    client.release(releaseErr);
  }
}

async function ingestInTx(client: pg.PoolClient, n: Notify, opts: IngestOptions): Promise<IngestResult> {
  const hash = payloadHash(n);
  const priority = priorityValue(n.priority);
  const userId = n.recipient_user_id;

  // I2: the constraint decides. A concurrent insert of the same event_id waits here for the other
  // transaction to finish, then sees its row.
  const inserted = await client.query(
    `INSERT INTO events (event_id, recipient_user_id, title, body, priority, occurred_at, payload_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [n.event_id, userId, n.title, n.body, priority, n.occurred_at, hash],
  );

  if (inserted.rowCount === 0) {
    const existing = await client.query<{ payload_hash: string }>(
      "SELECT payload_hash FROM events WHERE event_id = $1",
      [n.event_id],
    );
    const mismatch = existing.rows[0]?.payload_hash !== hash;
    await client.query("INSERT INTO event_log (event_id, kind, detail) VALUES ($1, 'duplicate_notify', $2)", [
      n.event_id,
      { payload_mismatch: mismatch },
    ]);
    log("info", "duplicate_notify", { event_id: n.event_id, user_id: userId, payload_mismatch: mismatch });
    return mismatch ? { kind: "conflict" } : { kind: "duplicate" };
  }

  // I4: the user's lane row lock orders concurrent notifies for this user; held until COMMIT.
  const lane = await client.query<{ seq: string }>(
    `INSERT INTO user_lanes (user_id, next_seq) VALUES ($1, 2)
     ON CONFLICT (user_id) DO UPDATE SET next_seq = user_lanes.next_seq + 1
     RETURNING next_seq - 1 AS seq`,
    [userId],
  );
  const seq = Number(lane.rows[0]!.seq);

  // I5: stand-ins only for a user with no device row at all; invalidated tokens never get deliveries.
  const devices = await client.query<{ token: string; invalidated_at: Date | null }>(
    "SELECT token, invalidated_at FROM devices WHERE user_id = $1",
    [userId],
  );
  let tokens = devices.rows.filter((d) => d.invalidated_at === null).map((d) => d.token);
  if (devices.rowCount === 0 && opts.autoProvision) {
    tokens = autoTokens(userId);
    await client.query(
      `INSERT INTO devices (token, user_id, platform)
       SELECT t, $2, 'auto' FROM unnest($1::text[]) AS t
       ON CONFLICT (token) DO NOTHING`,
      [tokens, userId],
    );
  }

  // I6/I8: the new rows head their lane only if the lane (user + priority) has nothing open.
  // Safe under the lane lock, which every finishing path also takes before promoting (I7).
  const open = await client.query<{ open: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM deliveries WHERE user_id = $1 AND priority = $2 AND status = ANY($3::text[])
     ) AS open`,
    [userId, priority, OPEN_STATUSES],
  );
  const ready = !open.rows[0]!.open;

  // I3: one row per (event, token); the UNIQUE constraint rejects a second.
  if (tokens.length > 0) {
    await client.query(
      `INSERT INTO deliveries (event_id, user_id, device_token, seq, priority, ready, status)
       SELECT $1, $2, t, $3, $4, $5, 'queued' FROM unnest($6::text[]) AS t`,
      [n.event_id, userId, seq, priority, ready, tokens],
    );
  }

  // I16: timeline rows in the same transaction.
  await client.query(
    `INSERT INTO event_log (event_id, kind, detail) VALUES
       ($1, 'received', $2),
       ($1, $3, $4)`,
    [
      n.event_id,
      { user_id: userId, priority: n.priority, seq },
      tokens.length > 0 ? "fanned_out" : "no_devices",
      { devices: tokens.length, seq, ready },
    ],
  );

  if (tokens.length === 0) log("warn", "no_devices", { event_id: n.event_id, user_id: userId, seq });
  return { kind: "accepted", seq, deliveries: tokens.length, ready };
}
