import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import sharp from "sharp";
import { captureBundleSchema, viewportSchema, type DomNode } from "@pivoi/contracts";
import { createSaliencyEngine } from "./src/index.ts";

const viewport = viewportSchema.parse({ width: 360, height: 240 });

async function pngFromSvg(svg: string): Promise<string> {
  return (await sharp(Buffer.from(svg)).png().toBuffer()).toString("base64");
}

function section(id: string, y: number, height: number, background: string): DomNode {
  return {
    selector: id as DomNode["selector"],
    label: id,
    role: "section",
    rect: { x: 0 as never, y: y as never, width: 360 as never, height: height as never },
    depth: 2,
    interactive: false,
    pendingHydration: false,
    fontSize: 16 as never,
    color: "rgb(20, 20, 20)",
    background,
  };
}

test("SAL-1 missing or corrupt ONNX graphs degrade gracefully to heuristic and respect AbortSignal", async () => {
  const png = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="white"/><rect x="40" y="40" width="160" height="50" fill="black"/></svg>');
  const bundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [{ id: 1, timestampMs: 100, png, dom: null, staleDom: true }],
    events: [],
    ttiMs: 100,
    durationMs: 100,
    endedBy: "QUIET",
    degradations: [],
  });
  const noPath = await createSaliencyEngine({ kind: "sum", path: undefined }).analyze(bundle, new AbortController().signal);
  assert.equal(noPath.ok, true);
  if (noPath.ok) {
    assert.equal(noPath.value.model, "heuristic");
    assert.ok(noPath.value.degradations.some(error => error.code === "SALIENCY_MODEL_UNAVAILABLE"));
  }
  const missing = await createSaliencyEngine({ kind: "sum", path: "/nonexistent/pivoi-sum.onnx" }).analyze(bundle, new AbortController().signal);
  assert.equal(missing.ok, true);
  if (missing.ok) {
    assert.equal(missing.value.model, "heuristic");
    assert.ok(missing.value.degradations.some(error => error.code === "SALIENCY_MODEL_UNAVAILABLE"));
  }
  const dir = await mkdtemp(join(tmpdir(), "pivoi-bad-onnx-"));
  try {
    const corrupt = join(dir, "broken.onnx");
    await writeFile(corrupt, "not a valid onnx protobuf");
    const required = await createSaliencyEngine({ kind: "sum", path: corrupt, requireModel: true }).analyze(bundle, new AbortController().signal);
    assert.ok(!required.ok && required.error.code === "SALIENCY_MODEL_UNAVAILABLE");
    const degraded = await createSaliencyEngine({ kind: "sum", path: corrupt }).analyze(bundle, new AbortController().signal);
    assert.equal(degraded.ok, true);
    if (degraded.ok) {
      assert.equal(degraded.value.model, "heuristic");
      assert.ok(degraded.value.degradations.some(error => error.code === "SALIENCY_MODEL_UNAVAILABLE"));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const mismatch = await createSaliencyEngine({
    kind: "sum",
    path: resolve(import.meta.dirname, "../../verification/fixtures-server/saliency-invalid-image-only.onnx"),
  }).analyze(bundle, new AbortController().signal);
  assert.equal(mismatch.ok, true);
  if (mismatch.ok) {
    assert.equal(mismatch.value.model, "heuristic");
    assert.ok(mismatch.value.degradations.some(error =>
      error.code === "SALIENCY_MODEL_UNAVAILABLE" && error.message.includes("UI condition 3")));
  }
  const aborted = new AbortController();
  aborted.abort("deadline");
  const cancelled = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(bundle, aborted.signal);
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.error.code, "AUDIT_DEADLINE");
});

