import { strict as assert } from "node:assert";
import { test } from "bun:test";
import fc from "fast-check";
import {
  cssSelector, normalizedRatio, pixelCoord, pixelSize, saliencyWeight, score, timestampMs,
  viewportSchema, type DomNode, type LayoutShift, type Point, type Rect,
} from "@pivoi/contracts";
import { churn, deadGaze, entropy, fuseSaliency, hitTest, iou, significantJump, weightedShift } from "./src/index.ts";

const seed = Number(process.env.PIVOI_PBT_SEED ?? 20261119);
const settings = { numRuns: 1000, seed };
const amount = fc.oneof(fc.constantFrom(0, 1e-300, 1e100, Number.MIN_VALUE, Number.MAX_VALUE),
  fc.double({ min: 0, max: 1e100, noNaN: true, noDefaultInfinity: true }));
const ratio = fc.double({ min: 0, max: 1, noNaN: true }).map(normalizedRatio);
const coord = fc.integer({ min: -100_000, max: 100_000 }).map(value => value / 16);
const point = fc.tuple(coord, coord).map(([x, y]): Point => ({ x: pixelCoord(x), y: pixelCoord(y) }));
const rect = fc.tuple(coord, coord, fc.nat(10000), fc.nat(10000)).map(([x, y, w, h]): Rect =>
  ({ x: pixelCoord(x), y: pixelCoord(y), width: pixelSize(w / 16), height: pixelSize(h / 16) }));
const viewport = viewportSchema.parse({ width: 640, height: 480 });

test("MATH-1 saliency mixtures retain unit mass at floating-point extremes", () => {
  fc.assert(fc.property(fc.array(fc.tuple(amount, amount, amount), { minLength: 1, maxLength: 30 }),
    fc.tuple(amount, amount, amount), (cells, weights) => {
      const mixture = fuseSaliency(weights.map((weight, index) => ({
        weight: saliencyWeight(weight), values: cells.map(cell => saliencyWeight(cell[index] ?? 0)),
      })));
      assert.equal(mixture.length, cells.length);
      assert.ok(mixture.every(value => Number.isFinite(value) && value >= 0));
      assert.ok(Math.abs(mixture.reduce((sum, value) => sum + value, 0) - 1) < 1e-6);
    }), settings);
  assert.deepEqual(fuseSaliency([{ weight: saliencyWeight(1), values: [saliencyWeight(0), saliencyWeight(0)] }]), [0.5, 0.5]);
  assert.deepEqual(fuseSaliency([{ weight: saliencyWeight(1e-300), values: [saliencyWeight(1e300), saliencyWeight(0)] },
    { weight: saliencyWeight(1e300), values: [saliencyWeight(0), saliencyWeight(1e-300)] }]), [0.5, 0.5]);
});

test("MATH-2 entropy is bounded, permutation invariant and exact at both extremes", () => {
  fc.assert(fc.property(fc.array(amount, { minLength: 1, maxLength: 48 }), values => {
    const p = fuseSaliency([{ weight: saliencyWeight(1), values: values.map(value => saliencyWeight(value)) }]);
    const bits = entropy(p);
    const upper = Math.log2(p.length);
    assert.ok(bits >= 0 && bits <= upper);
    assert.ok(Math.abs(entropy([...p].reverse()) - bits) < 1e-9);
    assert.equal(entropy(p.map((_, index) => normalizedRatio(Number(index === 0)))), 0);
    assert.ok(Math.abs(entropy(p.map(() => normalizedRatio(1 / p.length))) - upper) < 1e-9);
  }), settings);
});

const shift = (rect: Rect, raw: number): LayoutShift => ({
  kind: "LAYOUT_SHIFT", timestampMs: timestampMs(5), hadRecentInput: false, score: score(raw),
  sources: [{ selector: cssSelector("#target"), previous: rect, current: rect }],
});
test("MATH-3 pCLS is bounded, monotone and clips viewport-external shifts", () => {
  fc.assert(fc.property(rect, ratio, ratio, ratio, ratio, (box, a, b, c, d) => {
    const smaller = shift(box, Math.min(a, b));
    const larger = shift(box, Math.max(a, b));
    const low = weightedShift(smaller, viewport, normalizedRatio(Math.min(c, d)));
    const high = weightedShift(larger, viewport, normalizedRatio(Math.max(c, d)));
    assert.ok(0 <= low && low <= high && high <= larger.score);
    const outside = { ...box, x: pixelCoord(1000), y: pixelCoord(960) };
    assert.equal(weightedShift(shift(outside, 0.4), viewport, d), 0);
    assert.equal(weightedShift(shift(box, 0), viewport, d), 0);
  }), settings);
});

test("MATH-4 Churn obeys the triangle inequality and handles closed routes", () => {
  fc.assert(fc.property(fc.array(point, { minLength: 1, maxLength: 20 }), points => {
    assert.ok(churn(points).value >= 1 - 1e-9);
    const first = points[0];
    assert.ok(first);
    const closed = churn([...points, first]);
    assert.equal(closed.value, 1);
    assert.ok(Number.isFinite(closed.closedLoopDistance));
    assert.equal(churn([first]).closedLoopDistance, 0);
  }), settings);
  fc.assert(fc.property(coord, fc.integer({ min: 1, max: 30 }), (origin, step) => {
    const p = (x: number, y: number): Point => ({ x: pixelCoord(x), y: pixelCoord(y) });
    const line = [p(origin, 0), p(origin + step, 0), p(origin + step * 2, 0)];
    assert.equal(churn(line).value, 1);
    assert.ok(churn([p(origin, 0), p(origin + step, 1), p(origin + step * 2, 0)]).value > 1);
  }), settings);
  const nearClosed = churn([
    { x: pixelCoord(720), y: pixelCoord(250) },
    { x: pixelCoord(720), y: pixelCoord(717) },
    { x: pixelCoord(596), y: pixelCoord(878) },
    { x: pixelCoord(720), y: pixelCoord(249.5) },
  ]);
  assert.equal(nearClosed.value, 1, "Sub-pixel (<1px) start-to-end return jitter must report a closed loop instead of exploding churn.");
  assert.ok(nearClosed.closedLoopDistance > 1200 && nearClosed.closedLoopDistance < 1400);
});

