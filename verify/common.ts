/** Shared by the verifiers: database pool, drain wait, percentiles and the gateway's /_stats. */
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
export const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:9000";
export const DRAIN_TIMEOUT_S = Number(process.env.DRAIN_TIMEOUT_S ?? 900);

export const pool = () => new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

const OPEN = "('queued','retry_wait','in_flight')";

/** Waits until no delivery whose event_id matches `like` is open. Returns 0, or the open count at the deadline. */
export async function waitForDrain(db: pg.Pool, like: string): Promise<number> {
  const deadline = Date.now() + DRAIN_TIMEOUT_S * 1000;
  let last = 0;
  for (;;) {
    const { rows } = await db.query<{ open: number; open_high: number }>(
      `SELECT count(*)::int AS open, count(*) FILTER (WHERE priority = 1)::int AS open_high
       FROM deliveries WHERE event_id LIKE $1 AND status IN ${OPEN}`,
      [like],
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

export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export const fmt = (ms: number | null) => (ms === null ? "n/a" : `${Math.round(ms)} ms`);

/** One attempt as `mock_gateway/server.py` records it (`_record`); received_at is epoch seconds. */
export type Attempt = { event_id: string; token: string; status: number | string; received_at: number };

export const fetchStats = async () =>
  (await (await fetch(`${GATEWAY_URL}/_stats`)).json()) as { attempts: Attempt[]; expired_tokens: string[] };
