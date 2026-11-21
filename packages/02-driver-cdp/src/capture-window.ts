import { captureLimitMs, count, readyWindowMs, timestampMs, type CaptureBundle, type CaptureOptions, type CaptureProgress, type Clock, type TimestampMs } from "@peek/contracts";
import { waitForCdpQuietWindow } from "./barriers.ts";

export function captureWindow(clock: Clock, started: TimestampMs, options: CaptureOptions, signal: AbortSignal,
  progress?: (event: CaptureProgress) => void) {
  const cleanup = new AbortController();
  const quiet = waitForCdpQuietWindow(clock, options.quietMs, cleanup.signal);
  const { promise: settled, resolve } = Promise.withResolvers<CaptureBundle["endedBy"]>();
  const scenes = new Set<string>();
  let overlay = false, seenOverlay = false, match = false, seenMatch = false, committed = false;
  let tracking = Boolean(options.wait), ended = false;
  let readyAtMs: TimestampMs | undefined;
  let lastSceneEnd = timestampMs(0);
  let cancelTail: (() => void) | undefined;
  let cancelProgress: (() => void) | undefined;
  let lastPhase: CaptureProgress["phase"] | undefined;
  let limit = options.timeoutMs;
  const elapsed = () => timestampMs(clock.now() - started);
  const abort = () => finish("HARD_TIMEOUT");
  const remaining = (end: TimestampMs) => timestampMs(Math.max(0, end - elapsed()));
  let cancelDeadline = clock.after(remaining(limit), deadline);

  function publish(force = false) {
    if (!progress || ended) return;
    const phase = readyAtMs !== undefined ? "ready" : tracking ? "loading" : "capturing";
    if (!force && phase === lastPhase) return;
    lastPhase = phase;
    progress({ phase, elapsedMs: elapsed(), limitMs: limit, overlay, assets: count(scenes.size) });
    cancelProgress?.();
    cancelProgress = clock.after(timestampMs(4000), () => publish(true));
  }
  function finish(reason: CaptureBundle["endedBy"]) {
    if (ended) return;
    ended = true;
    cancelDeadline();
    cancelTail?.();
    cancelProgress?.();
    signal.removeEventListener("abort", abort);
    cleanup.abort();
    resolve(reason);
  }
  function deadline() {
    const max = captureLimitMs(options);
    if (readyAtMs !== undefined && readyAtMs + readyWindowMs <= limit) finish("READY_WINDOW");
    else if (limit < max && (overlay || scenes.size || readyAtMs !== undefined || Boolean(options.wait))) {
      limit = max;
      cancelDeadline = clock.after(remaining(limit), deadline);
      publish(true);
    } else finish("HARD_TIMEOUT");
  }
  function update(observedAt?: TimestampMs) {
    if (ended) return;
    const pending = overlay || scenes.size > 0;
    tracking ||= pending;
    quiet.hold(tracking);
    if (!options.wait && (overlay || !seenOverlay && pending) && readyAtMs !== undefined) {
      cancelTail?.();
      readyAtMs = undefined;
    }
    const ready = options.wait ? (options.wait.state === "visible" ? match : seenMatch && !match) : !pending;
    if (committed && tracking && readyAtMs === undefined && ready) {
      readyAtMs = timestampMs(Math.max(observedAt ?? elapsed(), options.wait ? 0 : lastSceneEnd));
      cancelTail = clock.after(remaining(timestampMs(readyAtMs + readyWindowMs)), () => finish("READY_WINDOW"));
    }
    publish();
  }
  quiet.hold(tracking);
  void quiet.settled.then(value => { if (value) finish("QUIET"); });
  if (signal.aborted) abort();
  else { signal.addEventListener("abort", abort, { once: true }); publish(); }
  return {
    settled,
    get readyAtMs() { return readyAtMs; },
    get tracking() { return tracking; },
    get limitMs() { return limit; },
    activity: quiet.activity,
    navigationCommitted() { committed = true; update(); quiet.navigationCommitted(); },
    resetDocument() {
      scenes.clear();
      overlay = seenOverlay = match = seenMatch = false;
      tracking = Boolean(options.wait);
      readyAtMs = undefined;
      lastSceneEnd = timestampMs(0);
      cancelTail?.();
      quiet.resetRequests();
      quiet.hold(tracking);
      publish();
    },
    domState(hasOverlay: boolean, hasMatch: boolean, observedAt?: TimestampMs) {
      overlay = hasOverlay;
      seenOverlay ||= overlay;
      match = hasMatch;
      seenMatch ||= match;
      update(observedAt);
    },
    sceneRequest(id: string, active: boolean) {
      if (active) scenes.add(id);
      else if (!scenes.delete(id)) return;
      else if (!scenes.size) lastSceneEnd = elapsed();
      update();
    },
    requestStarted: quiet.requestStarted,
    requestFinished: quiet.requestFinished,
    dispose: abort,
  };
}
