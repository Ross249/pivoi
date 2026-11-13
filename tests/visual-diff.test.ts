import { expect, test } from "bun:test";
import { detectChanges, detailPatches, intersectionOverUnion, readRaster, type Raster } from "../src/visual-diff";
import sharp from "sharp";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const raster = (width = 800, height = 600): Raster => ({ data: new Uint8Array(width * height * 3).fill(255), width, height, viewportWidth: width, viewportHeight: height });
function paint(image: Raster, x: number, y: number, width: number, height: number, value = 0) {
  for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) image.data.fill(value, (row * image.width + col) * 3, (row * image.width + col) * 3 + 3);
}

test("isolates 2px and 8px changes without a viewport percentage threshold", () => {
  const before = raster(), after = raster();
  paint(after, 310, 203, 2, 2); paint(after, 612, 431, 8, 8, 230);
  const change = detectChanges(before, after);
  expect(change.regions).toHaveLength(2);
  expect(change.fraction).toBeCloseTo(68 / (800 * 600), 8);
  expect(change.regions.map(region => region.bbox)).toEqual([{ x: 310, y: 203, width: 2, height: 2 }, { x: 612, y: 431, width: 8, height: 8 }]);
  expect(change.regions[1].meanDelta).toBe(25);
});

test("a 2px movement keeps local bounds and reuses the temporal region ID", () => {
  const a = raster(), b = raster(), c = raster();
  paint(a, 100, 100, 8, 8); paint(b, 102, 100, 8, 8); paint(c, 104, 100, 8, 8);
  const first = detectChanges(a, b), second = detectChanges(b, c, first.regions);
  expect(first.regions).toHaveLength(2);
  expect(first.regions.every(region => region.bbox.width === 2 && region.bbox.height === 8)).toBe(true);
  // Consecutive edge strips do not overlap; identical positions on blinking
  // changes still get deterministic IDs. Slight overlapping motion is matched.
  const d = raster(); paint(d, 103, 100, 8, 8);
  const overlapping = detectChanges(b, d, first.regions);
  expect(new Set(second.regions.map(region => region.id)).size).toBe(second.regions.length);
  const blink = detectChanges(raster(), b);
  const next = detectChanges(raster(), d, blink.regions);
  expect(next.regions[0].id).toBe(blink.regions[0].id);
  expect(overlapping.regions.every(region => region.bbox.width <= 2)).toBe(true);
});

test("large real changes are split into local components instead of full-hero overlays", () => {
  const before = raster(), after = raster(); paint(after, 0, 0, 800, 600, 0);
  const result = detectChanges(before, after);
  expect(result.fraction).toBe(1);
  expect(result.regions.every(region => region.bbox.width <= 160 && region.bbox.height <= 160)).toBe(true);
  expect(result.regions.reduce((total, region) => total + region.changedPixels, 0)).toBe(800 * 600);
});

test("dense scattered changes stay bounded while retaining their pixel counts", () => {
  const before = raster(), after = raster();
  let changed = 0;
  for (let y = 0; y < 600; y += 10) for (let x = 0; x < 800; x += 10) { paint(after, x, y, 1, 1); changed++; }
  const result = detectChanges(before, after);
  expect(result.regions.length).toBeLessThan(100);
  expect(result.regions.reduce((total, region) => total + region.changedPixels, 0)).toBe(changed);
});

test("image patches follow a compact visual feature, not a fixed third of the viewport", () => {
  const image = raster(); paint(image, 520, 230, 20, 20);
  const patches = detailPatches(image);
  expect(patches.length).toBeGreaterThan(0);
  expect(patches.every(box => box.width <= 128 && box.height <= 128)).toBe(true);
  expect(patches.some(box => intersectionOverUnion(box, { x: 520, y: 230, width: 20, height: 20 }) > 0)).toBe(true);
  expect(detailPatches(raster())).toEqual([]);
});

