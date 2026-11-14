import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, devices, type Browser, type BrowserContext } from "playwright";
import { installCaptureObserver, type BrowserCaptureEvent, type BrowserSnapshot } from "./capture-observer";
import { CaptureCommands, CaptureCommandTimeout } from "./capture-command";
import { CaptureCadence } from "./capture-cadence";
import { AdjacentDomEndpoint } from "./adjacent-dom-endpoint";
import { bracketDomSnapshot, describeDomObservation } from "./dom-bracket";
import { createHttpFallback } from "./navigation-fallback";
import { commitNavigationReset } from "./navigation-reset";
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
    "DOM regions and hit-test sources must agree before and after each screenshot. domBeforeTimestampMs and domTimestampMs record this sequential bracket, not an atomic observation. New or moving DOM geometry is omitted; screenshot pixels remain available to visual analysis.",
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
  let policyBlocked = false, responseReceived = false, recoveringNavigation = false;
  let initialAttemptActive = false, navigationGeneration = 0;
  let failedTunnelOrigin: string | undefined;
  const fallback = createHttpFallback(config, policy);
  const proxy = await startEgressProxy(blockedUrl => {
    // Browser-owned probes also use this proxy. They remain blocked, but a
    // denial for another origin is not a failure of the initial navigation.
    try { if (new URL(blockedUrl).origin === target.origin) policyBlocked = true; }
    catch { policyBlocked = true; }
    warnings.add("A redirect or network connection outside the chosen network mode, to the audit server, or using an unsupported protocol was blocked.");
  }, policy, { idleTimeoutMs: Math.max(20_000, config.durationMs + 5000),
    onConnectionFailed: origin => { if (initialAttemptActive && origin === target.origin) failedTunnelOrigin = origin; } });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ channel: "chromium", headless: true, timeout: 20_000,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });
    capture.browser = { channel: "chromium", headless: true, version: browser.version() };
    const context = await browser.newContext({ viewport, screen: viewport,
      deviceScaleFactor: deviceProfile.deviceScaleFactor, isMobile: deviceProfile.isMobile, hasTouch: deviceProfile.hasTouch, userAgent: deviceProfile.userAgent,
      serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", async route => {
      try {
        await assertTargetUrl(route.request().url(), policy);
        await route.continue();
      } catch {
        policyBlocked = true;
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
    const adjacentDom = new AdjacentDomEndpoint();
    let documentGeneration = 0;
    page.on("framenavigated", frame => {
      if (frame !== page.mainFrame()) return;
      documentGeneration++;
      adjacentDom.clear();
    });
    let targetCrashed = false;
    page.on("crash", () => { targetCrashed = true; });
    const missingSurface = (error: unknown) => !page.isClosed() && !targetCrashed && error instanceof Error && /Unable to capture screenshot/.test(error.message);
    const lostContext = (error: unknown) => !page.isClosed() && !targetCrashed && error instanceof Error && /Execution context was destroyed|Cannot find context with specified id/.test(error.message);
    page.on("response", response => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        responseReceived = true;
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
    // Screenshot emulation is owned by its CDP session. Match the context's
    // metrics before the zero frame/navigation: otherwise full Chromium can
    // capture native window bounds or restore those bounds after a screenshot.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      ...viewport, screenWidth: viewport.width, screenHeight: viewport.height,
      deviceScaleFactor: deviceProfile.deviceScaleFactor, mobile: deviceProfile.isMobile,
      screenOrientation: { angle: 0, type: deviceProfile.isMobile ? "portraitPrimary" : "landscapePrimary" },
    }, { timeout: 5_000 });
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    const blank = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, optimizeForSpeed: true }, { timeout: 5_000 });
    await Bun.write(join(outputDir, "frame-0000.png"), Buffer.from(blank.data, "base64"));
    startedAt = Date.now();
    capture.startedAtEpochMs = startedAt;
    const initial: SampleFrame = { id: "frame-0000", timestampMs: 0, capturedAtEpochMs: startedAt, screenshot: "frame-0000.png", ...viewport, regions: [], labels: [], eventIds: [] };
    frames.push(initial);
    options.onFrame?.(initial, capture);
    const deadline = startedAt + config.durationMs;
    const commands = new CaptureCommands();
    let screenshotTimeouts = 0, domTimeouts = 0, domPreTimeouts = 0, domRecoveryFrames = 0, omittedRegions = 0;
    let recoverWithImage = false;
    const readSnapshot = () => cdp.send("Runtime.evaluate", {
      expression: `({ snapshot: window.__vaiSnapshot?.(${JSON.stringify(config.ready)}), title: document.title })`, returnByValue: true,
    }, { timeout: 0 });
    const snapshotValue = (result: Awaited<ReturnType<typeof readSnapshot>>) => {
      if (result.exceptionDetails) throw new Error("The target document's capture observer failed.");
      return result.result.value as { snapshot?: BrowserSnapshot; title?: unknown } | undefined;
    };
    const navigate = async (url: string) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Navigation exceeded the observation deadline.");
      const response = await page.goto(url, { waitUntil: "commit", timeout: remaining });
      if (response && response.status() >= 400) warnings.add(`Target returned HTTP ${response.status()}.`);
    };
    const navigation = (async () => {
      try { initialAttemptActive = true; await navigate(target.href); }
      catch (error) {
        initialAttemptActive = false;
        recoveringNavigation = true;
        navigationGeneration++;
        adjacentDom.clear();
        try {
          const retry = Date.now() < deadline ? await fallback({ attemptedUrl: target.href, error, responseReceived, policyBlocked, failedTunnelOrigin }) : undefined;
          if (!retry || Date.now() >= deadline) throw error;
          // A failed goto can reject before Chromium commits its error page.
          // Supersede the old navigation with a committed non-network replacement
          // before the single HTTP retry, without publishing recovery frames.
          if (!await commands.idleUntil(deadline)) throw error;
          await commitNavigationReset(page, deadline);
          if (responseReceived || policyBlocked || Date.now() >= deadline) throw error;
          warnings.add(`HTTPS was unavailable for the domain entered without a scheme. Retrying once using HTTP: ${retry.href}`);
          failedTunnelOrigin = undefined;
          await navigate(retry.href);
        } finally { recoveringNavigation = false; navigationGeneration++; }
      } finally { initialAttemptActive = false; }
    })().catch(error => { navigationError = error instanceof Error ? error.message : String(error); });
    let readyReached = false;
    const cadence = new CaptureCadence(startedAt, config.intervalMs, minCaptureGapMs);
    const sample = async (immediate: boolean) => {
      // A timed-out protocol call still runs in Chromium. Wait for its actual
      // completion before issuing another, discarding its late result.
      if (commands.busy) adjacentDom.clear();
      if (!await commands.idleUntil(deadline)) return;
      if (recoveringNavigation || page.url().startsWith("chrome-error:")) { adjacentDom.clear(); cadence.defer(Date.now()); return; }
      cadence.started(Date.now());
      const generation = navigationGeneration;
      const document = documentGeneration;
      const imageOnlyRecovery = recoverWithImage;
      recoverWithImage = false;
      const shared = adjacentDom.take(Date.now(), config.intervalMs, immediate && !imageOnlyRecovery, generation, document);
      let beforeSnapshot: BrowserSnapshot | undefined = shared?.snapshot;
      let bracketHealthy = true;
      let contextLost = false, expiredPrecheck = false;
      if (!imageOnlyRecovery && !beforeSnapshot) try {
        beforeSnapshot = snapshotValue(await commands.run(readSnapshot, Math.min(1500, deadline - Date.now()), lostContext))?.snapshot;
      } catch (error) {
        adjacentDom.clear(); bracketHealthy = false;
        if (error instanceof CaptureCommandTimeout) {
          domPreTimeouts++;
          recoverWithImage = true;
          warnings.add("A DOM precheck timed out; that sampling attempt was skipped before taking a screenshot. No commands were queued behind its unfinished evaluation.");
          capture.warnings = [...warnings]; return;
        }
        if (!lostContext(error)) throw error;
        contextLost = true;
      }
      if (generation !== navigationGeneration || recoveringNavigation || page.url().startsWith("chrome-error:")) { adjacentDom.clear(); return; }
      const before = Date.now();
      // Even a long synchronous consumer or host scheduling pause cannot make
      // an old endpoint appear freshly evaluated at this screenshot dispatch.
      if (shared && before - shared.snapshot.epochMs > config.intervalMs) { beforeSnapshot = undefined; expiredPrecheck = true; }
      let image: { data: string };
      try {
        image = await commands.run(() => cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, optimizeForSpeed: true }, { timeout: 0 }), Math.min(3000, deadline - before), missingSurface);
      } catch (error) {
        adjacentDom.clear();
        if (error instanceof CaptureCommandTimeout) {
          screenshotTimeouts++;
          warnings.add("Screenshot sampling timed out; affected samples were skipped without reusing earlier images.");
          capture.warnings = [...warnings];
          return;
        }
        // Chromium can temporarily have no compositor surface during a real
        // navigation. Keep the gap explicit instead of duplicating old pixels.
        if (missingSurface(error)) {
          warnings.add("A screenshot was skipped while Chromium's compositor surface was unavailable during navigation.");
          return;
        }
        throw error;
      }
      const capturedAtEpochMs = Date.now();
      if (generation !== navigationGeneration || recoveringNavigation || page.url().startsWith("chrome-error:")) { adjacentDom.clear(); return; }
      const timestampMs = Math.max(1, Math.round((before + capturedAtEpochMs) / 2 - startedAt));
      let imageOnlyTimeout = false;
      let snapshotResult: Awaited<ReturnType<typeof readSnapshot>> | undefined;
      if (!imageOnlyRecovery) try {
        // The second snapshot can contain later DOM. Only matching bracket
        // endpoints may contribute geometry to this already captured image.
        snapshotResult = await commands.run(readSnapshot, Math.min(1500, deadline - Date.now()), lostContext);
      } catch (error) {
        adjacentDom.clear(); bracketHealthy = false;
        if (error instanceof CaptureCommandTimeout) {
          imageOnlyTimeout = true;
          warnings.add("DOM sampling timed out; affected screenshots contain image evidence only, without reused DOM geometry.");
        } else if (!lostContext(error)) throw error;
        else contextLost = true;
      }
      // Observer failures are not navigation transients, even though their
      // error message contains the word "target".
      const value = snapshotResult ? snapshotValue(snapshotResult) : undefined;
      if (generation !== navigationGeneration || recoveringNavigation || page.url().startsWith("chrome-error:")) { adjacentDom.clear(); return; }
      const afterSnapshot = value?.snapshot;
      const sameDocument = document === documentGeneration;
      const snapshot = sameDocument ? bracketDomSnapshot(beforeSnapshot, afterSnapshot) : undefined;
      const domObservation = describeDomObservation({ before: beforeSnapshot, after: afterSnapshot, bracket: snapshot,
        sameDocument, contextLost, recovery: imageOnlyRecovery, expiredPrecheck, postcheckTimeout: imageOnlyTimeout,
        screenshotStartedAt: before, captureStartedAt: startedAt });
      const omitted = (afterSnapshot?.regions.length ?? 0) - (snapshot?.regions.length ?? 0);
      if (omitted) { omittedRegions += omitted; warnings.add("DOM candidates appearing or changing across a screenshot were omitted instead of pairing later geometry with earlier pixels."); }
      if (typeof value?.title === "string") capture.pageTitle = value.title.trim().slice(0, 300);
      const id = `frame-${String(frames.length).padStart(4, "0")}`;
      await Bun.write(join(outputDir, `${id}.png`), Buffer.from(image.data, "base64"));
      const frame: SampleFrame = { id, timestampMs, capturedAtEpochMs, screenshot: `${id}.png`, ...viewport, regions: snapshot?.regions ?? [], labels: [], eventIds: [], domObservation,
        ...(snapshot ? { domSources: snapshot.domSources, domBeforeTimestampMs: Math.round(beforeSnapshot!.epochMs - startedAt), domTimestampMs: Math.round(snapshot.epochMs - startedAt),
          ...(shared ? { domBeforeReusedFromFrameId: shared.frameId } : {}) } : {}) };
      if (bracketHealthy && snapshot && afterSnapshot)
        adjacentDom.save(afterSnapshot, id, generation, document);
      else adjacentDom.clear();
      frames.push(frame);
      if (imageOnlyTimeout) domTimeouts++;
      if (imageOnlyRecovery) domRecoveryFrames++;
      if (afterSnapshot?.ready) {
        readyReached = true;
        events.push({ id: nextEventId(), type: "ready", timestampMs: afterSnapshot.epochMs - startedAt, detail: `Explicit ${config.ready.type} condition reached` });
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
      const delay = cadence.delay(Date.now(), deadline);
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, delay);
        wake = () => {
          // Events may advance the next periodic sample within a bounded
          // near-tick window; the 100ms start guard still limits pressure.
          if (!cadence.canWake(Date.now())) return;
          clearTimeout(timer); wake = undefined; resolve();
        };
      });
      if (Date.now() >= deadline) break;
      if (navigationError && (page.url() === "about:blank" || page.url().startsWith("chrome-error:"))) throw new Error(`Navigation failed: ${navigationError}`);
      await sample(delay === 0);
    }
    // Settle the navigation promise before disposing the browser.
    await navigation;
    if (page.isClosed() || targetCrashed) throw new Error("The capture target closed or crashed during observation.");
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
    if (screenshotTimeouts || domTimeouts) warnings.add(`Capture sampling timeouts: ${screenshotTimeouts} skipped screenshots; ${domTimeouts} image-only frames. Missing intervals were not reconstructed.`);
    if (domPreTimeouts) warnings.add(`DOM bracket precheck timeouts: ${domPreTimeouts} skipped sampling attempts; no screenshot or geometry was reused.`);
    if (domRecoveryFrames) warnings.add(`DOM precheck recovery captured ${domRecoveryFrames} fresh image-only frames after the unfinished command settled, without another DOM evaluation.`);
    if (omittedRegions) warnings.add(`DOM bracketing omitted ${omittedRegions} new or changed region observations. Moving elements remain available as screenshot pixels, without inferred intermediate DOM bounds.`);
    commands.checkFailure();
    let pageTitle = capture.pageTitle ?? "";
    try {
      if (commands.busy || Date.now() >= deadline) throw new CaptureCommandTimeout();
      const title = await commands.run(() => cdp.send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, { timeout: 0 }), Math.min(1000, deadline - Date.now()));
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
