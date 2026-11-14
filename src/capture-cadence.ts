/** Periodic samples share a fixed clock; event samples may use its spare time.
 * Consume overdue ticks at dispatch, never queue them or restart the clock on
 * completion. The serial command owner separately prevents overlapping work. */
export class CaptureCadence {
  private nextIntervalAt: number;
  private lastStartedAt: number;
  private retryAt = 0;

  constructor(startedAt: number, private intervalMs: number, private minGapMs = 100) {
    this.lastStartedAt = startedAt;
    this.nextIntervalAt = startedAt + intervalMs;
  }

  canWake(now: number): boolean {
    return now >= Math.max(this.lastStartedAt + this.minGapMs, this.retryAt);
  }

  delay(now: number, deadline: number): number {
    return Math.min(Math.max(0, deadline - now), Math.max(0,
      this.nextIntervalAt - now, this.lastStartedAt + this.minGapMs - now, this.retryAt - now));
  }

  started(now: number): void {
    this.lastStartedAt = now;
    this.retryAt = 0;
    if (now >= this.nextIntervalAt) {
      this.nextIntervalAt += (Math.floor((now - this.nextIntervalAt) / this.intervalMs) + 1) * this.intervalMs;
    }
  }

  /** Navigation recovery can skip an attempt without starting a command. */
  defer(now: number): void { this.retryAt = now + this.minGapMs; }
}