test("adaptive PNG raster preserves tiny changes on desktop and mobile screenshots", async () => {
  const parent = join(homedir(), "Downloads/lighthouse-vai-v2/test-temp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "pixels-"));
  try {
    for (const viewport of [{width:1440,height:900},{width:390,height:844}]) for (const intensity of [0, 223]) {
      const before = raster(viewport.width, viewport.height), after = raster(viewport.width, viewport.height);
      paint(after, 200, 300, 2, 2, intensity);
      for (const [name, image] of [["before",before],["after",after]] as const) await sharp(image.data,{raw:{width:image.width,height:image.height,channels:3}}).png().toFile(join(directory,`${name}.png`));
      const a = await readRaster(join(directory,"before.png"),viewport), b = await readRaster(join(directory,"after.png"),viewport);
      expect(Math.max(a.width,a.height)).toBeLessThanOrEqual(1024);
      const change = detectChanges(a,b);
      expect(change.regions).toHaveLength(1);
      const box = change.regions[0].bbox;
      expect(intersectionOverUnion(box,{x:200,y:300,width:2,height:2})).toBeGreaterThan(0.2);
      expect(box.width * box.height).toBeLessThanOrEqual(16);
    }
  } finally { await rm(directory,{recursive:true,force:true}); }
});

test("soft two-color transitions produce narrow local candidates even without sharp adjacent edges", () => {
  const image = raster(600, 400);
  const media = { x: 80, y: 80, width: 440, height: 240 };
  for (let y = media.y; y < media.y + media.height; y++) for (let x = media.x; x < media.x + media.width; x++) {
    const mix = Math.max(0, Math.min(1, (x - 250) / 100));
    const i = (y * image.width + x) * 3;
    image.data[i] = Math.round(220 - mix * 180);
    image.data[i + 1] = Math.round(40 + mix * 100);
    image.data[i + 2] = 100;
  }
  const patches = detailPatches(image, media);
  expect(patches.length).toBeGreaterThan(0);
  expect(patches.length).toBeLessThanOrEqual(12);
  expect(patches.some(box => box.x < 300 && box.x + box.width > 300)).toBe(true);
  expect(patches.every(box => box.width <= 64 && box.height <= 96)).toBe(true);
  expect(patches.every(box => box.x >= media.x && box.y >= media.y && box.x + box.width <= media.x + media.width && box.y + box.height <= media.y + media.height)).toBe(true);
});

test("isoluminant chromatic boundaries survive while low-contrast noise and adjacent DOM edges do not", () => {
  const image = raster(240, 160);
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const i = (y * image.width + x) * 3;
    image.data.set(x < 120 ? [255, 0, 0] : [0, 76, 0], i);
  }
  const patches = detailPatches(image);
  expect(patches.some(box => box.x < 120 && box.x + box.width > 120 && box.width <= 32)).toBe(true);
  const noisy = raster(240, 160);
  for (let i = 0; i < noisy.data.length; i++) noisy.data[i] = 120 + i % 11;
  expect(detailPatches(noisy)).toEqual([]);
  const adjacent = raster(240, 160);
  paint(adjacent, 0, 0, 80, 160);
  expect(detailPatches(adjacent, { x: 80, y: 0, width: 160, height: 160 })).toEqual([]);
});

test("media-bound patches translate with their parent instead of the viewport grid", () => {
  const first = raster(), second = raster();
  paint(first, 200, 150, 24, 24); paint(second, 232, 170, 24, 24);
  const before = detailPatches(first, { x: 100, y: 100, width: 240, height: 160 });
  const after = detailPatches(second, { x: 132, y: 120, width: 240, height: 160 });
  expect(before.length).toBeGreaterThan(0);
  expect(after.map(box => ({ ...box, x: box.x - 32, y: box.y - 20 }))).toEqual(before);
});

test("periodic high-contrast textures cannot disappear between symmetric probes", () => {
  for (const period of [1, 4]) {
    const image = raster(160, 160);
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      const value = (Math.floor(x / period) + Math.floor(y / period)) % 2 ? 0 : 255;
      image.data.fill(value, (y * image.width + x) * 3, (y * image.width + x) * 3 + 3);
    }
    const patches = detailPatches(image);
    expect(patches.length).toBeGreaterThan(0);
    expect(patches.length).toBeLessThanOrEqual(12);
  }
});

test("partially offscreen media keeps its boundary patches inside visible captured pixels", () => {
  const image = raster(240, 160);
  paint(image, 60, 0, 180, 160, 0);
  const patches = detailPatches(image, { x: -40, y: -20, width: 160, height: 120 });
  expect(patches.length).toBeGreaterThan(0);
  expect(patches.some(box => box.x < 60 && box.x + box.width > 60)).toBe(true);
  expect(patches.every(box => box.x >= 0 && box.y >= 0 && box.x + box.width <= 120 && box.y + box.height <= 100)).toBe(true);
});
