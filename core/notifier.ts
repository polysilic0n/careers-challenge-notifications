import { errFields, log } from "./log.js";

export const NOTIFY_CHANNEL = "deliveries_ready";
export const NOTIFY_INTERVAL_MS = 10;

export interface Notifier {
  /** Call after a commit that made rows claimable. Never throws, never blocks. */
  poke(): void;
  stop(): void;
}

/**
 * Batches wake-ups: the first poke starts a timer, and when it fires one `NOTIFY` goes out for every poke
 * since. So at most one NOTIFY per `intervalMs`, always outside the ingest transaction (spec "Ingest flow"
 * step 8: a commit carrying NOTIFY takes a global lock in Postgres 17).
 */
export function createNotifier(send: () => Promise<unknown>, intervalMs = NOTIFY_INTERVAL_MS): Notifier {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  return {
    poke() {
      if (timer !== null || stopped) return;
      timer = setTimeout(() => {
        timer = null;
        // A lost NOTIFY costs at most the worker's 100 ms tick.
        send().catch((err) => log("warn", "notify failed", errFields(err)));
      }, intervalMs);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
