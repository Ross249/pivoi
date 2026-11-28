import assert from "node:assert/strict";
import { test } from "bun:test";
import { arbiterChoiceSchema } from "@pivoi/contracts";
import { loadCorpus } from "./corpus.ts";
import { scorePredictions, type Prediction } from "./score.ts";

test("GOLD-1 all reviewable transitions have original state, unique image pairs and verified image bytes", async () => {
  const rows = await loadCorpus();
  assert.ok(rows.length >= 36 && rows.length <= 50, "Keep spare valid samples.");
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { corpusRoot } = await import("./corpus.ts");
  const { imageDifference } = await import("./prepare.ts");
  const { readDom } = await import("./dom-evidence.ts");
  const sites = new Set(rows.map((row) => row.pageGroup));
  assert.ok(sites.size >= 30, "Use at least 30 distinct homepage sites.");
  assert.ok([...sites].every((site) => rows.filter((row) => row.pageGroup === site).length <= 2));
  assert.ok(new Set(rows.map((row) => row.provenance.category)).size >= 12);
  assert.ok(new Set(rows.map((row) => row.provenance.language)).size >= 5);
  for (const type of ["layout", "motion", "steady"])
    assert.ok(rows.filter((row) => row.state.transition === type).length >= 3, type);
  assert.ok(
    rows.some((row) => row.candidates.some((c) => c.isOpaqueOverlay)),
    "Keep a real, fully captured opaque overlay.",
  );
  for (const row of rows) {
    assert.ok(row.provenance.homepage && row.provenance.category && row.provenance.language);
    assert.ok(row.state.observation && row.state.observation.beforeBlank === row.beforeIsBlank);
    assert.ok(row.state.candidates.every((c) => c.overlay !== undefined));
    const diff = await imageDifference(
      await readFile(join(corpusRoot, row.before.image)),
      await readFile(join(corpusRoot, row.after.image)),
    );
    assert.ok(!diff.nearIdentical, row.id);
    const dom = await readDom(corpusRoot, row.dom?.after, row.after.sourceSha256);
    assert.ok(dom && dom.source === "capture-snapshot" && dom.skewMs !== null && dom.skewMs <= 50, row.id);
  }
});

test("GOLD-2 unmatched visible focus, missed hijacks and missing usage count against their gates", () => {
  const choice = arbiterChoiceSchema.parse({
    index: 0,
    probabilities: [1, 0],
    confidence: 1,
    tokens: 15,
    attribution: "NORMAL",
  });
  const rows: Prediction[] = [0, 1].map((n) => ({
    id: String(n),
    site: String(n),
    page: "page" + n,
    review: { focus: n ? ["outside"] : [0], hijack: true, reviewer: "automated-test" },
    latencyMs: 100 + n,
    choice,
  }));
  const result = scorePredictions(rows);
  assert.equal(result.top1Agreement, 0.5);
  assert.equal(result.hijackRecall, 0);
  assert.equal(result.ece, 0.5);
  assert.equal(result.p95LatencyMs, 101);
  assert.equal(result.projected15FrameTokens, 225);
  const unmetered = scorePredictions([
    {
      ...rows[0]!,
      review: { focus: ["none"], hijack: false, reviewer: "test" },
      choice: { ...choice, index: null, tokens: null },
    },
  ]);
  assert.equal(unmetered.top1Agreement, 1);
  assert.equal(unmetered.hijackRecall, null);
  assert.equal(unmetered.projected15FrameTokens, null);
});

test("GOLD-3 any marked region can match Top-1 and temperature fits selected-choice correctness", () => {
  const choice = arbiterChoiceSchema.parse({
    index: 0,
    probabilities: [0.65, 0.3, 0.05],
    confidence: 0.65,
    tokens: 10,
    attribution: "NORMAL",
  });
  const sample: Prediction = {
    id: "1",
    site: "a",
    page: "a",
    choice,
    latencyMs: 10,
    review: { focus: [1, "outside", 0], hijack: false, reviewer: "test" },
  };
  const alone = scorePredictions([sample]);
  assert.equal(alone.top1Agreement, 1);
  assert.ok(Math.abs(alone.ece - 0.35) < 1e-10);
  assert.equal(alone.temperatureForFutureRuns, 0.25);
  const missed = scorePredictions([{ ...sample, review: { ...sample.review, focus: [1, "outside"] } }]);
  assert.equal(missed.top1Agreement, 0);
  assert.ok(Math.abs(missed.ece - 0.65) < 1e-10);
});

