import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import sharp from "sharp";
import {
  arbiterChoiceSchema,
  deviceReportSchema,
  createAuditReport,
  captureBundleSchema,
  failure,
  frameSchema,
  saliencyFrameSchema,
  success,
  timestampMs,
  type DeviceReport,
} from "@pivoi/contracts";
import { main } from "../../packages/07-cli/src/index.ts";
import { renderHtml } from "../../packages/06-reporter/src/html.ts";
import { readReport, writeAuditReports } from "../../packages/06-reporter/src/index.ts";

async function report(device: "desktop" | "mobile", ttfa = 100): Promise<DeviceReport> {
  const screenshot = (await sharp({ create: { width: 320, height: 200, channels: 3, background: "white" } })
    .png().toBuffer()).toString("base64");
  return deviceReportSchema.parse({
    url: "https://output.test/", device,
    viewport: { width: 320, height: 200 }, durationMs: 200, ttiMs: 200, captureEnd: "QUIET",
    mode: "off", saliencyModel: "heuristic", modelId: "test",
    frames: [{ frameId: 1, timestampMs: 100, screenshot, focus: null, candidates: [], confidence: 0,
      source: "local", attribution: "NORMAL", map: { columns: 1, rows: 1, values: [1] },
      pixelChange: 0, motionPeak: 0, staticPeak: 1, entropy: 0, staleDom: true,
      observation: { beforeBlank: true, change: 0, peak: 0 }, staticReferenceFrame: null, dom: null, qualityFlags: [] }],
    captureEvents: [], shifts: [], hijacks: [], anomalies: [], findings: [], degradations: [],
    metrics: { pCLS: 0, rawCLS: 0, TTFA: ttfa, AHI: 0, churn: 1, closedLoopDistance: 0,
      hijackCount: 0, focalDeadGazeMs: 0, focalDeadGazeSelector: null,
      entropy: [{ frameId: 1, timestampMs: 100, bits: 0 }] },
  });
}

function environment(): Parameters<typeof main>[1] {
  return {
    version: "test", directory: () => { throw new Error("Unexpected default output"); },
    ports: () => { throw new Error("Unexpected capture"); },
    stdout: () => {}, stderr: () => {}, open: async () => success(true),
    review: async () => 0, verify: async () => 0,
  };
}

