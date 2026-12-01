import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import { chromium } from "playwright-core";
import sharp from "sharp";
import {
  auditReportSchema,
  createAuditReport,
  deviceReportSchema,
  failure,
  frameId,
  pixelCoord,
  saliencyMapSchema,
  success,
  traceEntrySchema,
  type DeviceReport,
  type TraceEntry,
} from "@pivoi/contracts";
import { renderFilmstrip } from "./src/filmstrip.ts";
import { buildFilmstripMark, buildGazeSketch } from "./src/gaze-sketch.ts";
import { renderHtml } from "./src/html.ts";
import { readReport, renderStatechart, writeAuditReports } from "./src/index.ts";

async function sampleReport(): Promise<DeviceReport> {
  const png = (await sharp({ create: { width: 320, height: 200, channels: 3, background: "#f5f6fa" } }).png().toBuffer()).toString("base64");
  const candidate = {
    frameId: 1,
    selector: "#help-bubble",
    label: "Chat </script><img src=x onerror=alert(1)>",
    role: "button" as const,
    rect: { x: 2, y: 10, width: 80, height: 40 },
    point: { x: 5, y: 30 },
    saliency: 0.9,
    motion: 0.5,
    interactive: true,
    pendingHydration: false,
  };
  return deviceReportSchema.parse({
    device: "desktop",
    url: "https://example.test/?q=<script>alert(1)</script>",
    viewport: { width: 320, height: 200 },
    durationMs: 400,
    ttiMs: 350,
    captureEnd: "QUIET",
    mode: "off",
    saliencyModel: "heuristic",
    modelId: "jev-test",
    frames: [
      {
        frameId: 1,
        timestampMs: 100,
        focus: candidate,
        candidates: [candidate],
        confidence: 0.82,
        source: "local",
        attribution: "PERIPHERAL_MOTION_DISTRACTION",
        screenshot: png,
        map: { columns: 2, rows: 1, values: [0.2, 0.8] },
        pixelChange: 0.1,
        motionPeak: 0.5,
        staticPeak: 0.8,
        entropy: 0.72,
        staleDom: false,
        observation: { beforeBlank: false, change: 0.1, peak: 0.5 },
        staticReferenceFrame: null,
        dom: null,
        qualityFlags: [],
      },
    ],
    captureEvents: [],
    shifts: [],
    hijacks: [
      {
        timestampMs: 100,
        frameId: 1,
        selector: "#help-bubble",
        category: "PERIPHERAL_MOTION_DISTRACTION",
        distance: 120,
      },
    ],
    findings: [],
    anomalies: [
      {
        code: "PERIPHERAL_MOTION_DISTRACTION",
        frameId: 1,
        timestampMs: 100,
        selector: "#help-bubble",
        magnitude: 0.5,
      },
      {
        code: "SECTION_COLOR_DISCONTINUITY",
        frameId: 1,
        timestampMs: 100,
        selector: "#sec-b",
        magnitude: 42,
      },
    ],
    metrics: {
      pCLS: 0,
      rawCLS: 0,
      TTFA: 100,
      AHI: 0,
      churn: 1,
      closedLoopDistance: 0,
      hijackCount: 1,
      focalDeadGazeMs: 0,
      focalDeadGazeSelector: null,
      entropy: [{ frameId: 1, timestampMs: 100, bits: 0.72 }],
    },
    degradations: [
      { code: "JEV_TIMEOUT_FALLBACK_USED", message: "The Jev deadline elapsed and local arbitration completed the frame." },
    ],
  });
}

const sampleTrace: TraceEntry[] = [
  { phase: "CAPTURING", action: "begin", timestampMs: 0, frameId: null, frameTimestampMs: null, domTimestampMs: null, staleDom: false, buffered: 0 },
  { phase: "DRAINING", action: "drain", timestampMs: 100, frameId: null, frameTimestampMs: null, domTimestampMs: null, staleDom: false, buffered: 1 },
  { phase: "SCORING", action: "score", timestampMs: 120, frameId: null, frameTimestampMs: null, domTimestampMs: null, staleDom: false, buffered: 1 },
  { phase: "DONE", action: "complete", timestampMs: 160, frameId: null, frameTimestampMs: null, domTimestampMs: null, staleDom: false, buffered: 1 },
].map(entry => traceEntrySchema.parse(entry));

