/** Releases a slot. Safe to call more than once: only the first call frees the slot. */
export type Release = () => void;

/**
 * Counting gate for connections being opened (I18: at most 4 per worker). First come, first served;
 * high priority first is WI-06. A freed slot passes straight to the next waiter, so `active` never
 * exceeds `max`.
 */
export class Gate {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error(`gate size must be a positive integer, got ${max}`);
  }

  /** Slots currently held. */
  get inUse(): number {
    return this.active;
  }

  /** Callers waiting for a slot. */
  get waiting(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<Release> {
    if (this.active < this.max) {
      this.active++;
    } else {
      // The releaser hands its slot over without decrementing, so no one can slip in between.
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }
}
