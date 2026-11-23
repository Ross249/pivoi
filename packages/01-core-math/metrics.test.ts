import { strict as assert } from "node:assert";
import { test } from "node:test";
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
        candidates: visible ? [candidate] : [], confidence: visible ? 1 : 0, source: "rule", attribution: "NORMAL" });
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

test("MATH-9 non-rule semantic NORMAL attribution vetoes false-positive hijacks while preserving rule and confirmed hijacks", async () => {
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
  const mkFocus = (source: "local" | "rule" | "live" | "replay", attribution: "NORMAL" | "CLS_HIJACK") => [
    focusFrameSchema.parse({ frameId: 1, timestampMs: 0, focus: hero, candidates: [hero], confidence: 0.9, source, attribution: "NORMAL" }),
    focusFrameSchema.parse({ frameId: 2, timestampMs: 500, focus: banner, candidates: [banner], confidence: 0.9, source, attribution }),
  ];
  const vetoed = coreMath.measure(bundle, senses, mkFocus("replay", "NORMAL"));
  assert.equal(vetoed.metrics.hijackCount, 0, "Replayed Jev NORMAL attribution must veto false-positive hijacks.");
  assert.ok(vetoed.metrics.pCLS > 0, "pCLS still records the measured focal shift.");
  const localVetoed = coreMath.measure(bundle, senses, mkFocus("local", "NORMAL"));
  assert.equal(localVetoed.metrics.hijackCount, 0, "Local semantic NORMAL attribution must veto false-positive hijacks.");
  const localConfirmed = coreMath.measure(bundle, senses, mkFocus("local", "CLS_HIJACK"));
  assert.ok(localConfirmed.hijacks.some(event => event.category === "CLS_HIJACK"));
  const confirmed = coreMath.measure(bundle, senses, mkFocus("replay", "CLS_HIJACK"));
  assert.ok(confirmed.hijacks.some(event => event.category === "CLS_HIJACK"));
  const offline = coreMath.measure(bundle, senses, mkFocus("rule", "NORMAL"));
  assert.ok(offline.hijacks.some(event => event.category === "CLS_HIJACK"));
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
