import { Backoff } from "../core/backoff.js";
import { errFields, log } from "../core/log.js";

export interface LoopOptions<T> {
  /**
   * Claims up to `limit` rows, high priority first; with `highOnly`, high-priority rows only. May reject
   * (database down); the next tick tries again.
   */
  claim: (limit: number, highOnly: boolean) => Promise<T[]>;
  /** Sends one row and records its outcome. Should not reject; a rejection is logged. */
  process: (row: T) => Promise<void>;
  /** Most sends in flight at once (spec: 1,500). */
  maxInFlight: number;
  /** Most rows per claim (spec: 50). */
  batch: number;
  /** Delay before claiming again after a full claim (spec: 50 ms). */
  pollMs: number;
  /** Back-off after a failed claim (database down); kicks are ignored until it runs out. */
  backoff?: Backoff;
  /**
   * Most new normal-priority rows the connection gate can take now and still start each within its lease (spec
   * "Worker loop" step 2). It binds normal rows only: high-priority rows are always claimed (I8, WI-06b) and go
   * to the front of the gate queue, so falls claimed later can still delay an admitted normal row past its lease
   * (a resend, not a duplicate). Normal rows that don't fit stay queued, unowned; the gate kicks the loop when
   * its queue shrinks. Unbounded if absent.
   */
  room?: () => number;
}

/**
 * The worker's claim loop (spec "Worker loop"). `kick()` is the single way in: LISTEN notifications, the
 * 100 ms tick and every finished send call it. Kicks during a claim fold into one more claim. A full claim
 * schedules the next one `pollMs` later, so a skipped notification costs at most that. A failed claim
 * (database down) backs off: kicks are ignored until the back-off timer claims again.
 */
export class ClaimLoop<T> {
  private inFlight = 0;
  private claiming = false;
  private again = false;
  private stopped = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private backoffTimer: NodeJS.Timeout | null = null;
  private readonly backoff: Backoff;

  constructor(private readonly opts: LoopOptions<T>) {
    this.backoff = opts.backoff ?? new Backoff();
  }

  get active(): number {
    return this.inFlight;
  }

  kick(): void {
    if (this.stopped || this.backoffTimer !== null) return;
    if (this.claiming) {
      this.again = true;
      return;
    }
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    if (this.backoffTimer !== null) clearTimeout(this.backoffTimer);
    this.pollTimer = null;
    this.backoffTimer = null;
  }

  private async run(): Promise<void> {
    this.claiming = true;
    try {
      do {
        this.again = false;
        const free = this.opts.maxInFlight - this.inFlight;
        if (free <= 0 || this.stopped) return; // a finishing send kicks again
        const want = Math.min(this.opts.batch, free);
        const room = this.room();
        let full: boolean;
        try {
          if (room >= want) {
            // Backpressure doesn't bind: one claim, high priority first (spec "Claim").
            full = (await this.claimAndStart(want, false)) === want;
          } else {
            // Backpressure binds normal rows only: falls are claimed first and never wait for gate room (I8).
            const high = await this.claimAndStart(want, true);
            // Read again: the falls just started joined the gate queue (at its front) and took in-flight slots.
            const limit = Math.min(this.opts.batch, this.opts.maxInFlight - this.inFlight, this.room());
            const rest = limit > 0 ? await this.claimAndStart(limit, false) : 0;
            full = high === want || (limit > 0 && rest === limit);
          }
        } catch (err) {
          const retryMs = this.backoff.fail();
          log("warn", "claim failed", { retry_in_ms: retryMs, ...errFields(err) });
          this.backoffTimer = setTimeout(() => {
            this.backoffTimer = null;
            this.kick();
          }, retryMs);
          return;
        }
        if (this.backoff.failing) log("info", "claim recovered");
        this.backoff.reset();
        if (full) this.schedulePoll();
      } while (this.again);
    } finally {
      this.claiming = false;
    }
  }

  private room(): number {
    return this.opts.room ? this.opts.room() : Infinity;
  }

  /** Claims and starts the rows; returns how many. Starting is synchronous, so the gate queue is current after. */
  private async claimAndStart(limit: number, highOnly: boolean): Promise<number> {
    const rows = await this.opts.claim(limit, highOnly);
    for (const row of rows) this.start(row);
    return rows.length;
  }

  private start(row: T): void {
    this.inFlight++;
    this.opts
      .process(row)
      .catch((err) => log("error", "send task failed", errFields(err)))
      .finally(() => {
        this.inFlight--;
        this.kick(); // step 5: the next event in that lane leaves without waiting for a tick
      });
  }

  private schedulePoll(): void {
    if (this.pollTimer !== null || this.stopped) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.kick();
    }, this.opts.pollMs);
  }
}
