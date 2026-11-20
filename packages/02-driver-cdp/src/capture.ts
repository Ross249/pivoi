import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import {
  captureBundleSchema, captureEventSchema, errorMessage, failure, success, timestampMs,
  type AuditError, type CaptureBundle, type CaptureEvent, type CaptureNotification, type CaptureOptions,
  type CapturePort, type Clock, type Result, type TimestampMs,
} from "@peek/contracts";
import { waitForCdpQuietWindow } from "./barriers.ts";
import { interactionSource, probeBinding, probeSource, probeWorld } from "./probe.ts";
import { Screencast } from "./screencast.ts";

const criticalResourceTypes = new Set(["Document", "Stylesheet", "Image", "Media", "Font", "Script"]);
const backgroundResourceTypes = new Set(["XHR", "Fetch"]);

async function install(session: CDPSession, options: CaptureOptions, signal: AbortSignal): Promise<string> {
  const cdp = { signal, timeout: 2000 };
  await session.send("Page.enable", {}, cdp);
  const { frameTree } = await session.send("Page.getFrameTree", {}, cdp);
  await session.send("Runtime.enable", {}, cdp);
  await session.send("Runtime.addBinding", { name: probeBinding, executionContextName: probeWorld }, cdp);
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source: probeSource, worldName: probeWorld }, cdp);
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
): Promise<Result<CaptureBundle>> {
  const started = clock.now();
  const wall = timestampMs(Date.now());
  const elapsed = () => timestampMs(clock.now() - started);
  const hard = new AbortController();
  const targetGone = new AbortController();
  const badNavigation = new AbortController();
  const signal = AbortSignal.any([external, targetGone.signal, badNavigation.signal]);
  const barrier = waitForCdpQuietWindow(clock, options.quietMs, AbortSignal.any([signal, hard.signal]));
  const stopDeadline = clock.after(options.timeoutMs, () => hard.abort());
  const events: CaptureEvent[] = [];
  const degradations = new Map<AuditError["code"], AuditError>();
  const degrade = (code: AuditError["code"], message: string) => {
    if (!degradations.has(code)) degradations.set(code, { code, message: message.slice(0, 500) });
  };
  const frames = new Screencast(session, mainFrame, options.viewport, clock, started, wall, signal, notify, degrade, barrier.activity);
  let accepting = true;
  let reachedPage = false;
  let documentGeneration = 0;
  let startedDocumentGeneration = 0;
  const bindings = new Map<number, number>();

  page.on("crash", () => targetGone.abort("Chromium renderer crashed"));
  page.on("close", () => targetGone.abort("Chromium page closed"));
  session.on("close", () => targetGone.abort("CDP session closed"));
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.id !== mainFrame) return;
    documentGeneration++;
    const resetCommitted = reachedPage;
    if (reachedPage) {
      events.length = 0;
      startedDocumentGeneration = documentGeneration;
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
    if (events.length >= 2048) {
      degrade("CAPTURE_PROBE_OVERFLOW", "The browser observation event limit was reached.");
      return;
    }
    try {
      const value: unknown = JSON.parse(event.payload);
      if (!value || typeof value !== "object" || !("epochMs" in value)) return;
      const { epochMs, ...fields } = value;
      if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return;
      const delta = epochMs - wall;
      if (delta < -10 || delta > elapsed() + 100) return;
      const result = captureEventSchema.safeParse({ ...fields, timestampMs: Math.max(0, delta) });
      if (!result.success) { degrade("CAPTURE_FAILED", "Discarded invalid browser timing evidence."); return; }
      const parsed = result.data;
      if (parsed.kind === "HYDRATED" && events.some(item => item.kind === "HYDRATED" && item.selector === parsed.selector)) return;
      events.push(result.data);
      barrier.activity();
    } catch (error) {
      degrade("CAPTURE_FAILED", `Invalid browser observation. ${errorMessage(error)}`);
    }
  });
  session.on("Network.requestWillBeSent", event => {
    if (!event.type || criticalResourceTypes.has(event.type)) barrier.requestStarted(event.requestId, true);
    else if (backgroundResourceTypes.has(event.type)) barrier.requestStarted(event.requestId, false);
  });
  session.on("Network.loadingFinished", event => barrier.requestFinished(event.requestId));
  session.on("Network.loadingFailed", event => {
    barrier.requestFinished(event.requestId);
    if (!event.canceled) degrade("CAPTURE_RESOURCE_ERROR", `A resource failed. ${event.errorText}`);
  });
  session.on("Network.responseReceived", event => {
    if (event.response.status >= 400) degrade("CAPTURE_RESOURCE_ERROR",
      `A ${event.type.toLowerCase()} resource returned HTTP ${event.response.status}.`);
  });
  session.on("Page.screencastFrame", event => frames.receive(event, documentGeneration > 0));

  try {
    await frames.seal(timestampMs(0), false);
    await session.send("Page.startScreencast", { format: "png", everyNthFrame: 1,
      maxWidth: options.viewport.width, maxHeight: options.viewport.height }, { signal, timeout: 1000 });
    const navigation = page.goto(options.url, { waitUntil: "commit", timeout: options.timeoutMs })
      .then(response => {
        if (response && response.status() >= 400) badNavigation.abort(`Navigation returned HTTP ${response.status()}`);
        else {
          reachedPage = true;
          startedDocumentGeneration = documentGeneration;
          barrier.navigationCommitted();
        }
      })
      .catch(error => {
        if (!hard.signal.aborted) badNavigation.abort(errorMessage(error));
      });
    const quiet = await barrier.settled;
    if (external.aborted) return failure("AUDIT_DEADLINE", "Audit was cancelled before capture completed.");
    if (targetGone.signal.aborted) return failure("TARGET_GONE", String(targetGone.signal.reason));
    if (badNavigation.signal.aborted) return failure("CAPTURE_FAILED", String(badNavigation.signal.reason));
    if (!reachedPage) {
      return failure("CAPTURE_FAILED", "The page did not commit navigation within the capture deadline.");
    }
    if (!quiet) degrade("CAPTURE_HARD_TIMEOUT", "The page remained active through the capture deadline.");
    notify({ action: "drain" });
    const cutoff = elapsed();
    await frames.stop();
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
    if (needsInterval || !quiet || frames.frames.length < 2 || missingAlignedDom) {
      try {
        await frames.seal(cutoff, needsInterval || missingAlignedDom);
      } catch (error) {
        degrade("DOM_SNAPSHOT_UNAVAILABLE", `A final screenshot was unavailable. ${errorMessage(error)}`);
      }
    }
    accepting = false;
    await navigation;
    const durationMs = timestampMs(Math.max(elapsed(), frames.frames.at(-1)?.timestampMs ?? 0));
    const bundle = captureBundleSchema.safeParse({
      url: page.url(), viewport: options.viewport, frames: frames.frames,
      events: events.filter(event => event.timestampMs <= cutoff).sort((a, b) => a.timestampMs - b.timestampMs),
      ttiMs: cutoff, durationMs, endedBy: quiet ? "QUIET" : "HARD_TIMEOUT",
      degradations: [...degradations.values()],
    });
    if (documentGeneration !== startedDocumentGeneration) return failure("CAPTURE_FAILED", "The main document changed while capture was sealing.");
    if (!bundle.success) return failure("CONTRACT_INVALID", `Invalid CDP capture. ${bundle.error.issues[0]?.message ?? "Unknown contract violation"}`);
    return success(bundle.data);
  } finally {
    accepting = false;
    stopDeadline();
    hard.abort();
    await frames.stop();
  }
}

export function createCaptureDriver(clock: Clock): CapturePort {
  return {
    async capture(options, signal, notify) {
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
        const context = await browser.newContext({ viewport: options.viewport, deviceScaleFactor: 1, serviceWorkers: "block" });
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        const mainFrame = await install(session, options, signal);
        result = await observe(page, session, mainFrame, options, clock, signal, notify);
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