test("MATH-5 IoU preserves symmetry and translation, grounding prefers semantic leaves", () => {
  fc.assert(fc.property(rect, rect, point, (a, b, delta) => {
    const shift = (r: Rect): Rect => ({ ...r, x: pixelCoord(r.x + delta.x), y: pixelCoord(r.y + delta.y) });
    const overlap = iou(a, b);
    assert.ok(overlap >= 0 && overlap <= 1);
    assert.equal(overlap, iou(b, a));
    assert.ok(Math.abs(iou(shift(a), shift(b)) - overlap) < 1e-9);
    assert.equal(iou(a, a), a.width > 0 && a.height > 0 ? 1 : 0);
    assert.equal(iou(a, { ...a, x: pixelCoord(a.x + a.width) }), 0);
    if (a.width > 0 && a.height > 0) {
      const root: DomNode = { selector: cssSelector("body"), label: "document", role: "section", rect: a,
        depth: 1, interactive: false, pendingHydration: false, fontSize: pixelSize(0), color: "", background: "" };
      const leaf: DomNode = { ...root, selector: cssSelector("#button"), role: "button", depth: 3 };
      assert.equal(hitTest([root, leaf], { x: pixelCoord(a.x + a.width / 2), y: pixelCoord(a.y + a.height / 2) }), leaf);
    }
  }), settings);
});

test("MATH-6 hydration windows are nonnegative and smaller jumps never hijack", () => {
  fc.assert(fc.property(fc.nat(10000), fc.nat(10000), fc.nat(10000), point, point, (a, b, c, p, q) => {
    const focus = timestampMs(Math.max(a, b));
    const early = timestampMs(Math.min(a, b));
    const until = timestampMs(c);
    assert.equal(deadGaze(focus, early, until), 0);
    assert.ok(deadGaze(early, focus, until) >= 0);
    assert.equal(significantJump(p, q, pixelSize(Math.hypot(p.x - q.x, p.y - q.y) + 0.01)), false);
  }), settings);
});

test("MATH-8 CLS sessions close at the one-second gap and five-second duration boundaries", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { captureBundleSchema } = await import("@pivoi/contracts");
  function maximum(times: number[]): number {
    const last = times.at(-1) ?? 0;
    const bundle = captureBundleSchema.parse({
      url: "https://example.org/", viewport, frames: [{ id: 1, png: "AA==", timestampMs: 0, dom: null, staleDom: true }],
      events: times.map(at => ({ kind: "LAYOUT_SHIFT", timestampMs: at, score: 0.125, hadRecentInput: false, sources: [] })),
      ttiMs: last, durationMs: last, endedBy: "QUIET", degradations: [],
    });
    return coreMath.measure(bundle, [], []).metrics.rawCLS;
  }
  assert.equal(maximum([0, 1000]), 0.125);
  assert.equal(maximum([0, 999, 1998, 2997, 3996, 4995, 5000]), 0.75);
});

test("MATH-7 TTFA uses the first observed focus and AHI counts eligible transitions", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { candidateFocusSchema, captureBundleSchema, focusFrameSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const box = { x: 0, y: 0, width: 10, height: 10 };
  fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 15 }), flags => {
    const frames = flags.map((_, i) => ({ id: i + 1, png: "AA==", timestampMs: i * 100, dom: null, staleDom: true }));
    const end = (flags.length - 1) * 100;
    const bundle = captureBundleSchema.parse({ url: "https://example.org", viewport, frames, events: [], ttiMs: end,
      durationMs: end, endedBy: "QUIET", degradations: [] });
    const senses = flags.map((_, i) => saliencyFrameSchema.parse({
      frameId: i + 1, map: { columns: 1, rows: 1, values: [1] }, motionPeak: 1, staticPeak: 1, change: 0.01,
      motionPoint: { x: 0, y: 0 }, entropy: 0, anomalies: [{ frameId: i + 1, timestampMs: i * 100, selector: null,
        magnitude: 1, code: "PERIPHERAL_MOTION_DISTRACTION" }],
    }));
    const focused = flags.map((visible, i) => {
      const candidate = candidateFocusSchema.parse({ frameId: i + 1, selector: "#item" + i, label: "focus", role: "text",
        rect: { ...box, x: i % 2 * 250 }, point: { x: i % 2 * 250 + 5, y: 5 }, saliency: 1, motion: 1, interactive: false, pendingHydration: false });
      return focusFrameSchema.parse({ frameId: i + 1, timestampMs: i * 100, focus: visible ? candidate : null,
        candidates: visible ? [candidate] : [], confidence: visible ? 1 : 0, source: "local", attribution: "PERIPHERAL_MOTION_DISTRACTION" });
    });
    const { metrics } = coreMath.measure(bundle, senses, focused);
    const expectedFirst = flags.indexOf(true);
    assert.equal(metrics.TTFA, expectedFirst < 0 ? null : expectedFirst * 100);
    const eligible = Math.max(0, flags.filter(Boolean).length - 1);
    const jumps = flags.filter((visible, i) => visible && flags[i - 1]).length;
    assert.equal(metrics.hijackCount, jumps);
    assert.equal(metrics.AHI, eligible ? jumps / eligible : 0);
  }), settings);
});

