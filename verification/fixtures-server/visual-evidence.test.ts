import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { captureBundleSchema, viewportSchema } from "@pivoi/contracts";
import { createFrameComparator, createSaliencyEngine } from "@pivoi/engine-saliency";
import { coreMath } from "@pivoi/core-math";
import { channels } from "../../packages/03-engine-saliency/src/raster.ts";

const viewport = viewportSchema.parse({ width: 360, height: 240 });
const boxes = [
  { x: 90, y: 30, width: 180, height: 36 },
  { x: 15, y: 150, width: 100, height: 60 },
  { x: 235, y: 150, width: 100, height: 60 },
];
async function frame(colors: string[], id: number) {
  const svg = `<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="white"/>${boxes.map((b, i) => `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${colors[i]}"/>`).join("")}</svg>`;
  const png = (await sharp(Buffer.from(svg)).png().toBuffer()).toString("base64");
  return {
    id,
    timestampMs: id * 100,
    png,
    staleDom: false,
    dom: {
      id,
      timestampMs: id * 100,
      skewMs: 0,
      nodes: boxes.map((rect, i) => ({
        selector: "#unit" + i,
        label: i ? "Picture " + i : "Existing heading",
        role: i ? "image" : "heading",
        rect,
        depth: 3,
        interactive: false,
        pendingHydration: false,
        fontSize: i ? 0 : 36,
        color: "rgb(0,0,0)",
        background: "transparent",
      })),
    },
  };
}
test("VISUAL-1 each changed region retains local pixel evidence, not only the single global motion peak", async () => {
  const bundle = captureBundleSchema.parse({
    url: "https://example.test",
    viewport,
    frames: [await frame(["black", "white", "white"], 1), await frame(["black", "black", "red"], 2)],
    events: [],
    durationMs: 200,
    ttiMs: 200,
    endedBy: "QUIET",
    degradations: [],
  });
  const result = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(
    bundle,
    new AbortController().signal,
  );
  assert.ok(result.ok);
  const sense = result.value.frames[1]!;
  assert.ok(sense.changeMap, "The full measured change grid must reach grounding.");
  const candidates = coreMath.ground(bundle, sense);
  for (const selector of ["#unit1", "#unit2"]) {
    const candidate = candidates.find((c) => c.selector === selector);
    assert.ok(candidate?.visualChange && candidate.visualChange.mean > 0.5, selector);
    assert.ok(candidate.visualChange.share > 0.25, "Both changed regions must retain their contribution.");
  }
  assert.equal(candidates.find((c) => c.selector === "#unit0")?.visualChange?.mean, 0);
});
test("VISUAL-2 identical nonblank frames carry measured zero change, with no fabricated onset", async () => {
  const bundle = captureBundleSchema.parse({
    url: "https://example.test",
    viewport,
    frames: [await frame(["black", "white", "white"], 1), await frame(["black", "white", "white"], 2)],
    events: [],
    durationMs: 200,
    ttiMs: 200,
    endedBy: "QUIET",
    degradations: [],
  });
  const result = await createSaliencyEngine({ kind: "heuristic", path: undefined }).analyze(
    bundle,
    new AbortController().signal,
  );
  assert.ok(result.ok);
  const sense = result.value.frames[1]!;
  assert.ok(sense.changeMap);
  assert.ok(sense.changeMap.values.every((value) => value === 0));
  const candidates = coreMath.ground(bundle, sense);
  assert.ok(candidates.length && candidates.every((c) => c.visualChange?.share === 0));
});

