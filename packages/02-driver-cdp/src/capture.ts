import type { Browser, CDPSession, Page } from "playwright-core";
import {
  captureBundleSchema, captureEventSchema, captureLimitMs, errorMessage, failure, isLoopbackHost, pixelSize, success, timestampMs,
  type AuditError, type CaptureBundle, type CaptureEvent, type CaptureNotification, type CaptureOptions,
  type CapturePort, type CaptureProgress, type Clock, type FrameDelta, type Result,
} from "@pivoi/contracts";
import { classifyRequest, isDevServerBackgroundRequest } from "./barriers.ts";
import { captureWindow } from "./capture-window.ts";
import { captureFavicon } from "./favicon.ts";
import { loadingProbeSource } from "./loading-probe.ts";
import { interactionSource, nonWhiteFrameSource, probeBinding, probeSource, probeWorld } from "./probe.ts";
import { Screencast } from "./screencast.ts";

const loopbackProxyBypass = "localhost;127.0.0.1;[::1];*.localhost;0.0.0.0";

function isLoopbackUrl(raw: string): boolean {
  return URL.canParse(raw) && isLoopbackHost(new URL(raw).hostname);
}

function formatNavigationError(url: string, error: unknown): string {
  const message = errorMessage(error);
  if (!isLoopbackUrl(url)) return message;
  if (/ERR_CONNECTION_REFUSED/iu.test(message)) {
    return `Could not connect to local dev server at ${url} (ERR_CONNECTION_REFUSED). Start the dev server and check the host and port.`;
  }
  const protocolError = /(ERR_EMPTY_RESPONSE|ERR_INVALID_HTTP_RESPONSE|ERR_SSL_PROTOCOL_ERROR)/iu.exec(message);
  if (protocolError) {
    return `Local dev server at ${url} rejected the request (${protocolError[1]}). Check whether it serves http:// or https://.`;
  }
  const closedError = /(ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED)/iu.exec(message);
  if (closedError) {
    return `Local dev server at ${url} closed the connection (${closedError[1]}). Verify the server is ready to serve requests.`;
  }
  return message;
}

