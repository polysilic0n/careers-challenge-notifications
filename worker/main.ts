import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Backoff } from "../core/backoff.js";
import { loadConfig } from "../core/config.js";
import { createPool, ping } from "../core/db.js";
import { claim, CLAIM_BATCH, LEASE_MS, markOnWire, recordOutcome } from "../core/deliveries.js";
import { Gate, maxGateQueue } from "../core/gate.js";
import { CONNECT_TIMEOUT_MS } from "../core/gateway.js";
import { errFields, log } from "../core/log.js";
import { recoverExpiredLeases, repairLanes } from "../core/sweeper.js";
import { startListener } from "./listen.js";
import { ClaimLoop } from "./loop.js";
import { createSender, type Claimed } from "./send.js";
import { Sweeper } from "./sweep.js";

const CONNECT_GATE = 4; // I18
// Kept out of the lease when sizing the gate queue: the pre-connect write in each of the 3 rounds, and the time
// from the claim's now() to the gate (see maxGateQueue).
const GATE_QUEUE_MARGIN_MS = 1000;
const TICK_MS = 100; // retries whose back-off has run out
const FULL_POLL_MS = 50;

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, "worker");
  // The compose file has no restart policy, so a worker that starts while Postgres is down must wait, not exit.
  const startBackoff = new Backoff();
  for (;;) {
    try {
      await ping(pool);
      break;
    } catch (err) {
      const ms = startBackoff.fail();
      log("warn", "database unavailable at start", { retry_in_ms: ms, ...errFields(err) });
      await sleep(ms);
    }
  }
  const workerId = `${hostname()}:${process.pid}`;

  // The loop is created below; the gate only kicks it once sends are running.
  let kickLoop = (): void => {};
  const gate = new Gate(CONNECT_GATE, () => kickLoop());
  const gateQueueMax = maxGateQueue(CONNECT_GATE, LEASE_MS, CONNECT_TIMEOUT_MS, GATE_QUEUE_MARGIN_MS);

  const send = createSender({
    gate,
    push: { gatewayUrl: config.gatewayUrl, callbackUrl: config.callbackUrl },
    markOnWire: (d) => markOnWire(pool, d.id, d.attempts),
    record: (d, action, info) => recordOutcome(pool, d, action, info),
    workerId,
  });

  const loop = new ClaimLoop<Claimed>({
    claim: async (limit, highOnly) => {
      // Read before the query: lease_until comes from the statement's now(), so claim latency must count
      // toward the gate-wait threshold too.
      const at = performance.now();
      const rows = await claim(pool, limit, workerId, highOnly);
      return rows.map((r) => ({ ...r, claimedMono: at }));
    },
    process: send,
    maxInFlight: config.maxInFlight,
    batch: CLAIM_BATCH,
    pollMs: FULL_POLL_MS,
    // Backpressure (spec "Worker loop" step 2): claim only the normal rows the gate can start within the lease.
    room: () => gateQueueMax - gate.waiting,
  });
  kickLoop = () => loop.kick();

  const sweeper = new Sweeper({
    sweep: async () => {
      const recovered = await recoverExpiredLeases(pool, workerId);
      // Logged after the statement committed (spec "Logs": one line per state change).
      for (const r of recovered) {
        log("warn", "lease_recovered", {
          event_id: r.event_id,
          delivery_id: Number(r.id),
          user_id: r.user_id,
          device_token: r.device_token,
          attempt: r.attempts,
          worker_id: workerId,
          ambiguous_resend: r.ambiguous,
        });
      }
      const repaired = await repairLanes(pool, workerId);
      for (const l of repaired) log("warn", "lane_repaired", { ...l, worker_id: workerId });
      return recovered.length + repaired.length;
    },
    onChange: () => loop.kick(),
  });

  const listener = startListener(config.databaseUrl, () => loop.kick());
  const tick = setInterval(() => loop.kick(), TICK_MS);
  sweeper.start();
  log("info", "worker started", {
    worker_id: workerId,
    gatewayUrl: config.gatewayUrl,
    callbackUrl: config.callbackUrl,
    max_in_flight: config.maxInFlight,
    gate_queue_max: gateQueueMax,
  });
  loop.kick();

  // Sends still in flight are abandoned: their rows stay in_flight until the lease runs out and another
  // worker's sweeper (or this one's, after a restart) requeues them.
  const shutdown = (signal: string) => {
    log("info", "worker shutting down", { signal, in_flight: loop.active });
    loop.stop();
    clearInterval(tick);
    Promise.all([sweeper.stop(), listener.stop()])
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