test("SAL-2 detects Lab color and vertical spacing section discontinuities without false positives", async () => {
  const png = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="white"/></svg>');
  const uniformNodes = [
    section("#s1", 0, 40, "rgb(245, 246, 250)"),
    section("#s2", 60, 40, "rgb(244, 245, 249)"),
    section("#s3", 120, 40, "rgb(245, 246, 250)"),
    section("#s4", 180, 40, "rgb(244, 245, 249)"),
  ];
  const brokenNodes = [
    section("#s1", 0, 30, "rgb(180, 0, 32)"),
    section("#s2", 35, 30, "rgb(245, 246, 250)"),
    section("#s3", 70, 30, "rgb(245, 246, 250)"),
    section("#s4", 210, 30, "rgb(245, 246, 250)"),
  ];
  const bundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [
      { id: 1, timestampMs: 100, png, staleDom: false, dom: { id: 1, timestampMs: 100, skewMs: 0, nodes: uniformNodes } },
      { id: 2, timestampMs: 250, png, staleDom: false, dom: { id: 2, timestampMs: 250, skewMs: 0, nodes: brokenNodes } },
    ],
    events: [],
    ttiMs: 250,
    durationMs: 250,
    endedBy: "QUIET",
    degradations: [],
  });
  const result = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(bundle, new AbortController().signal);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const first = result.value.frames[0]!;
  const second = result.value.frames[1]!;
  assert.equal(first.anomalies.filter(item => item.code === "SECTION_COLOR_DISCONTINUITY" || item.code === "SECTION_SPACING_DISCONTINUITY").length, 0);
  const colorAnomaly = second.anomalies.find(item => item.code === "SECTION_COLOR_DISCONTINUITY" && item.selector === "#s1");
  const spacingAnomaly = second.anomalies.find(item => item.code === "SECTION_SPACING_DISCONTINUITY");
  assert.ok(colorAnomaly && colorAnomaly.magnitude >= 18, "Expected CIELAB delta-E >= 18 color discontinuity on #s1.");
  assert.ok(spacingAnomaly && spacingAnomaly.magnitude >= 35, "Expected section gap std-dev >= 35px spacing discontinuity.");
});

async function checkOnnxInference(modelPath: string) {
  const heroPng = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="#f5f6fa"/><rect x="30" y="50" width="220" height="44" fill="#15152a"/><rect x="30" y="115" width="110" height="36" fill="#06796a"/></svg>');
  const subtlePng = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="#f5f6fa"/><rect x="30" y="50" width="220" height="44" fill="#15152a"/><rect x="30" y="115" width="110" height="36" fill="#06796a"/><rect x="316" y="16" width="24" height="24" fill="#b8b8c4"/></svg>');
  const promoPng = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="#f5f6fa"/><rect x="0" y="0" width="360" height="60" fill="#b50020"/><rect x="30" y="110" width="220" height="44" fill="#15152a"/></svg>');
  const bundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [
      { id: 1, timestampMs: 100, png: heroPng, dom: null, staleDom: true },
      { id: 2, timestampMs: 200, png: heroPng, dom: null, staleDom: true },
      { id: 3, timestampMs: 250, png: subtlePng, dom: null, staleDom: true },
      { id: 4, timestampMs: 275, png: subtlePng, dom: null, staleDom: true },
      { id: 5, timestampMs: 300, png: promoPng, dom: null, staleDom: true },
    ],
    events: [],
    ttiMs: 300,
    durationMs: 300,
    endedBy: "QUIET",
    degradations: [],
  });
  const singleBundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [{ id: 1, timestampMs: 100, png: heroPng, dom: null, staleDom: true }],
    events: [],
    ttiMs: 100,
    durationMs: 100,
    endedBy: "QUIET",
    degradations: [],
  });
  const engine = createSaliencyEngine({ kind: "sum", path: modelPath });
  let result: Awaited<ReturnType<typeof engine.analyze>>;
  let single: Awaited<ReturnType<typeof engine.analyze>>;
  try {
    result = await engine.analyze(bundle, new AbortController().signal);
    single = await engine.analyze(singleBundle, new AbortController().signal);
  } finally {
    await engine.close?.();
  }
  assert.ok(result.ok && single.ok);
  for (const analysis of [result.value, single.value]) {
    assert.deepEqual(analysis.degradations, []);
    assert.equal(analysis.model, "sum");
  }
  const [f1, f2, f3, f4, f5] = result.value.frames;
  assert.ok(f1 && f2 && f3 && f4 && f5);
  assert.equal(f1.staticReferenceFrame, 1);
  assert.equal(f2.staticReferenceFrame, 1, "Unchanged static frame must reuse the reference frame.");
  assert.equal(f3.staticReferenceFrame, 1, "Subtle <1.2% peripheral change must reuse the reference frame.");
  assert.equal(f4.staticReferenceFrame, 1);
  assert.deepEqual(f4.map, f1.map, "Once motion settles, the subtly changed image must use the original static map.");
  assert.equal(f5.staticReferenceFrame, 5, "Visually changed frame must trigger fresh inference.");
  const singleFirst = single.value.frames[0]!;
  for (let i = 0; i < f1.map.values.length; i++) {
    assert.ok(Math.abs((f1.map.values[i] ?? 0) - (singleFirst.map.values[i] ?? 0)) < 1e-6, "Batch and single-frame inference must agree.");
  }
  for (const frame of result.value.frames) {
    const sum = frame.map.values.reduce((acc, v) => acc + v, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6);
    assert.ok(frame.entropy >= 0 && Number.isFinite(frame.entropy));
  }
  return f1.map;
}