test("MATH-9 semantic NORMAL attribution vetoes false-positive hijacks for every source", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { candidateFocusSchema, captureBundleSchema, focusFrameSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const frames = [
    { id: 1, png: "AA==", timestampMs: 0, dom: null, staleDom: true },
    { id: 2, png: "AA==", timestampMs: 500, dom: null, staleDom: true },
  ];
  const heroRect = { x: 40, y: 40, width: 300, height: 80 };
  const bannerRect = { x: 40, y: 300, width: 300, height: 80 };
  const bundle = captureBundleSchema.parse({
    url: "https://example.org", viewport, frames,
    events: [
      { kind: "FIRST_PAINT", timestampMs: 0 },
      { kind: "LAYOUT_SHIFT", timestampMs: 250, score: 0.25, hadRecentInput: false,
        sources: [{ selector: "#hero", previous: heroRect, current: { ...heroRect, y: 180 } }] },
    ],
    ttiMs: 500, durationMs: 500, endedBy: "QUIET", degradations: [],
  });
  const senses = [
    saliencyFrameSchema.parse({
      frameId: 1, map: { columns: 1, rows: 1, values: [1] }, motionPeak: 0, staticPeak: 1, change: 0,
      motionPoint: null, entropy: 0, anomalies: [],
    }),
    saliencyFrameSchema.parse({
      frameId: 2, map: { columns: 1, rows: 1, values: [1] }, motionPeak: 0.8, staticPeak: 1, change: 0.05,
      motionPoint: { x: 190, y: 340 }, entropy: 0,
      anomalies: [{ frameId: 2, timestampMs: 500, selector: "#banner", magnitude: 0.8, code: "PERIPHERAL_MOTION_DISTRACTION" }],
    }),
  ];
  const hero = candidateFocusSchema.parse({
    frameId: 1, selector: "#hero", label: "Hero", role: "heading",
    rect: heroRect, point: { x: 190, y: 80 }, saliency: 0.9, motion: 0, interactive: false, pendingHydration: false,
  });
  const banner = candidateFocusSchema.parse({
    frameId: 2, selector: "#banner", label: "Promo", role: "banner",
    rect: bannerRect, point: { x: 190, y: 340 }, saliency: 0.9, motion: 0.8, interactive: false, pendingHydration: false,
  });
  const mkFocus = (source: "local" | "live" | "replay", attribution: "NORMAL" | "CLS_HIJACK") => [
    focusFrameSchema.parse({ frameId: 1, timestampMs: 0, focus: hero, candidates: [hero], confidence: 0.9, source, attribution: "NORMAL" }),
    focusFrameSchema.parse({ frameId: 2, timestampMs: 500, focus: banner, candidates: [banner], confidence: 0.9, source, attribution }),
  ];
  for (const source of ["local", "live", "replay"] as const) {
    const vetoed = coreMath.measure(bundle, senses, mkFocus(source, "NORMAL"));
    assert.equal(vetoed.metrics.hijackCount, 0, `${source} NORMAL attribution must veto false-positive hijacks.`);
    assert.ok(vetoed.metrics.pCLS > 0, "pCLS still records the measured focal shift.");
    const confirmed = coreMath.measure(bundle, senses, mkFocus(source, "CLS_HIJACK"));
    assert.ok(confirmed.hijacks.some(event => event.category === "CLS_HIJACK"));
  }
});

test("MATH-10 grounding preserves aligned DOM across stationary stale-DOM frames without fabricating across shifts", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { captureBundleSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const heroNode = {
    selector: "#hero",
    label: "Main headline",
    role: "heading" as const,
    rect: { x: 80, y: 120, width: 420, height: 80 },
    depth: 3,
    interactive: false,
    pendingHydration: false,
    fontSize: 48,
    color: "rgb(0, 0, 0)",
    background: "transparent",
  };
  const baseMap = { columns: 4, rows: 4, values: Array.from({ length: 16 }, (_, i) => (i === 5 ? 0.55 : 0.03)) };
  const bundle = captureBundleSchema.parse({
    url: "https://example.org/",
    viewport,
    frames: [
      { id: 1, png: "AA==", timestampMs: 100, phase: "ready", staleDom: false, dom: { id: 1, timestampMs: 100, skewMs: 10, nodes: [heroNode] } },
      { id: 2, png: "AA==", timestampMs: 250, phase: "ready", staleDom: true, dom: null },
      { id: 3, png: "AA==", timestampMs: 400, phase: "ready", staleDom: false, dom: { id: 3, timestampMs: 400, skewMs: 12, nodes: [heroNode] } },
      { id: 4, png: "AA==", timestampMs: 600, phase: "ready", staleDom: true, dom: null },
    ],
    events: [
      {
        kind: "LAYOUT_SHIFT",
        timestampMs: 500,
        score: 0.2,
        hadRecentInput: false,
        sources: [{ selector: "#hero", previous: heroNode.rect, current: { ...heroNode.rect, y: 260 } }],
      },
    ],
    ttiMs: 600,
    durationMs: 600,
    endedBy: "QUIET",
    degradations: [],
  });
  const staleStatic = saliencyFrameSchema.parse({
    frameId: 2, map: baseMap, staticPeak: 0.4, staticReferenceFrame: 1, motionPeak: 0.02, change: 0.002,
    motionPoint: null, entropy: 1, anomalies: [],
  });
  const recovered = coreMath.ground(bundle, staleStatic);
  assert.equal(recovered[0]?.selector, "#hero", "Stationary stale frame must reuse verified aligned DOM instead of Visual focus.");
  const afterStale = saliencyFrameSchema.parse({
    frameId: 3, map: baseMap, staticPeak: 0.4, staticReferenceFrame: 1, motionPeak: 0.01, change: 0.001,
    motionPoint: null, entropy: 1, anomalies: [],
  });
  const nextCandidates = coreMath.ground(bundle, afterStale);
  assert.deepEqual(nextCandidates[0]?.prevRect, heroNode.rect, "Aligned frame after a stationary stale frame must retain prevRect.");
  const afterShift = saliencyFrameSchema.parse({
    frameId: 4, map: baseMap, staticPeak: 0.4, staticReferenceFrame: null, motionPeak: 0.3, change: 0.04,
    motionPoint: null, entropy: 1, anomalies: [],
  });
  const shiftedFallback = coreMath.ground(bundle, afterShift);
  assert.equal(shiftedFallback[0]?.label, "Visual focus", "Stale frame after a layout shift must never reuse pre-shift DOM geometry.");
});

