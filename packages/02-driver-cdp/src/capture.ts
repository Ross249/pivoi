import { chromium, devices, type Browser, type CDPSession, type Page } from "playwright-core";
import {
  captureBundleSchema, captureEventSchema, errorMessage, failure, success, timestampMs,
  type AuditError, type CaptureBundle, type CaptureEvent, type CaptureNotification, type CaptureOptions,
  type CapturePort, type CaptureProgress, type Clock, type Result, type TimestampMs,
} from "@peek/contracts";
import { classifyRequestCriticality } from "./barriers.ts";
import { captureWindow } from "./capture-window.ts";
import { loadingProbeSource } from "./loading-probe.ts";
import { interactionSource, probeBinding, probeSource, probeWorld } from "./probe.ts";
import { Screencast } from "./screencast.ts";

async function install(session: CDPSession, options: CaptureOptions, signal: AbortSignal): Promise<string> {
  const cdp = { signal, timeout: 2000 };
  await session.send("Page.enable", {}, cdp);
  const { frameTree } = await session.send("Page.getFrameTree", {}, cdp);
  await session.send("Runtime.enable", {}, cdp);
  await session.send("Runtime.addBinding", { name: probeBinding, executionContextName: probeWorld }, cdp);
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source: probeSource + loadingProbeSource(options.wait), worldName: probeWorld }, cdp);
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source: interactionSource }, cdp);
  await session.send("Network.enable", {}, cdp);
  await session.send("Network.setCacheDisabled", { cacheDisabled: true }, cdp);
  await session.send("Network.setBypassServiceWorker", { bypass: true }, cdp);
  if (options.throttle === "4g") {
    await session.send("Network.emulateNetworkConditions", {
      offline: false, latency: 80, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8, connectionType: "cellular4g",
    }, cdp);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 }, cdp);
  }
  return frameTree.frame.id;
}

