/** Periodic samples share a fixed clock. Events can advance the next tick by
 * at most 20% of the interval (capped at 100ms), never add an extra sample.
 * Consume due or imminent ticks at dispatch, never queue them or restart the
 * clock on completion. The serial command owner prevents overlapping work. */
export class CaptureCadence {
  private nextIntervalAt: number;
  private lastStartedAt: number;
  private retryAt = 0;
  private get eventLeadMs(): number { return Math.min(100, this.intervalMs / 5); }

  constructor(startedAt: number, private intervalMs: number, private minGapMs = 100) {
    this.lastStartedAt = startedAt;
    this.nextIntervalAt = startedAt + intervalMs;
  }

  canWake(now: number): boolean {
    return now >= Math.max(this.nextIntervalAt - this.eventLeadMs, this.lastStartedAt + this.minGapMs, this.retryAt);
  }

  delay(now: number, deadline: number): number {
    return Math.min(Math.max(0, deadline - now), Math.max(0,
      this.nextIntervalAt - now, this.lastStartedAt + this.minGapMs - now, this.retryAt - now));
  }

  started(now: number): void {
    this.lastStartedAt = now;
    this.retryAt = 0;
    if (now + this.eventLeadMs >= this.nextIntervalAt) {
      this.nextIntervalAt += (Math.floor((now + this.eventLeadMs - this.nextIntervalAt) / this.intervalMs) + 1) * this.intervalMs;
    }
  }

  /** Navigation recovery can skip an attempt without starting a command. */
  defer(now: number): void { this.retryAt = now + this.minGapMs; }
}