test("REP-1 renderHtml exposes degradation codes, deduplicates same-frame hijack anomalies, and escapes untrusted text", async () => {
  const report = await sampleReport();
  const html = renderHtml(createAuditReport({ desktop: { status: "ok", report } }));
  assert.ok(html.includes('heuristic saliency · local (no Jev)'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"));
  assert.ok(html.includes("<code>JEV_TIMEOUT_FALLBACK_USED</code>"), "Degradation code must be rendered in report.html.");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    assert.match(await page.title(), /Pivoi/u);
    assert.equal(await page.locator("#focus").textContent(), report.frames[0]!.focus!.label);
    assert.equal(await page.locator('[onerror]').count(), 0);
    assert.equal(await page.locator('button[data-frame="1"]').count(), 2,
      "Overlapping hijack and anomaly on the same frame and category must not duplicate events.");
    assert.equal(await page.locator(".seek-pip").count(), 2);
  } finally { await browser.close(); }
});

test("REP-2 renderStatechart and renderFilmstrip produce valid evidence artifacts", async () => {
  const chart = renderStatechart(sampleTrace);
  assert.ok(chart.startsWith("stateDiagram-v2\n"));
  assert.ok(chart.includes("INIT --> CAPTURING"));
  assert.ok(chart.includes("DONE --> [*]"));
  const report = await sampleReport();
  const png = await renderFilmstrip(report);
  const meta = await sharp(png).metadata();
  assert.equal(meta.format, "png");
  assert.ok((meta.width ?? 0) >= 260 && (meta.height ?? 0) >= 160);
});

test("REP-7 the offline device switch changes metrics, viewport and playback data together", async () => {
  const desktop = await sampleReport();
  const mobile = deviceReportSchema.parse({ ...desktop, device: "mobile", url: "https://m.example.test/report", viewport: { width: 412, height: 839 },
    metrics: { ...desktop.metrics, TTFA: 37 }, frames: desktop.frames.map(frame => ({ ...frame, focus: null })) });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ offline: true });
    const page = await context.newPage();
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } })));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await page.locator("#heat-switch").click();
    for (const [name, expected] of [["Mobile", mobile], ["Desktop", desktop], ["Mobile", mobile]] as const) {
      const button = page.getByRole("button", { name: new RegExp(name, "u") });
      await button.click();
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator("#audited-url").getAttribute("href"), expected.url);
      assert.deepEqual(await page.locator("#studio-kpis .kpi-label").allTextContents(), ["TTFA", "pCLS", "HJ", "Gaze"]);
      assert.equal(await page.locator(".stat dd").first().textContent(), `${expected.metrics.TTFA} ms`);
      assert.equal(await page.locator("#focus").textContent(), expected.frames[0]?.focus?.label ?? "No focus observed");
      assert.equal(await page.locator("#overlay").getAttribute("viewBox"), `0 0 ${expected.viewport.width} ${expected.viewport.height}`);
      assert.equal(await page.locator(".device-shell").evaluate(shell => shell.getAnimations().length), 0);
      assert.equal(await page.locator(".device-bezel").evaluate(el => getComputedStyle(el, "::after").content), "none");
      assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
      assert.equal(await page.locator("#heat").isHidden(), true);
    }
    const desktopFailure = { code: "TARGET_GONE" as const, message: 'Desktop </script><img src=x onerror=alert(1)> failed' };
    await page.setContent(renderHtml(createAuditReport({
      desktop: { status: "error", error: desktopFailure }, mobile: { status: "ok", report: mobile },
    })));
    assert.equal(await page.locator("#stage-card").getAttribute("data-device"), "mobile");
    assert.equal(await page.locator("#overlay").getAttribute("viewBox"), "0 0 412 839");
    assert.equal(await page.locator(".failure-banner").getAttribute("aria-label"), "desktop capture failed");
    assert.ok((await page.locator(".failure-banner").textContent())?.includes(desktopFailure.message));
    assert.equal(await page.locator("[onerror]").count(), 0);
    assert.equal(await page.locator("button[data-device]").count(), 0);
    await page.setContent(renderHtml(createAuditReport({ mobile: { status: "ok", report: mobile } })));
    assert.equal(await page.locator("#stage-card").getAttribute("data-device"), "mobile");
    assert.equal(await page.locator(".failure-banner").count(), 0);
  } finally { await browser.close(); }
});

