import type { CDPSession } from "playwright-core";
import { timestampMs, type Clock, type Count, type TimestampMs } from "@peek/contracts";

const alwaysCriticalResourceTypes = new Set(["Document", "Stylesheet", "Font"]);
const sameOriginCriticalResourceTypes = new Set(["Script", "Image", "Media"]);
const backgroundResourceTypes = new Set(["XHR", "Fetch"]);
const sceneAsset = /\.(?:glb|gltf|bin|wasm|ktx2|hdr|exr|drc|basis|f32|gz)$/iu;

/** Classify whether a CDP network request blocks quiet settlement, gets a background grace window, or is ignored. */
export function classifyRequestCriticality(
  type: string | undefined,
  requestUrl: string,
  pageOrigin: string,
): "critical" | "background" | "ignore" {
  if (!type || alwaysCriticalResourceTypes.has(type)) return "critical";
  if (sameOriginCriticalResourceTypes.has(type)) {
    if (!pageOrigin || !URL.canParse(requestUrl)) return "critical";
    return new URL(requestUrl).origin === pageOrigin ? "critical" : "background";
  }
  if (backgroundResourceTypes.has(type)) {
    const url = URL.parse(requestUrl);
    return url?.origin === pageOrigin && sceneAsset.test(url.pathname) ? "critical" : "background";
  }
  return "ignore";
}

export function waitForFrameAck(session: CDPSession, id: Count, signal: AbortSignal): Promise<unknown> {
  return session.send("Page.screencastFrameAck", { sessionId: id }, { signal, timeout: 250 });
}

export function waitForCdpQuietWindow(clock: Clock, quietMs: TimestampMs, signal: AbortSignal): {
  settled: Promise<boolean>;
  activity(): void;
  hold(held: boolean): void;
  resetRequests(): void;
  navigationCommitted(): void;
  requestStarted(id: string, critical?: boolean): void;
  requestFinished(id: string): void;
} {
  const criticalInflight = new Set<string>();
  const backgroundInflight = new Set<string>();
  let committed = false;
  let held = false;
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
    if (finished || signal.aborted || held || !committed || criticalInflight.size > 0) return;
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
    hold(value) { if (value !== held) { held = value; schedule(); } },
    resetRequests() { criticalInflight.clear(); backgroundInflight.clear(); activity(); },
    navigationCommitted() { committed = true; activity(); },
    requestStarted(id, critical = true) {
      if (critical) {
        backgroundInflight.delete(id);
        criticalInflight.add(id);
        activity();
      } else {
        criticalInflight.delete(id);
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