async function observe(
  page: Page, session: CDPSession, mainFrame: string, options: CaptureOptions, clock: Clock, external: AbortSignal,
  notify: (notification: CaptureNotification) => void,
  progress?: (event: CaptureProgress) => void,
): Promise<Result<CaptureBundle>> {
  const started = clock.now();
  const wall = timestampMs(Date.now());
  const elapsed = () => timestampMs(clock.now() - started);
  const targetGone = new AbortController();
  const badNavigation = new AbortController();
  const signal = AbortSignal.any([external, targetGone.signal, badNavigation.signal]);
  const barrier = captureWindow(clock, started, options, signal, progress);
  const events: CaptureEvent[] = [];
  const degradations = new Map<AuditError["code"], AuditError>();
  const degrade = (code: AuditError["code"], message: string) => {
    if (!degradations.has(code)) degradations.set(code, { code, message: message.slice(0, 500) });
  };
  const frames = new Screencast(session, mainFrame, options.viewport, clock, started, wall, signal, notify, degrade, barrier.activity,
    barrier);
  let accepting = true;
  let reachedPage = false;
  let mainOrigin = URL.canParse(options.url) ? new URL(options.url).origin : "";
  let documentGeneration = 0;
  const bindings = new Map<number, number>();

  page.on("crash", () => targetGone.abort("Chromium renderer crashed"));
  page.on("close", () => targetGone.abort("Chromium page closed"));
  session.on("close", () => targetGone.abort("CDP session closed"));
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.id !== mainFrame) return;
    if (URL.canParse(frame.url)) mainOrigin = new URL(frame.url).origin;
    documentGeneration++;
    const resetCommitted = reachedPage;
    if (reachedPage) {
      events.length = 0;
      barrier.resetDocument();
    }
    frames.navigate(resetCommitted);
    barrier.activity();
  });
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const aux = context.auxData as { frameId?: string } | undefined;
    if (context.name === probeWorld && aux?.frameId === mainFrame) bindings.set(context.id, documentGeneration);
  });
  session.on("Runtime.executionContextDestroyed", ({ executionContextId }) => { bindings.delete(executionContextId); });
  session.on("Runtime.executionContextsCleared", () => bindings.clear());
  session.on("Runtime.bindingCalled", event => {
    if (!accepting || event.name !== probeBinding || event.payload.length > 16_384
      || !bindings.has(event.executionContextId) || bindings.get(event.executionContextId) !== documentGeneration) return;
    try {
      const value: unknown = JSON.parse(event.payload);
      if (!value || typeof value !== "object" || !("epochMs" in value)) return;
      const { epochMs, ...fields } = value;
      if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return;
      const delta = epochMs - wall, received = elapsed();
      if (delta < -10 || delta > received + 100) return;
      if ("kind" in value && value.kind === "LOADING_STATE") {
        if ("overlay" in value && typeof value.overlay === "boolean" && "match" in value && typeof value.match === "boolean") {
          barrier.domState(value.overlay, value.match, timestampMs(Math.max(0, Math.min(delta, received))));
        }
        return;
      }
      if (events.length >= 2048) {
        degrade("CAPTURE_PROBE_OVERFLOW", "The browser observation event limit was reached.");
        return;
      }
      const result = captureEventSchema.safeParse({ ...fields, timestampMs: Math.max(0, delta) });
      if (!result.success) { degrade("CAPTURE_FAILED", "Discarded invalid browser timing evidence."); return; }
      const parsed = result.data;
      if (parsed.kind === "FIRST_PAINT") frames.firstPaint(parsed.timestampMs);
      if (parsed.kind === "HYDRATED" && events.some(item => item.kind === "HYDRATED" && item.selector === parsed.selector)) return;
      events.push(result.data);
      barrier.activity();
    } catch (error) {
      degrade("CAPTURE_FAILED", `Invalid browser observation. ${errorMessage(error)}`);
    }
  });
  session.on("Network.requestWillBeSent", event => {
    const kind = classifyRequestCriticality(event.type, event.request.url, mainOrigin);
    if (kind !== "ignore") barrier.requestStarted(event.requestId, kind === "critical");
    else if (event.redirectResponse) barrier.requestFinished(event.requestId);
    barrier.sceneRequest(event.requestId, kind === "critical" && (event.type === "Fetch" || event.type === "XHR"));
  });
  const requestFinished = ({ requestId }: { requestId: string }) => {
    barrier.requestFinished(requestId);
    barrier.sceneRequest(requestId, false);
  };
  session.on("Network.loadingFinished", requestFinished);
  session.on("Network.loadingFailed", event => {
    requestFinished(event);
    if (!event.canceled) degrade("CAPTURE_RESOURCE_ERROR", `A resource failed. ${event.errorText}`);
  });
  session.on("Network.responseReceived", event => {
    if (event.response.status >= 400) degrade("CAPTURE_RESOURCE_ERROR",
      `A ${event.type.toLowerCase()} resource returned HTTP ${event.response.status}.`);
  });
  session.on("Page.screencastFrame", event => frames.receive(event, documentGeneration > 0));

  try {
    if (options.wait) {
      try { await page.evaluate(selector => { document.querySelector(selector); }, options.wait.selector); }
      catch (error) { return failure("INVALID_INPUT", `Invalid CSS selector: ${options.wait.selector}. ${errorMessage(error)}`); }
    }
    await frames.seal(timestampMs(0), false);
    await session.send("Page.startScreencast", { format: "png", everyNthFrame: 1,
      maxWidth: options.viewport.width, maxHeight: options.viewport.height }, { signal, timeout: 1000 });
    const navigation = page.goto(options.url, { waitUntil: "commit", timeout: options.timeoutMs })
      .then(response => {
        if (response && response.status() >= 400) badNavigation.abort(`Navigation returned HTTP ${response.status()}`);
        else {
          reachedPage = true;
          barrier.navigationCommitted();
        }
      })
      .catch(error => {
        badNavigation.abort(errorMessage(error));
      });
    const endedBy = await barrier.settled;
    if (external.aborted) return failure("AUDIT_DEADLINE", "Audit was cancelled before capture completed.");
    if (targetGone.signal.aborted) return failure("TARGET_GONE", String(targetGone.signal.reason));
    if (badNavigation.signal.aborted) return failure("CAPTURE_FAILED", String(badNavigation.signal.reason));
    if (!reachedPage) {
      return failure("CAPTURE_FAILED", "The page did not commit navigation within the capture deadline.");
    }
    if (endedBy === "HARD_TIMEOUT") degrade("CAPTURE_HARD_TIMEOUT", barrier.tracking && barrier.readyAtMs === undefined
      ? "Loading did not complete before the capture deadline." : "The page remained active through the capture deadline.");
    notify({ action: "drain" });
    const sealedGeneration = documentGeneration;
    const cutoff = timestampMs(Math.min(elapsed(), barrier.limitMs));
    await frames.stop(cutoff);
    try {
      await session.send("Page.stopScreencast", {}, { signal, timeout: 250 });
    } catch (error) {
      if (signal.aborted) throw error;
      degrade("CAPTURE_BACKPRESSURE", `Stopping screencast failed. ${errorMessage(error)}`);
    }
    if (options.throttle === "4g") {
      try {
        await session.send("Emulation.setCPUThrottlingRate", { rate: 1 }, { signal, timeout: 250 });
      } catch (error) {
        if (signal.aborted) throw error;
        degrade("CAPTURE_BACKPRESSURE", `Restoring CPU throttling failed. ${errorMessage(error)}`);
      }
    }
    const lastTime = frames.frames.at(-1)?.timestampMs ?? 0;
    const needsInterval = events.some(event => event.kind === "LAYOUT_SHIFT" && !event.hadRecentInput
      && event.timestampMs > lastTime && event.timestampMs <= cutoff);
    const missingAlignedDom = frames.frames.length >= 2 && frames.frames.slice(1).every(frame => frame.staleDom);
    const missingReady = endedBy === "READY_WINDOW" && !frames.frames.some(frame => frame.phase === "ready");
    if (endedBy !== "HARD_TIMEOUT" && (needsInterval || frames.frames.length < 2 || missingAlignedDom || missingReady)) {
      try {
        await frames.seal(cutoff, needsInterval || missingAlignedDom || missingReady, true);
      } catch (error) {
        degrade("DOM_SNAPSHOT_UNAVAILABLE", `A final screenshot was unavailable. ${errorMessage(error)}`);
      }
    }
    accepting = false;
    await navigation;
    const durationMs = timestampMs(Math.max(cutoff, frames.frames.at(-1)?.timestampMs ?? 0));
    const bundle = captureBundleSchema.safeParse({
      url: page.url(), viewport: options.viewport, frames: frames.frames,
      events: events.filter(event => event.timestampMs <= cutoff).sort((a, b) => a.timestampMs - b.timestampMs),
      ttiMs: cutoff, durationMs, endedBy,
      ...(barrier.readyAtMs !== undefined ? { readyAtMs: barrier.readyAtMs } : {}),
      degradations: [...degradations.values()],
    });
    if (documentGeneration !== sealedGeneration) return failure("CAPTURE_FAILED", "The main document changed while capture was sealing.");
    if (!bundle.success) return failure("CONTRACT_INVALID", `Invalid CDP capture. ${bundle.error.issues[0]?.message ?? "Unknown contract violation"}`);
    return success(bundle.data);
  } finally {
    accepting = false;
    barrier.dispose();
    await frames.stop();
  }
}