test("GOLD-4 report-derived corpora quarantine the challenged and stale frame and retain real evidence", async () => {
  const { buildCorpus } = await import("./build-corpus.ts");
  const { readCorpus } = await import("./corpus.ts");
  const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const sharp = (await import("sharp")).default;
  const { deviceReportSchema, createAuditReport, timestampMs } = await import("@pivoi/contracts");
  const dir = await mkdtemp(join(tmpdir(), "pivoi-corpus-build-"));
  try {
    const frames = await Promise.all(
      ["white", "navy"].map(async (background, i) => {
        const frameId = i + 1;
        const screenshot = (
          await (
            i
              ? sharp(
                  Buffer.from(
                    '<svg width="320" height="200" xmlns="http://www.w3.org/2000/svg"><rect width="320" height="200" fill="navy"/><rect x="25" y="40" width="240" height="80" fill="white"/><text x="50" y="90" font-size="30" fill="black">Read</text></svg>',
                  ),
                )
              : sharp({ create: { width: 320, height: 200, channels: 3, background } })
          )
            .png()
            .toBuffer()
        ).toString("base64");
        const candidate = {
          frameId,
          selector: "#action",
          label: "Read",
          role: "link",
          rect: { x: 20, y: 10, width: 100, height: 50 },
          point: { x: 70, y: 35 },
          saliency: 1,
          motion: 0,
          interactive: true,
          pendingHydration: false,
        };
        return {
          frameId,
          timestampMs: frameId * 100,
          candidates: [candidate],
          focus: candidate,
          screenshot,
          source: "local",
          attribution: "NORMAL",
          confidence: 1,
          map: { columns: 1, rows: 1, values: [1] },
          pixelChange: i,
          motionPeak: 0,
          staticPeak: 1,
          entropy: 0,
          staleDom: false,
          observation: { beforeBlank: i === 0, change: i, peak: i },
          staticReferenceFrame: null,
          dom: null,
          qualityFlags: [],
        };
      }),
    );
    const report = deviceReportSchema.parse({
      device: "desktop",
      url: "https://fixture.test/",
      viewport: { width: 320, height: 200 },
      durationMs: 200,
      ttiMs: 200,
      captureEnd: "QUIET",
      mode: "off",
      saliencyModel: "heuristic",
      modelId: "test",
      frames,
      captureEvents: [],
      shifts: [],
      hijacks: [],
      anomalies: [],
      degradations: [],
      metrics: {
        pCLS: 0,
        rawCLS: 0,
        TTFA: 100,
        AHI: 0,
        churn: 1,
        closedLoopDistance: 0,
        hijackCount: 0,
        focalDeadGazeMs: 0,
        focalDeadGazeSelector: null,
        entropy: frames.map((frame) => ({ frameId: frame.frameId, timestampMs: frame.timestampMs, bits: 0 })),
      },
    });
    const [before, after] = report.frames;
    assert.ok(before && after);
    const entries = [];
    for (const id of ["good", "challenge", "stale"]) {
      const f = structuredClone(report);
      const end = f.frames[1]!;
      if (id === "challenge") end.qualityFlags = ["bot-challenge"];
      if (id === "stale") {
        end.staleDom = true;
        end.domSkewMs = timestampMs(79);
        end.candidates = [{ ...end.candidates[0]!, selector: null }];
      }
      const file = id + ".json";
      await writeFile(join(dir, file), JSON.stringify(createAuditReport({ desktop: { status: "ok", report: f } })));
      entries.push({
        id,
        report: file,
        device: "desktop",
        beforeId: before.frameId,
        afterId: after.frameId,
        pageGroup: "fixtures",
        context: "reading",
      });
    }
    const manifest = join(dir, "manifest.json"),
      target = join(dir, "prepared");
    await writeFile(manifest, JSON.stringify(entries));
    await buildCorpus(manifest, target);
    const rows = await readCorpus(target);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.beforeIsBlank, true);
    const isolated = (await readFile(join(target, "quarantine.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      isolated.map((s) => s.qualityFlags),
      [["bot-challenge"], ["single-candidate-fallback"]],
    );
    await assert.rejects(() => buildCorpus(manifest, target));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GOLD-5 an exported freehand annotation requires complete judgments and valid screenshot-bound geometry", async () => {
  const { parseAnnotation, emptyRecord } = await import("./annotation.ts");
  const { publicSheet } = await import("./corpus.ts");
  const sheet = publicSheet(await loadCorpus()),
    sample = sheet.samples[0]!;
  const draft = emptyRecord(sheet.id, sample, "manual-test");
  assert.throws(() => parseAnnotation(draft, sheet));
  const valid = {
    ...draft,
    focusType: "regions",
    regions: [
      {
        id: "r1",
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.4, y: 0.1 },
          { x: 0.4, y: 0.4 },
        ],
      },
    ],
    hijacked: sample.beforeIsBlank ? "not_applicable" : "no",
    reviewedAt: new Date(1).toISOString(),
  };
  assert.equal(parseAnnotation(valid, sheet).focusType, "regions");
  for (const fields of [
    { regions: [] },
    {
      regions: [
        {
          id: "r1",
          points: [
            { x: 1.01, y: 0 },
            { x: 0.4, y: 0.1 },
            { x: 0.4, y: 0.4 },
          ],
        },
      ],
    },
    { candidateIndex: 0 },
    { images: { before: sample.after.sourceSha256, after: sample.before.sourceSha256 } },
    { hijacked: null },
    { reviewedAt: null },
    { reviewedAt: "tomorrow" },
  ])
    assert.throws(() => parseAnnotation({ ...valid, ...fields }, sheet));
});
