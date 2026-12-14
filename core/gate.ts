/** Releases a slot. Safe to call more than once: only the first call frees the slot. */
export type Release = () => void;

/** Which queue a waiter joins. High priority is served first (I8). */
export type GatePriority = "high" | "normal";

/**
 * Counting gate for connections being opened (I18: at most 4 per worker). High-priority waiters go first
 * (I8, WI-06); within a priority, first come, first served. A freed slot passes straight to the next waiter,
 * so `active` never exceeds `max`.
 */
export class Gate {
  private active = 0;
  private readonly high: (() => void)[] = [];
  private readonly normal: (() => void)[] = [];

  /**
   * @param onRelease called after every release, once the slot has passed on or freed. The worker kicks its
   *   claim loop here, because a shorter queue may let it claim again (backpressure, spec "Worker loop").
   */
  constructor(
    readonly max: number,
    private readonly onRelease?: () => void,
  ) {
    if (!Number.isInteger(max) || max < 1) throw new Error(`gate size must be a positive integer, got ${max}`);
  }

  /** Slots currently held. */
  get inUse(): number {
    return this.active;
  }

  /** Callers waiting for a slot, both priorities. */
  get waiting(): number {
    return this.high.length + this.normal.length;
  }

  async acquire(priority: GatePriority = "normal"): Promise<Release> {
    if (this.active < this.max) {
      this.active++;
    } else {
      // The releaser hands its slot over without decrementing, so no one can slip in between.
      await new Promise<void>((resolve) => (priority === "high" ? this.high : this.normal).push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.high.shift() ?? this.normal.shift();
      if (next) next();
      else this.active--;
      this.onRelease?.();
    };
  }
}

/**
 * Longest gate queue whose last waiter still gets a slot before its lease runs out, even if every connection
 * ahead of it takes the whole connect timeout (spec "Worker loop" step 2). Waiter i (from 0) gets a slot
 * within floor(i / max) + 1 rounds, each at most `connectTimeoutMs` plus the pre-connect write, so the queue
 * may hold max × floor((lease − margin) / connect timeout) waiters: 4 × floor(7 s / 2 s) = 12.
 * The margin covers the pre-connect write in each round and the gap between the claim and the gate.
 * It bounds normal rows at their claim only (WI-06b): falls are claimed past it and join the front of the queue,
 * so falls arriving later can still push an admitted normal waiter past its lease. That costs a resend, never a
 * duplicate: the waiter's `markOnWire` then matches nothing.
 */
export function maxGateQueue(slots: number, leaseMs: number, connectTimeoutMs: number, marginMs: number): number {
  return slots * Math.max(0, Math.floor((leaseMs - marginMs) / connectTimeoutMs));
}