export function createCaptureDriver(clock: Clock): CapturePort {
  return {
    async capture(options, signal, notify, progress) {
      let browser: Browser | undefined;
      let result: Result<CaptureBundle>;
      let closing: Promise<Result<true>> | undefined;
      const close = (): Promise<Result<true>> => {
        if (!browser) return Promise.resolve(success(true));
        return closing ??= browser.close({ reason: "peek finished the audit" }).then(
          () => success(true),
          error => failure("CAPTURE_FAILED", `Could not close Chromium. ${errorMessage(error)}`),
        );
      };
      const abort = () => { void close(); };
      try {
        signal.throwIfAborted();
        browser = await chromium.launch({
          headless: true,
          timeout: 5000,
          args: ["--disable-background-networking", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
        });
        signal.throwIfAborted();
        signal.addEventListener("abort", abort, { once: true });
        const context = await browser.newContext({
          ...(options.device === "mobile" ? devices["Pixel 7"] : { deviceScaleFactor: 1 }),
          viewport: options.viewport, serviceWorkers: "block",
        });
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        const mainFrame = await install(session, options, signal);
        result = await observe(page, session, mainFrame, options, clock, signal, notify, progress);
      } catch (error) {
        result = failure(signal.aborted ? "AUDIT_DEADLINE" : "CAPTURE_FAILED", errorMessage(error));
      } finally {
        signal.removeEventListener("abort", abort);
      }
      const closed = await close();
      if (!closed.ok && result.ok) return closed;
      return result;
    },
  };
}
