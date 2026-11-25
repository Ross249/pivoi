import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { autoPruneRunDir, formatBytes } from "../../tooling/clean-artifacts.ts";
import { evaluate, defaultThresholds, type EvaluationMode } from "./evaluation.ts";
const { values } = parseArgs({
  options: {
    dataset: { type: "string" },
    corpus: { type: "string" },
    out: { type: "string" },
    mode: { type: "string", default: "live" },
    concurrency: { type: "string", default: "3" },
    cassettes: { type: "string" },
  },
});
if (!["offline", "live", "replay"].includes(values.mode)) throw new Error("Use --mode offline|live|replay.");
const thresholds = {
  ...defaultThresholds,
  tokensPer15Frames: Number(process.env.PIVOI_JEV_MAX_PAGE_TOKENS ?? defaultThresholds.tokensPer15Frames),
  p95LatencyMs: Number(process.env.PIVOI_JEV_P95_MS ?? defaultThresholds.p95LatencyMs),
};
if (![thresholds.tokensPer15Frames, thresholds.p95LatencyMs].every((v) => Number.isFinite(v) && v > 0))
  throw new Error("Invalid Jev budget.");
const destination = resolve(values.out ?? join("artifacts", "eval", String(Date.now()) + "-" + process.pid));
const result = (await evaluate({
  mode: values.mode as EvaluationMode,
  concurrency: Number(values.concurrency),
  destination,
  thresholds,
  ...(values.dataset ? { annotations: values.dataset } : {}),
  ...(values.corpus ? { root: values.corpus } : {}),
  ...(values.cassettes ? { cassettes: values.cassettes } : {}),
})) as { status: string; error?: string; metrics?: unknown; assessment?: unknown; reviewed: number; samples: number };
process.stdout.write(
  JSON.stringify(
    {
      status: result.status,
      reviewed: result.reviewed,
      samples: result.samples,
      metrics: result.metrics,
      assessment: result.assessment,
      error: result.error,
    },
    null,
    2,
  ) +
    "\n" +
    destination +
    "\n",
);
const pruned = await autoPruneRunDir({
  categoryDir: resolve("artifacts", "eval"),
  categoryName: "eval",
  artifactsRoot: resolve("artifacts"),
  currentRunDir: destination,
  preserveCassettes: true,
});
if (pruned.removed.length > 0) {
  process.stderr.write(
    `Pruned ${pruned.removed.length} old eval artifact(s) (${formatBytes(pruned.bytesReclaimed)} reclaimed).\n`,
  );
}
if (!["pass", "offline-complete", "replay-complete"].includes(result.status)) process.exitCode = 1;
