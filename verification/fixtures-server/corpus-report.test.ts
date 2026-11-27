import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import sharp from "sharp";
import {
  auditReportBundleSchema,
  auditReportSchema,
  type AuditReport,
  type DeviceReportEntry,
} from "@pivoi/contracts";
import { buildCorpus } from "../golden-eval/build-corpus.ts";
import type { Sample } from "../golden-eval/corpus.ts";

async function deviceReport(device: "desktop" | "mobile"): Promise<AuditReport> {
  const viewport = device === "desktop" ? { width: 320, height: 200 } : { width: 200, height: 320 };
  const frames = await Promise.all([1, 2].map(async (frameId) => {
    const screenshot = await sharp({
      create: { ...viewport, channels: 3, background: frameId === 1 ? "white" : device === "desktop" ? "navy" : "green" },
    }).png().toBuffer();
    const candidate = {
      frameId, selector: "#action", label: device, role: "link",
      rect: { x: 20, y: 10, width: 100, height: 50 }, point: { x: 70, y: 35 },
      saliency: 1, motion: 0, interactive: true, pendingHydration: false,
    };
    return {
      frameId, timestampMs: frameId * (device === "desktop" ? 100 : 200),
      candidates: [candidate], focus: candidate, screenshot: screenshot.toString("base64"),
      source: "rule", attribution: "NORMAL", confidence: 1,
      map: { columns: 1, rows: 1, values: [1] }, pixelChange: frameId - 1,
      motionPeak: 0, staticPeak: 1, entropy: 0, staleDom: false,
    };
  }));
  return auditReportSchema.parse({
    schemaVersion: "pivoi-report/1", url: "https://fixture.test/", viewport, device,
    durationMs: 400, ttiMs: 400, captureEnd: "QUIET", mode: "offline",
    saliencyModel: "heuristic", modelId: "test", frames,
    captureEvents: [], shifts: [], hijacks: [], anomalies: [], degradations: [],
    metrics: {
      pCLS: 0, rawCLS: 0, TTFA: 100, AHI: 0, churn: 1, closedLoopDistance: 0,
      hijackCount: 0, focalDeadGazeMs: 0, focalDeadGazeSelector: null,
      entropy: frames.map(frame => ({ frameId: frame.frameId, timestampMs: frame.timestampMs, bits: 0 })),
    },
  });
}

function bundle(desktop: AuditReport, mobile: DeviceReportEntry) {
  const entries = { desktop: { status: "ok", report: desktop } as const, mobile };
  const summary = (entry: DeviceReportEntry) => {
    if (entry.status === "error") return entry;
    const { entropy: _entropy, ...metrics } = entry.report.metrics;
    const { url, viewport, durationMs, ttiMs, captureEnd } = entry.report;
    return { status: "ok", url, viewport, durationMs, ttiMs, captureEnd, metrics };
  };
  return auditReportBundleSchema.parse({
    schemaVersion: "pivoi-report-bundle/1", url: desktop.url, mode: desktop.mode,
    saliencyModel: desktop.saliencyModel, devices: entries,
    summary: { desktop: summary(entries.desktop), mobile: summary(mobile) },
  });
}

function request(id: string, device?: string) {
  return {
    id, report: "report.json", beforeId: 1, afterId: 2,
    pageGroup: "fixtures", context: "reading", ...(device === undefined ? {} : { device }),
  };
}

async function withFiles(report: unknown, requests: unknown[], run: (manifest: string, output: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-corpus-report-"));
  try {
    const manifest = join(directory, "manifest.json");
    await writeFile(join(directory, "report.json"), JSON.stringify(report));
    await writeFile(manifest, JSON.stringify(requests));
    await run(manifest, join(directory, "corpus"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function allSamples(output: string): Promise<Sample[]> {
  const texts = await Promise.all(["dataset", "quarantine"].map(name => readFile(join(output, `${name}.jsonl`), "utf8")));
  return texts.flatMap(text => text.trim() ? text.trim().split("\n").map(line => JSON.parse(line) as Sample) : []);
}

test("CORPUS-REPORT-1 bundle requests select their own device even when the report path is cached", async () => {
  const [desktop, mobile] = await Promise.all([deviceReport("desktop"), deviceReport("mobile")]);
  const source = bundle(desktop, { status: "ok", report: mobile });
  await withFiles(source, [request("desktop", "desktop"), request("mobile", "mobile"), request("desktop-again", "desktop")], async (manifest, output) => {
    await buildCorpus(manifest, output);
    const rows = await allSamples(output);
    assert.equal(rows.length, 3);
    for (const [id, report] of [["desktop", desktop], ["mobile", mobile], ["desktop-again", desktop]] as const) {
      const row = rows.find(sample => sample.id === id);
      const after = report.frames[1];
      assert.ok(row && after);
      assert.deepEqual(row.viewport, report.viewport);
      assert.equal(row.after.ms, after.timestampMs);
      assert.equal(row.after.sourceSha256, createHash("sha256").update(Buffer.from(after.screenshot, "base64")).digest("hex"));
      assert.equal(row.provenance.device, report.device);
      assert.equal(row.candidates[0]?.label, report.device);
    }
  });
});

test("CORPUS-REPORT-2 bundle requests require an explicit device", async () => {
  const [desktop, mobile] = await Promise.all([deviceReport("desktop"), deviceReport("mobile")]);
  await withFiles(bundle(desktop, { status: "ok", report: mobile }), [request("ambiguous")], async (manifest, output) => {
    await assert.rejects(() => buildCorpus(manifest, output), /Bundle report requires device: desktop or mobile/u);
  });
});

test("CORPUS-REPORT-3 failed device selection reports its capture error", async () => {
  const desktop = await deviceReport("desktop");
  const error = { code: "CAPTURE_HARD_TIMEOUT", message: "Mobile capture timed out." } as const;
  const source = bundle(desktop, { status: "error", error });
  await withFiles(source, [request("failed", "mobile")], async (manifest, output) => {
    await assert.rejects(() => buildCorpus(manifest, output), /mobile report failed: CAPTURE_HARD_TIMEOUT/u);
  });
});

test("CORPUS-REPORT-4 single reports reject invalid or contradictory device selectors", async () => {
  const desktop = await deviceReport("desktop");
  for (const [device, message] of [["tablet", /Invalid device/u], ["mobile", /does not match report device desktop/u]] as const) {
    await withFiles(desktop, [request(device, device)], async (manifest, output) => {
      await assert.rejects(() => buildCorpus(manifest, output), message);
    });
  }
});
