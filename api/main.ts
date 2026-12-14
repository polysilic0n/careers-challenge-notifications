import { loadConfig } from "../core/config.js";
import { createPool, ping } from "../core/db.js";
import { errFields, log } from "../core/log.js";
import { deleteDevice, registerDevice } from "../core/devices.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import { createApp } from "./app.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, "api");

  await migrate(pool);

  const app = createApp({
    checkDb: () => ping(pool),
    ingest: (n) => ingest(pool, n, { autoProvision: config.autoProvisionDevices }),
    registerDevice: (d) => registerDevice(pool, d),
    deleteDevice: (token) => deleteDevice(pool, token),
  });
  const server = app.listen(config.port, () => log("info", "api listening", { port: config.port }));

  const shutdown = (signal: string) => {
    log("info", "api shutting down", { signal });
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  log("error", "api failed to start", errFields(err));
  process.exit(1);
});