test("REPORT-IO4 HTML and JSON preserve identical device evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-report-evidence-"));
  try {
    const desktop = await report("desktop");
    const frame = desktop.frames[0];
    assert.ok(frame);
    frame.dom = { id: 1, timestampMs: frame.timestampMs, skewMs: timestampMs(0), nodes: [] };
    const saved = await writeAuditReports(join(root, "audit"), { desktop: { report: success(desktop), trace: [] } }, { artifacts: true });
    assert.ok(saved.ok);
    const html = await readReport(saved.value);
    const json = await readReport(join(root, "audit", "data", "report.json"));
    assert.deepEqual(html, json);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("REPORT-IO5 diff identifies missing devices and preserves capture errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-report-diff-"));
  try {
    const desktop = await report("desktop");
    const baseline = join(root, "baseline.json"), current = join(root, "current.json");
    const error = { code: "TARGET_GONE", message: "Mobile crashed" } as const;
    await writeFile(baseline, JSON.stringify(createAuditReport({ desktop: { status: "ok", report: desktop } })));
    await writeFile(current, JSON.stringify(createAuditReport({ mobile: { status: "error", error } })));
    let stdout = "", stderr = "";
    const code = await main(["diff", baseline, current], {
      ...environment(), stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), {
      desktop: { baseline: "ok", current: "missing" },
      mobile: { baseline: "missing", current: error },
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("REPORT-IO1 folder diff uses the complete HTML report instead of a partial JSON file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-report-folder-"));
  try {
    const desktop = await report("desktop");
    const mobile = await report("mobile");
    const baseline = join(root, "baseline"), current = join(root, "current");
    await mkdir(join(baseline, "data"), { recursive: true });
    await writeFile(join(baseline, "report.html"), renderHtml(createAuditReport({ desktop: { status: "ok", report: desktop }, mobile: { status: "ok", report: mobile } })));
    await writeFile(join(baseline, "report.json"), JSON.stringify(createAuditReport({ desktop: { status: "ok", report: desktop } })));
    await writeFile(join(baseline, "data", "report.json"), JSON.stringify(createAuditReport({ desktop: { status: "ok", report: desktop } })));
    const saved = await writeAuditReports(current, { desktop: { report: success(desktop), trace: [] },
      mobile: { report: success(await report("mobile", 200)), trace: [] } }, { artifacts: true });
    assert.ok(saved.ok);
    let stdout = "", stderr = "";
    const code = await main(["diff", baseline, current], {
      ...environment(), stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
    });
    assert.equal(code, 0, stderr);
    const delta = JSON.parse(stdout);
    assert.equal(delta.mobile?.TTFA.delta, 100, "Folder input must retain mobile regressions");
    assert.equal(delta.desktop.TTFA.delta, 0);
    const explicit = await readReport(join(baseline, "report.json"));
    assert.ok(explicit.ok && explicit.value.devices.desktop?.status === "ok" && explicit.value.devices.mobile === undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("REPORT-IO2 every writer returns the actual report or error file, including HTML-named folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-report-path-"));
  try {
    const desktop = await report("desktop"), mobile = await report("mobile");
    for (const artifacts of [false, true]) {
      const folder = join(root, `success-${artifacts}.html`);
      const saved = await writeAuditReports(folder + "/", { desktop: { report: success(desktop), trace: [] } }, { artifacts });
      assert.deepEqual(saved, success(join(folder, "report.html")));
      assert.ok(saved.ok);
      assert.ok((await stat(saved.value)).isFile());
      const failedFolder = join(root, `failure-${artifacts}.json`);
      const failed = await writeAuditReports(failedFolder, { desktop: { report: failure("TARGET_GONE", "Crashed"), trace: [] } }, { artifacts });
      assert.deepEqual(failed, success(join(failedFolder, "error.json")));
      assert.ok(failed.ok);
      assert.ok((await stat(failed.value)).isFile());
      for (const outcome of ["both", "partial", "failed"] as const) {
        const dualFolder = join(root, `${outcome}-${artifacts}.html`);
        const dual = await writeAuditReports(dualFolder + "/", {
          desktop: { report: outcome === "failed" ? failure("TARGET_GONE", "Desktop crashed") : success(desktop), trace: [] },
          mobile: { report: outcome === "both" ? success(mobile) : failure("TARGET_GONE", "Mobile crashed"), trace: [] },
        }, { artifacts });
        assert.deepEqual(dual, success(join(dualFolder, outcome === "failed" ? "error.json" : "report.html")));
        assert.ok(dual.ok);
        assert.ok((await stat(dual.value)).isFile());
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("REPORT-IO3 CLI opens the report file inside an HTML-named output folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-report-open-"));
  try {
    const sample = await report("desktop");
    const first = sample.frames[0];
    assert.ok(first);
    const frame = frameSchema.parse({ id: 1, timestampMs: 100, png: first.screenshot, dom: null, staleDom: true });
    const ports: Awaited<ReturnType<Parameters<typeof main>[1]["ports"]>> = {
      clock: { now: () => timestampMs(100), after: () => () => {} },
      capture: { async capture(options, _signal, notify) {
        notify({ action: "frame", frame });
        notify({ action: "drain" });
        return success(captureBundleSchema.parse({ url: options.url, viewport: options.viewport, frames: [frame],
          events: [], ttiMs: 200, durationMs: 200, endedBy: "QUIET", degradations: [] }));
      } },
      saliency: { async analyze() {
        return success({ model: "heuristic", degradations: [], frames: [saliencyFrameSchema.parse({
          frameId: 1, map: first.map, motionPeak: 0, staticPeak: 1, change: 0, motionPoint: null, entropy: 0, anomalies: [],
        })] });
      } },
      arbiter: { modelId: "test", async choose() {
        return success({ source: "local", degradations: [], choice: arbiterChoiceSchema.parse({
          index: null, confidence: 1, probabilities: [1], attribution: "NORMAL", tokens: null,
        }) });
      } },
      math: { qualityFlags: () => [], ground: () => [], measure: () => ({
        metrics: sample.metrics, shifts: [], hijacks: [], anomalies: [], findings: [], degradations: [],
      }) },
    };
    let opened = "", stderr = "", stdout = "";
    const folder = join(root, "directory.html");
    const code = await main(["output.test", "--device", "desktop", "--out", folder + "/", "--open"], {
      ...environment(), ports: () => ports,
      stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
      open: async path => { opened = path; return success(true); },
    });
    assert.equal(code, 0, stderr);
    assert.equal(opened, join(folder, "report.html"));
    assert.ok((await stat(opened)).isFile());
    assert.ok(stdout.includes(opened));
    assert.match(await readFile(opened, "utf8"), /<title>Pivoi/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