test("VISUAL-3 equal small RGB steps gain more heat on dark pixels, but retain linear change evidence", () => {
  const raster = (levels: number[]) => ({
    columns: levels.length, rows: 1, pixelWidth: levels.length * 5, pixelHeight: 5,
    data: Buffer.from(Array.from({ length: 25 * 3 * levels.length }, (_, i) =>
      levels[Math.floor(i / 15) % levels.length]!)),
  });
  const before = raster([16, 200, 0, 60]), after = raster([20, 204, 1, 60]);
  for (const [a, b] of [[before, after], [after, before]] as const) {
    const sense = channels(b, a, [], viewport);
    const delta = 4 / 255;
    assert.ok(sense.motion[0]! > sense.motion[1]!, "The dark and bright pulses have equal absolute change.");
    assert.ok(Math.abs(sense.motion[1]! - delta) < 1e-10, "The bright pulse gets linear heat.");
    assert.ok(sense.motion[2]! <= 1.5 / 255 + 1e-10, "A one-level near-black fluctuation has bounded gain.");
    assert.equal(sense.motion[3], 0);
    assert.ok(Math.abs(sense.motionPeak - delta) < 1e-10);
    assert.ok(Math.abs(sense.change - 9 / (4 * 255)) < 1e-10);
    [4, 4, 1, 0].forEach((step, i) => assert.ok(Math.abs(sense.changeMap.values[i]! - step / 255) < 1e-10));
    assert.deepEqual(sense.motionPoint, { x: 45, y: 120 });
  }
});

test("VISUAL-4 RMS motion heat preserves sparse localized font and ribbon edges without inflating linear change evidence", () => {
  const columns = 2, rows = 1, pixelWidth = columns * 5, pixelHeight = 5;
  const before = Buffer.alloc(pixelWidth * pixelHeight * 3, 24);
  const after = Buffer.from(before);
  for (let x = 0; x < 4; x++) {
    const i = (2 * pixelWidth + x) * 3;
    after[i] = 84;
    after[i + 1] = 84;
    after[i + 2] = 84;
  }
  const noise = (2 * pixelWidth + 5) * 3;
  after[noise] = 25;
  after[noise + 1] = 25;
  after[noise + 2] = 25;
  const sense = channels({ columns, rows, pixelWidth, pixelHeight, data: after },
    { columns, rows, pixelWidth, pixelHeight, data: before }, [], viewport);
  const expectedLinearMean = (4 * 60 / 255) / 25;
  assert.ok(Math.abs(sense.changeMap.values[0]! - expectedLinearMean) < 1e-10, "Linear changeMap must remain the exact arithmetic mean.");
  assert.ok(Math.abs(sense.motionPeak - expectedLinearMean) < 1e-10, "motionPeak must remain the exact linear peak.");
  assert.ok(sense.motion[0]! > expectedLinearMean * 2.2, `Expected RMS heat (>2.2x mean) for sparse stroke, got ${sense.motion[0]} vs mean ${expectedLinearMean}.`);
  assert.ok(sense.motion[1]! < 0.002, `Single-pixel 1-level dark flicker must stay negligible, got ${sense.motion[1]}.`);
});

test("VISUAL-5 createFrameComparator separates micro-flicker from localized updates and subtle motion", async () => {
  const compare = createFrameComparator();
  const base = (await frame(["black", "white", "white"], 1)).png;
  const micro = (await sharp(Buffer.from('<svg width="360" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="360" height="240" fill="white"/><rect x="90" y="30" width="180" height="36" fill="black"/><rect x="1" y="1" width="2" height="2" fill="#fbfbfb"/></svg>')).png().toBuffer()).toString("base64");
  const local = (await frame(["black", "white", "red"], 2)).png;

  const same = await compare(base, base, viewport);
  assert.equal(same.mean, 0);
  assert.equal(same.peak, 0);

  const flicker = await compare(base, micro, viewport);
  assert.ok(flicker.mean < 0.00025 && flicker.peak < 0.04, `Micro-flicker should stay below filter threshold, got ${JSON.stringify(flicker)}.`);

  const updated = await compare(base, local, viewport);
  assert.ok(updated.mean >= 0.00025 && updated.peak >= 0.04, `Localized region update must exceed filter threshold, got ${JSON.stringify(updated)}.`);
});
