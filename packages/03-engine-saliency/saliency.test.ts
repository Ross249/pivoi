import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { captureBundleSchema, viewportSchema, type DomNode } from "@peek/contracts";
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
  const missing = await createSaliencyEngine({ kind: "umsi", path: "/nonexistent/peek-umsi.onnx" }).analyze(bundle, new AbortController().signal);
  assert.equal(missing.ok, true);
  if (missing.ok) {
    assert.equal(missing.value.model, "heuristic");
    assert.ok(missing.value.degradations.some(error => error.code === "SALIENCY_MODEL_UNAVAILABLE"));
  }
  const dir = await mkdtemp(join(tmpdir(), "peek-bad-onnx-"));
  try {
    const corrupt = join(dir, "broken.onnx");
    await writeFile(corrupt, "not a valid onnx protobuf");
    const degraded = await createSaliencyEngine({ kind: "sum", path: corrupt }).analyze(bundle, new AbortController().signal);
    assert.equal(degraded.ok, true);
    if (degraded.ok) {
      assert.equal(degraded.value.model, "heuristic");
      assert.ok(degraded.value.degradations.some(error => error.code === "SALIENCY_MODEL_UNAVAILABLE"));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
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

test("SAL-3 SUM ONNX produces normalized simplex maps, parallelizes keyframes, and reuses staticReferenceFrame across subtle changes", async context => {
  const modelPath = resolve(".cache/peek-models/sum-ui.onnx");
  if (!existsSync(modelPath)) {
    context.skip("Cached SUM ONNX model not present in .cache/peek-models/sum-ui.onnx");
    return;
  }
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
      { id: 4, timestampMs: 300, png: promoPng, dom: null, staleDom: true },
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
  const result = await engine.analyze(bundle, new AbortController().signal);
  const single = await engine.analyze(singleBundle, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.equal(single.ok, true);
  if (!result.ok || !single.ok) return;
  assert.equal(result.value.model, "sum");
  assert.deepEqual(result.value.degradations, []);
  const [f1, f2, f3, f4] = result.value.frames;
  assert.ok(f1 && f2 && f3 && f4);
  assert.equal(f1.staticReferenceFrame, 1);
  assert.equal(f2.staticReferenceFrame, 1, "Unchanged static frame must reuse the cached SUM reference frame.");
  assert.equal(f3.staticReferenceFrame, 1, "Subtle <1.2% peripheral change must reuse the cached SUM reference frame.");
  assert.equal(f4.staticReferenceFrame, 4, "Visually changed frame must trigger fresh SUM inference.");
  const singleFirst = single.value.frames[0]!;
  for (let i = 0; i < f1.map.values.length; i++) {
    assert.ok(Math.abs((f1.map.values[i] ?? 0) - (singleFirst.map.values[i] ?? 0)) < 1e-6, "Parallel SUM must match single-frame inference.");
  }
  for (const frame of [f1, f2, f3, f4]) {
    const sum = frame.map.values.reduce((acc, v) => acc + v, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6);
    assert.ok(frame.entropy >= 0 && Number.isFinite(frame.entropy));
  }
});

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
