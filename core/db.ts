import pg from "pg";
import type { Config } from "./config.js";
import { errFields, log } from "./log.js";

export function createPool(config: Config, applicationName: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    application_name: applicationName,
    connectionTimeoutMillis: 2000,
  });
  // An idle client losing its connection (e.g. Postgres restarted) must not crash the process.
  pool.on("error", (err) => log("warn", "pg idle client error", errFields(err)));
  return pool;
}

export async function ping(pool: pg.Pool): Promise<void> {
  await pool.query("SELECT 1");
}

/**
 * Runs `fn` in one transaction on a pooled client. Resolves only after COMMIT succeeds (I1); on any error
 * rolls back and rethrows. A client whose ROLLBACK fails is destroyed, not returned to the pool.
 */
export async function withTx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        releaseErr = rollbackErr as Error;
      }
      throw err;
    }
  } finally {
    client.release(releaseErr);
  }
}