test("REP-3 writeAuditReports and readReport round-trip one device, failure evidence, and reject output collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-reporter-"));
  try {
    const report = await sampleReport();
    const audits = { desktop: { report: success(report), trace: sampleTrace } };
    const expected = createAuditReport({ desktop: { status: "ok", report } });
    const htmlFile = join(root, "2026-11-27_10-00-00_example.test.html");
    assert.equal((await writeAuditReports(htmlFile, audits)).ok, true);
    assert.deepEqual(await readdir(root), ["2026-11-27_10-00-00_example.test.html"]);
    assert.deepEqual(await readReport(htmlFile), { ok: true, value: expected });
    const fileCollision = await writeAuditReports(htmlFile, audits);
    assert.equal(fileCollision.ok, false);
    if (!fileCollision.ok) assert.equal(fileCollision.error.code, "REPORT_WRITE_FAILED");

    const htmlOnlyDir = join(root, "html-only-dir");
    assert.equal((await writeAuditReports(htmlOnlyDir, audits)).ok, true);
    assert.deepEqual(await readdir(htmlOnlyDir), ["report.html"]);
    assert.deepEqual(await readReport(htmlOnlyDir), { ok: true, value: expected });

    const failedAudits = { desktop: { report: failure<DeviceReport>("TARGET_GONE", "Crashed"), trace: sampleTrace } };
    const expectedFailure = createAuditReport({ desktop: { status: "error", error: { code: "TARGET_GONE", message: "Crashed" } } });
    const failedHtml = join(root, "2026-11-27_10-00-01_example.test.html");
    const savedFailedHtml = await writeAuditReports(failedHtml, failedAudits);
    assert.ok(savedFailedHtml.ok);
    assert.ok(savedFailedHtml.value.endsWith(".error.json"));
    assert.deepEqual(await readReport(savedFailedHtml.value), { ok: true, value: expectedFailure });

    const out = join(root, "run-1");
    assert.equal((await writeAuditReports(out, audits, { artifacts: true })).ok, true);
    assert.deepEqual((await readdir(out)).sort(), ["data", "report.html"]);
    for (const file of ["report.html", "data/report.json", "data/scanpath-filmstrip.png", "data/desktop-statechart.mmd", "data/desktop-state-trace.jsonl"]) {
      assert.ok((await stat(join(out, file))).size > 0, `Expected nonempty ${file}`);
    }
    assert.deepEqual(await readReport(join(out, "data", "report.json")), { ok: true, value: expected });
    assert.deepEqual(await readReport(out), { ok: true, value: expected });
    const collision = await writeAuditReports(out, audits, { artifacts: true });
    assert.equal(collision.ok, false);
    if (!collision.ok) assert.equal(collision.error.code, "REPORT_WRITE_FAILED");

    const failedDir = join(root, "failed-1");
    const failed = await writeAuditReports(failedDir, failedAudits, { artifacts: true });
    assert.ok(failed.ok);
    assert.deepEqual((await readdir(failedDir)).sort(), ["data", "error.json"]);
    assert.deepEqual(await readReport(failed.value), { ok: true, value: expectedFailure });
    assert.ok((await stat(join(failedDir, "data", "desktop-statechart.mmd"))).size > 0);
    assert.ok((await stat(join(failedDir, "data", "desktop-state-trace.jsonl"))).size > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("REP-10 writeAuditReports round-trips successful, partial, mobile-only and failed audits through one schema", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-reporter-dual-"));
  try {
    const desktop = await sampleReport();
    const mobile = deviceReportSchema.parse({
      ...desktop, device: "mobile", viewport: { width: 412, height: 839 }, metrics: { ...desktop.metrics, TTFA: 180 },
    });
    const audits = {
      desktop: { report: success(desktop), trace: sampleTrace },
      mobile: { report: success(mobile), trace: sampleTrace },
    };
    const expected = createAuditReport({ desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } });
    const singleFile = join(root, "2026-11-27_10-00-00_example.test.html");
    assert.equal((await writeAuditReports(singleFile, audits)).ok, true);
    assert.deepEqual(await readdir(root), ["2026-11-27_10-00-00_example.test.html"]);
    assert.deepEqual(await readReport(singleFile), { ok: true, value: expected });
    const html = await readFile(singleFile, "utf8");
    assert.equal((html.match(/<script type="application\/json"/gu) ?? []).length, 1);
    assert.ok(!html.includes('id="mobile-data"') && !html.includes('id="notice-data"'));

    const partialAudits = { ...audits, mobile: { report: failure<DeviceReport>("TARGET_GONE", "Mobile crashed"), trace: sampleTrace } };
    const partialExpected = createAuditReport({
      desktop: { status: "ok", report: desktop }, mobile: { status: "error", error: { code: "TARGET_GONE", message: "Mobile crashed" } },
    });
    const partialFile = join(root, "2026-11-27_10-00-01_example.test.html");
    assert.equal((await writeAuditReports(partialFile, partialAudits)).ok, true);
    assert.deepEqual(await readReport(partialFile), { ok: true, value: partialExpected });

    const bothDir = join(root, "both-ok");
    assert.equal((await writeAuditReports(bothDir, audits, { artifacts: true })).ok, true);
    assert.deepEqual((await readdir(bothDir)).sort(), ["data", "report.html"]);
    assert.deepEqual((await readdir(join(bothDir, "data"))).sort(), [
      "desktop-state-trace.jsonl", "desktop-statechart.mmd", "mobile-state-trace.jsonl", "mobile-statechart.mmd",
      "report.json", "scanpath-filmstrip.png",
    ]);
    const audit = auditReportSchema.parse(JSON.parse(await readFile(join(bothDir, "data", "report.json"), "utf8")));
    assert.deepEqual(audit, expected);
    assert.deepEqual(await readReport(bothDir), { ok: true, value: expected });
    const [singleDesktopMeta, singleMobileMeta, combinedMeta] = await Promise.all([
      sharp(await renderFilmstrip(desktop)).metadata(), sharp(await renderFilmstrip(mobile)).metadata(),
      sharp(join(bothDir, "data", "scanpath-filmstrip.png")).metadata(),
    ]);
    assert.equal(combinedMeta.format, "png");
    assert.equal(combinedMeta.width, Math.max(singleDesktopMeta.width ?? 0, singleMobileMeta.width ?? 0));
    assert.ok((combinedMeta.height ?? 0) > (singleDesktopMeta.height ?? 0) + (singleMobileMeta.height ?? 0),
      "Combined filmstrip must stack desktop and mobile strips with labeled section headers.");

    const partialDir = join(root, "partial");
    assert.equal((await writeAuditReports(partialDir, partialAudits, { artifacts: true })).ok, true);
    assert.deepEqual((await readdir(partialDir)).sort(), ["data", "report.html"]);
    assert.deepEqual(await readReport(join(partialDir, "data", "report.json")), { ok: true, value: partialExpected });

    const mobileFile = join(root, "mobile.html");
    assert.equal((await writeAuditReports(mobileFile, { mobile: audits.mobile })).ok, true);
    assert.deepEqual(await readReport(mobileFile), {
      ok: true, value: createAuditReport({ mobile: { status: "ok", report: mobile } }),
    });

    const allFailedDir = join(root, "all-failed");
    const allFailed = await writeAuditReports(allFailedDir, {
      desktop: { report: failure<DeviceReport>("TARGET_GONE", "Desktop crashed"), trace: sampleTrace },
      mobile: { report: failure<DeviceReport>("CAPTURE_HARD_TIMEOUT", "Mobile timed out"), trace: sampleTrace },
    }, { artifacts: true });
    assert.ok(allFailed.ok);
    assert.deepEqual((await readdir(allFailedDir)).sort(), ["data", "error.json"]);
    assert.deepEqual(await readReport(allFailed.value), {
      ok: true,
      value: createAuditReport({
        desktop: { status: "error", error: { code: "TARGET_GONE", message: "Desktop crashed" } },
        mobile: { status: "error", error: { code: "CAPTURE_HARD_TIMEOUT", message: "Mobile timed out" } },
      }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("REP-4 renderFilmstrip blends dense 15-frame saliency heatmaps without SVG rect bottleneck", async () => {
  const png = (await sharp({ create: { width: 412, height: 839, channels: 3, background: "#ffffff" } }).png().toBuffer()).toString("base64");
  const columns = 36, rows = 48;
  const values: number[] = Array.from({ length: columns * rows }, (_, i) => ((i % columns) >= 18 ? 1 : 0));
  const total = values.reduce((a, b) => a + b, 0);
  const normalized = values.map(v => v / total);
  const report = deviceReportSchema.parse({
    ...(await sampleReport()),
    viewport: { width: 412, height: 839 },
    durationMs: 1500,
    ttiMs: 1500,
    frames: Array.from({ length: 15 }, (_, index) => ({
      frameId: index + 1,
      timestampMs: 100 * (index + 1),
      focus: null,
      candidates: [],
      confidence: 0,
      source: "local",
      attribution: "NORMAL",
      screenshot: png,
      map: { columns, rows, values: normalized },
      pixelChange: 0,
      motionPeak: 0,
      staticPeak: 0.5,
      entropy: 9.5,
      staleDom: false,
      observation: { beforeBlank: false, change: 0, peak: 0 },
      staticReferenceFrame: null,
      dom: null,
      qualityFlags: [],
    })),
    hijacks: [],
    anomalies: [],
    findings: [],
    metrics: {
      pCLS: 0, rawCLS: 0, TTFA: null, AHI: 0, churn: 1, closedLoopDistance: 0,
      hijackCount: 0, focalDeadGazeMs: 0, focalDeadGazeSelector: null,
      entropy: Array.from({ length: 15 }, (_, index) => ({ frameId: index + 1, timestampMs: 100 * (index + 1), bits: 9.5 })),
    },
  });
  const start = performance.now();
  const buffer = await renderFilmstrip(report);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1500, `Expected fast 15-frame filmstrip render (<1500ms), took ${Math.round(elapsed)}ms.`);
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 15 * (260 + 12) + 12);
  const tileLeft = 12 + Math.floor((260 - 110) / 2);
  const coldOffset = (100 * info.width + (tileLeft + 15)) * info.channels;
  const hotOffset = (100 * info.width + (tileLeft + 85)) * info.channels;
  assert.equal(data[coldOffset], 255, "Cold left half of white tile must stay untinted.");
  assert.equal(data[coldOffset + 2], 255);
  assert.ok((data[hotOffset] ?? 0) > (data[hotOffset + 2] ?? 0) + 40, "Hot right half must show orange saliency tint.");
});

test("REP-6 HTML and filmstrip show the same cold, secondary, medium and peak heat on a white tile", async () => {
  const report = await sampleReport();
  const levels = [0.06, 0.084, 0.216, 0.65, 1];
  const total = levels.reduce((a, b) => a + b, 0);
  const frame = report.frames[0]!;
  const white = await sharp({ create: { width: 320, height: 200, channels: 3, background: "white" } }).png().toBuffer();
  frame.screenshot = white.toString("base64");
  frame.map = saliencyMapSchema.parse({ columns: levels.length, rows: 1, values: levels.map(v => v / total) });
  const { data, info } = await sharp(await renderFilmstrip(report)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report } })));
    const htmlPixels = await page.locator("canvas#heat").evaluate(canvas => {
      if (!(canvas instanceof HTMLCanvasElement)) throw new Error("Missing heat canvas");
      const ctx = canvas.getContext("2d")!;
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return Array.from(ctx.getImageData(0, 0, canvas.width, 1).data);
    });
    const pixels = levels.map((_, i) => {
      const offset = ((12 + 80) * info.width + 12 + (i + 0.5) * 260 / levels.length) * 3;
      const rgb = [...data.subarray(offset, offset + 3)];
      rgb.forEach((value, channel) => assert.ok(Math.abs(value - htmlPixels[4 * i + channel]!) <= 2,
        `Cell ${i}: filmstrip ${rgb} vs HTML ${htmlPixels.slice(4 * i, 4 * i + 3)}`));
      return rgb;
    });
    const [cold, faint, cool, yellow, hot] = pixels;
    assert.deepEqual(cold, [255, 255, 255]);
    assert.ok(faint![0]! < faint![2]! && cool![0]! < faint![0]!, "Secondary cyan survives and fades with the signal.");
    assert.ok(yellow![0]! > yellow![2]! && yellow![1]! > yellow![2]!);
    assert.ok(hot![0]! > hot![1]! && hot![1]! < yellow![1]!);
    frame.map = saliencyMapSchema.parse({ columns: 2, rows: 1, values: [0.5, 0.5] });
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report } })));
    assert.equal(await page.locator("canvas#heat").evaluate(canvas => (canvas as HTMLCanvasElement)
      .getContext("2d")!.getImageData(0, 0, 1, 1).data[3]), 0, "A blank frame's uniform fallback has no hot spot.");
    frame.map = saliencyMapSchema.parse({ columns: 2, rows: 1, values: [0.5 + 1e-12, 0.5 - 1e-12] });
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report } })));
    assert.equal(await page.locator("canvas#heat").evaluate(canvas => (canvas as HTMLCanvasElement)
      .getContext("2d")!.getImageData(0, 0, 1, 1).data[3]), 0, "Near-uniform floating-point noise must not tint an entire frame red.");
    frame.map = saliencyMapSchema.parse({ columns: 3, rows: 1, values: [0.06, 0.12, 1].map(v => v / 1.18) });
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report } })));
    const alphas = await page.locator("canvas#heat").evaluate(canvas => {
      const d = (canvas as HTMLCanvasElement).getContext("2d")!.getImageData(0, 0, 3, 1).data;
      return [d[3]!, d[7]!, d[11]!];
    });
    assert.equal(alphas[0], 0, "Cold cell <=0.07 stays transparent.");
    assert.deepEqual(alphas, [0, 8, 148], "Studio heat opacity rises linearly from the noise floor to its 58% peak.");
  } finally {
    await browser.close();
  }
});