async function checkProbe(filename: string) {
  const map = await checkOnnxInference(resolve(import.meta.dirname, "../../verification/fixtures-server", filename));
  const at = (x: number, y: number) =>
    map.values[Math.floor(y / viewport.height * map.rows) * map.columns + Math.floor(x / viewport.width * map.columns)]!;
  // The SUM probe returns R + 2G + 3B (ImageNet-normalized) + 12 from UI condition 3.
  // Interior color ratios survive both map normalizations and are independent of resize edges.
  const background = at(335, 215); // #f5f6fa
  assert.ok(Math.abs(at(95, 75) / background - 0.14035668) < 1e-5, "Expected #15152a / background saliency.");
  assert.ok(Math.abs(at(85, 135) / background - 0.39117008) < 1e-5, "Expected #06796a / background saliency.");
}

test("SAL-3 real ONNX inference preprocesses RGB, feeds UI condition 3 and reuses static maps",
  () => checkProbe("saliency-probe.onnx"));

const cachedSum = resolve(".cache/pivoi-models/sum-ui.onnx");
test.skipIf(!existsSync(cachedSum))(
  "cached SUM checkpoint also satisfies the keyframe contract",
  async () => {
    await checkOnnxInference(cachedSum);
  },
  30_000,
);

test("SAL-4 persistent unchanged section discontinuities are reported once instead of duplicated on every frame", async () => {
  const png = await pngFromSvg('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="white"/></svg>');
  const uniformNodes = [
    section("#s1", 0, 40, "rgb(245, 246, 250)"),
    section("#s2", 60, 40, "rgb(244, 245, 249)"),
    section("#s3", 120, 40, "rgb(245, 246, 250)"),
    section("#s4", 180, 40, "rgb(244, 245, 249)"),
  ];
  const brokenNodes = [
    section("#s1", 0, 30, "rgb(180, 0, 32)"),
    section("#s2", 35, 30, "rgb(245, 246, 250)"),
    section("#s3", 70, 30, "rgb(245, 246, 250)"),
    section("#s4", 210, 30, "rgb(245, 246, 250)"),
  ];
  const reshiftedNodes = [
    section("#s1", 0, 30, "rgb(10, 80, 210)"),
    section("#s2", 35, 30, "rgb(245, 246, 250)"),
    section("#s3", 70, 30, "rgb(245, 246, 250)"),
    section("#s4", 210, 30, "rgb(245, 246, 250)"),
  ];
  const bundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [
      { id: 1, timestampMs: 100, png, staleDom: false, dom: { id: 1, timestampMs: 100, skewMs: 0, nodes: uniformNodes } },
      { id: 2, timestampMs: 250, png, staleDom: false, dom: { id: 2, timestampMs: 250, skewMs: 0, nodes: brokenNodes } },
      { id: 3, timestampMs: 400, png, staleDom: false, dom: { id: 3, timestampMs: 400, skewMs: 0, nodes: brokenNodes } },
      { id: 4, timestampMs: 550, png, staleDom: false, dom: { id: 4, timestampMs: 550, skewMs: 0, nodes: reshiftedNodes } },
    ],
    events: [],
    ttiMs: 550,
    durationMs: 550,
    endedBy: "QUIET",
    degradations: [],
  });
  const result = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(bundle, new AbortController().signal);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const [, f2, f3, f4] = result.value.frames;
  assert.ok(f2 && f3 && f4);
  const sectionCodes = (frame: typeof f2) =>
    frame.anomalies.filter(item => item.code === "SECTION_COLOR_DISCONTINUITY" || item.code === "SECTION_SPACING_DISCONTINUITY");
  assert.ok(sectionCodes(f2).length >= 2, "First broken frame must emit both color and spacing discontinuities.");
  assert.equal(sectionCodes(f3).length, 0, "Unchanged persistent section discontinuities must not repeat on subsequent frames.");
  assert.ok(
    f4.anomalies.some(item => item.code === "SECTION_COLOR_DISCONTINUITY" && item.selector === "#s1"),
    "A genuine new section color transition on a later frame must still be reported.",
  );
});