test("MATH-11 ready-phase forward DOM reuse preserves fixed prevRect cleanly and corner motion ignores sections and stale frames", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { captureBundleSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const navNode = {
    selector: "#nav",
    label: "Sign up",
    role: "link" as const,
    rect: { x: 480, y: 12, width: 120, height: 32 },
    depth: 3,
    interactive: true,
    pendingHydration: false,
    fontSize: 14,
    color: "rgb(0, 0, 0)",
    background: "transparent",
  };
  const heroNode = {
    selector: "#hero",
    label: "Main headline",
    role: "heading" as const,
    rect: { x: 80, y: 120, width: 420, height: 80 },
    depth: 3,
    interactive: false,
    pendingHydration: false,
    fontSize: 48,
    color: "rgb(0, 0, 0)",
    background: "transparent",
  };
  const navSection = {
    selector: "#main-nav",
    label: "Main",
    role: "section" as const,
    rect: { x: 0, y: 0, width: 640, height: 72 },
    depth: 2,
    interactive: false,
    pendingHydration: false,
    fontSize: 16,
    color: "rgb(0, 0, 0)",
    background: "transparent",
  };
  const baseMap = { columns: 4, rows: 4, values: Array.from({ length: 16 }, (_, i) => (i === 5 ? 0.55 : 0.03)) };
  const makeBundle = (events: unknown[]) => captureBundleSchema.parse({
    url: "https://example.org/",
    viewport,
    frames: [
      { id: 1, png: "AA==", timestampMs: 100, phase: "loading", staleDom: false, dom: { id: 1, timestampMs: 100, skewMs: 10, nodes: [navNode] } },
      { id: 2, png: "AA==", timestampMs: 300, phase: "ready", staleDom: true, dom: null },
      { id: 3, png: "AA==", timestampMs: 500, phase: "ready", staleDom: true, dom: null },
      { id: 4, png: "AA==", timestampMs: 700, phase: "ready", staleDom: false, dom: { id: 4, timestampMs: 700, skewMs: 12, nodes: [heroNode] } },
    ],
    events,
    ttiMs: 700,
    durationMs: 700,
    endedBy: "QUIET",
    readyAtMs: 250,
    degradations: [],
  });
  const readySense = (id: number) => saliencyFrameSchema.parse({
    frameId: id, map: baseMap, staticPeak: 0.4, staticReferenceFrame: null, motionPeak: 0.15, change: 0.025,
    motionPoint: null, entropy: 1, anomalies: [],
  });

  const cleanBundle = makeBundle([]);
  const recovered2 = coreMath.ground(cleanBundle, readySense(2));
  assert.equal(recovered2[0]?.selector, "#hero", "First ready stale frame must recover hero DOM forward.");
  assert.equal(recovered2[0]?.prevRect, undefined, "First ready frame remains new relative to loading DOM.");

  const recovered3 = coreMath.ground(cleanBundle, readySense(3));
  assert.equal(recovered3[0]?.selector, "#hero", "Ready stale frame must reuse ready DOM forward even when change >= 0.012.");
  assert.deepEqual(recovered3[0]?.prevRect, heroNode.rect, "Ready stale frame after ready stale frame must mark recovered hero as fixed.");

  const recovered4 = coreMath.ground(cleanBundle, readySense(4));
  assert.deepEqual(recovered4[0]?.prevRect, heroNode.rect, "Aligned ready frame after stale ready frame must keep prevRect.");

  const shiftedBundle = makeBundle([
    {
      kind: "LAYOUT_SHIFT",
      timestampMs: 600,
      score: 0.15,
      hadRecentInput: false,
      sources: [{ selector: "#hero", previous: heroNode.rect, current: { ...heroNode.rect, y: 240 } }],
    },
  ]);
  const shifted3 = coreMath.ground(shiftedBundle, readySense(3));
  assert.equal(shifted3[0]?.label, "Visual focus", "Stale ready frame must never reuse post-shift DOM.");

  const sectionOnlyBundle = captureBundleSchema.parse({
    url: "https://example.org/",
    viewport,
    frames: [
      { id: 1, png: "AA==", timestampMs: 100, staleDom: false, dom: { id: 1, timestampMs: 100, skewMs: 5, nodes: [navSection, heroNode] } },
    ],
    events: [],
    ttiMs: 100,
    durationMs: 100,
    endedBy: "QUIET",
    degradations: [],
  });
  const cornerSense = saliencyFrameSchema.parse({
    frameId: 1, map: baseMap, staticPeak: 0.3, motionPeak: 0.35, change: 0.005,
    motionPoint: { x: 600, y: 20 }, entropy: 1, anomalies: [],
  });
  const cornerCands = coreMath.ground(sectionOnlyBundle, cornerSense);
  assert.equal(cornerCands.some((c) => c.role === "section" || c.label === "Main"), false, "Corner motion must exclude section landmarks.");

  const staleCornerBundle = captureBundleSchema.parse({
    url: "https://example.org/",
    viewport,
    frames: [
      { id: 1, png: "AA==", timestampMs: 100, staleDom: true, dom: null },
    ],
    events: [],
    ttiMs: 100,
    durationMs: 100,
    endedBy: "QUIET",
    degradations: [],
  });
  const staleCornerCands = coreMath.ground(staleCornerBundle, cornerSense);
  assert.equal(staleCornerCands.length, 1);
  assert.equal(staleCornerCands[0]?.label, "Visual focus", "Stale frame without DOM must preserve Visual focus rather than fabricating Peripheral motion.");
});