async function install(session: CDPSession, options: CaptureOptions, signal: AbortSignal): Promise<string> {
  const cdp = { signal, timeout: 2000 };
  await session.send("Page.enable", {}, cdp);
  const { frameTree } = await session.send("Page.getFrameTree", {}, cdp);
  await session.send("Page.setLifecycleEventsEnabled", { enabled: true }, cdp);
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
  frameDelta?: FrameDelta,
): Promise<Result<CaptureBundle>> {
  const started = clock.now();
  const wall = timestampMs(Date.now());
  const elapsed = () => timestampMs(clock.now() - started);
  const targetGone = new AbortController();
  const badNavigation = new AbortController();
  const signal = AbortSignal.any([external, targetGone.signal, badNavigation.signal]);
  const events: CaptureEvent[] = [];
  const degradations = new Map<AuditError["code"], AuditError>();
  const degrade = (code: AuditError["code"], message: string) => {
    if (!degradations.has(code)) degradations.set(code, { code, message: message.slice(0, 500) });
  };
  let probeContext: number | undefined;
  const barrier = captureWindow(clock, started, options, signal, progress, async (ms, checkSignal) => {
    if (probeContext === undefined) return false;
    const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
      contextId: probeContext, expression: "pivoiCpuQuietFor()", awaitPromise: true, returnByValue: true,
    }, { signal: checkSignal, timeout: 1000 });
    if (exceptionDetails) degrade("CAPTURE_FAILED", "Could not verify CPU quiet in the browser probe.");
    return typeof result.value === "number" && result.value >= ms;
  });
  let accepting = true;
  let reachedPage = false;
  let mainLoader: string | undefined;
  let documentGeneration = 0;
  const paintCheck = new AbortController();
  const paintSignal = AbortSignal.any([signal, paintCheck.signal]);
  let cancelPaintTimer: (() => void) | undefined, checkingPaint = false, testedPng = "";
  const frames = new Screencast(session, mainFrame, options.viewport, clock, started, wall, signal, notify, degrade, () => {
    barrier.visualChange();
    scheduleVisualPaint();
  }, barrier, frameDelta);

  function scheduleVisualPaint() {
    if (paintSignal.aborted || cancelPaintTimer || checkingPaint || !barrier.needsVisualPaint
      || !frames.latestPng || frames.latestPng === testedPng || probeContext === undefined) return;
    cancelPaintTimer = clock.after(timestampMs(100), () => {
      cancelPaintTimer = undefined;
      const png = frames.latestPng;
      if (paintSignal.aborted || !barrier.needsVisualPaint || !png || png === testedPng || probeContext === undefined) return;
      const generation = documentGeneration;
      testedPng = png;
      checkingPaint = true;
      void session.send("Runtime.evaluate", {
        contextId: probeContext, expression: nonWhiteFrameSource(png), awaitPromise: true, returnByValue: true,
      }, { signal: paintSignal, timeout: 750 })
        .then(({ result, exceptionDetails }) => {
          if (generation !== documentGeneration || !barrier.needsVisualPaint) return;
          if (exceptionDetails) degrade("CAPTURE_FAILED", "Could not check the loaded frame for visible pixels.");
          if (result.value === true) barrier.firstPaint();
        })
        .catch(error => {
          if (!paintSignal.aborted && generation === documentGeneration && barrier.needsVisualPaint) {
            testedPng = "";
            degrade("CAPTURE_BACKPRESSURE", `Visual paint check failed. ${errorMessage(error)}`);
          }
        })
        .finally(() => { checkingPaint = false; scheduleVisualPaint(); });
    });
  }

  page.on("crash", () => targetGone.abort("Chromium renderer crashed"));
  page.on("close", () => targetGone.abort("Chromium page closed"));
  session.on("close", () => targetGone.abort("CDP session closed"));
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.id !== mainFrame) return;
    frames.navigate(documentGeneration > 0);
    events.length = 0;
    documentGeneration++;
    probeContext = undefined;
    testedPng = "";
    mainLoader = frame.loaderId;
    barrier.navigationCommitted(mainLoader);
  });
  session.on("Page.lifecycleEvent", ({ frameId, loaderId, name }) => {
    if (frameId !== mainFrame || loaderId !== mainLoader) return;
    if (name === "DOMContentLoaded") barrier.domContentLoaded();
    else if (name === "load") { barrier.load(); scheduleVisualPaint(); }
  });
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const aux = context.auxData as { frameId?: string } | undefined;
    if (context.name === probeWorld && aux?.frameId === mainFrame && mainLoader !== undefined) {
      probeContext = context.id;
      scheduleVisualPaint();
    }
  });
  session.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
    if (executionContextId === probeContext) probeContext = undefined;
  });
  session.on("Runtime.executionContextsCleared", () => { probeContext = undefined; });
  session.on("Runtime.bindingCalled", event => {
    if (!accepting || event.name !== probeBinding || event.payload.length > 16_384
      || event.executionContextId !== probeContext) return;
    try {
      const value: unknown = JSON.parse(event.payload);
      if (!value || typeof value !== "object" || !("epochMs" in value)) return;
      const { epochMs, ...fields } = value;
      if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return;
      if ("kind" in value && value.kind === "LOADING_STATE") {
        if ("overlay" in value && typeof value.overlay === "boolean" && "match" in value && typeof value.match === "boolean") {
          barrier.domState(value.overlay, value.match);
        }
        return;
      }
      const delta = epochMs - wall, received = elapsed();
      if (delta < -10 || delta > received + 100) return;
      if ("kind" in value && value.kind === "MEDIA_SIZE") {
        if ("selector" in value && typeof value.selector === "string" && value.selector.length <= 1024 &&
          "src" in value && typeof value.src === "string" && value.src.length <= 2048 &&
          "width" in value && typeof value.width === "number" && Number.isSafeInteger(value.width) && value.width > 0 &&
          "height" in value && typeof value.height === "number" && Number.isSafeInteger(value.height) && value.height > 0 &&
          (frames.mediaSizes.size < 900 || frames.mediaSizes.has(value.selector))) {
          frames.mediaSizes.set(value.selector, { src: value.src, size: { width: pixelSize(value.width), height: pixelSize(value.height) } });
        }
        return;
      }
      const result = captureEventSchema.safeParse({ ...fields, timestampMs: Math.max(0, delta) });
      if (!result.success) { degrade("CAPTURE_FAILED", "Discarded invalid browser timing evidence."); return; }
      const parsed = result.data;
      if (parsed.kind === "FIRST_PAINT") {
        frames.firstPaint(parsed.timestampMs);
        barrier.firstPaint();
      } else if (parsed.kind === "LONG_TASK" && parsed.durationMs > 50) {
        barrier.longTask(timestampMs(parsed.timestampMs + parsed.durationMs), parsed.durationMs);
      }
      if (events.length >= 2048) {
        degrade("CAPTURE_PROBE_OVERFLOW", "The browser observation event limit was reached.");
        return;
      }
      if (parsed.kind === "HYDRATED" && events.some(item => item.kind === "HYDRATED" && item.selector === parsed.selector)) return;
      events.push(parsed);
    } catch (error) {
      degrade("CAPTURE_FAILED", `Invalid browser observation. ${errorMessage(error)}`);
    }
  });
  const ignoredDevRequests = new Set<string>();
  session.on("Network.requestWillBeSent", event => {
    if (isDevServerBackgroundRequest(event.type, event.request.url)) ignoredDevRequests.add(event.requestId);
    if (!event.loaderId) return;
    barrier.request(event.requestId, classifyRequest(event.type, event.request.url), event.loaderId);
  });
  const requestFinished = ({ requestId }: { requestId: string }) => {
    ignoredDevRequests.delete(requestId);
    barrier.request(requestId, "ignore");
  };
  session.on("Network.loadingFinished", requestFinished);
  session.on("Network.loadingFailed", event => {
    const ignoredDev = ignoredDevRequests.has(event.requestId);
    requestFinished(event);
    if (!event.canceled && !ignoredDev) degrade("CAPTURE_RESOURCE_ERROR", `A resource failed. ${event.errorText}`);
  });
  session.on("Network.responseReceived", event => {
    if (!ignoredDevRequests.has(event.requestId) && event.response.status >= 400) {
      degrade("CAPTURE_RESOURCE_ERROR", `A ${event.type.toLowerCase()} resource returned HTTP ${event.response.status}.`);
    }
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
    const navigation = page.goto(options.url, { waitUntil: "commit", timeout: captureLimitMs(options) })
      .then(response => {
        if (response && response.status() >= 400) badNavigation.abort(`Navigation returned HTTP ${response.status()}`);
        else reachedPage = true;
      })
      .catch(error => {
        badNavigation.abort(formatNavigationError(options.url, error));
      });
    const endedBy = await barrier.settled;
    cancelPaintTimer?.();
    paintCheck.abort();
    if (external.aborted) return failure("AUDIT_DEADLINE", "Audit was cancelled before capture completed.");
    if (targetGone.signal.aborted) return failure("TARGET_GONE", String(targetGone.signal.reason));
    if (badNavigation.signal.aborted) return failure("CAPTURE_FAILED", String(badNavigation.signal.reason));
    if (!reachedPage) {
      return failure("CAPTURE_FAILED", "The page did not commit navigation within the capture deadline.");
    }
    if (endedBy === "HARD_TIMEOUT") degrade("CAPTURE_HARD_TIMEOUT", !barrier.hasPaint
      ? "No first contentful paint or non-white loaded frame before the capture deadline."
      : barrier.readyAtMs === undefined ? "Loading did not complete before the capture deadline."
        : "The capture deadline cut the ready window short.");
    notify({ action: "drain" });
    const sealedGeneration = documentGeneration;
    const cutoff = barrier.limitMs;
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
    const hasReadyPhase = frames.frames.some(frame => frame.phase === "ready");
    const lastAlignedTs = frames.frames.filter(frame => !frame.staleDom).at(-1)?.timestampMs ?? -1;
    const staleAfterShift = Boolean(frames.frames.at(-1)?.staleDom) && events.some(
      event => event.kind === "LAYOUT_SHIFT" && !event.hadRecentInput && event.timestampMs > lastAlignedTs && event.timestampMs <= cutoff,
    );
    const missingAlignedDom = frames.frames.length >= 2 && (
      frames.frames.slice(1).every(frame => frame.staleDom) ||
      (hasReadyPhase && frames.frames.filter(frame => frame.phase === "ready").every(frame => frame.staleDom)) ||
      (!hasReadyPhase && (staleAfterShift || (frames.frames.length >= 4 && frames.frames.slice(-3).every(frame => frame.staleDom))))
    );
    const missingReady = (endedBy === "READY_WINDOW" || barrier.hadLoader && barrier.readyAtMs !== undefined)
      && !hasReadyPhase;
    if (needsInterval || frames.frames.length < 2 || missingAlignedDom || missingReady) {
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
    paintCheck.abort();
    cancelPaintTimer?.();
    barrier.dispose();
    await frames.stop();
  }
}

export function createCaptureDriver(clock: Clock, frameDelta?: FrameDelta): CapturePort {
  return {
    async capture(options, signal, notify, progress) {
      let browser: Browser | undefined;
      let result: Result<CaptureBundle>;
      let closing: Promise<Result<true>> | undefined;
      const close = (): Promise<Result<true>> => {
        if (!browser) return Promise.resolve(success(true));
        return closing ??= browser.close({ reason: "Pivoi finished the audit" }).then(
          () => success(true),
          error => failure("CAPTURE_FAILED", `Could not close Chromium. ${errorMessage(error)}`),
        );
      };
      const abort = () => { void close(); };
      try {
        const { chromium, devices } = await import("playwright-core");
        signal.throwIfAborted();
        const loopback = isLoopbackUrl(options.url);
        browser = await chromium.launch({
          headless: true,
          timeout: 5000,
          args: [
            "--disable-blink-features=AutomationControlled",
            "--disable-background-networking",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            ...(loopback ? [`--proxy-bypass-list=${loopbackProxyBypass}`] : []),
          ],
        });
        signal.throwIfAborted();
        signal.addEventListener("abort", abort, { once: true });
        const context = await browser.newContext({
          ...(options.device === "mobile" ? devices["Pixel 7"] : { deviceScaleFactor: 1 }),
          viewport: options.viewport,
          serviceWorkers: "block",
          ...(loopback ? { ignoreHTTPSErrors: true } : {}),
        });
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        const mainFrame = await install(session, options, signal);
        result = await observe(page, session, mainFrame, options, clock, signal, notify, progress, frameDelta);
        if (result.ok) {
          const favicon = await captureFavicon(page, result.value.url, signal);
          if (favicon) result.value.favicon = favicon;
        }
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
