import { captureLimitMs, readyWindowMs, timestampMs, type CaptureBundle, type CaptureOptions, type Clock, type TimestampMs } from "@peek/contracts";
import { waitForCdpQuietWindow } from "./barriers.ts";

export function captureWindow(clock: Clock, started: TimestampMs, options: CaptureOptions, signal: AbortSignal) {
  const cleanup = new AbortController();
  const quiet = waitForCdpQuietWindow(clock, options.quietMs, cleanup.signal);
  const { promise: settled, resolve } = Promise.withResolvers<CaptureBundle["endedBy"]>();
  const scenes = new Set<string>();
  let overlay = false, seenOverlay = false, match = false, seenMatch = false, committed = false;
  let tracking = Boolean(options.wait), ended = false;
  let readyAtMs: TimestampMs | undefined;
  let cancelTail: (() => void) | undefined;
  let limit = options.timeoutMs;
  const elapsed = () => timestampMs(clock.now() - started);
  const abort = () => finish("HARD_TIMEOUT");
  const remaining = (end: TimestampMs) => timestampMs(Math.max(0, end - elapsed()));
  let cancelDeadline = clock.after(remaining(limit), deadline);

  function finish(reason: CaptureBundle["endedBy"]) {
    if (ended) return;
    ended = true;
    cancelDeadline();
    cancelTail?.();
    signal.removeEventListener("abort", abort);
    cleanup.abort();
    resolve(reason);
  }
  function deadline() {
    const max = captureLimitMs(options);
    if (limit < max && (overlay || scenes.size || readyAtMs !== undefined)) {
      limit = max;
      cancelDeadline = clock.after(remaining(limit), deadline);
    } else finish("HARD_TIMEOUT");
  }
  function update() {
    if (ended) return;
    const pending = overlay || scenes.size > 0;
    tracking ||= pending;
    quiet.hold(tracking);
    if (!options.wait && (overlay || !seenOverlay && pending) && readyAtMs !== undefined) {
      cancelTail?.();
      readyAtMs = undefined;
    }
    if (!committed || !tracking || readyAtMs !== undefined) return;
    const ready = options.wait ? (options.wait.state === "visible" ? match : seenMatch && !match) : !pending;
    if (ready) {
      readyAtMs = elapsed();
      cancelTail = clock.after(readyWindowMs, () => finish("READY_WINDOW"));
    }
  }
  quiet.hold(tracking);
  void quiet.settled.then(value => { if (value) finish("QUIET"); });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return {
    settled,
    get readyAtMs() { return readyAtMs; },
    get tracking() { return tracking; },
    get limitMs() { return limit; },
    get sceneCount() { return scenes.size; },
    get overlay() { return overlay; },
    activity: quiet.activity,
    navigationCommitted() { committed = true; update(); quiet.navigationCommitted(); },
    resetDocument() {
      scenes.clear();
      overlay = seenOverlay = match = seenMatch = false;
      tracking = Boolean(options.wait);
      readyAtMs = undefined;
      cancelTail?.();
      quiet.resetRequests();
      quiet.hold(tracking);
    },
    domState(hasOverlay: boolean, hasMatch: boolean) {
      overlay = hasOverlay;
      seenOverlay ||= overlay;
      match = hasMatch;
      seenMatch ||= match;
      update();
    },
    sceneRequest(id: string, active: boolean) {
      if (active) scenes.add(id);
      else if (!scenes.delete(id)) return;
      update();
    },
    requestStarted: quiet.requestStarted,
    requestFinished: quiet.requestFinished,
    dispose: abort,
  };
}
