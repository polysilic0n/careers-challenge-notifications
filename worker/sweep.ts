import { Backoff } from "../core/backoff.js";
import { errFields, log } from "../core/log.js";

export const SWEEP_INTERVAL_MS = 1000;

export interface SweeperOptions {
  /** One sweep. Resolves with how many rows it changed; may reject (database down). */
  sweep: () => Promise<number>;
  /** Called after a sweep that changed something, so the freed rows are claimed without waiting for a tick. */
  onChange: () => void;
  intervalMs?: number;
  backoff?: Backoff;
}

/**
 * Runs the sweep once per interval, chained with setTimeout so two sweeps never overlap. A failed sweep
 * backs off (100 ms doubling to 5 s) instead of waiting the interval, and the interval resumes on success.
 */
export class Sweeper {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private running: Promise<void> | null = null;
  private readonly backoff: Backoff;
  private readonly intervalMs: number;

  constructor(private readonly opts: SweeperOptions) {
    this.backoff = opts.backoff ?? new Backoff();
    this.intervalMs = opts.intervalMs ?? SWEEP_INTERVAL_MS;
  }

  start(): void {
    this.schedule(this.intervalMs);
  }

  /** Stops scheduling and waits for a sweep in progress. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.runOnce().finally(() => (this.running = null));
    }, ms);
  }

  private async runOnce(): Promise<void> {
    let next = this.intervalMs;
    try {
      const changed = await this.opts.sweep();
      if (this.backoff.failing) log("info", "sweep recovered");
      this.backoff.reset();
      if (changed > 0) this.opts.onChange();
    } catch (err) {
      next = this.backoff.fail();
      log("warn", "sweep failed", { retry_in_ms: next, ...errFields(err) });
    }
    this.schedule(next);
  }
}
