import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { polygonArea, regionOverlap } from "../golden-eval/regions.ts";
import { matchRegion } from "../golden-eval/synthesize.ts";
import {
  domNodeSchema,
  arbiterChoiceSchema,
  candidateFocusSchema,
  viewportSchema,
  normalizedRatio,
} from "@pivoi/contracts";
import { stateFor } from "@pivoi/arbiter-jev";
import { scorePredictions } from "../golden-eval/score.ts";

test("AUDIT-1 self-crossing strokes use even-odd area and bounded overlap", () => {
  const bow = [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
    { x: 1, y: 0 },
  ];
  assert.ok(Math.abs(polygonArea(bow) - 0.5) < 1e-9);
  const half = regionOverlap(bow, { x: 0, y: 0, width: 1, height: 0.5 });
  assert.ok(Math.abs(half.regionCoverage - 0.5) < 1e-9);
  fc.assert(
    fc.property(
      fc.array(fc.record({ x: fc.integer({ min: 0, max: 100 }), y: fc.integer({ min: 0, max: 100 }) }), {
        minLength: 3,
        maxLength: 20,
      }),
      (p) => {
        const points = p.map((q) => ({ x: q.x / 100, y: q.y / 100 }));
        const r = regionOverlap(points, { x: 0.2, y: 0.15, width: 0.4, height: 0.65 });
        for (const v of [r.iou, r.regionCoverage, r.nodeCoverage])
          assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, String(v));
      },
    ),
    { seed: 20261120, numRuns: 300 },
  );
});
test("AUDIT-2 a title inside an opaque overlay associates with the actual overlay; named other nodes survive", () => {
  const base = {
    depth: 1,
    interactive: false,
    pendingHydration: false,
    fontSize: 16,
    color: "black",
    background: "white",
  };
  const nodes = domNodeSchema.array().parse([
    {
      ...base,
      selector: "#frame",
      label: "Consent",
      role: "banner",
      isOpaqueOverlay: true,
      rect: { x: 0, y: 0, width: 1000, height: 1000 },
    },
    {
      ...base,
      selector: "#hero-card",
      label: "A named card",
      role: "other",
      rect: { x: 100, y: 100, width: 300, height: 30 },
    },
  ]);
  const region = {
    id: "title",
    points: [
      { x: 0.1, y: 0.1 },
      { x: 0.4, y: 0.1 },
      { x: 0.4, y: 0.13 },
      { x: 0.1, y: 0.13 },
    ],
  };
  const m = matchRegion(region, nodes, { width: 1000, height: 1000 });
  assert.ok(m.some((x) => x.selector === "#frame" && x.relation === "aligned"));
  assert.ok(m.some((x) => x.selector === "#hero-card"));
});
test("AUDIT-3 scoring exposes false hijacks, skeleton shifts and grounding versus ranking", () => {
  const choice = arbiterChoiceSchema.parse({
    index: 0,
    confidence: 1,
    probabilities: [1, 0],
    attribution: "SKELETON_TOPOLOGY_MISMATCH",
    tokens: 10,
  });
  const result = scorePredictions(
    [true, false, null].map((hijack, i) => ({
      id: String(i),
      site: String(i),
      page: String(i),
      choice,
      latencyMs: 1,
      review: { reviewer: "test", focus: i === 1 ? ["outside" as const] : [0], hijack },
    })),
  );
  assert.equal(result.hijackRecall, 1);
  assert.equal(result.hijackPrecision, 0.5);
  assert.equal(result.hijackFalsePositiveRate, 1);
  assert.equal(result.candidateCoverageRate, 2 / 3);
  assert.equal(result.conditionalTop1Agreement, 1);
});
test("AUDIT-4 state carries measured before-blank, regional change and opaque-overlay signals", () => {
  const c = candidateFocusSchema.parse({
    frameId: 1,
    selector: "#frame",
    label: "Consent",
    role: "banner",
    rect: { x: 0, y: 0, width: 100, height: 100 },
    point: { x: 50, y: 50 },
    saliency: 0.8,
    motion: 0,
    interactive: false,
    pendingHydration: false,
    isOpaqueOverlay: true,
    visualChange: { mean: 0.6, peak: 0.9, share: 1, changedArea: 0.8 },
  });
  const state = stateFor({
    candidates: [c],
    viewport: viewportSchema.parse({ width: 1000, height: 1000 }),
    mode: "offline",
    transition: "steady",
    observation: { beforeBlank: true, change: normalizedRatio(0.6), peak: normalizedRatio(0.9) },
  });
  assert.equal(state.transition, "initial");
  assert.equal(state.observation?.beforeBlank, true);
  assert.equal(state.candidates[0]?.overlay, true);
  assert.ok(state.candidates[0]?.visualChange);
});

