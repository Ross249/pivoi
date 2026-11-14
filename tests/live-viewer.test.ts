import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import homepage from "../web/index.html";
import { defaultConfig } from "../src/config";
import type { Audit, AuditPair, SampleFrame } from "../src/types";

test("live viewer advances only after local preparation and keeps manual history or pending selections pinned", async () => {
  const parent = join(homedir(), "Downloads/lighthouse-vai-live-samples/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "viewer-"));
  const screenshot = join(directory, "fixture.png");
  await sharp({ create: { width: 100, height: 100, channels: 3, background: "#e8f3fc" } }).png().toFile(screenshot);
  const now = Date.now();
  const frame = (index: number, ready: boolean): SampleFrame => ({
    id: `f${index}`, timestampMs: index * 500, screenshot: `f${index}.png`, width: 100, height: 100,
    capturedAtEpochMs: now + index * 500, eventIds: [],
    regions: [{ id: "target", name: "Measured target", ...(index === 5 ? { type: "visual-region", kind: "image-patch" } as const : { type: "dom", kind: "control", tag: "button", selector: "#target" } as const), bbox: { x: 10, y: 10, width: 30, height: 30 } }],
    labels: ready ? [{ frameId: `f${index}`, regionId: "target", name: "Measured target", type: index === 5 ? "visual-region" : "dom", bbox: { x: 10, y: 10, width: 30, height: 30 }, score: 3, reason: "contrast", source: "jev",
      ...(index ? { tracking: { mode: "held", sourceFrameId: "f0", sourceTimestampMs: 0,
        ...(index === 5 ? { domEvidence: "unavailable", pixelReferenceFrameId: "f4" } as const : {}) } as const } : {}) }] : [],
    liveAnalysis: { queuedAtEpochMs: now + index * 500, state: "pending" },
    ...(ready ? { analysis: index ? "tracked" as const : "analyzed" as const, changes: [], visualChange: 0, diffResolution: { width: 100, height: 100 } } : {}),
  });
  const makeAudit = (device: "desktop" | "mobile", id: string): Audit => ({
    id, createdAt: new Date(now).toISOString(), config: { ...defaultConfig(), device, url: "https://example.com" },
    status: "recording", progress: "Fixture recording", annotations: [],
    capture: { frames: [frame(0, true), frame(1, true)], events: [], finalUrl: "https://example.com", durationMs: 500,
      startedAtEpochMs: now, viewport: { width: 100, height: 100 }, readyReached: false, warnings: [] },
    report: { cls: 0, timelines: [], diagnostics: [], analyzedFrames: 1, model: "fixture", notes: [] },
  });
  const pair: AuditPair = { id: "viewer-fixture", createdAt: new Date(now).toISOString(), audits: {
    desktop: makeAudit("desktop", "fixture-desktop"), mobile: makeAudit("mobile", "fixture-mobile"),
  } };
  const listeners = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const encoder = new TextEncoder();
  const emit = () => {
    const audit = pair.audits.desktop;
    for (const listener of listeners.get(audit.id) ?? []) listener.enqueue(encoder.encode(`data: ${JSON.stringify(audit)}\n\n`));
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, development: false, routes: { "/": homepage },
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/config") return Response.json({ jevConfigured: true, defaults: defaultConfig() });
      if (path === `/api/audit-pairs/${pair.id}`) return Response.json(pair);
      const audit = Object.values(pair.audits).find(value => path.startsWith(`/api/audits/${value.id}/`));
      if (audit && path.endsWith("/events")) {
        let listener: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            listener = controller;
            if (!listeners.has(audit.id)) listeners.set(audit.id, new Set());
            listeners.get(audit.id)!.add(controller);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(audit)}\n\n`));
          },
          cancel() { listeners.get(audit.id)?.delete(listener); },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
      }
      if (audit && path.includes("/frames/")) return new Response(Bun.file(screenshot));
      return new Response("Not found", { status: 404 });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${server.url}?pair=${pair.id}`, { waitUntil: "domcontentloaded" });
    const panel = page.locator("#report-panel-desktop");
    const selected = () => panel.getAttribute("data-frame-index");
    const waitForIndex = async (index: number) => {
      await page.waitForFunction(index => document.querySelector("#report-panel-desktop")?.getAttribute("data-frame-index") === String(index), index);
    };
    const append = async (index: number) => {
      pair.audits.desktop.capture!.frames.push(frame(index, false)); emit();
      await panel.locator(`.film-frame[data-index="${index}"]`).waitFor();
    };
    const prepare = (index: number) => {
      pair.audits.desktop.capture!.frames[index] = frame(index, true);
      pair.audits.desktop.report!.notes = [`Fixture prepared ${index}`];
      emit();
    };
    await waitForIndex(1);
    const previousImage = await panel.locator('[data-role="frame-image"]').getAttribute("src");
    await append(2);
    expect(await selected()).toBe("1");
    expect(await panel.locator('[data-role="frame-image"]').getAttribute("src")).toBe(previousImage);
    expect(await panel.locator(".focus-box").count()).toBe(1);
    prepare(2); await waitForIndex(2);
    expect(await panel.locator(".focus-box").count()).toBe(1);

    await panel.locator('.film-frame[data-index="0"]').click(); await waitForIndex(0);
    await append(3); prepare(3);
    // Notes are lazy: explicitly open both disclosures before observing their
    // live update while the screenshot selection remains pinned to history.
    await panel.locator('[data-role="tip"]').evaluate(element => { (element as HTMLDetailsElement).open = true; });
    await panel.locator('[data-role="report-notes"]').evaluate(element => { element.closest("details")!.open = true; });
    await panel.locator('[data-role="report-notes"]').getByText("Fixture prepared 3", { exact: true }).waitFor({ state: "attached" });
    expect(await selected()).toBe("0");
    await panel.locator('[data-role="follow-live"]').click(); await waitForIndex(3);

    await append(4);
    await panel.locator('.film-frame[data-index="4"]').click(); await waitForIndex(4);
    expect(await panel.locator(".focus-box").count()).toBe(0);
    expect(await panel.locator('[data-role="sample-status"]').textContent()).toContain("Preparing this sample");
    await append(5);
    expect(await selected()).toBe("4");
    prepare(4);
    await page.waitForFunction(() => document.querySelector('#report-panel-desktop [data-role="sample-status"]')?.textContent?.includes("Waiting for analysis") && document.querySelectorAll("#report-panel-desktop .focus-box").length === 1);
    expect(await selected()).toBe("4");
    await panel.locator('[data-role="follow-live"]').click(); await waitForIndex(4);
    prepare(5); await waitForIndex(5);
    expect(await panel.locator(".focus-box").count()).toBe(1);
    expect(await panel.locator(".label-tracking").textContent()).toBe("Pixels only · DOM unavailable");
    expect(await panel.locator(".label-tracking").isVisible()).toBe(true);
    for (const selector of [".label-item", ".focus-box"]) {
      const title = await panel.locator(selector).getAttribute("aria-label");
      expect(title).toContain("Pixels only · DOM unavailable");
      expect(title).toContain("held from 0.00s"); expect(title).toContain("contrast"); expect(title).not.toContain("#target");
    }
    await panel.locator(".label-item").click();
    expect(await panel.locator(".label-reason").textContent()).toContain("Pixels only · DOM unavailable");
    expect(await panel.locator(".label-selector").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
