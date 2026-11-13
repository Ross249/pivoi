import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { installCaptureObserver, type BrowserCaptureEvent, type BrowserSnapshot } from "./capture-observer";
import { assertPublicUrl } from "./security";
import type { AuditConfig, CaptureEvent, CaptureResult, ProgressCallback, SampleFrame } from "./types";

export interface CaptureOptions {
  /** Trusted in-process test setup; never exposed through the audit HTTP API. */
  setupContext?: (context: BrowserContext) => Promise<void>;
}

/** Captures a new browser session, not a restart of the target web server. */
export async function capturePage(config: AuditConfig, outputDir: string, onProgress: ProgressCallback = () => {}, options: CaptureOptions = {}): Promise<CaptureResult> {
  const target = await assertPublicUrl(config.url);
  await mkdir(outputDir, { recursive: true });
  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  const viewport = config.device === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const frames: SampleFrame[] = [], events: CaptureEvent[] = [];
  const warnings = new Set<string>([
    "Cold start means a fresh browser context with cache disabled; the target server is not restarted.",
    "Screenshots and DOM boxes are sampled sequentially, not atomically. Recording adds overhead; timestamps reflect actual capture times.",
    "DOM candidates are limited to 40 visible elements in the main document; cross-origin iframe internals and shadow roots are not inspected.",
  ]);
  let startedAt = Infinity;
  let wake: (() => void) | undefined;
  let eventLimitReached = false;
  let navigationError: string | undefined;
  try {
    const context = await browser.newContext({ viewport, screen: viewport, deviceScaleFactor: 1,
      isMobile: config.device === "mobile", hasTouch: config.device === "mobile",
      ...(config.device === "mobile" ? { userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" } : {}),
      serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", async route => {
      try {
        await assertPublicUrl(route.request().url());
        await route.continue();
      } catch {
        warnings.add("One or more requests to non-public or invalid addresses were blocked.");
        await route.abort("blockedbyclient").catch(() => {});
      }
    });
    await context.routeWebSocket("**/*", async socket => {
      try {
        await assertPublicUrl(socket.url().replace(/^ws/, "http"));
        socket.connectToServer();
      } catch {
        warnings.add("A WebSocket to a non-public or invalid address was blocked.");
        await socket.close().catch(() => {});
      }
    });
    if (options.setupContext) await options.setupContext(context);
    const page = await context.newPage();
    page.on("dialog", dialog => { void dialog.dismiss().catch(() => {}); });
    context.on("page", popup => { if (popup !== page) void popup.close().catch(() => {}); });
    await context.exposeBinding("__vaiEvent", (source, event: BrowserCaptureEvent) => {
      if (source.page !== page || source.frame !== page.mainFrame() || !Number.isFinite(event.epochMs) || event.epochMs < startedAt) return;
      if (events.length >= 3000) { eventLimitReached = true; return; }
      const { epochMs, ...rest } = event;
      events.push({ ...rest, id: `event-${events.length + 1}`, timestampMs: Math.max(0, epochMs - startedAt) });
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
    frames.push({ id: "frame-0000", timestampMs: 0, screenshot: "frame-0000.png", ...viewport, regions: [], labels: [], eventIds: [] });
    startedAt = Date.now();
    const deadline = startedAt + config.durationMs;
    const navigation = page.goto(target.href, { waitUntil: "commit", timeout: config.durationMs }).then(response => {
      if (response && response.status() >= 400) warnings.add(`Target returned HTTP ${response.status()}.`);
    }).catch(error => { navigationError = error instanceof Error ? error.message : String(error); });
    let readyReached = false;
    let lastCaptureAt = startedAt;
    let nextIntervalAt = startedAt + config.intervalMs;
    const sample = async () => {
      let snapshot: BrowserSnapshot | undefined;
      try {
        // Runtime evaluation is bounded even if the target executes a long task.
        const result = await cdp.send("Runtime.evaluate", {
          expression: `window.__vaiSnapshot?.(${JSON.stringify(config.ready)})`, returnByValue: true,
        }, { timeout: 1500 });
        if (result.exceptionDetails) throw new Error("The target document's capture observer failed.");
        snapshot = result.result.value as BrowserSnapshot | undefined;
      } catch (error) {
        if (Date.now() >= deadline) warnings.add("DOM sampling exceeded the observation deadline.");
        else if (!(error instanceof Error) || !/context|navigation|target/i.test(error.message)) throw error;
      }
      const before = Date.now();
      const image = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, { timeout: 3000 });
      const timestampMs = Math.max(1, Math.round((before + Date.now()) / 2 - startedAt));
      const id = `frame-${String(frames.length).padStart(4, "0")}`;
      await Bun.write(join(outputDir, `${id}.png`), Buffer.from(image.data, "base64"));
      frames.push({ id, timestampMs, screenshot: `${id}.png`, ...viewport, regions: snapshot?.regions ?? [], labels: [], eventIds: [] });
      lastCaptureAt = Date.now();
      if (snapshot?.ready) {
        readyReached = true;
        events.push({ id: `event-${events.length + 1}`, type: "ready", timestampMs: snapshot.epochMs - startedAt, detail: `Explicit ${config.ready.type} condition reached` });
      }
      onProgress(`Recorded ${frames.length} frames · ${(timestampMs / 1000).toFixed(1)}s`);
    };
    while (Date.now() < deadline && !readyReached && frames.length < 160) {
      const delay = Math.max(0, Math.min(nextIntervalAt - Date.now(), deadline - Date.now()));
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, delay);
        wake = () => {
          // Events can add samples, but cap capture pressure at 10 frames/sec.
          if (Date.now() - lastCaptureAt < 100) return;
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
    if (!readyReached) {
      events.push({ id: `event-${events.length + 1}`, type: "timeout", timestampMs: Date.now() - startedAt,
        detail: config.ready.type === "timeout" ? "Observation window ended" : "Ready condition was not reached within the observation window" });
      if (config.ready.type !== "timeout") warnings.add("The explicit ready condition was not reached.");
    }
    if (navigationError) warnings.add(`Navigation did not finish normally: ${navigationError.split("\n")[0]}`);
    if (eventLimitReached) warnings.add("Event recording reached the 3,000 event limit.");
    if (frames.length >= 160) warnings.add("Recording reached the 160 frame limit.");
    events.sort((a, b) => a.timestampMs - b.timestampMs);
    for (let index = 0; index < frames.length; index++) {
      const previous = index ? frames[index - 1].timestampMs : -1;
      frames[index].eventIds = events.filter(event => event.timestampMs > previous && (event.timestampMs <= frames[index].timestampMs || index === frames.length - 1)).map(event => event.id);
    }
    return { frames, events, finalUrl: page.url(), durationMs: Date.now() - startedAt, viewport, readyReached, warnings: [...warnings] };
  } finally {
    wake = undefined;
    await browser.close();
  }
}