test("SAL-6 temporal attention decay attenuates prolonged static hotspots, elevates secondary regions, and resets on visual novelty", async () => {
  const twoTarget = await pngFromSvg(
    '<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="#ffffff"/>'
    + '<rect x="30" y="30" width="120" height="60" fill="#ff0040"/>'
    + '<rect x="230" y="140" width="90" height="50" fill="#909098"/></svg>',
  );
  const refreshed = await pngFromSvg(
    '<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="#ffffff"/>'
    + '<rect x="30" y="30" width="120" height="60" fill="#0066ff"/>'
    + '<rect x="230" y="140" width="90" height="50" fill="#909098"/></svg>',
  );
  const bundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [
      { id: 1, timestampMs: 100, png: twoTarget, dom: null, staleDom: true },
      { id: 2, timestampMs: 300, png: twoTarget, dom: null, staleDom: true },
      { id: 3, timestampMs: 1600, png: twoTarget, dom: null, staleDom: true },
      { id: 4, timestampMs: 3200, png: twoTarget, dom: null, staleDom: true },
      { id: 5, timestampMs: 3500, png: refreshed, dom: null, staleDom: true },
    ],
    events: [],
    ttiMs: 3500,
    durationMs: 3500,
    endedBy: "QUIET",
    degradations: [],
  });
  const decayed = await createSaliencyEngine({ kind: "heuristic", path: undefined, attentionDecay: true }).analyze(bundle, new AbortController().signal);
  const flat = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(bundle, new AbortController().signal);
  assert.ok(decayed.ok && flat.ok);

  const massIn = (map: typeof decayed.value.frames[0]["map"], rx: number, ry: number, rw: number, rh: number) => {
    let total = 0;
    for (let y = 0; y < map.rows; y++) {
      const py = ((y + 0.5) / map.rows) * viewport.height;
      if (py < ry || py > ry + rh) continue;
      for (let x = 0; x < map.columns; x++) {
        const px = ((x + 0.5) / map.columns) * viewport.width;
        if (px >= rx && px <= rx + rw) total += map.values[y * map.columns + x] ?? 0;
      }
    }
    return total;
  };

  const [f1, f2, f3, f4, f5] = decayed.value.frames;
  assert.ok(f1 && f2 && f3 && f4 && f5);
  assert.deepEqual(f2.map, f1.map, "Dwell within the 350ms fixation grace period must not decay.");
  const primary = (f: typeof f1) => massIn(f.map, 20, 20, 140, 80);
  const secondary = (f: typeof f1) => massIn(f.map, 220, 130, 110, 70);
  assert.ok(primary(f3) < primary(f1), `Primary hotspot should decay by 1.6s (${primary(f3)} vs ${primary(f1)}).`);
  assert.ok(primary(f4) < primary(f3), `Primary hotspot should keep decaying by 3.2s (${primary(f4)} vs ${primary(f3)}).`);
  assert.ok(secondary(f4) > secondary(f1), `Secondary region should gain relative attention share (${secondary(f4)} vs ${secondary(f1)}).`);
  assert.ok(primary(f5) > primary(f4), "Visual novelty on the primary region must reset habituation and rebound attention.");
  assert.deepEqual(flat.value.frames[3]?.map, flat.value.frames[0]?.map, "Default saliency without attentionDecay must keep static maps flat.");
  const largeGapBundle = captureBundleSchema.parse({
    url: "https://example.test/",
    viewport,
    frames: [
      { id: 1, timestampMs: 100, png: twoTarget, dom: null, staleDom: true },
      { id: 2, timestampMs: 12_100, png: twoTarget, dom: null, staleDom: true },
    ],
    events: [],
    ttiMs: 12_100,
    durationMs: 12_100,
    endedBy: "QUIET",
    degradations: [],
  });
  const largeGap = await createSaliencyEngine({ kind: "heuristic", path: undefined, attentionDecay: true }).analyze(largeGapBundle, new AbortController().signal);
  assert.ok(largeGap.ok);
  assert.ok(
    primary(largeGap.value.frames[1]!) > primary(f4),
    "A single compacted loading gap must cap exposure per step instead of slamming straight to the habituation floor.",
  );
  for (const frame of decayed.value.frames) {
    const sum = frame.map.values.reduce((acc, value) => acc + value, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6);
  }
});
