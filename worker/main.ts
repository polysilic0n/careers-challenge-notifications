import { hostname } from "node:os";
import { loadConfig } from "../core/config.js";
import { createPool, ping } from "../core/db.js";
import { claim, CLAIM_BATCH, extendLease, recordOutcome } from "../core/deliveries.js";
import { Gate } from "../core/gate.js";
import { errFields, log } from "../core/log.js";
import { startListener } from "./listen.js";
import { ClaimLoop } from "./loop.js";
import { createSender, type Claimed } from "./send.js";

const MAX_IN_FLIGHT = 1500; // spec "Worker loop"; configurable in WI-06
const CONNECT_GATE = 4; // I18
const TICK_MS = 100; // retries whose back-off has run out
const FULL_POLL_MS = 50;

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, "worker");
  await ping(pool);
  const workerId = `${hostname()}:${process.pid}`;

  const send = createSender({
    gate: new Gate(CONNECT_GATE),
    push: { gatewayUrl: config.gatewayUrl, callbackUrl: config.callbackUrl },
    extendLease: (d) => extendLease(pool, d.id, d.attempts),
    record: (d, action, info) => recordOutcome(pool, d, action, info),
    workerId,
  });

  const loop = new ClaimLoop<Claimed>({
    claim: async (limit) => {
      // Read before the query: lease_until comes from the statement's now(), so claim latency must count
      // toward the gate-wait threshold too.
      const at = performance.now();
      const rows = await claim(pool, limit, workerId);
      return rows.map((r) => ({ ...r, claimedMono: at }));
    },
    process: send,
    maxInFlight: MAX_IN_FLIGHT,
    batch: CLAIM_BATCH,
    pollMs: FULL_POLL_MS,
  });

  const listener = startListener(config.databaseUrl, () => loop.kick());
  const tick = setInterval(() => loop.kick(), TICK_MS);
  log("info", "worker started", {
    worker_id: workerId,
    gatewayUrl: config.gatewayUrl,
    callbackUrl: config.callbackUrl,
    max_in_flight: MAX_IN_FLIGHT,
  });
  loop.kick();

  // Sends still in flight are abandoned: their rows stay in_flight until the lease runs out (WI-05).
  const shutdown = (signal: string) => {
    log("info", "worker shutting down", { signal, in_flight: loop.active });
    loop.stop();
    clearInterval(tick);
    listener
      .stop()
      .then(() => pool.end())
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  log("error", "worker failed to start", errFields(err));
  process.exit(1);
});
