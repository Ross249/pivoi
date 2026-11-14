import { expect, test } from "bun:test";
import { AttentionPool, MAX_ATTENTION_POOL } from "../src/attention-pool";
import type { AttentionLabel, Region, SampleFrame } from "../src/types";
import type { Raster } from "../src/visual-diff";

const raster = (): Raster => ({ data: new Uint8Array(400 * 400 * 3).fill(255), width: 400, height: 400, viewportWidth: 400, viewportHeight: 400 });
const region = (id: string, index = 0): Region => ({ id, name: id, type: "dom", kind: "control", tag: "button", text: id,
  bbox: { x: 8 + index % 8 * 48, y: 8 + Math.floor(index / 8) * 40, width: 36, height: 24 }, capture: { visualSignature: "same" } });
const frame = (index: number, regions: Region[]): SampleFrame => ({ id: `f${index}`, timestampMs: index * 100, screenshot: `${index}.png`, width: 400, height: 400, labels: [], eventIds: [], regions: structuredClone(regions) });
const score = (target: Region, source: SampleFrame, value = 2): AttentionLabel => ({ frameId: source.id, regionId: target.id, name: target.name, type: target.type,
  bbox: { ...target.bbox }, candidateBbox: { ...target.bbox }, score: value, source: "jev", reason: "contrast", localization: "candidate" });
const paint = (image: Raster, x: number, y: number, width: number, height: number, color: number) => {
  for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) image.data.fill(color, (row * image.width + col) * 3, (row * image.width + col) * 3 + 3);
};

test("older scored reserves survive several batches and fill the completed source frame immediately", () => {
  const items = Array.from({ length: 5 }, (_, index) => region(String(index), index)), pixels = raster(), zero = frame(0, items);
  const scores = items.map((item, index) => score(item, zero, 4 - index * .5));
  let pool = new AttentionPool().withBatch(zero, pixels, scores, scores.slice(0, 3), []);
  let window = pool.window(zero, scores.slice(0, 3), 3);
  for (let index = 1; index <= 3; index++) {
    const source = frame(index, items); pool.observe(source, pixels);
    const fresh = [score(items[0], source, 4)];
    pool = pool.withBatch(source, pixels, fresh, fresh, pool.snapshot());
    window = pool.window(source, [...fresh, ...window], 3);
    expect(window).toHaveLength(3);
  }
  const source = frame(4, items.slice(2)); pool.observe(source, pixels);
  const fresh = [score(items[2], source, 2)];
  pool = pool.withBatch(source, pixels, fresh, fresh, pool.snapshot());
  window = pool.window(source, [...fresh, ...window], 3);
  expect(window.map(label => label.regionId)).toEqual(["2", "3", "4"]);
  expect(window[1].tracking?.sourceFrameId).toBe(zero.id);
  expect(window[1].score).toBe(2.5);
  expect(window[2].tracking?.sourceFrameId).toBe(zero.id);
});

test("a delayed batch cannot seed a vanished old tail from its source snapshot", () => {
  const a = region("a"), b = region("b", 1), pixels = raster(), zero = frame(0, [a, b]);
  const scored = [score(a, zero, 4), score(b, zero, 2)];
  let pool = new AttentionPool().withBatch(zero, pixels, scored, [scored[0]], []);
  pool.window(zero, [scored[0]], 1);
  const source = frame(1, [a, b]); pool.observe(source, pixels); const snapshot = pool.snapshot();
  pool.observe(frame(2, [a]), pixels); pool.observe(frame(3, [a, b]), pixels);
  const fresh = [score(a, source, 3)];
  pool = pool.withBatch(source, pixels, fresh, fresh, snapshot);
  expect(pool.window(source, fresh, 2).map(label => label.regionId)).toEqual(["a"]);
  pool.observe(frame(2, [a]), pixels); pool.observe(frame(3, [a, b]), pixels);
  expect(pool.window(frame(3, [a, b]), [], 2).map(label => label.regionId)).toEqual(["a"]);
});

test("new positive and nonpositive measurements supersede a remounted target's original score alias", () => {
  for (const value of [1, 0, -1]) {
    const old = region("old"), pixels = raster(); paint(pixels, 15, 15, 5, 8, 0);
    const zero = frame(0, [old]), initial = score(old, zero, 3);
    let pool = new AttentionPool().withBatch(zero, pixels, [initial], [initial], []);
    const replacement = { ...old, id: "new" }, source = frame(1, [replacement]);
    pool.observe(source, pixels);
    expect(pool.snapshot()[0].current.tracking?.sourceRegionId).toBe("old");
    const fresh = score(replacement, source, value);
    pool = pool.withBatch(source, pixels, [fresh], value > 0 ? [fresh] : [], pool.snapshot());
    const window = pool.window(source, [], 3);
    expect(window).toHaveLength(value > 0 ? 1 : 0);
    if (value > 0) { expect(window[0].score).toBe(1); expect(window[0].tracking).toBeUndefined(); }
  }
});

test("an omitted visual reserve keeps its current region and a new visual alias with score zero invalidates it", () => {
  const visual: Region = { id: "old-patch", name: "Detail", type: "visual-region", kind: "image-patch", bbox: { x: 10, y: 10, width: 30, height: 30 } };
  const pixels = raster(); paint(pixels, 10, 10, 30, 30, 50);
  const zero = frame(0, [visual]), initial = score(visual, zero);
  let pool = new AttentionPool().withBatch(zero, pixels, [initial], [initial], []);
  const observed = frame(1, []); pool.observe(observed, pixels);
  const omitted = frame(1, []);
  pool = pool.withBatch(omitted, pixels, [], [], pool.snapshot());
  expect(pool.window(omitted, [], 3)[0].regionId).toBe(visual.id);
  expect(omitted.regions.find(region => region.id === visual.id)?.bbox).toEqual(visual.bbox);
  const next = frame(2, []); pool.observe(next, pixels); const snapshot = pool.snapshot();
  const alias = { ...visual, id: "new-patch" }, source = frame(2, [alias]);
  pool = pool.withBatch(source, pixels, [score(alias, source, 0)], [], snapshot);
  expect(pool.window(source, [], 3)).toEqual([]);
});