test("REP-5 renderFilmstrip clips and width-truncates long CJK captions so text never bleeds into adjacent tiles", async () => {
  const base = await sampleReport();
  const cjkLabel = "事業成長を支える金融インフラ。決済から組込み型金融、エージェンティックコマースまで完全対応";
  const frame0 = {
    ...base.frames[0]!,
    frameId: 1,
    timestampMs: 100,
    focus: { ...base.frames[0]!.focus!, frameId: 1, label: cjkLabel },
    candidates: [{ ...base.frames[0]!.focus!, frameId: 1, label: cjkLabel }],
  };
  const frame1 = {
    ...base.frames[0]!,
    frameId: 2,
    timestampMs: 250,
    focus: { ...base.frames[0]!.focus!, frameId: 2, label: cjkLabel },
    candidates: [{ ...base.frames[0]!.focus!, frameId: 2, label: cjkLabel }],
  };
  const report = deviceReportSchema.parse({
    ...base,
    frames: [frame0, frame1],
    hijacks: [],
    anomalies: [],
    findings: [],
    metrics: {
      ...base.metrics,
      hijackCount: 0,
      entropy: [
        { frameId: 1, timestampMs: 100, bits: 0.72 },
        { frameId: 2, timestampMs: 250, bits: 0.72 },
      ],
    },
  });
  const buffer = await renderFilmstrip(report);
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  const tileWidth = 260, gutter = 12;
  const tileHeight = Math.round(Math.min(224, tileWidth * report.viewport.height / report.viewport.width));
  const gutterStart = gutter + tileWidth;
  const gutterEnd = gutterStart + gutter;
  const labelTop = tileHeight + gutter;
  let leaked = 0;
  for (let y = labelTop; y < info.height; y++) {
    for (let x = gutterStart; x < gutterEnd; x++) {
      const o = (y * info.width + x) * info.channels;
      if (data[o] !== 0x14 || data[o + 1] !== 0x27 || data[o + 2] !== 0x2e) leaked++;
    }
  }
  assert.equal(leaked, 0, `CJK caption bled ${leaked} pixels into the inter-tile gutter.`);
});

