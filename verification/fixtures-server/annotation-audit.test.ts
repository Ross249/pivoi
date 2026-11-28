import assert from "node:assert/strict";
import { test } from "bun:test";
import fc from "fast-check";
import { regionArea, inRegion, regionOverlap } from "../golden-eval/regions.ts";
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

test("AUDIT-1 rectangle intersection is symmetric, bounded and includes its boundary", () => {
  const rect = { x: 0.1, y: 0.2, width: 0.4, height: 0.6 };
  assert.equal(regionArea(rect), 0.24);
  assert.equal(inRegion({ x: 0.5, y: 0.8 }, rect), true);
  assert.equal(inRegion({ x: 0.51, y: 0.8 }, rect), false);
  assert.equal(regionOverlap(rect, { x: 0.5, y: 0.2, width: 0.1, height: 0.6 }).intersection, 0);
  const arbitrary = fc.record({
    x: fc.integer({ min: 0, max: 1000 }), y: fc.integer({ min: 0, max: 1000 }),
    width: fc.integer({ min: 0, max: 1000 }), height: fc.integer({ min: 0, max: 1000 }),
  }).map((r) => ({ x: r.x / 1000, y: r.y / 1000, width: r.width / 1000, height: r.height / 1000 }));
  fc.assert(fc.property(arbitrary, arbitrary, (a, b) => {
    const ab = regionOverlap(a, b), ba = regionOverlap(b, a);
    assert.equal(ab.intersection, ba.intersection);
    assert.equal(ab.iou, ba.iou);
    assert.equal(ab.regionCoverage, ba.nodeCoverage);
    assert.ok(ab.intersection <= Math.min(regionArea(a), regionArea(b)));
    for (const value of [ab.iou, ab.regionCoverage, ab.nodeCoverage])
      assert.ok(Number.isFinite(value) && value >= 0 && value <= 1);
    if (regionArea(a) > 0) assert.ok(Math.abs(regionOverlap(a, a).iou - 1) < 1e-12);
  }), { seed: 20261128, numRuns: 1000 });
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
    rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.03 },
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
    mode: "off",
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
    rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.03 },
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
        rect: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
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

test("RECT-1 annotations accept only current normalized rectangles and reject superseded geometry", async () => {
  const { emptyRecord, parseAnnotation } = await import("../golden-eval/annotation.ts");
  const { publicSheet, readCorpus } = await import("../golden-eval/corpus.ts");
  const sheet = publicSheet(await readCorpus()), sample = sheet.samples[0]!;
  const record = {
    ...emptyRecord(sheet.id, sample, "rectangle-regression"),
    schemaVersion: "pivoi-review/5",
    focusType: "regions",
    regions: [{ id: "focus", rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
    hijacked: sample.beforeIsBlank ? "not_applicable" : "no",
    reviewedAt: new Date(1).toISOString(),
  };
  assert.deepEqual(parseAnnotation(record, sheet), record);
  for (const invalid of [
    { ...record, schemaVersion: "pivoi-review/4" },
    { ...record, source: "rectangle" },
    { ...record, regions: [{ id: "focus", points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] }] },
    ...[
      { x: -0.1, y: 0, width: 0.3, height: 0.4 },
      { x: 0.8, y: 0, width: 0.3, height: 0.4 },
      { x: 0, y: 0.8, width: 0.3, height: 0.4 },
      { x: 0, y: 0, width: 0, height: 0.4 },
      { x: 0, y: 0, width: NaN, height: 0.4 },
      { x: 0, y: 0, width: 0.3, height: 0.4, extra: 1 },
    ].map((rect) => ({ ...record, regions: [{ id: "focus", rect }] })),
  ]) assert.throws(() => parseAnnotation(invalid, sheet));
});