test("DOM appearance can advance through the same node before strict remount while score provenance stays original", () => {
  const target = region("docs"), original = raster(); paint(original, 12, 12, 5, 10, 0);
  const zero = frame(0, [target]), initial = score(target, zero, 1.29);
  const pool = new AttentionPool().withBatch(zero, original, [initial], [initial], []);
  const loadedFont = raster(); paint(loadedFont, 24, 12, 5, 10, 0);
  const sameNode = frame(1, [target]); pool.observe(sameNode, loadedFont);
  const remounted = frame(2, [{ ...target, id: "docs-hydrated" }]); pool.observe(remounted, loadedFont);
  const held = pool.window(remounted, [], 3)[0];
  expect(held.regionId).toBe("docs-hydrated"); expect(held.score).toBe(1.29);
  expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "f0", sourceTimestampMs: 0, sourceRegionId: "docs" });
  pool.observe(frame(3, []), loadedFont); pool.observe(frame(4, remounted.regions), loadedFont);
  expect(pool.window(frame(4, remounted.regions), [], 3)).toEqual([]);
});

test("advancing DOM evidence retains all source nodes for reverse ambiguity checks", () => {
  const target = region("old"), duplicate = { ...target, id: "overlap" }, pixels = raster(); paint(pixels, 15, 15, 5, 8, 0);
  const zero = frame(0, [target]), initial = score(target, zero);
  const pool = new AttentionPool().withBatch(zero, pixels, [initial], [initial], []);
  pool.observe(frame(1, [target, duplicate]), pixels);
  const current = frame(2, [{ ...target, id: "replacement" }]); pool.observe(current, pixels);
  expect(pool.window(current, [], 3)).toEqual([]);
});

test("visual crop validation cannot accumulate small pixel drift across samples or batches", () => {
  const visual: Region = { id: "image", name: "Detail", type: "visual-region", kind: "image-patch", bbox: { x: 10, y: 10, width: 30, height: 30 } };
  const original = raster(); paint(original, 10, 10, 30, 30, 50);
  const zero = frame(0, [visual]), initial = score(visual, zero);
  let pool = new AttentionPool().withBatch(zero, original, [initial], [initial], []);
  const first = raster(); paint(first, 10, 10, 30, 30, 58);
  const source = frame(1, []); pool.observe(source, first);
  pool = pool.withBatch(source, first, [], [], pool.snapshot());
  expect(pool.window(source, [], 1)).toHaveLength(1);
  const second = raster(); paint(second, 10, 10, 30, 30, 66);
  const changed = frame(2, []); pool.observe(changed, second);
  expect(pool.window(changed, [], 1)).toEqual([]);
});

test("new prominence keeps rank's verified geometry while raw measurement evidence remains unchanged", () => {
  const visual: Region = { id: "boundary", name: "Boundary", type: "visual-region", kind: "color-boundary", bbox: { x: 10, y: 10, width: 40, height: 40 } };
  const pixels = raster(), source = frame(1, [visual]), raw = score(visual, source, .7);
  const selected: AttentionLabel = { ...raw, localization: "jev-tile", bbox: { x: 20, y: 20, width: 8, height: 8 },
    boundaryVerification: { method: "jev-tile", model: "jev-test", presence: .9, contrast: 30, sourceFrameId: "f0", sourceTimestampMs: 0 } };
  const pool = new AttentionPool().withBatch(source, pixels, [raw], [selected], []);
  expect(pool.window(source, [selected], 1)[0].bbox).toEqual(selected.bbox);
  const current = frame(2, []); pool.observe(current, pixels);
  const held = pool.window(current, [], 1)[0];
  expect(held.tracking?.sourceFrameId).toBe("f1");
  expect(held.boundaryVerification?.sourceFrameId).toBe("f0");
  expect(raw.localization).toBe("candidate"); expect(raw.bbox).toEqual(visual.bbox);
});

test("pool capacity is bounded, incumbents remain stable, and every compatible Top N slot is filled", () => {
  const items = Array.from({ length: 48 }, (_, index) => region(String(index), index)), pixels = raster();
  let pool = new AttentionPool(), preferred: AttentionLabel[] = [];
  for (let batch = 0; batch < 6; batch++) {
    const source = frame(batch, items); pool.observe(source, pixels);
    const fresh = items.slice(batch * 8, batch * 8 + 8).map((item, index) => score(item, source, batch === 0 && index === 0 ? .1 : 2 + index / 10));
    pool = pool.withBatch(source, pixels, fresh, [], pool.snapshot());
    if (!batch) preferred = [fresh[0]];
    preferred = pool.window(source, preferred, 3);
    expect(preferred).toHaveLength(3); expect(preferred[0].regionId).toBe("0");
    expect(pool.size).toBeLessThanOrEqual(MAX_ATTENTION_POOL);
  }
  expect(pool.size).toBe(MAX_ATTENTION_POOL);
  const current = frame(6, items); pool.observe(current, pixels);
  for (let topN = 1; topN <= 10; topN++) {
    const window = pool.window(current, preferred, topN);
    expect(window).toHaveLength(topN);
    expect(new Set(window.map(label => label.regionId)).size).toBe(topN);
  }
});