test("REP-8 gaze overlay does not draw an active focus beacon on a frame with no focus", async () => {
  const base = await sampleReport();
  const frame0 = { ...base.frames[0]!, frameId: 1, timestampMs: 100 };
  const frame1 = { ...base.frames[0]!, frameId: 2, timestampMs: 250, focus: null, confidence: 0, attribution: "NORMAL" as const };
  const report = deviceReportSchema.parse({
    ...base,
    frames: [frame0, frame1],
    hijacks: [],
    anomalies: [],
    findings: [],
    metrics: {
      ...base.metrics,
      hijackCount: 0,
      entropy: [
        { frameId: 1, timestampMs: 100, bits: 0.72 },
        { frameId: 2, timestampMs: 250, bits: 0.72 },
      ],
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(renderHtml(createAuditReport({ desktop: { status: "ok", report } })));
    assert.deepEqual(
      await page.locator("#overlay [data-gaze-node]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-gaze-node"))),
      ["active"],
      "Focused frame must render the active focus beacon.",
    );
    await page.locator("#timeline").fill("1");
    await page.locator("#timeline").dispatchEvent("input");
    assert.equal(await page.locator("#focus").textContent(), "No focus observed");
    assert.deepEqual(
      await page.locator("#overlay [data-gaze-node]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-gaze-node"))),
      ["history"],
      "Unfocused frame must demote prior trail points to history and omit the active beacon.",
    );
  } finally {
    await browser.close();
  }
});

