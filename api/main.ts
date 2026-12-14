import { confirmDelivery } from "../core/callbacks.js";
import { loadConfig } from "../core/config.js";
import { createPool, ping } from "../core/db.js";
import { errFields, log } from "../core/log.js";
import { deleteDevice, registerDevice } from "../core/devices.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";
import { createNotifier, NOTIFY_CHANNEL } from "../core/notifier.js";
import { createApp } from "./app.js";
import { observeRouter } from "./observe.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, "api");

  await migrate(pool);

  // Wakes workers after commits that made rows claimable; never inside a transaction.
  const notifier = createNotifier(() => pool.query(`NOTIFY ${NOTIFY_CHANNEL}`));

  const app = createApp({
    checkDb: () => ping(pool),
    ingest: async (n) => {
      const result = await ingest(pool, n, { autoProvision: config.autoProvisionDevices });
      if (result.kind === "accepted" && result.ready && result.deliveries > 0) notifier.poke();
      return result;
    },
    registerDevice: (d) => registerDevice(pool, d),
    deleteDevice: async (token) => {
      const result = await deleteDevice(pool, token);
      // A cancel can promote the next event in a lane.
      if (result.kind === "invalidated" && result.cancelled > 0) notifier.poke();
      return result;
    },
    confirmCallback: async (cb) => {
      const result = await confirmDelivery(pool, cb);
      // A confirm of an in_flight or retry_wait row can promote the next event in its lane.
      if (result.kind === "confirmed" && result.promoted) notifier.poke();
      return result;
    },
  });
  app.use(observeRouter(pool)); // WI-08: GET /events/:id and GET /metrics
  const server = app.listen(config.port, () => log("info", "api listening", { port: config.port }));

  const shutdown = (signal: string) => {
    log("info", "api shutting down", { signal });
    notifier.stop();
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
