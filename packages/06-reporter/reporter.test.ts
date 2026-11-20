import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { auditReportSchema, traceEntrySchema, type AuditReport, type TraceEntry } from "@peek/contracts";
import { renderFilmstrip } from "./src/filmstrip.ts";
import { renderHtml } from "./src/html.ts";
import { readReport, renderStatechart, writeFailure, writeReport } from "./src/index.ts";

async function sampleReport(): Promise<AuditReport> {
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
  return auditReportSchema.parse({
    schemaVersion: "peek-report/1",
    url: "https://example.test/?q=<script>alert(1)</script>",
    viewport: { width: 320, height: 200 },
    durationMs: 400,
    ttiMs: 350,
    captureEnd: "QUIET",
    mode: "offline",
    saliencyModel: "heuristic",
    modelId: "jev-test",
    frames: [
      {
        frameId: 1,
        timestampMs: 100,
        focus: candidate,
        candidates: [candidate],
        confidence: 0.82,
        source: "rule",
        attribution: "PERIPHERAL_MOTION_DISTRACTION",
        screenshot: png,
        map: { columns: 2, rows: 1, values: [0.2, 0.8] },
        pixelChange: 0.1,
        motionPeak: 0.5,
        staticPeak: 0.8,
        entropy: 0.72,
        staleDom: false,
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
      { code: "JEV_TIMEOUT_FALLBACK_USED", message: "The Jev deadline elapsed and rule arbitration completed the frame." },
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
  const html = renderHtml(report);
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"));
  assert.ok(html.includes("<code>JEV_TIMEOUT_FALLBACK_USED</code>"), "Degradation code must be rendered in report.html.");
  const buttons = html.match(/<button type="button" data-frame="1">/gu) ?? [];
  assert.equal(buttons.length, 2, "Overlapping hijack and anomaly on the same frame and category must not duplicate buttons.");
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

test("REP-3 writeReport, readReport and writeFailure write atomically and refuse overwriting existing directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "peek-reporter-"));
  try {
    const report = await sampleReport();
    const out = join(root, "run-1");
    const saved = await writeReport(out, report, sampleTrace);
    assert.equal(saved.ok, true);
    for (const file of ["report.json", "report.html", "scanpath-filmstrip.png", "statechart.mmd", "state-trace.jsonl"]) {
      const info = await stat(join(out, file));
      assert.ok(info.size > 0, `Expected nonempty ${file}`);
    }
    const loaded = await readReport(join(out, "report.json"));
    assert.deepEqual(loaded, { ok: true, value: report });
    const collision = await writeReport(out, report, sampleTrace);
    assert.equal(collision.ok, false);
    if (!collision.ok) assert.equal(collision.error.code, "REPORT_WRITE_FAILED");

    const failedDir = join(root, "failed-1");
    const failed = await writeFailure(failedDir, { code: "TARGET_GONE", message: "Crashed" }, sampleTrace);
    assert.equal(failed.ok, true);
    const errorJson = JSON.parse(await readFile(join(failedDir, "error.json"), "utf8"));
    assert.equal(errorJson.code, "TARGET_GONE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