test("AUDIT-5 near-identical screenshots are rejected perceptually, not by compression hash", async () => {
  const sharp = (await import("sharp")).default;
  const { imageDifference } = await import("../golden-eval/prepare.ts");
  const a = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#ffffff" } })
    .png()
    .toBuffer();
  const b = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#f8f8f8" } })
    .webp()
    .toBuffer();
  assert.equal((await imageDifference(a, b)).nearIdentical, true);
  const c = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#aaaaaa" } })
    .png()
    .toBuffer();
  assert.equal((await imageDifference(a, c)).nearIdentical, false);
});

test("AUDIT-6 drawing acceptance allows opaque containment and the innermost wide semantic unit only", async () => {
  const { acceptedCandidates } = await import("../golden-eval/matching.ts");
  const { readCorpus } = await import("../golden-eval/corpus.ts");
  const sample = structuredClone((await readCorpus())[0]!);
  sample.viewport = viewportSchema.parse({ width: 1000, height: 1000 });
  sample.candidates = [
    {
      selector: "#frame" as never,
      rect: { x: 0, y: 0, width: 1000, height: 1000 } as never,
      isOpaqueOverlay: true,
    },
  ];
  const base = {
    depth: 1,
    interactive: false,
    pendingHydration: false,
    fontSize: 16,
    color: "black",
    background: "white",
  };
  const overlay = domNodeSchema.parse({
    ...base,
    selector: "#frame",
    label: "Consent",
    role: "banner",
    isOpaqueOverlay: true,
    rect: sample.candidates[0]!.rect,
  });
  const region = {
    id: "title",
    points: [
      { x: 0.1, y: 0.1 },
      { x: 0.4, y: 0.1 },
      { x: 0.4, y: 0.13 },
      { x: 0.1, y: 0.13 },
    ],
  };
  assert.equal(acceptedCandidates(sample, [region], [overlay])[0]?.matches[0]?.rule, "opaque-overlay");
  assert.equal(acceptedCandidates(sample, [region], []).length, 0);
  sample.candidates = [
    { selector: "#frame" as never, rect: { x: 0, y: 100, width: 1000, height: 40 } as never },
  ];
  const banner = domNodeSchema.parse({
    ...base,
    selector: "#frame",
    label: "A long banner",
    role: "banner",
    rect: sample.candidates[0]!.rect,
  });
  assert.equal(acceptedCandidates(sample, [region], [banner])[0]?.matches[0]?.rule, "semantic-containment");
  const child = domNodeSchema.parse({
    ...base,
    selector: "#child",
    label: "Inner heading",
    role: "heading",
    depth: 2,
    rect: { x: 100, y: 100, width: 300, height: 30 },
  });
  assert.equal(acceptedCandidates(sample, [region], [banner, child]).length, 0);
});
test("AUDIT-7 attention transfers reject blank starts, no-focus and contradictory hijack labels", async () => {
  const { emptyRecord, parseAnnotation } = await import("../golden-eval/annotation.ts");
  const { readCorpus, publicSheet } = await import("../golden-eval/corpus.ts");
  const sheet = publicSheet(await readCorpus()),
    s = sheet.samples.find((s) => !s.beforeIsBlank)!;
  const a = {
    ...emptyRecord(sheet.id, s, "test"),
    focusType: "regions",
    regions: [
      {
        id: "r",
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.9, y: 0.1 },
          { x: 0.9, y: 0.9 },
        ],
      },
    ],
    attentionShift: { from: { x: 0.1, y: 0.1 }, to: { x: 0.8, y: 0.7 } },
    hijacked: "yes",
    reviewedAt: new Date(1).toISOString(),
  };
  assert.doesNotThrow(() => parseAnnotation(a, sheet));
  for (const fields of [
    { hijacked: "no" },
    { hijacked: "not_applicable" },
    { focusType: "no_clear_focus", regions: [] },
  ])
    assert.throws(() => parseAnnotation({ ...a, ...fields }, sheet));
  assert.throws(() =>
    parseAnnotation(a, {
      ...sheet,
      samples: sheet.samples.map((sample) => ({ ...sample, beforeIsBlank: true })),
    }),
  );
});
test("AUDIT-8 stroke simplification preserves endpoints and sharp corners", async () => {
  const { simplifyStroke } = await import("../golden-eval/regions.ts");
  const points = Array.from({ length: 1600 }, (_, i) =>
    i < 800 ? { x: i / 800, y: 0 } : { x: 1, y: (i - 800) / 800 },
  );
  const small = simplifyStroke(points);
  assert.ok(small.length <= 512);
  assert.deepEqual(small[0], points[0]);
  assert.deepEqual(small.at(-1), points.at(-1));
  assert.ok(small.some((p) => p.x === 1 && p.y === 0));
});

