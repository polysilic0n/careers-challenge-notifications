import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { log } from "./log.js";

// Arbitrary constant; serialises migrations across API replicas.
const MIGRATION_LOCK_KEY = 7_401_001;

export function defaultMigrationsDir(): string {
  // dist/core/migrate.js → <root>/migrations
  return process.env.MIGRATIONS_DIR ?? path.resolve(import.meta.dirname, "..", "..", "migrations");
}

/** Applies every migrations/NNN_*.sql not yet recorded, in name order, each in its own transaction. */
export async function migrate(pool: pg.Pool, dir = defaultMigrationsDir()): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      const done = new Set(
        (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
      );
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = await readFile(path.join(dir, file), "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
        applied.push(file);
        log("info", "migration applied", { migration: file });
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
  return applied;
}
