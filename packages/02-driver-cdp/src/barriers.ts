import type { CDPSession } from "playwright-core";
import { timestampMs, type Clock, type Count, type TimestampMs } from "@peek/contracts";

export function waitForFrameAck(session: CDPSession, id: Count, signal: AbortSignal): Promise<unknown> {
  return session.send("Page.screencastFrameAck", { sessionId: id }, { signal, timeout: 250 });
}

export function waitForCdpQuietWindow(clock: Clock, quietMs: TimestampMs, signal: AbortSignal): {
  settled: Promise<boolean>;
  activity(): void;
  navigationCommitted(): void;
  requestStarted(id: string, critical?: boolean): void;
  requestFinished(id: string): void;
} {
  const criticalInflight = new Set<string>();
  const backgroundInflight = new Set<string>();
  let committed = false;
  let finished = false;
  let lastActivityAt = clock.now();
  let cancel: (() => void) | undefined;
  const { promise: settled, resolve } = Promise.withResolvers<boolean>();
  const abort = () => finish(false);
  function finish(quiet: boolean): void {
    finished = true;
    cancel?.();
    cancel = undefined;
    signal.removeEventListener("abort", abort);
    resolve(quiet);
  }
  function schedule(): void {
    cancel?.();
    cancel = undefined;
    if (finished || signal.aborted || !committed || criticalInflight.size > 0) return;
    const windowMs = backgroundInflight.size > 0 ? quietMs * 2 : quietMs;
    const remaining = Math.max(0, windowMs - (clock.now() - lastActivityAt));
    cancel = clock.after(timestampMs(remaining), () => finish(true));
  }
  function activity(): void {
    lastActivityAt = clock.now();
    schedule();
  }
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return {
    settled,
    activity,
    navigationCommitted() { committed = true; activity(); },
    requestStarted(id, critical = true) {
      if (critical) {
        criticalInflight.add(id);
        activity();
      } else {
        backgroundInflight.add(id);
        schedule();
      }
    },
    requestFinished(id) {
      const wasCritical = criticalInflight.delete(id);
      const wasBackground = backgroundInflight.delete(id);
      if (wasCritical) activity();
      else if (wasBackground) schedule();
    },
  };
}
