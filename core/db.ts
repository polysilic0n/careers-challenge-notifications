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
