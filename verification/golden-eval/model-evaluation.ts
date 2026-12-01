import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { constrainAttribution, localChoice, stateFor } from "@pivoi/arbiter-jev";
import { frameId, maxDomSkewMs, timestampMs, type CaptureBundle, type CapturedFrame } from "@pivoi/contracts";
import { coreMath } from "@pivoi/core-math";
import { createSaliencyEngine } from "@pivoi/engine-saliency";
import { parseAnnotation, type Annotation } from "./annotation.ts";
import { corpusRoot, publicSheet, readCorpus, toReview, type Sample } from "./corpus.ts";
import { readDom } from "./dom-evidence.ts";
import { defaultThresholds, minimumCalibrationSamples } from "./evaluation.ts";
import { scorePredictions, type Prediction } from "./score.ts";

export function prepareModelReview(rows: Sample[], records: Annotation[]) {
  const sheet = publicSheet(rows);
  const annotations = new Map<string, Annotation>();
  for (const record of records) {
    const annotation = parseAnnotation(record, sheet);
    assert.ok(!annotations.has(annotation.sampleId), "Duplicate annotation for " + annotation.sampleId);
    annotations.set(annotation.sampleId, annotation);
  }
  assert.equal(annotations.size, rows.length, "Model evaluation requires one annotation per screenshot pair");
  const valid = rows.filter(row => annotations.get(row.id)?.focusType !== "invalid_sample");
  assert.ok(valid.length, "No valid human reviews");
  const reviewers = [...new Set(records.map(record => record.reviewer))].sort();
  return { annotations, valid, reviewers, eligible: rows.length };
}

async function loadFrame(root: string, row: Sample, side: "before" | "after"): Promise<CapturedFrame> {
  const snapshot = row[side];
  const [image, dom] = await Promise.all([
    readFile(join(root, snapshot.image)),
    readDom(root, row.dom?.[side], snapshot.sourceSha256),
  ]);
  const id = frameId(side === "before" ? 1 : 2);
  const skew = dom?.skewMs;
  const aligned = dom && skew != null && skew <= maxDomSkewMs
    && Math.abs(dom.timestampMs - snapshot.ms) <= skew + 1e-6;
  return {
    id, timestampMs: timestampMs(snapshot.ms), png: image.toString("base64"),
    dom: aligned ? { id, timestampMs: timestampMs(dom.timestampMs), skewMs: timestampMs(skew), nodes: dom.nodes } : null,
    staleDom: !aligned,
    ...(skew != null ? { domSkewMs: timestampMs(skew) } : {}),
  };
}

async function run() {
  const { values } = parseArgs({ options: {
    model: { type: "string" }, heuristic: { type: "boolean" }, corpus: { type: "string" },
    annotations: { type: "string" }, artifact: { type: "string" }, out: { type: "string" },
  } });
  assert.ok(Boolean(values.model) !== Boolean(values.heuristic), "Choose --model FILE or --heuristic");
  const root = resolve(values.corpus ?? corpusRoot);
  const out = resolve(values.out ?? join("artifacts", "eval", String(Date.now()) + "-" + process.pid));
  const rows = await readCorpus(root);
  const records = (await readFile(values.annotations ?? join(root, "annotations.jsonl"), "utf8"))
    .trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const { annotations, valid, reviewers } = prepareModelReview(rows, records);
  const kind = values.heuristic ? "heuristic" : "sum";
  const engine = createSaliencyEngine({ kind, requireModel: kind === "sum", path: values.model && resolve(values.model) });
  const predictions: Prediction[] = [];
  const alignedIds = new Set<string>();
  const signal = new AbortController().signal;
  const modelSha256 = values.model ? createHash("sha256").update(await readFile(values.model)).digest("hex") : null;
  try {
    for (const row of valid) {
      const annotation = annotations.get(row.id)!;
      const [before, after] = await Promise.all([loadFrame(root, row, "before"), loadFrame(root, row, "after")]);
      if (after.dom !== null) alignedIds.add(row.id);
      const bundle: CaptureBundle = {
        url: row.url, viewport: row.viewport, frames: [before, after], events: [],
        ttiMs: after.timestampMs, durationMs: after.timestampMs, endedBy: "QUIET", degradations: [],
      };
      const start = performance.now();
      const result = await engine.analyze(bundle, signal);
      if (!result.ok) throw new Error(row.id + ": " + result.error.message);
      if (result.value.model !== kind) throw new Error(row.id + ": " + JSON.stringify(result.value.degradations));
      const [first, last] = result.value.frames;
      assert.ok(first && last, "Expected both saliency frames");
      const candidates = coreMath.ground(bundle, last);
      const prior = coreMath.ground(bundle, first)[0];
      const state = stateFor({
        candidates, viewport: row.viewport, mode: "off", ...(prior ? { previousFocus: prior } : {}),
        transition: row.state.transition, observation: { beforeBlank: row.beforeIsBlank, change: last.change, peak: last.motionPeak },
      });
      const rawChoice = localChoice(state);
      predictions.push({
        id: row.id, site: row.pageGroup, page: row.provenance.capture, rawChoice,
        choice: constrainAttribution(state, rawChoice), latencyMs: Math.round(performance.now() - start),
        review: toReview(annotation, { ...row, candidates }, after.dom?.nodes ?? []),
      });
      if (predictions.length % 10 === 0) process.stderr.write(`Scored ${predictions.length}/${valid.length} reviewed pairs\n`);
    }
  } finally {
    await engine.close?.();
  }
  const cohorts = reviewers.map(reviewer => {
    const items = predictions.filter(item => item.review.reviewer === reviewer);
    const alignedItems = items.filter(item => alignedIds.has(item.id));
    const metrics = items.length ? scorePredictions(items) : null;
    const domAlignedMetrics = alignedItems.length && alignedItems.length !== items.length ? scorePredictions(alignedItems) : null;
    const meetsAccuracyTarget = !!metrics && metrics.top1Agreement >= defaultThresholds.agreement
      && metrics.hijackRecall !== null && metrics.hijackRecall >= defaultThresholds.recall;
    const status = items.length < minimumCalibrationSamples ? "insufficient-samples"
      : meetsAccuracyTarget ? "pass" : "below-target";
    return { reviewer, metrics, ...(domAlignedMetrics ? { domAlignedMetrics } : {}), meetsAccuracyTarget, status };
  });
  const summary = {
    saliency: kind, modelSha256, reviewed: annotations.size, scored: predictions.length,
    excludedInvalid: rows.length - valid.length, artifactBytes: values.artifact ? (await stat(values.artifact)).size : null,
    minimumCalibrationSamples, top1AgreementMin: defaultThresholds.agreement, hijackRecallMin: defaultThresholds.recall, cohorts,
    input: "Reviewed WebP frame pairs and aligned DOM snapshots with the recorded transition category. Raw layout-shift events are unavailable. Candidate generation and local arbitration rerun on each pair.",
    latency: "Milliseconds per two-frame saliency, grounding and arbitration run with session reuse; the first pair includes model loading.",
  };
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "calibration.json"), JSON.stringify({ ...summary, predictions }, null, 2) + "\n");
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  if (cohorts.some(cohort => cohort.status !== "pass")) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
