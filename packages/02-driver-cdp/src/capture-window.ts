import {
  captureFcpLimitMs, captureLimitMs, count, readyWindowMs, timestampMs,
  type CaptureBundle, type CaptureOptions, type CaptureProgress, type Clock, type TimestampMs,
} from "@peek/contracts";
import { networkQuiet, type RequestKind } from "./barriers.ts";

const loadFallbackMs = 3000;

export function captureWindow(clock: Clock, started: TimestampMs, options: CaptureOptions, signal: AbortSignal,
  progress?: (event: CaptureProgress) => void, confirmCpuQuiet?: (ms: TimestampMs, signal: AbortSignal) => Promise<boolean>) {
  const loadLimit = captureLimitMs(options), fcpLimit = captureFcpLimitMs(options);
  const network = networkQuiet();
  const { promise: settled, resolve } = Promise.withResolvers<CaptureBundle["endedBy"]>();
  let committed = false, overlay = false, seenMatch = false, tracking = Boolean(options.wait);
  let paintedAt: TimestampMs | undefined, dclAt: TimestampMs | undefined, loadAt: TimestampMs | undefined;
  let loaderClearAt: TimestampMs | undefined, readyAtMs: TimestampMs | undefined, cutoff: TimestampMs | undefined;
  let lastTaskEnd = 0, lastVisual = 0, retryAt = 0;
  let confirmation: AbortController | undefined;
  let cancelTick: (() => void) | undefined, tickAt: number | undefined;
  let cancelProgress: (() => void) | undefined, lastPhase: CaptureProgress["phase"] | undefined;
  const elapsed = () => timestampMs(clock.now() - started);
  const hardLimit = () => paintedAt === undefined ? fcpLimit : loadLimit;
  const abort = () => finish("HARD_TIMEOUT", timestampMs(Math.min(elapsed(), hardLimit())));

  function publish(force = false) {
    if (!progress || cutoff !== undefined) return;
    const phase = readyAtMs !== undefined ? "ready" : tracking ? "loading" : "capturing";
    if (!force && phase === lastPhase) return;
    lastPhase = phase;
    progress({ phase, elapsedMs: elapsed(), limitMs: loadLimit, overlay, assets: count(network.scenes) });
    cancelProgress?.();
    cancelProgress = clock.after(timestampMs(4000), () => publish(true));
  }

  function finish(reason: CaptureBundle["endedBy"], at: TimestampMs) {
    if (cutoff !== undefined) return;
    cutoff = at;
    cancelTick?.();
    cancelProgress?.();
    confirmation?.abort();
    signal.removeEventListener("abort", abort);
    resolve(reason);
  }

  function wakeAt(at: number) {
    if (tickAt === at) return;
    cancelTick?.();
    tickAt = at;
    cancelTick = clock.after(timestampMs(Math.max(0, at - elapsed())), () => {
      tickAt = undefined;
      update();
    });
  }

  // @invariant: READY-3 Evaluate all five live gates together; previous quiet windows can expire before load.
  function eligibleAt() {
    if (!committed || paintedAt === undefined || loaderClearAt === undefined || network.quietSince === undefined) return Infinity;
    const quietAt = Math.max(network.quietSince, lastTaskEnd) + options.quietMs;
    if (loadAt !== undefined) return Math.max(retryAt, quietAt, paintedAt, loadAt, loaderClearAt);
    if (dclAt === undefined || network.fallbackSince === undefined) return Infinity;
    const fallbackAt = Math.max(dclAt, paintedAt, loaderClearAt, network.fallbackSince, lastTaskEnd) + loadFallbackMs;
    return Math.max(retryAt, quietAt, fallbackAt);
  }

  function update(cpuConfirmed = false) {
    if (cutoff !== undefined) return;
    const now = elapsed(), deadline = hardLimit();
    if (readyAtMs !== undefined) {
      const quietAt = Math.max(lastVisual, readyAtMs) + options.quietMs;
      const tailAt = readyAtMs + readyWindowMs;
      const end = Math.min(quietAt, tailAt, deadline);
      if (now < end) wakeAt(end);
      else finish(end === quietAt ? "QUIET" : end === tailAt ? "READY_WINDOW" : "HARD_TIMEOUT", timestampMs(end));
      return;
    }
    if (now >= deadline) { finish("HARD_TIMEOUT", deadline); return; }
    const eligible = eligibleAt();
    if (now < eligible || confirmation) { wakeAt(confirmation ? deadline : Math.min(eligible, deadline)); return; }
    if (confirmCpuQuiet && !cpuConfirmed) {
      const current = confirmation = new AbortController();
      const minimum = loadAt === undefined ? Math.max(options.quietMs, loadFallbackMs) : options.quietMs;
      const complete = (quiet: boolean) => {
        if (confirmation !== current || cutoff !== undefined) return;
        confirmation = undefined;
        if (!quiet) retryAt = elapsed() + 150;
        update(quiet);
      };
      void confirmCpuQuiet(timestampMs(minimum), current.signal).then(complete, () => complete(false));
      wakeAt(deadline);
      return;
    }
    readyAtMs = now;
    if (!tracking && now - lastVisual >= options.quietMs) { finish("QUIET", now); return; }
    tracking = true;
    publish();
    update();
  }

  if (signal.aborted) abort();
  else { signal.addEventListener("abort", abort, { once: true }); update(); publish(); }
  return {
    settled,
    get readyAtMs() { return readyAtMs; },
    get tracking() { return tracking; },
    get limitMs() { return cutoff ?? hardLimit(); },
    get hasPaint() { return paintedAt !== undefined; },
    get needsVisualPaint() { return cutoff === undefined && loadAt !== undefined && paintedAt === undefined; },
    navigationCommitted(loader: string) {
      if (cutoff !== undefined) return;
      committed = true;
      confirmation?.abort();
      confirmation = undefined;
      network.reset(loader, elapsed());
      overlay = seenMatch = false;
      tracking = Boolean(options.wait) || network.scenes > 0;
      paintedAt = dclAt = loadAt = loaderClearAt = readyAtMs = undefined;
      lastTaskEnd = lastVisual = elapsed();
      retryAt = 0;
      update();
      publish();
    },
    firstPaint() {
      if (cutoff === undefined && paintedAt === undefined && elapsed() < fcpLimit) paintedAt = elapsed();
      update();
    },
    domContentLoaded() { dclAt ??= elapsed(); update(); },
    load() { loadAt ??= elapsed(); update(); },
    longTask(end: TimestampMs) {
      if (readyAtMs !== undefined || cutoff !== undefined) return;
      lastTaskEnd = Math.max(lastTaskEnd, Math.min(end, elapsed()));
      update();
    },
    visualChange() {
      if (cutoff !== undefined) return;
      lastVisual = elapsed();
      if (readyAtMs !== undefined) update();
    },
    domState(hasOverlay: boolean, match: boolean) {
      if (readyAtMs !== undefined || cutoff !== undefined) return;
      overlay = hasOverlay;
      seenMatch ||= match;
      tracking ||= overlay;
      const clear = options.wait ? (options.wait.state === "visible" ? match : seenMatch && !match) : !overlay;
      loaderClearAt = clear ? loaderClearAt ?? elapsed() : undefined;
      update();
      publish();
    },
    request(id: string, kind: RequestKind, loader = "") {
      if (readyAtMs !== undefined || cutoff !== undefined) return;
      network.request(id, kind, loader, elapsed());
      tracking ||= network.scenes > 0;
      update();
      publish();
    },
    dispose: abort,
  };
}
