import pg from "pg";
import { errFields, log } from "../core/log.js";
import { NOTIFY_CHANNEL } from "../core/notifier.js";

export const LISTEN_RECONNECT_MS = 1000;

/**
 * A dedicated LISTEN connection, outside the pool (spec "Worker loop" step 1). Reconnects 1 s after any
 * error or disconnect, and calls `onWake` once connected, since notifications sent while it was down are lost.
 */
export function startListener(databaseUrl: string, onWake: () => void): { stop: () => Promise<void> } {
  let current: pg.Client | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const retry = (c: pg.Client, why: string, err?: unknown) => {
    if (stopped || current !== c) return; // error and end both fire; act once
    current = null;
    log("warn", "listen connection lost", { reason: why, ...(err ? errFields(err) : {}) });
    c.end().catch(() => {});
    timer = setTimeout(connect, LISTEN_RECONNECT_MS);
  };

  const connect = async () => {
    timer = null;
    if (stopped) return;
    const c = new pg.Client({ connectionString: databaseUrl, application_name: "worker-listen" });
    current = c;
    c.on("notification", () => onWake());
    c.on("error", (err) => retry(c, "error", err));
    c.on("end", () => retry(c, "end"));
    try {
      await c.connect();
      await c.query(`LISTEN ${NOTIFY_CHANNEL}`);
      log("info", "listening", { channel: NOTIFY_CHANNEL });
      onWake();
    } catch (err) {
      retry(c, "connect failed", err);
    }
  };

  void connect();
  return {
    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      await current?.end().catch(() => {});
    },
  };
}
