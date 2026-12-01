import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { arbiterSchemaVersion, timestampMs, type ArbiterChoice } from "@pivoi/contracts";
import {
  cassetteKey,
  constrainAttribution,
  jevModel,
  localChoice,
  localModelId,
  officialEndpoint,
  requestChoice,
  readCassette,
  writeCassette,
} from "@pivoi/arbiter-jev";
import { corpusRoot, loadCorpus, type Sample } from "./corpus.ts";
import { scorePredictions, type Prediction } from "./score.ts";
export type EvaluationMode = "off" | "on" | "replay";
export const defaultThresholds = {
  agreement: 0.82,
  recall: 0.9,
  ece: 0.12,
  hijackPrecision: 0.8,
  hijackFalsePositiveRate: 0.1,
  tokensPer15Frames: 14000,
  p95LatencyMs: 1800,
};
export const minimumCalibrationSamples = 30;

function readiness(rows: Sample[]) {
  const reviewed = rows.filter((row) => row.review !== null),
    valid = reviewed.filter((row) => !row.review?.invalid);
  return {
    reviewed,
    valid,
    status:
      reviewed.length !== rows.length
        ? "awaiting-human-review"
        : valid.length < minimumCalibrationSamples
          ? "insufficient-valid-samples"
          : "ready",
  };
}
export function assess(metrics: ReturnType<typeof scorePredictions>, thresholds = defaultThresholds) {
  const checks = {
    agreement: metrics.top1Agreement >= thresholds.agreement,
    recall: metrics.hijackRecall !== null && metrics.hijackRecall >= thresholds.recall,
    precision: metrics.hijackPrecision !== null && metrics.hijackPrecision >= thresholds.hijackPrecision,
    falsePositives:
      metrics.hijackFalsePositiveRate !== null &&
      metrics.hijackFalsePositiveRate <= thresholds.hijackFalsePositiveRate,
    ece: metrics.ece <= thresholds.ece,
    latency: metrics.p95LatencyMs <= thresholds.p95LatencyMs,
    tokens:
      metrics.projected15FrameTokens !== null &&
      metrics.projected15FrameTokens <= thresholds.tokensPer15Frames &&
      metrics.maxObservedFramesPerPage <= 15,
  };
  return { status: Object.values(checks).every(Boolean) ? "pass" : "fail", checks };
}
interface Options {
  annotations?: string;
  root?: string;
  destination: string;
  mode: EvaluationMode;
  concurrency: number;
  cassettes?: string;
  thresholds?: typeof defaultThresholds;
}
export async function evaluate(options: Options, request = requestChoice) {
  const bundled = options.root === undefined;
  const annotations = options.annotations ?? (bundled ? join(corpusRoot, "annotations.jsonl") : undefined);
  const rows = await loadCorpus(annotations, options.root),
    ready = readiness(rows),
    thresholds = options.thresholds ?? defaultThresholds;
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 3)
    throw new Error("Concurrency must be 1–3.");
  const info = {
    model: options.mode === "off" ? localModelId : jevModel,
    samples: rows.length,
    reviewed: ready.reviewed.length,
    valid: ready.valid.length,
    thresholds,
    mode: options.mode,
    acceptanceEligible: options.mode === "on",
  };
  await mkdir(options.destination, { recursive: true });
  const save = async (record: object) => {
    await writeFile(join(options.destination, "calibration.json"), JSON.stringify(record, null, 2) + "\n");
    return record;
  };
  if (ready.status !== "ready" && options.mode !== "off")
    return save({ ...info, status: ready.status, onlineRequests: 0, metrics: null });
  const predictions: Prediction[] = [],
    requests: { id: string; key: string; latencyMs: number; source: EvaluationMode }[] = [];
  let onlineRequests = 0;
  try {
    const apiKey = process.env.JEV_API_KEY;
    if (options.mode === "on" && !apiKey) throw new Error("Set JEV_API_KEY for live calibration.");
    if (options.mode === "replay" && !bundled && !options.cassettes)
      throw new Error("Replay of a custom corpus requires --cassettes DIRECTORY.");
    let cursor = 0;
    const recordDirectory =
      options.cassettes ?? join(options.mode === "replay" ? corpusRoot : options.destination, "cassettes");
    if (options.mode === "on") {
      await mkdir(dirname(recordDirectory), { recursive: true });
      try {
        await mkdir(recordDirectory);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST")
          throw new Error("Live calibration requires a new cassette directory.");
        throw error;
      }
    }
    let replayTimings: Record<string, number> = {};
    if (options.mode === "replay")
      replayTimings = JSON.parse(await readFile(join(recordDirectory, "latencies.json"), "utf8"));
    async function worker() {
      for (;;) {
        const row = ready.valid[cursor++];
        if (!row) return;
        const key = cassetteKey(row.state, info.model),
          started = performance.now();
        let choice: ArbiterChoice,
          latencyMs = 0;
        if (options.mode === "off") choice = localChoice(row.state);
        else if (options.mode === "replay") {
          const cached = await readCassette(recordDirectory, row.state, jevModel);
          if (!cached.ok) throw new Error(cached.error.message);
          if (cached.value.origin !== "live")
            throw new Error("Calibration replay requires recorded provider responses.");
          choice = cached.value.choice;
          latencyMs = replayTimings[row.id + ":" + key] ?? NaN;
          if (!Number.isFinite(latencyMs) || latencyMs < 0)
            throw new Error("Missing original live latency for " + row.id);
        } else {
          onlineRequests++;
          choice = await request(
            row.state,
            { apiKey: apiKey!, endpoint: officialEndpoint, modelId: jevModel, timeoutMs: timestampMs(15000) },
            new AbortController().signal,
          );
          latencyMs = Math.round(performance.now() - started);
          const saved = await writeCassette(recordDirectory, {
            schemaVersion: arbiterSchemaVersion,
            modelId: jevModel,
            state: row.state,
            choice,
            origin: "live",
          });
          if (!saved.ok) throw new Error(saved.error.message);
        }
        predictions.push({
          id: row.id,
          page: row.provenance.capture,
          site: row.pageGroup,
          review: row.review!,
          rawChoice: choice,
          choice: constrainAttribution(row.state, choice),
          latencyMs,
        });
        requests.push({ id: row.id, key, latencyMs, source: options.mode });
      }
    }
    const workers = await Promise.allSettled(
      Array.from({ length: options.mode === "off" ? 1 : options.concurrency }, () => worker()),
    );
    if (options.mode === "on" && requests.length) {
      await writeFile(
        join(recordDirectory, "latencies.json"),
        JSON.stringify(Object.fromEntries(requests.map((r) => [r.id + ":" + r.key, r.latencyMs])), null, 2) +
          "\n",
      );
    }
    const rejected = workers.find((result) => result.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
    predictions.sort((a, b) => rows.findIndex((r) => r.id === a.id) - rows.findIndex((r) => r.id === b.id));
    const metrics = predictions.length ? scorePredictions(predictions) : null;
    const assessment = metrics ? assess(metrics, thresholds) : null;
    const status =
      ready.status !== "ready"
        ? ready.status
        : options.mode === "off"
          ? "offline-complete"
          : options.mode === "replay"
            ? assessment!.status === "pass" ? "replay-complete" : "replay-failed"
            : assessment!.status;
    return save({ ...info, status, onlineRequests, metrics, assessment, predictions, requests });
  } catch (error) {
    return save({
      ...info,
      status: "incomplete",
      onlineRequests,
      error: error instanceof Error ? error.message : String(error),
      predictions,
      requests,
    });
  }
}
