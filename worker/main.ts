import { loadConfig } from "../core/config.js";
import { createPool, ping } from "../core/db.js";
import { errFields, log } from "../core/log.js";

// WI-01: the worker connects and idles. Claim loop, sends and sweeper arrive in WI-04 and WI-05.
async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, "worker");
  await ping(pool);
  log("info", "worker idle", { gatewayUrl: config.gatewayUrl });

  const keepAlive = setInterval(() => {}, 60_000);
  const shutdown = (signal: string) => {
    log("info", "worker shutting down", { signal });
    clearInterval(keepAlive);
    pool.end().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  log("error", "worker failed to start", errFields(err));
  process.exit(1);
});
