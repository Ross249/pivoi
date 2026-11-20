import type { CDPSession } from "playwright-core";
import { timestampMs, type Clock, type Count, type TimestampMs } from "@peek/contracts";

export function waitForFrameAck(session: CDPSession, id: Count, signal: AbortSignal): Promise<unknown> {
  return session.send("Page.screencastFrameAck", { sessionId: id }, { signal, timeout: 250 });
}

export function waitForCdpQuietWindow(clock: Clock, quietMs: TimestampMs, signal: AbortSignal): {
  settled: Promise<boolean>;
  activity(): void;
  navigationCommitted(): void;
  requestStarted(id: string): void;
  requestFinished(id: string): void;
} {
  const inflight = new Set<string>();
  let committed = false;
  let finished = false;
  let cancel: (() => void) | undefined;
  const { promise: settled, resolve } = Promise.withResolvers<boolean>();
  const abort = () => finish(false);
  function finish(quiet: boolean): void {
    finished = true;
    cancel?.();
    signal.removeEventListener("abort", abort);
    resolve(quiet);
  }
  function activity(): void {
    cancel?.();
    if (!finished && !signal.aborted && committed && !inflight.size) {
      cancel = clock.after(timestampMs(quietMs), () => finish(true));
    }
  }
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return {
    settled,
    activity,
    navigationCommitted() { committed = true; activity(); },
    requestStarted(id) { inflight.add(id); activity(); },
    requestFinished(id) { if (inflight.delete(id)) activity(); },
  };
}
