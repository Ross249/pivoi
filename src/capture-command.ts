/** A soft timeout does not cancel a CDP command. Keep its real completion so a
 * busy renderer never accumulates abandoned screenshot/evaluation requests. */
export class CaptureCommandTimeout extends Error {
  constructor() { super("Capture command exceeded its sampling budget."); }
}

export class CaptureCommands {
  private pending?: Promise<void>;
  private lateFailure?: { error: unknown };

  get busy(): boolean { return this.pending !== undefined; }
  checkFailure(): void { if (this.lateFailure) throw this.lateFailure.error; }

  async idleUntil(deadline: number): Promise<boolean> {
    this.checkFailure();
    if (!this.pending) return Date.now() < deadline;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.pending, new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    })]).finally(() => clearTimeout(timer));
    this.checkFailure();
    return !this.pending && Date.now() < deadline;
  }

  async run<T>(command: () => Promise<T>, timeoutMs: number, recoverableLateFailure?: (error: unknown) => boolean): Promise<T> {
    this.checkFailure();
    if (this.pending) throw new Error("A capture command is still pending.");
    if (timeoutMs <= 0) throw new CaptureCommandTimeout();
    const operation = command();
    let timedOut = false;
    const pending = operation.then(() => {}, error => {
      if (timedOut && !recoverableLateFailure?.(error)) this.lateFailure = { error };
    });
    this.pending = pending;
    void pending.then(() => { if (this.pending === pending) this.pending = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { timedOut = true; reject(new CaptureCommandTimeout()); }, timeoutMs);
    })]).finally(() => clearTimeout(timer));
  }
}