test("REP-9 hand-drawn gaze sketch separates active, historical, and hijack shapes, splits return loops, and collapses dwells", () => {
  const base = deviceReportSchema.parse({
    device: "desktop",
    url: "https://example.test/",
    viewport: { width: 1440, height: 900 },
    durationMs: 1200,
    ttiMs: 1000,
    captureEnd: "QUIET",
    mode: "off",
    saliencyModel: "heuristic",
    modelId: "jev-test",
    frames: [
      { id: 1, t: 100, x: 220, y: 240, label: "Hero", attr: "NORMAL" as const },
      { id: 2, t: 300, x: 1120, y: 120, label: "Banner", attr: "CLS_HIJACK" as const },
      { id: 3, t: 550, x: 720, y: 460, label: "Headline", attr: "NORMAL" as const },
      { id: 4, t: 750, x: 1040, y: 740, label: "Card", attr: "NORMAL" as const },
      { id: 5, t: 950, x: 720, y: 460, label: "Headline", attr: "NORMAL" as const },
      { id: 6, t: 1100, x: 721, y: 460, label: "Headline", attr: "NORMAL" as const },
    ].map(step => {
      const candidate = {
        frameId: step.id,
        selector: `#n-${step.id}`,
        label: step.label,
        role: "heading" as const,
        rect: { x: step.x - 40, y: step.y - 20, width: 80, height: 40 },
        point: { x: step.x, y: step.y },
        saliency: 0.9,
        motion: 0.2,
        interactive: false,
        pendingHydration: false,
      };
      return {
        frameId: step.id,
        timestampMs: step.t,
        focus: candidate,
        candidates: [candidate],
        confidence: 0.9,
        source: "local" as const,
        attribution: step.attr,
        screenshot: "iVBORw0KGgo=",
        map: { columns: 2, rows: 1, values: [0.3, 0.7] },
        pixelChange: 0.1,
        motionPeak: 0.2,
        staticPeak: 0.9,
        entropy: 1.5,
        staleDom: false,
        observation: { beforeBlank: false, change: 0.1, peak: 0.5 },
        staticReferenceFrame: null,
        dom: null,
        qualityFlags: [],
      };
    }),
    captureEvents: [],
    shifts: [],
    hijacks: [
      { timestampMs: 300, frameId: 2, selector: "#n-2", category: "CLS_HIJACK", distance: 900 },
    ],
    anomalies: [],
    findings: [],
    metrics: {
      pCLS: 0.1, rawCLS: 0.1, TTFA: 100, AHI: 0.2, churn: 1.8, closedLoopDistance: 0,
      hijackCount: 1, focalDeadGazeMs: 0, focalDeadGazeSelector: null,
      entropy: [1, 2, 3, 4, 5, 6].map((id, i) => ({ frameId: id, timestampMs: [100, 300, 550, 750, 950, 1100][i]!, bits: 1.5 })),
    },
    degradations: [],
  });

  const scene = buildGazeSketch(base, frameId(6));
  const repeat = buildGazeSketch(base, frameId(6));
  assert.deepEqual(scene, repeat, "Hand-drawn gaze geometry must be strictly deterministic.");

  assert.deepEqual(
    scene.nodes.map(group => group.role),
    ["node-history", "node-history-hijack", "node-history", "node-active"],
    "Revisited active point must not stack a duplicate historical dot underneath the active beacon.",
  );
  const activeNode = scene.nodes.find(group => group.role === "node-active");
  assert.equal(activeNode?.attrs["data-dwell"], "2", "Consecutive dwell frames must collapse and record dwell count.");
  assert.ok(activeNode?.elements.some(el => el.tag === "path" && el.attrs.d?.includes(" Q")),
    "Active attention point must render a distinct 4-point sparkle star path.");
  assert.ok(activeNode?.elements.some(el => el.tag === "path" && el.attrs.d?.includes(" C") && !el.attrs.d.endsWith("Z")),
    "Active attention point must render an open hand-circled editorial loop.");

  const historyNormal = scene.nodes.find(group => group.role === "node-history");
  assert.ok(historyNormal?.elements.some(el => el.tag === "path" && el.attrs.d?.includes(" C") && el.attrs.d.endsWith("Z")),
    "Historical fixation points must render as closed organic rings.");
  const historyHijack = scene.nodes.find(group => group.role === "node-history-hijack");
  assert.ok(historyHijack?.elements.some(el => el.tag === "path" && el.attrs.d?.includes(" Q") && el.attrs.d.endsWith("Z")),
    "Historical hijack points must render as distinct hand-drawn diamonds.");

  assert.equal(scene.paths.length, 4, "Four spatial saccade segments connect five non-collapsed stops.");
  const historySegs = scene.paths.filter(group => group.role === "segment-history");
  const activeSeg = scene.paths.find(group => group.role === "segment-active");
  assert.equal(historySegs.length, 3);
  assert.ok(historySegs.every(group => group.elements.some(el => Boolean(el.attrs["stroke-dasharray"]))),
    "Historical saccades must use refined dashed hand-drawn strokes.");
  assert.ok(activeSeg && activeSeg.elements.some(el => el.attrs.fill === "#ffb938" && el.attrs.d?.endsWith("Z")),
    "Active arriving saccade must render as a solid tapered felt-tip ribbon.");

  const outboundPath = historySegs[2]?.elements[0]?.attrs.d ?? "";
  const returnPath = activeSeg?.elements[0]?.attrs.d ?? "";
  assert.notEqual(outboundPath, returnPath, "Outbound and return saccades between the same points must separate into a loop.");

  const hijackScene = buildGazeSketch(base, frameId(2));
  const activeHijack = hijackScene.nodes.find(group => group.role === "node-active-hijack");
  assert.ok(activeHijack, "Active hijack frame must render an active-hijack beacon.");
  assert.ok(activeHijack.elements.length >= 16, "Active hijack beacon must include diagonal alert flicks.");

  const filmNormal = buildFilmstripMark({ current: { x: pixelCoord(60), y: pixelCoord(60) }, hijack: false });
  const filmHijack = buildFilmstripMark({
    previous: { x: pixelCoord(60), y: pixelCoord(60) },
    current: { x: pixelCoord(340), y: pixelCoord(40) },
    hijack: true,
  });
  assert.ok(filmNormal.badge.includes(" C") && filmNormal.badge.endsWith("Z") && !filmNormal.halo);
  assert.ok(filmHijack.badge.includes(" Q") && filmHijack.halo && filmHijack.ribbon && filmHijack.arrow);
});


