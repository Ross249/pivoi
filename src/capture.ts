import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, devices, type Browser, type BrowserContext } from "playwright";
import { installCaptureObserver, type BrowserCaptureEvent, type BrowserSnapshot } from "./capture-observer";
import { startEgressProxy } from "./egress-proxy";
import { assertTargetUrl, type TargetPolicy } from "./security";
import type { AuditConfig, CaptureEvent, CaptureResult, ProgressCallback, SampleFrame } from "./types";

const isChallengeTitle = (title: string) => /^(just a moment[.!…]*|checking your browser(?:\b.*)?|verify (?:you are|you're) human(?:\b.*)?|attention required(?:[! |].*)?)$/i.test(title);

/** Target pages can call exposed bindings directly; accept only observer data. */
export function parseCaptureEvent(input: unknown, startEpochMs: number, nowEpochMs = Date.now()): Omit<CaptureEvent, "id"> | undefined {
  if (!input || typeof input !== "object") return;
  const event = input as Record<string, unknown>;
  const allowed = ["fcp", "lcp", "dom-content-loaded", "load", "layout-shift", "mutation"];
  if (typeof event.type !== "string" || !allowed.includes(event.type) || typeof event.epochMs !== "number" ||
      !Number.isFinite(event.epochMs) || event.epochMs < startEpochMs || event.epochMs > nowEpochMs + 100) return;
  const result: Omit<CaptureEvent, "id"> = { type: event.type as CaptureEvent["type"], timestampMs: event.epochMs - startEpochMs };
  if (event.type === "layout-shift") {
    if (typeof event.value !== "number" || !Number.isFinite(event.value) || event.value < 0 || event.value > 1 || typeof event.hadRecentInput !== "boolean") return;
    result.value = event.value;
    result.hadRecentInput = event.hadRecentInput;
  }
  if ((event.type === "layout-shift" || event.type === "mutation") && Array.isArray(event.regionIds)) result.regionIds = event.regionIds.slice(0, 20).filter((id): id is string => typeof id === "string" && /^dom-\d+-\d+$/.test(id) && id.length < 80);
  if (typeof event.detail === "string") result.detail = event.detail.slice(0, 160);
  return result;
}

export interface CaptureOptions {
  /** Trusted in-process test setup; never exposed through the audit HTTP API. */
  setupContext?: (context: BrowserContext) => Promise<void>;
  blockedLoopbackPorts?: readonly number[];
  /** Runs synchronously after each PNG is saved. Enqueue async work here;
   * returned promises are not awaited and their errors belong to the consumer. */
  onFrame?: (frame: SampleFrame, capture: CaptureResult) => void;
}

/** Captures a new browser session, not a restart of the target web server. */
export async function capturePage(config: AuditConfig, outputDir: string, onProgress: ProgressCallback = () => {}, options: CaptureOptions = {}): Promise<CaptureResult> {
  const policy: TargetPolicy = { network: config.network, blockedLoopbackPorts: options.blockedLoopbackPorts };
  const target = await assertTargetUrl(config.url, policy);
  await mkdir(outputDir, { recursive: true });
  const preset = devices[config.device === "mobile" ? "Pixel 7" : "Desktop Chrome"];
  const viewport = config.device === "mobile" ? preset.viewport : { width: 1440, height: 900 };
  const deviceProfile = { name: config.device === "mobile" ? "Pixel 7 (CSS pixels)" : "Desktop Chrome (1440×900)",
    userAgent: preset.userAgent, isMobile: preset.isMobile, hasTouch: preset.hasTouch, deviceScaleFactor: 1 };
  const frames: SampleFrame[] = [], events: CaptureEvent[] = [];
  // The minimum cadence bounds a four-minute run to at most 2,402 frames.
  // A fixed frame limit must not end a longer observation window early.
  const minCaptureGapMs = 100;
  const maxFrames = Math.min(2402, Math.ceil(config.durationMs / minCaptureGapMs) + 2);
  const warnings = new Set<string>([
    "Cold start means a fresh browser context with cache disabled; the target server is not restarted.",
    "Screenshots precede DOM sampling; domTimestampMs records the separate DOM sample time. These observations are sequential, not atomic.",
    "Up to 80 localized DOM candidates are selected from 6,000 elements, including open shadow roots and accessible frames. Cross-origin frame internals and closed shadow roots remain image-only.",
    "DOM source evidence uses up to 256 viewport hit-test points on a 96 CSS-pixel grid and 128 distinct elements. Hit-test samples are associations, not proof of pixel ownership; inaccessible internals remain host-only.",
  ]);
  // Consumers receive this same object while recording and after completion.
  // In particular, frames/events stay live references throughout the run.
  const capture: CaptureResult = { frames, events, finalUrl: "about:blank", durationMs: 0, viewport,
    readyReached: false, warnings: [...warnings], deviceProfile };
  let startedAt = Infinity;
  let wake: (() => void) | undefined;
  let eventLimitReached = false;
  let browserEventCount = 0, eventSerial = 0;
  const nextEventId = () => `event-${++eventSerial}`;
  let navigationError: string | undefined;
  let httpStatus: number | undefined;
  const proxy = await startEgressProxy(() => warnings.add("A redirect or network connection outside the chosen network mode, to the audit server, or using an unsupported protocol was blocked."), policy,
    { idleTimeoutMs: Math.max(20_000, config.durationMs + 5000) });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true, timeout: 20_000,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });
    const context = await browser.newContext({ viewport, screen: viewport,
      deviceScaleFactor: deviceProfile.deviceScaleFactor, isMobile: deviceProfile.isMobile, hasTouch: deviceProfile.hasTouch, userAgent: deviceProfile.userAgent,
      serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", async route => {
      try {
        await assertTargetUrl(route.request().url(), policy);
        await route.continue();
      } catch {
        warnings.add("One or more requests outside the chosen network mode or to invalid addresses were blocked.");
        await route.abort("blockedbyclient").catch(() => {});
      }
    });
    await context.routeWebSocket("**/*", async socket => {
      try {
        await assertTargetUrl(socket.url().replace(/^ws/, "http"), policy);
        socket.connectToServer();
      } catch {
        warnings.add("A WebSocket to a non-public or invalid address was blocked.");
        await socket.close().catch(() => {});
      }
    });
    if (options.setupContext) await options.setupContext(context);
    const page = await context.newPage();
    page.on("response", response => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        httpStatus = response.status();
        capture.httpStatus = httpStatus;
      }
    });
    page.on("dialog", dialog => { void dialog.dismiss().catch(() => {}); });
    context.on("page", popup => { if (popup !== page) void popup.close().catch(() => {}); });
    await context.exposeBinding("__vaiEvent", (source, input: BrowserCaptureEvent) => {
      if (source.page !== page || source.frame !== page.mainFrame()) return;
      const event = parseCaptureEvent(input, startedAt);
      if (!event) return;
      // Local analysis appends visual events to this same live array. Neither
      // the browser quota nor capture-owned IDs depend on its current length.
      if (browserEventCount >= 3000) { eventLimitReached = true; return; }
      browserEventCount++;
      events.push({ ...event, id: nextEventId() });
      wake?.();
    });
    await context.addInitScript(installCaptureObserver, viewport);
    // Invalid selectors fail immediately instead of spending the observation window waiting.
    if (config.ready.type === "selector") await page.evaluate(selector => { document.querySelector(selector); }, config.ready.selector);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    const blank = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, { timeout: 5_000 });
    await Bun.write(join(outputDir, "frame-0000.png"), Buffer.from(blank.data, "base64"));
    startedAt = Date.now();
    capture.startedAtEpochMs = startedAt;
    const initial: SampleFrame = { id: "frame-0000", timestampMs: 0, capturedAtEpochMs: startedAt, screenshot: "frame-0000.png", ...viewport, regions: [], labels: [], eventIds: [] };
    frames.push(initial);
    options.onFrame?.(initial, capture);
    const deadline = startedAt + config.durationMs;
    const navigation = page.goto(target.href, { waitUntil: "commit", timeout: config.durationMs }).then(response => {
      if (response && response.status() >= 400) warnings.add(`Target returned HTTP ${response.status()}.`);
    }).catch(error => { navigationError = error instanceof Error ? error.message : String(error); });
    let readyReached = false;
    let lastCaptureAt = startedAt;
    let nextIntervalAt = startedAt + config.intervalMs;
    const sample = async () => {
      const before = Date.now();
      let image: { data: string };
      try {
        image = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, { timeout: 3000 });
      } catch (error) {
        // Chromium can temporarily have no compositor surface during a real
        // navigation. Keep the gap explicit instead of duplicating old pixels.
        if (error instanceof Error && /Unable to capture screenshot/.test(error.message)) {
          warnings.add("A screenshot was skipped while Chromium's compositor surface was unavailable during navigation.");
          lastCaptureAt = Date.now();
          return;
        }
        throw error;
      }
      const capturedAtEpochMs = Date.now();
      const timestampMs = Math.max(1, Math.round((before + capturedAtEpochMs) / 2 - startedAt));
      let snapshot: BrowserSnapshot | undefined;
      try {
        // A screenshot can span navigation/first paint. Sample DOM immediately
        // afterwards, rather than retaining the preceding blank document.
        // Runtime evaluation stays bounded even during a target's long task.
        const result = await cdp.send("Runtime.evaluate", {
          expression: `({ snapshot: window.__vaiSnapshot?.(${JSON.stringify(config.ready)}), title: document.title })`, returnByValue: true,
        }, { timeout: 1500 });
        if (result.exceptionDetails) throw new Error("The target document's capture observer failed.");
        const value = result.result.value as { snapshot?: BrowserSnapshot; title?: unknown } | undefined;
        snapshot = value?.snapshot;
        if (typeof value?.title === "string") capture.pageTitle = value.title.trim().slice(0, 300);
      } catch (error) {
        if (Date.now() >= deadline) warnings.add("DOM sampling exceeded the observation deadline.");
        else if (!(error instanceof Error) || !/context|navigation|target/i.test(error.message)) throw error;
      }
      const id = `frame-${String(frames.length).padStart(4, "0")}`;
      await Bun.write(join(outputDir, `${id}.png`), Buffer.from(image.data, "base64"));
      const frame: SampleFrame = { id, timestampMs, capturedAtEpochMs, screenshot: `${id}.png`, ...viewport, regions: snapshot?.regions ?? [], labels: [], eventIds: [],
        ...(snapshot ? { domSources: snapshot.domSources, domTimestampMs: Math.round(snapshot.epochMs - startedAt) } : {}) };
      frames.push(frame);
      lastCaptureAt = Date.now();
      if (snapshot?.ready) {
        readyReached = true;
        events.push({ id: nextEventId(), type: "ready", timestampMs: snapshot.epochMs - startedAt, detail: `Explicit ${config.ready.type} condition reached` });
      }
      capture.finalUrl = page.url();
      capture.durationMs = Date.now() - startedAt;
      capture.readyReached = readyReached;
      capture.warnings = [...warnings];
      capture.pageAccess = isChallengeTitle(capture.pageTitle ?? "")
        ? "challenge" : httpStatus && httpStatus >= 400 ? "http-error" : "ok";
      options.onFrame?.(frame, capture);
      onProgress(`Recorded ${frames.length} frames · ${(timestampMs / 1000).toFixed(1)}s`);
    };
    while (Date.now() < deadline && !readyReached && frames.length < maxFrames) {
      const delay = Math.max(0, lastCaptureAt + minCaptureGapMs - Date.now(), Math.min(nextIntervalAt - Date.now(), deadline - Date.now()));
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, delay);
        wake = () => {
          // Events can add samples, but cap capture pressure at 10 frames/sec.
          if (Date.now() - lastCaptureAt < minCaptureGapMs) return;
          clearTimeout(timer); wake = undefined; resolve();
        };
      });
      if (navigationError && (page.url() === "about:blank" || page.url().startsWith("chrome-error:"))) throw new Error(`Navigation failed: ${navigationError}`);
      await sample();
      if (Date.now() >= nextIntervalAt) nextIntervalAt = Date.now() + config.intervalMs;
    }
    // Settle the navigation promise before disposing the browser.
    await navigation;
    if (navigationError && (page.url() === "about:blank" || page.url().startsWith("chrome-error:"))) throw new Error(`Navigation failed: ${navigationError}`);
    if (frames.length === 1) throw new Error("No page frames could be captured within the observation window.");
    if (!readyReached) {
      events.push({ id: nextEventId(), type: "timeout", timestampMs: Date.now() - startedAt,
        detail: config.ready.type === "timeout" ? "Observation window ended" : "Ready condition was not reached within the observation window" });
      if (config.ready.type !== "timeout") warnings.add("The explicit ready condition was not reached.");
    }
    if (navigationError) warnings.add(`Navigation did not finish normally: ${navigationError.split("\n")[0]}`);
    if (eventLimitReached) warnings.add("Browser event recording reached the 3,000 event limit.");
    if (frames.length >= maxFrames) warnings.add(`Recording reached the ${maxFrames} frame limit.`);
    let pageTitle = "";
    try {
      const title = await cdp.send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, { timeout: 1000 });
      if (typeof title.result.value === "string") pageTitle = title.result.value.trim().slice(0, 300);
    } catch { warnings.add("The final page title was unavailable."); }
    const looksLikeChallenge = isChallengeTitle(pageTitle);
    const pageAccess = looksLikeChallenge ? "challenge" : httpStatus && httpStatus >= 400 ? "http-error" : "ok";
    if (pageAccess === "challenge") warnings.add("The captured page appears to be a browser verification challenge, not the requested site's content.");
    events.sort((a, b) => a.timestampMs - b.timestampMs);
    for (let index = 0; index < frames.length; index++) {
      const previous = index ? frames[index - 1].timestampMs : -1;
      frames[index].eventIds = events.filter(event => event.timestampMs > previous && (event.timestampMs <= frames[index].timestampMs || index === frames.length - 1)).map(event => event.id);
    }
    capture.completedAtEpochMs = Date.now();
    Object.assign(capture, { finalUrl: page.url(), durationMs: capture.completedAtEpochMs - startedAt, readyReached,
      warnings: [...warnings], httpStatus, pageTitle, pageAccess });
    return capture;
  } finally {
    wake = undefined;
    try { await browser?.close(); } finally { await proxy.close(); }
  }
}
