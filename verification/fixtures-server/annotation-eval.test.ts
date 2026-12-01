import assert from "node:assert/strict";
import { test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arbiterChoiceSchema } from "@pivoi/contracts";
import { emptyRecord, type Annotation } from "../golden-eval/annotation.ts";
import { corpusRoot, loadCorpus, readCorpus, publicSheet } from "../golden-eval/corpus.ts";
import { scorePredictions } from "../golden-eval/score.ts";
import { evaluate, assess } from "../golden-eval/evaluation.ts";
async function answers() {
  const rows = await readCorpus(),
    sheet = publicSheet(rows);
  let n = 0;
  const annotations: Annotation[] = sheet.samples.map((s) => ({
    ...emptyRecord(sheet.id, s, "automated-eval-fixture"),
    focusType: "regions",
    regions: [
      {
        id: "whole",
        rect: { x: 0, y: 0, width: 1, height: 1 },
      },
    ],
    attentionShift: !s.beforeIsBlank && n++ % 2 === 0 ? { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } } : null,
    hijacked: null,
    reviewedAt: new Date(1).toISOString(),
  }));
  for (const a of annotations)
    a.hijacked = sheet.samples.find((s) => s.id === a.sampleId)!.beforeIsBlank
      ? "not_applicable"
      : a.attentionShift
        ? "yes"
        : "no";
  return { rows, annotations };
}
test("AUDIT-EVAL1 painted JSONL loads end-to-end and separates geometry coverage, ranking and false alarms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-eval-"));
  try {
    const { annotations } = await answers();
    const file = join(dir, "painted.jsonl");
    await writeFile(file, annotations.map((a) => JSON.stringify(a)).join("\n"));
    const samples = await loadCorpus(file);
    const perfect = samples.map((row) => ({
      id: row.id,
      site: row.pageGroup,
      page: row.provenance.capture,
      review: row.review!,
      latencyMs: 100,
      choice: arbiterChoiceSchema.parse({
        index: 0,
        confidence: 1,
        probabilities: [1, ...row.candidates.map(() => 0)],
        tokens: 10,
        attribution: row.review!.hijack ? "SKELETON_TOPOLOGY_MISMATCH" : "NORMAL",
      }),
    }));
    const metrics = scorePredictions(perfect);
    assert.equal(metrics.candidateCoverageRate, 1);
    assert.equal(metrics.conditionalTop1Agreement, 1);
    assert.equal(assess(metrics).status, "pass");
    const spam = scorePredictions(
      perfect.map((p) => ({ ...p, choice: { ...p.choice, attribution: "CLS_HIJACK" as const } })),
    );
    assert.equal(spam.hijackRecall, 1);
    assert.equal(spam.hijackFalsePositiveRate, 1);
    assert.equal(assess(spam).status, "fail");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("AUDIT-EVAL2 CLI offline output distinguishes pending, insufficient and complete without API access", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-eval-cli-"));
  try {
    const { annotations } = await answers(),
      file = join(dir, "answers.jsonl");
    for (const [kind, records] of [
      ["awaiting-human-review", annotations.slice(0, 1)],
      [
        "insufficient-valid-samples",
        annotations.map((a, i) =>
          i < 29
            ? a
            : {
                ...a,
                focusType: "invalid_sample",
                regions: [],
                attentionShift: null,
                hijacked: "not_applicable",
              },
        ),
      ],
      ["offline-complete", annotations],
    ] as const) {
      await writeFile(file, records.map((a) => JSON.stringify(a)).join("\n"));
      const destination = join(dir, kind);
      const result = await promisify(execFile)(
        process.execPath,
        [
          "verification/golden-eval/eval.ts",
          "--mode",
          "off",
          "--dataset",
          file,
          "--out",
          destination,
        ],
        { env: { ...process.env, JEV_API_KEY: "" } },
      ).catch((e: { code: number }) => ({ code: e.code }));
      const record = JSON.parse(await readFile(join(destination, "calibration.json"), "utf8"));
      assert.equal(record.status, kind);
      assert.equal(record.model, "local-saliency");
      assert.equal(record.onlineRequests, 0);
      assert.equal(record.acceptanceEligible, false);
      if (kind === "offline-complete") assert.ok(!("code" in result));
      else assert.equal((result as { code: number }).code, 1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("AUDIT-EVAL3 live orchestration respects its concurrency limit and records responses for offline replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-eval-request-"));
  const previous = process.env.JEV_API_KEY;
  try {
    process.env.JEV_API_KEY = "automated-test-only";
    const { annotations, rows } = await answers(),
      file = join(dir, "answers.jsonl");
    const canDivert = (state: typeof rows[number]["state"], i: number) =>
      state.priorFocus?.currentIndex !== i || !state.priorFocus.stationary ||
      state.candidates[i]?.displacement !== 0;
    for (const a of annotations) {
      const state = rows.find(row => row.id === a.sampleId)!.state;
      if (a.hijacked === "yes" && !state.candidates.some((_, i) => canDivert(state, i))) {
        a.attentionShift = null;
        a.hijacked = "no";
      }
    }
    await writeFile(file, annotations.map((a) => JSON.stringify(a)).join("\n"));
    let active = 0,
      peak = 0,
      index = 0;
    const result = (await evaluate(
      { annotations: file, destination: join(dir, "live"), mode: "on", concurrency: 3 },
      async (state) => {
        const row = rows[index++]!;
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        const divert = annotations.find((a) => a.sampleId === row.id)!.hijacked === "yes";
        const selected = divert ? state.candidates.findIndex((_, i) => canDivert(state, i)) : 0;
        return arbiterChoiceSchema.parse({
          index: selected,
          confidence: 1,
          probabilities: [...state.candidates, null].map((_, i) => Number(i === selected)),
          tokens: 10,
          attribution: divert ? "CLS_HIJACK" : "NORMAL",
        });
      },
    )) as { status: string; onlineRequests: number };
    assert.ok(peak <= 3 && peak > 1);
    assert.equal(result.onlineRequests, rows.length);
    assert.equal(result.status, "pass");
    const cassettes = join(dir, "live", "cassettes");
    const reused = (await evaluate(
      { annotations: file, destination: join(dir, "retry"), mode: "on", concurrency: 3, cassettes },
      () => {
        throw new Error("An existing recording must be rejected before any live calls");
      },
    )) as { status: string; onlineRequests: number; error: string };
    assert.equal(reused.status, "incomplete");
    assert.equal(reused.onlineRequests, 0);
    assert.match(reused.error, /new cassette directory/u);
    const replay = (await evaluate(
      {
        annotations: file,
        destination: join(dir, "replay"),
        mode: "replay",
        concurrency: 3,
        cassettes,
      },
      () => {
        throw new Error("Replay must not call provider");
      },
    )) as { status: string; onlineRequests: number };
    assert.equal(replay.status, "replay-complete");
    assert.equal(replay.onlineRequests, 0);
  } finally {
    if (previous === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("AUDIT-EVAL4 bundled replay checks all seven gates without contacting the provider", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-golden-replay-"));
  try {
    for (const [status, tokenLimit, exitCode] of [
      ["replay-complete", undefined, 0],
      ["replay-failed", "1", 1],
    ] as const) {
      const destination = join(dir, status);
      const child = await promisify(execFile)(
        process.execPath,
        ["verification/golden-eval/eval.ts", "--mode", "replay", "--out", destination],
        { env: { ...process.env, JEV_API_KEY: "", PIVOI_JEV_MAX_PAGE_TOKENS: tokenLimit, PIVOI_JEV_P95_MS: undefined } },
      ).then(() => 0, (error: { code: number }) => error.code);
      const record = JSON.parse(await readFile(join(destination, "calibration.json"), "utf8"));
      assert.equal(record.status, status);
      assert.equal(child, exitCode);
      assert.equal(record.reviewed, 40);
      assert.equal(record.onlineRequests, 0);
      assert.equal(record.acceptanceEligible, false);
      assert.equal(Object.keys(record.assessment.checks).length, 7);
      assert.equal(record.assessment.checks.tokens, exitCode === 0);
      assert.equal(record.assessment.status, exitCode === 0 ? "pass" : "fail");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model evaluation rebuilds candidates from the two images and rejects an unavailable SUM graph", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pivoi-model-eval-"));
  try {
    const [source] = await readCorpus();
    assert.ok(source);
    const row = { ...source, candidates: [], state: { transition: source.state.transition, candidates: [] } };
    const sheet = publicSheet([row]);
    const annotation = {
      ...emptyRecord(sheet.id, sheet.samples[0]!, "fixture"), focusType: "regions", hijacked: "no",
      regions: [{ id: "viewport", rect: { x: 0, y: 0, width: 1, height: 1 } }], reviewedAt: new Date(1).toISOString(),
    };
    await Promise.all([
      symlink(join(corpusRoot, "images"), join(dir, "images"), "dir"),
      symlink(join(corpusRoot, "dom"), join(dir, "dom"), "dir"),
      writeFile(join(dir, "dataset.jsonl"), JSON.stringify(row)),
      writeFile(join(dir, "annotations.jsonl"), JSON.stringify(annotation)),
    ]);
    const args = ["verification/golden-eval/model-evaluation.ts", "--corpus", dir, "--out", dir];
    const run = (model: string) => promisify(execFile)(process.execPath, [...args, "--model", model]);
    await assert.rejects(run("verification/fixtures-server/saliency-probe.onnx"), { code: 2 });
    const result = JSON.parse(await readFile(join(dir, "calibration.json"), "utf8"));
    assert.equal(result.saliency, "sum");
    assert.equal(result.cohorts[0].metrics.samples, 1);
    assert.equal(result.cohorts[0].status, "insufficient-samples");
    assert.equal(result.cohorts[0].metrics.candidateCoverageRate, 1);
    assert.ok(result.predictions[0].choice.probabilities.length > 1);
    await assert.rejects(run("verification/fixtures-server/saliency-invalid-image-only.onnx"), /UI condition 3/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