test("MATH-12 fillSpatialSlot rescues omitted dominant changed popup while preserving uncovered-band priority and substantive guards", async () => {
  const { fillSpatialSlot } = await import("./src/candidates.ts");
  const { candidateFocusSchema, count } = await import("@pivoi/contracts");
  const desktopVp = viewportSchema.parse({ width: 1440, height: 900 });
  const make = (
    selector: string,
    role: "heading" | "image" | "text",
    rect: { x: number; y: number; width: number; height: number },
    saliency: number,
    visualChange?: { mean: number; peak: number; share: number; changedArea: number },
    isNew = false,
  ) =>
    candidateFocusSchema.parse({
      frameId: 10,
      selector,
      label: selector,
      role,
      rect,
      ...(isNew ? {} : { prevRect: rect }),
      point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
      saliency,
      motion: 0,
      ...(visualChange ? { visualChange } : {}),
      interactive: false,
      pendingHydration: false,
    });

  const selected = [
    make("#hero", "heading", { x: 78, y: 272, width: 1282, height: 128 }, 0.98, { mean: 0, peak: 0, share: 0, changedArea: 0 }),
    make("#faster", "heading", { x: 373, y: 643, width: 630, height: 27 }, 0.34, { mean: 0, peak: 0, share: 0, changedArea: 0 }),
    make("#activity", "heading", { x: 373, y: 744, width: 630, height: 28 }, 0.33, { mean: 0, peak: 0, share: 0, changedArea: 0 }),
    make("#backdrop", "image", { x: 0, y: 491, width: 1440, height: 409 }, 0.29, { mean: 0.007, peak: 0.133, share: 1, changedArea: 0.096 }),
    make("#karri-1", "image", { x: 1083, y: 805, width: 14, height: 14 }, 0.275, { mean: 0.11, peak: 0.11, share: 0.006, changedArea: 1 }),
    make("#karri-2", "image", { x: 375, y: 884, width: 14, height: 14 }, 0.273, { mean: 0.11, peak: 0.11, share: 0.006, changedArea: 1 }),
    make("#priority", "image", { x: 1082, y: 774, width: 16, height: 16 }, 0.268, { mean: 0.11, peak: 0.11, share: 0.006, changedArea: 1 }),
  ];
  const giantNoise = make("#giant-noise", "image", { x: 0, y: 500, width: 1200, height: 400 }, 0.26, { mean: 0.02, peak: 0.1, share: 0.8, changedArea: 0.08 }, true);
  const tinyIcon = make("#tiny-icon", "image", { x: 1100, y: 820, width: 16, height: 16 }, 0.255, { mean: 0.15, peak: 0.2, share: 0.3, changedArea: 1 }, true);
  const popupText = make("#popup-text", "text", { x: 1006, y: 769, width: 342, height: 60 }, 0.244, { mean: 0.09, peak: 0.13, share: 0.47, changedArea: 0.99 }, true);

  const rescued = fillSpatialSlot(selected, [...selected, giantNoise, tinyIcon, popupText], desktopVp, count(8));
  assert.equal(rescued.length, 8, "Should fill slot 8 with omitted dominant changed popup.");
  assert.equal(rescued[7]?.selector, "#popup-text");

  const substantiveBottom = make("#substantive", "text", { x: 600, y: 680, width: 300, height: 50 }, 0.27, { mean: 0.08, peak: 0.12, share: 0.35, changedArea: 0.5 }, true);
  const selectedWithSubstantive = [...selected.slice(0, 6), substantiveBottom];
  const guarded = fillSpatialSlot(selectedWithSubstantive, [...selectedWithSubstantive, popupText], desktopVp, count(8));
  assert.equal(guarded.length, 7, "Should not add same-band candidate when selected already has substantive changed unit.");

  const topChanged = make("#top-changed", "text", { x: 100, y: 30, width: 200, height: 36 }, 0.22, { mean: 0.06, peak: 0.1, share: 0.15, changedArea: 0.5 }, true);
  const uncovered = fillSpatialSlot(selected, [...selected, giantNoise, tinyIcon, topChanged, popupText], desktopVp, count(8));
  assert.equal(uncovered.length, 8);
  assert.equal(uncovered[7]?.selector, "#top-changed", "Uncovered vertical third priority 1 must still win over same-band rescue.");
});