test("AUDIT-9 the v2 state contract rejects non-quantized observations", async () => {
  const { arbiterStateSchema } = await import("@pivoi/contracts");
  assert.equal(
    arbiterStateSchema.safeParse({
      transition: "steady",
      candidates: [],
      observation: { beforeBlank: false, change: 0.3, peak: 1 },
    }).success,
    false,
  );
});

test("AUDIT-10 CAPTCHA wording is quarantined even without a verify-you-are-human phrase", async () => {
  const { qualityFlags } = await import("@pivoi/core-math");
  assert.ok(
    qualityFlags(
      ["Enter the characters seen in the image below", "Answer", "Submit"],
      false,
      undefined,
      [],
    ).includes("bot-challenge"),
  );
});
test("AUDIT-11 a painted navigation bar does not make an empty body reviewable", async () => {
  const sharp = (await import("sharp")).default;
  const { renderedContentQuality } = await import("../golden-eval/prepare.ts");
  const image = await sharp(
    Buffer.from(
      '<svg width="400" height="800"><rect width="400" height="800" fill="white"/><rect width="400" height="80" fill="red"/></svg>',
    ),
  )
    .png()
    .toBuffer();
  assert.ok(
    (await renderedContentQuality(image, [], { width: 400, height: 800 })).includes("empty-rendered-body"),
  );
});

test("AUDIT-12 an initially blank view has no previous visible displacement regardless of early DOM timing", async () => {
  const { readFile } = await import("node:fs/promises");
  const inputs = JSON.parse(await readFile(new URL("../cassettes/inputs.json", import.meta.url), "utf8"));
  const input = inputs.find(
    (r: { input: { observation?: { beforeBlank: boolean } } }) => r.input.observation?.beforeBlank,
  ).input;
  const without = {
    ...input,
    candidates: input.candidates.map((c: Record<string, unknown>) => {
      const next = { ...c };
      delete next.prevRect;
      return next;
    }),
  };
  const withEarlyDom = {
    ...input,
    candidates: input.candidates.map((c: Record<string, unknown>) => ({ ...c, prevRect: c.rect })),
  };
  assert.deepEqual(stateFor(withEarlyDom), stateFor(without));
});