test("REP-11 file HTML copies selectors without Clipboard API and provides a manual-copy prompt when blocked", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-copy-selector-"));
  const browser = await chromium.launch();
  try {
    const report = await sampleReport();
    const file = join(directory, "report.html");
    const written = await writeAuditReports(file, { desktop: { report: success(report), trace: sampleTrace } });
    assert.ok(written.ok);
    const context = await browser.newContext({ offline: true });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      document.execCommand = command => {
        document.documentElement.dataset.copyCommand = command;
        document.documentElement.dataset.copiedSelector = window.getSelection()?.toString() ?? "";
        return true;
      };
    });
    const page = await context.newPage();
    await page.goto(pathToFileURL(file).href);
    await page.locator("#copy-selector").click();
    assert.equal(await page.locator("#copy-status").textContent(), "Selector copied");
    assert.equal(await page.locator("html").getAttribute("data-copy-command"), "copy");
    assert.equal(await page.locator("html").getAttribute("data-copied-selector"), "#help-bubble");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async () => { throw new Error("Clipboard access denied"); } },
      });
      document.execCommand = () => false;
    });
    await page.locator("#copy-selector").click();
    assert.equal(await page.locator("#copy-status").textContent(), "Select and copy the CSS selector");
    assert.equal(await page.evaluate(() => window.getSelection()?.toString()), "#help-bubble");
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);