test("MATH-13 nearestAlignedNodes prefers post-keyframe, closer, or newly mounted forward DOM without crossing layout shifts", async () => {
  const { coreMath } = await import("./src/index.ts");
  const { captureBundleSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const desktopVp = viewportSchema.parse({ width: 1440, height: 900 });
  const heroNode = {
    selector: "#hero",
    label: "Main headline",
    role: "heading" as const,
    rect: { x: 80, y: 240, width: 500, height: 120 },
    depth: 3,
    interactive: false,
    pendingHydration: false,
    fontSize: 64,
    color: "rgb(255, 255, 255)",
    background: "transparent",
  };
  const popupNode = {
    selector: "#popup",
    label: "Fix the dimmed ride rows",
    role: "text" as const,
    rect: { x: 1080, y: 700, width: 320, height: 80 },
    depth: 6,
    interactive: false,
    pendingHydration: false,
    fontSize: 16,
    color: "rgb(255, 255, 255)",
    background: "transparent",
  };
  const gridMap = {
    columns: 4,
    rows: 4,
    values: Array.from({ length: 16 }, (_, i) => (i === 5 ? 0.4 : i === 15 ? 0.32 : 0.02)),
  };

  const makeCaseABundle = (events: unknown[]) =>
    captureBundleSchema.parse({
      url: "https://example.org/",
      viewport: desktopVp,
      frames: [
        { id: 10, png: "AA==", timestampMs: 1000, phase: "loading", staleDom: false, dom: { id: 1, timestampMs: 1000, skewMs: 10, nodes: [heroNode] } },
        { id: 20, png: "AA==", timestampMs: 2000, phase: "loading", staleDom: true, dom: null },
        { id: 30, png: "AA==", timestampMs: 3800, phase: "loading", staleDom: true, dom: null },
        { id: 40, png: "AA==", timestampMs: 4300, phase: "loading", staleDom: false, dom: { id: 2, timestampMs: 4300, skewMs: 10, nodes: [heroNode, popupNode] } },
      ],
      events,
      ttiMs: 4300,
      durationMs: 4300,
      endedBy: "QUIET",
      degradations: [],
    });

  const caseASense = saliencyFrameSchema.parse({
    frameId: 30, map: gridMap, staticPeak: 0.4, staticReferenceFrame: 20, motionPeak: 0.135, change: 0.003,
    motionPoint: { x: 1200, y: 740 }, entropy: 1, anomalies: [],
  });
  const caseACands = coreMath.ground(makeCaseABundle([]), caseASense);
  const caseAPopup = caseACands.find((c) => c.selector === "#popup");
  const caseAHero = caseACands.find((c) => c.selector === "#hero");
  assert.ok(caseAPopup, "Stale frame crossing staticReferenceFrame must prefer nearer forward DOM with #popup.");
  assert.equal(caseAPopup?.prevRect, undefined, "#popup must remain new relative to prior aligned DOM F1.");
  assert.deepEqual(caseAHero?.prevRect, heroNode.rect, "#hero must retain prevRect from F1.");

  const makeCaseBBundle = () =>
    captureBundleSchema.parse({
      url: "https://example.org/",
      viewport: desktopVp,
      frames: [
        { id: 10, png: "AA==", timestampMs: 3400, phase: "loading", staleDom: false, dom: { id: 1, timestampMs: 3400, skewMs: 10, nodes: [heroNode] } },
        { id: 20, png: "AA==", timestampMs: 3800, phase: "loading", staleDom: true, dom: null },
        { id: 30, png: "AA==", timestampMs: 4350, phase: "loading", staleDom: false, dom: { id: 2, timestampMs: 4350, skewMs: 10, nodes: [heroNode, popupNode] } },
      ],
      events: [],
      ttiMs: 4350,
      durationMs: 4350,
      endedBy: "QUIET",
      degradations: [],
    });

  const caseBBundle = makeCaseBBundle();
  const caseBTransitionSense = saliencyFrameSchema.parse({
    frameId: 20, map: gridMap, staticPeak: 0.4, staticReferenceFrame: null, motionPeak: 0.135, change: 0.003,
    motionPoint: { x: 1200, y: 740 }, entropy: 1, anomalies: [],
  });
  const caseBCands = coreMath.ground(caseBBundle, caseBTransitionSense);
  const caseBPopup = caseBCands.find((c) => c.selector === "#popup");
  assert.ok(caseBPopup && caseBPopup.prevRect === undefined, "Transitioning frame with newly mounted forward DOM <=1000ms must prefer F3 #popup as new.");

  const caseCStaticSense = saliencyFrameSchema.parse({
    frameId: 20, map: gridMap, staticPeak: 0.4, staticReferenceFrame: null, motionPeak: 0.001, change: 0.0001,
    motionPoint: null, entropy: 1, anomalies: [],
  });
  const caseCStaticCands = coreMath.ground(caseBBundle, caseCStaticSense);
  assert.equal(caseCStaticCands.some((c) => c.selector === "#popup"), false, "Unchanged static frame must keep closer backward DOM without leaking future #popup.");

  const shiftedCaseABundle = makeCaseABundle([
    {
      kind: "LAYOUT_SHIFT",
      timestampMs: 4100,
      score: 0.2,
      hadRecentInput: false,
      sources: [{ selector: "#hero", previous: heroNode.rect, current: { ...heroNode.rect, y: 300 } }],
    },
  ]);
  const shiftedCaseACands = coreMath.ground(shiftedCaseABundle, caseASense);
  assert.equal(shiftedCaseACands.some((c) => c.selector === "#popup"), false, "Must never cross a future layout shift to read forward DOM.");
});

test("Diagnostics attribute focal displacement only to supported, horizontally aligned causes", async () => {
  const { captureBundleSchema, focusFrameSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const { coreMath } = await import("./src/index.ts");
  const box = (x: number, y: number, height: number) => ({ x, y, width: 100, height });
  const node = (selector: string, tag: string, role: string, rect: ReturnType<typeof box>) => ({
    selector, tag, label: selector, role, rect, depth: 2, interactive: role === "button",
    pendingHydration: false, fontSize: 20, color: "", background: "",
  });
  function run(kind: "img" | "banner", reserved: boolean, x: number, stale: boolean, diverted: boolean,
    options: { unloaded?: boolean; outOfFlow?: boolean; noEvent?: boolean; unrelated?: boolean; growth?: number } = {}) {
    const victim = node("#primary-cta", "button", "button", box(100, 100, 40));
    const moved = { ...victim, rect: box(100, 200, 40) };
    const culprit = { ...node("#insert", kind === "img" ? "img" : "div", kind === "img" ? "image" : "banner", box(x, 0, options.growth ?? 100)),
      ...(options.outOfFlow ? { outOfFlow: true } : {}),
      ...(kind === "img" && !options.unloaded ? { intrinsicSize: { width: 100, height: 100 } } : {}),
      ...(kind === "img" ? { hasExplicitAspectRatio: reserved } : {}) };
    const frames = [[victim], [moved, culprit]].map((nodes, i) => ({
      id: i + 1, png: "AA==", timestampMs: 100 + 300 * i, staleDom: stale && i === 0,
      dom: stale && i === 0 ? null : { id: i + 1, timestampMs: 100 + 300 * i, skewMs: 0, nodes },
    }));
    const bundle = captureBundleSchema.parse({ url: "https://example.org", viewport, frames,
      events: options.noEvent ? [] : [{ kind: "LAYOUT_SHIFT", timestampMs: 390, hadRecentInput: false, score: 0.2,
        sources: [{ selector: victim.selector, previous: victim.rect, current: options.unrelated ? box(180, 100, 40) : moved.rect }] }],
      ttiMs: 400, durationMs: 400, endedBy: "QUIET", degradations: [] });
    const senses = frames.map(f => saliencyFrameSchema.parse({ frameId: f.id, map: { columns: 1, rows: 1, values: [1] },
      motionPeak: 1, staticPeak: 1, change: 0.1, motionPoint: null, entropy: 0, anomalies: [] }));
    const focused = [victim, diverted ? culprit : moved].map((target, i) => {
      return focusFrameSchema.parse({ frameId: i + 1, timestampMs: 100 + 300 * i, focus: {
        frameId: i + 1, selector: target.selector, label: target.label, role: target.role, rect: target.rect,
        point: { x: target.rect.x + 50, y: target.rect.y + target.rect.height / 2 },
        saliency: 1, motion: 1, interactive: target.interactive, pendingHydration: false },
        candidates: [], confidence: 1, source: "local", attribution: diverted ? "CLS_HIJACK" : "NORMAL" });
    });
    return coreMath.measure(bundle, senses, focused).findings;
  }
  const image = run("img", false, 100, false, false);
  assert.deepEqual(image.map(f => [f.code, f.culpritSelector, f.victimSelector]), [["UNSIZED_MEDIA_SHIFT", "#insert", "#primary-cta"]]);
  assert.deepEqual(run("img", true, 100, false, false), []);
  assert.deepEqual(run("img", false, 350, false, false), []);
  assert.deepEqual(run("img", false, 100, true, false), []);
  assert.deepEqual(run("banner", false, 100, false, false), []);
  assert.deepEqual(run("img", false, 100, false, false, { unloaded: true }), []);
  assert.deepEqual(run("img", false, 100, false, false, { unrelated: true }), []);
  assert.deepEqual(run("img", false, 100, false, false, { noEvent: true }), []);
  assert.deepEqual(run("img", false, 100, false, false, { growth: 10 }), []);
  assert.deepEqual(run("banner", false, 100, false, true, { outOfFlow: true }), []);
  fc.assert(fc.property(fc.integer({ min: -50, max: 340 }), fc.boolean(), fc.boolean(), fc.boolean(), (x, stale, diverted, fixed) => {
    const result = run("banner", false, x, stale, diverted, { outOfFlow: fixed });
    assert.deepEqual(result, run("banner", false, x, stale, diverted, { outOfFlow: fixed }));
    const expected = x > 0 && x < 200 && !stale && diverted && !fixed;
    assert.deepEqual(result.map(f => [f.code, f.culpritSelector, f.victimSelector]),
      expected ? [["INJECTED_CONTENT_HIJACK", "#insert", "#primary-cta"]] : []);
    assert.ok(result.length <= 6 * 2);
  }), settings);
});

test("Hydration diagnoses use the measured focus window and the longest overlapping task", async () => {
  const { captureBundleSchema, focusFrameSchema } = await import("@pivoi/contracts");
  const { coreMath } = await import("./src/index.ts");
  const focus = focusFrameSchema.parse({ frameId: 1, timestampMs: 100, source: "local", confidence: 1, attribution: "NORMAL",
    candidates: [], focus: { frameId: 1, selector: "#buy", label: "Buy", role: "button", rect: { x: 5, y: 5, width: 50, height: 20 },
      point: { x: 30, y: 15 }, saliency: 1, motion: 0, interactive: true, pendingHydration: true } });
  fc.assert(fc.property(fc.integer({ min: 0, max: 1_000 }), fc.integer({ min: 60, max: 200 }), (duration, length) => {
    const bundle = captureBundleSchema.parse({ url: "https://example.org", viewport,
      frames: [{ id: 1, timestampMs: 100, dom: null, staleDom: true, png: "AA==" }],
      events: [{ kind: "LONG_TASK", timestampMs: 20, durationMs: 80 }, { kind: "LONG_TASK", timestampMs: 100, durationMs: 55 },
        { kind: "LONG_TASK", timestampMs: 155, durationMs: length }, { kind: "HYDRATED", timestampMs: 100 + duration,
          selector: "#buy", evidence: "listener" }, { kind: "LONG_TASK", timestampMs: 100 + duration, durationMs: 1200 }]
        .sort((a, b) => a.timestampMs - b.timestampMs), ttiMs: 2300, durationMs: 2300, endedBy: "QUIET", degradations: [] });
    const measured = coreMath.measure(bundle, [], [focus]);
    assert.equal(measured.metrics.focalDeadGazeMs, duration);
    assert.equal(measured.findings.length, Number(duration >= 250));
    const finding = measured.findings[0];
    if (finding) {
      assert.equal(finding.victimSelector, "#buy");
      assert.equal(finding.culpritSelector, null);
      assert.ok(finding.explanation.includes(`A ${length} ms main-thread task began at 155 ms`));
    }
  }), settings);
});

test("A peripheral hijack can diagnose edge motion without a style anomaly, while central movement stays unflagged", async () => {
  const { diagnose } = await import("./src/diagnostics.ts");
  const { captureBundleSchema, focusFrameSchema, hijackSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const frames = [100, 200].map((ms, i) => ({ id: i + 1, timestampMs: ms, dom: null, staleDom: true, png: "AA==" }));
  const bundle = captureBundleSchema.parse({ frames, url: "https://example.org", viewport,
    events: [], ttiMs: 200, durationMs: 200, endedBy: "QUIET", degradations: [] });
  const timeline = frames.map(f => focusFrameSchema.parse({ frameId: f.id, timestampMs: f.timestampMs,
    source: "local", confidence: 0, attribution: "NORMAL", candidates: [], focus: null }));
  const hijack = hijackSchema.parse({ frameId: 2, timestampMs: 200, category: "PERIPHERAL_MOTION_DISTRACTION",
    distance: 500, selector: "#bubble" });
  function detect(x: number, y: number, hasHijack: boolean) {
    const senses = frames.map(f => saliencyFrameSchema.parse({ frameId: f.id, map: { columns: 1, rows: 1, values: [1] },
      motionPeak: 1, staticPeak: 1, change: 0.01, motionPoint: { x, y }, entropy: 0, anomalies: [] }));
    return diagnose(bundle, timeline, senses, { shifts: [], hijacks: hasHijack ? [hijack] : [] }, { frame: undefined, value: timestampMs(0) });
  }
  assert.deepEqual(detect(630, 470, true).map(f => [f.code, f.culpritSelector, f.victimSelector]),
    [["PERIPHERAL_ANIMATION_DISTRACTION", "#bubble", null]]);
  assert.deepEqual(detect(320, 240, true), []);
  assert.deepEqual(detect(630, 470, false), []);

  const normalAnomalies = frames.map((f, i) => saliencyFrameSchema.parse({ frameId: f.id, map: { columns: 1, rows: 1, values: [1] },
    motionPeak: 1, staticPeak: 1, change: 0.05, motionPoint: { x: 630, y: 470 }, entropy: 0,
    anomalies: i === 1 ? [{ code: "PERIPHERAL_MOTION_DISTRACTION", frameId: f.id, timestampMs: f.timestampMs, selector: "#hero", magnitude: score(0.8) }] : [] }));
  assert.deepEqual(diagnose(bundle, timeline, normalAnomalies, { shifts: [], hijacks: [] }, { frame: undefined, value: timestampMs(0) }), [],
    "First-paint or non-hijack peripheral anomalies with NORMAL attribution must not emit false-positive findings.");
});

test("Diagnostics resolve equal-height wrapper/child banner ties to the outer container", async () => {
  const { captureBundleSchema, focusFrameSchema, saliencyFrameSchema } = await import("@pivoi/contracts");
  const { coreMath } = await import("./src/index.ts");
  const box = (x: number, y: number, height: number) => ({ x, y, width: 100, height });
  const node = (selector: string, role: string, rect: ReturnType<typeof box>, depth: number) => ({
    selector, tag: role === "button" ? "button" : "div", label: selector, role, rect, depth,
    interactive: role === "button", pendingHydration: false, fontSize: 20, color: "", background: "",
  });
  const victim = node("#primary-cta", "button", box(100, 100, 40), 2);
  const moved = { ...victim, rect: box(100, 200, 40) };
  const outer = node("#promo-banner", "banner", box(100, 0, 100), 2);
  const inner = node("#promo-banner > div:nth-of-type(1)", "other", box(100, 0, 100), 3);
  const frames = [[victim], [moved, inner, outer]].map((nodes, i) => ({
    id: i + 1, png: "AA==", timestampMs: 100 + 300 * i, staleDom: false,
    dom: { id: i + 1, timestampMs: 100 + 300 * i, skewMs: 0, nodes },
  }));
  const bundle = captureBundleSchema.parse({ url: "https://example.org", viewport, frames,
    events: [{ kind: "LAYOUT_SHIFT", timestampMs: 390, hadRecentInput: false, score: 0.2,
      sources: [{ selector: victim.selector, previous: victim.rect, current: moved.rect }] }],
    ttiMs: 400, durationMs: 400, endedBy: "QUIET", degradations: [] });
  const senses = frames.map(f => saliencyFrameSchema.parse({ frameId: f.id, map: { columns: 1, rows: 1, values: [1] },
    motionPeak: 1, staticPeak: 1, change: 0.1, motionPoint: null, entropy: 0, anomalies: [] }));
  const focused = [victim, outer].map((target, i) => focusFrameSchema.parse({ frameId: i + 1, timestampMs: 100 + 300 * i,
    focus: { frameId: i + 1, selector: target.selector, label: target.label, role: target.role, rect: target.rect,
      point: { x: target.rect.x + 50, y: target.rect.y + target.rect.height / 2 },
      saliency: 1, motion: 1, interactive: target.interactive, pendingHydration: false },
    candidates: [], confidence: 1, source: "local", attribution: i === 1 ? "CLS_HIJACK" : "NORMAL" }));
  assert.deepEqual(coreMath.measure(bundle, senses, focused).findings.map(f => [f.code, f.culpritSelector, f.victimSelector]),
    [["INJECTED_CONTENT_HIJACK", "#promo-banner", "#primary-cta"]]);
});
