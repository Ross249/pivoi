import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { defaultConfig } from "../src/config";
import type { Audit, SampleFrame } from "../src/types";

test("inactive inspectors and closed details render the latest audit only when opened", async () => {
  const parent = join(homedir(), "Downloads/lighthouse-gap-continuity/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "lazy-inspector-"));
  const template = (await Bun.file(new URL("../web/index.html", import.meta.url)).text()).match(/<template id="report-template">([\s\S]*?)<\/template>/)?.[1];
  if (!template) throw Error("Inspector template missing");
  const entry = join(directory, "fixture.ts");
  await writeFile(entry, `import {createInspector} from ${JSON.stringify(fileURLToPath(new URL("../web/inspector.ts", import.meta.url)))};
    const inspector=createInspector(document.getElementById('panel'),'desktop',()=>{});inspector.setActive(false);window.fixture={inspector};`);
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  if (!built.success) throw Error(built.logs.join("\n"));
  const script = await built.outputs[0].text();
  const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: "#3289b5" } }).png().toBuffer();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response(`<main id="panel">${template}</main><script type="module" src="/fixture.js"></script>`, { headers: { "Content-Type": "text/html" } });
    if (path === "/fixture.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
    if (path.includes("/frames/")) return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png" } });
    return new Response("Not found", { status: 404 });
  } });
  const frame = (index: number, revision = 0): SampleFrame => ({
    id: `f${index}`, timestampMs: index * 500, screenshot: `f${index}.png`, width: 100, height: 100, eventIds: [`event-${index}`], regions: [],
    labels: [{ frameId: `f${index}`, regionId: "target", name: `Target ${index}.${revision}`, type: "dom", bbox: { x: index * 10, y: 10, width: 20, height: 20 }, score: 3, reason: revision % 2 ? "motion" : "contrast", source: "jev" }],
    changes: Array.from({ length: index === 1 ? 511 : 3 }, (_, i) => ({ id: `c${index}-${revision}-${i}`, bbox: { x: i % 90, y: 10, width: index + 1, height: 2 }, changedPixels: 4, meanDelta: 40 })),
    analysis: "analyzed", diffResolution: { width: 100, height: 100 },
  });
  const audit = (index: number, revision = 0, id = "lazy-audit"): Audit => ({
    id, createdAt: new Date(0).toISOString(), config: { ...defaultConfig(), device: "desktop", url: "https://example.com" }, status: "recording", progress: "Fixture recording", annotations: [],
    capture: { frames: Array.from({ length: index + 1 }, (_, i) => frame(i, revision)), events: [{ id: `event-${index}`, type: "mutation", timestampMs: index * 500, detail: `Event ${index}.${revision}` }], finalUrl: "https://example.com", durationMs: 2000, viewport: { width: 100, height: 100 }, readyReached: false, warnings: [] },
    report: { cls: 0, model: "fixture", analyzedFrames: index + 1, notes: [`Note ${index}.${revision}`],
      timelines: [{ regionId: "target", name: `Timeline ${index}.${revision}`, firstAppearanceMs: 0, persistence: 1, samples: [{ frameId: `f${index}`, timestampMs: index * 500, score: 3, rank: 1, bbox: frame(index).labels[0].bbox }] }],
      diagnostics: [{ type: "appearance", timestampMs: index * 500, regionIds: ["target"], detail: `Diagnostic ${index}.${revision}` }] },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(), errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(String(server.url)); await page.waitForFunction(() => !!(window as any).fixture);
    const panel = page.locator("#panel");
    const update = (value: Audit) => page.evaluate(value => (window as any).fixture.inspector.update(value), value);
    const active = (value: boolean) => page.evaluate(value => (window as any).fixture.inspector.setActive(value), value);
    const waitFrame = (index: number) => page.waitForFunction(index => document.querySelector("#panel")?.getAttribute("data-frame-index") === String(index), index);
    const open = async (role: string, value: boolean) => {
      await panel.locator(`[data-role="${role}"]`).evaluate((element, value) => { (element as HTMLDetailsElement).open = value; }, value);
      await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
    };
    await update(audit(0)); await update(audit(1));
    expect(await panel.locator(".film-frame").count()).toBe(0); expect(await panel.locator(".metric").count()).toBe(0);
    await active(true); await waitFrame(1);
    expect(await panel.locator(".label-name").allTextContents()).toEqual(["Target 1.0"]);
    expect(await panel.locator('[data-role="change-count"]').textContent()).toBe("511");
    for (const role of ["frame-changes", "label-timelines", "diagnostics", "frame-events", "report-notes"]) expect(await panel.locator(`[data-role="${role}"] > *`).count()).toBe(0);
    for (const role of ["event-count", "timeline-count", "diagnostic-count"]) expect(await panel.locator(`[data-role="${role}"]`).textContent()).toBe("1");

    await update(audit(2)); await waitFrame(2);
    await panel.locator('[data-overlay-mode="changes"]').click();
    expect(await panel.locator(".change-item").count()).toBe(3);
    expect(await panel.locator(".change-item").first().getAttribute("title")).toContain("3 × 2");
    await panel.locator(".change-item").first().click(); expect(await panel.locator(".change-item.selected").count()).toBe(1);
    await panel.locator('[data-overlay-mode="focus"]').click();
    await panel.locator(".label-item").click(); expect(await panel.locator(".label-reason").textContent()).toContain("contrast");
    expect(await panel.locator(".focus-box").evaluate(element => (element as HTMLElement).style.left)).toBe("20%");
    for (const role of ["timeline-disclosure", "diagnostics-disclosure", "events-disclosure", "tip"]) await open(role, true);
    await panel.locator('[data-role="report-notes"]').evaluate(element => { element.closest("details")!.open = true; });
    await panel.locator('[data-role="report-notes"]').getByText("Note 2.0", { exact: true }).waitFor();
    expect(await panel.locator(".timeline-name").textContent()).toContain("Timeline 2.0");
    expect(await panel.locator(".diagnostic-content strong").getAttribute("title")).toBe("Diagnostic 2.0");
    expect(await panel.locator(".event-item").getAttribute("title")).toContain("Event 2.0");
    await update(audit(2, 1));
    expect(await panel.locator(".label-reason").textContent()).toContain("motion");
    expect(await panel.locator(".timeline-name").textContent()).toContain("Timeline 2.1");
    expect(await panel.locator(".diagnostic-content strong").getAttribute("title")).toBe("Diagnostic 2.1");
    for (const role of ["timeline-disclosure", "diagnostics-disclosure", "events-disclosure", "tip"]) await open(role, false);
    await update(audit(2, 2));
    expect(await panel.locator(".timeline-name").textContent()).toContain("Timeline 2.1");
    expect(await panel.locator(".event-item").getAttribute("title")).toContain("Event 2.1");
    for (const role of ["timeline-disclosure", "diagnostics-disclosure", "events-disclosure", "tip"]) await open(role, true);
    expect(await panel.locator(".timeline-name").textContent()).toContain("Timeline 2.2");
    expect(await panel.locator(".event-item").getAttribute("title")).toContain("Event 2.2");
    await panel.locator('[data-role="report-notes"]').getByText("Note 2.2", { exact: true }).waitFor();

    await active(false); const completed = audit(3); completed.status = "complete"; await update(completed);
    expect(await panel.getAttribute("data-frame-index")).toBe("2");
    await active(true); await waitFrame(3); expect(await panel.locator('[data-role="annotate"]').isEnabled()).toBe(true);
    expect(await panel.locator(".timeline-name").textContent()).toContain("Timeline 3.0");
    await active(false); const failed = audit(3); failed.status = "failed"; failed.error = "Latest hidden failure"; await update(failed); await active(true);
    expect(await panel.locator('[data-role="state-message"]').textContent()).toBe("Latest hidden failure");
    expect(await panel.locator('[data-role="report-content"]').isHidden()).toBe(true);
    await active(false); const replacement = audit(0, 3, "replacement"); replacement.status = "complete"; await update(replacement); await active(true); await waitFrame(0);
    expect(await panel.locator('[data-role="frame-image"]').getAttribute("src")).toContain("/replacement/");
    expect(await panel.locator(".label-name").textContent()).toBe("Target 0.3");
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await server.stop(true); await rm(directory, { recursive: true, force: true }); }
}, 30_000);
