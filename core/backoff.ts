/**
 * Exponential back-off for "the database is unavailable" (spec "Crashes": workers back off and reconnect).
 * Each failure doubles the wait from `minMs` up to `maxMs`; a success resets it.
 */
export class Backoff {
  private failures = 0;

  constructor(
    private readonly minMs = 100,
    private readonly maxMs = 5000,
  ) {}

  /** Records a failure and returns how long to wait before the next try. */
  fail(): number {
    const ms = Math.min(this.maxMs, this.minMs * 2 ** this.failures);
    this.failures++;
    return ms;
  }

  reset(): void {
    this.failures = 0;
  }

  get failing(): boolean {
    return this.failures > 0;
  }
}
