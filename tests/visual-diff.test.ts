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
