import { expect, test } from "bun:test";
import { AttentionPool } from "../src/attention-pool";
import { trackImageOnlyLabel, trackLabels, trackedSourceId } from "../src/label-tracking";
import { resolveDomSource } from "../src/dom-source";
import type { AttentionLabel, Region, SampleFrame } from "../src/types";
import type { Raster } from "../src/visual-diff";

const pixels = (): Raster => ({ data: new Uint8Array(200 * 200 * 3).fill(255), width: 200, height: 200, viewportWidth: 200, viewportHeight: 200 });
const paint = (image: Raster, x: number, y: number, w: number, h: number, value: number) => {
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) image.data.fill(value, (row * image.width + col) * 3, (row * image.width + col) * 3 + 3);
};
const region = (): Region => ({ id: "button", type: "dom", kind: "control", name: "Start", text: "Start", tag: "button", selector: "#start",
  bbox: { x: 20, y: 20, width: 60, height: 32 }, capture: { visualSignature: "same" }, snippet: "<button>Start</button>", domSource: { sourceId: "button", evidence: "direct", coverage: 1 } });
const frame = (index: number, regions: Region[], unavailable = false): SampleFrame => ({ id: `f${index}`, timestampMs: index * 500,
  width: 200, height: 200, screenshot: `${index}.png`, regions: structuredClone(regions), labels: [], eventIds: [],
  domObservation: unavailable ? { status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 1000, beforeTimestampMs: index * 500 - 5 }
    : { status: "complete", documentTimeOrigin: 1000 } });
const score = (item: Region, source: SampleFrame): AttentionLabel => ({ frameId: source.id, regionId: item.id, name: item.name, type: item.type,
  bbox: { ...item.bbox }, candidateBbox: { ...item.bbox }, score: 2.5, reason: "contrast", source: "jev", localization: "candidate" });
function fixture() {
  const item = region(), source = frame(0, [item]), image = pixels();
  paint(image, 30, 28, 5, 16, 0); paint(image, 45, 28, 5, 16, 100);
  const label = score(item, source); source.labels = [label];
  return { item, source, image, label, current: frame(1, [], true) };
}

test("a missing postcheck retains a measured visual target without inventing current DOM evidence", () => {
  const { source, image, label, current } = fixture();
  const held = trackImageOnlyLabel(label, label, source, current, image, image)!;
  expect(held.score).toBe(label.score); expect(held.bbox).toEqual(label.bbox); expect(held.type).toBe("visual-region");
  expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "f0", sourceTimestampMs: 0, sourceRegionId: "button", domEvidence: "unavailable", pixelReferenceFrameId: "f0" });
  expect(trackedSourceId(held)).toBe("button");
  expect(current.regions).toEqual([{ id: held.regionId, name: "Start", type: "visual-region", kind: "control", bbox: label.bbox }]);
  expect(resolveDomSource(current, current.regions[0])).toEqual({ status: "unmatched", reason: "no-dom-evidence" });
  expect(source.labels[0]).toEqual(label); expect(label.tracking).toBeUndefined();
  expect(held.attention?.evidence).toEqual([]);
  // Passing the synthetic output as a new reference must not accumulate drift.
  current.labels = [held];
  expect(trackLabels(current, frame(2, [], true), image, image)).toEqual([]);
});

test("only a known same-document postcheck timeout qualifies, never complete absence or legacy missing metadata", () => {
  const { item, source, image, label } = fixture();
  const cases: SampleFrame[] = [frame(1, []), { ...frame(1, []), domObservation: undefined },
    ...["precheck-recovery", "context-lost", "observer-missing", "document-changed", "precheck-expired"].map(reason => ({ ...frame(1, []), domObservation: { status: "unavailable", reason } }) as SampleFrame),
    { ...frame(1, []), domObservation: { status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 2000, beforeTimestampMs: 495 } }];
  for (const current of cases) expect(trackImageOnlyLabel(label, label, source, current, image, image)).toBeUndefined();
  expect(trackImageOnlyLabel(label, label, { ...source, domObservation: undefined }, frame(1, [], true), image, image)).toBeUndefined();
  expect(trackImageOnlyLabel(label, label, { ...source, domObservation: { status: "complete" } }, frame(1, [], true), image, image)).toBeUndefined();
  // Stale regions inserted during replay cannot override unavailable evidence.
  expect(trackLabels(source, frame(1, [item], true), image, image)).toEqual([]);
});

test("removed, replaced, moved and changed glyphs fail exact local evidence including the fixed surrounding shell", () => {
  const { source, image, label } = fixture();
  const changedText = { ...image, data: image.data.slice() }; paint(changedText, 32, 32, 1, 1, 255);
  const moved = pixels(); paint(moved, 31, 28, 5, 16, 0); paint(moved, 46, 28, 5, 16, 100);
  const replaced = { ...image, data: image.data.slice() }; paint(replaced, 45, 28, 5, 16, 30);
  const neighbor = { ...image, data: image.data.slice() }; paint(neighbor, 19, 26, 1, 1, 0);
  for (const after of [pixels(), changedText, moved, replaced, neighbor]) {
    const current = frame(1, [], true);
    expect(trackImageOnlyLabel(label, label, source, current, image, after)).toBeUndefined();
    expect(current.regions).toEqual([]);
  }
  const flat = pixels(), adjacentFeature = pixels(); paint(adjacentFeature, 19, 26, 1, 8, 0);
  expect(trackImageOnlyLabel(label, label, source, frame(1, [], true), flat, flat)).toBeUndefined();
  expect(trackImageOnlyLabel(label, label, source, frame(1, [], true), adjacentFeature, adjacentFeature)).toBeUndefined();
});

test("refined subcrops cannot conceal changed candidate text, large crops or a previously moved target", () => {
  const { source, image, label } = fixture();
  const refined = { ...label, bbox: { x: 30, y: 28, width: 6, height: 16 }, localization: "jev-box" as const };
  const changed = { ...image, data: image.data.slice() }; paint(changed, 45, 28, 5, 16, 30);
  expect(trackImageOnlyLabel(refined, refined, source, frame(1, [], true), image, changed)).toBeUndefined();
  const wide = { ...label, candidateBbox: { x: 10, y: 10, width: 150, height: 100 } };
  expect(trackImageOnlyLabel(wide, wide, source, frame(1, [], true), image, image)).toBeUndefined();
  const moved = { ...label, bbox: { ...label.bbox, x: 21 } };
  expect(trackImageOnlyLabel(label, moved, source, frame(1, [], true), image, image)).toBeUndefined();
  for (const score of [0, -1, NaN]) expect(trackImageOnlyLabel({ ...label, score }, label, source, frame(1, [], true), image, image)).toBeUndefined();
  expect(trackImageOnlyLabel(label, label, source, frame(1, [], true), image, { ...image, width: 100 })).toBeUndefined();
});

test("canvas details can continue as independent pixels while any changed detail is removed", () => {
  const { image } = fixture(), parent: Region = { id: "canvas", type: "dom", kind: "media", tag: "canvas", name: "Game", bbox: { x: 0, y: 0, width: 200, height: 200 } };
  const patch: Region = { ...region(), id: "patch", type: "visual-region", kind: "image-patch", parentId: parent.id };
  const source = frame(0, [parent, patch]), label = score(patch, source), current = frame(1, [], true);
  const held = trackImageOnlyLabel(label, label, source, current, image, image)!;
  expect(held.score).toBe(label.score); expect(current.regions[0].parentId).toBeUndefined(); expect(current.regions[0].capture).toBeUndefined();
  expect(current.regions[0].selector).toBeUndefined(); expect(current.regions[0].domSource).toBeUndefined();
  const changed = { ...image, data: image.data.slice() }; paint(changed, 32, 32, 1, 1, 255);
  expect(trackImageOnlyLabel(label, label, source, frame(1, [], true), image, changed)).toBeUndefined();
});

test("the pool freezes its last complete pixel anchor, preserves score origin, and restores DOM only on observed reentry", () => {
  const { item, source, image, label } = fixture();
  const pool = new AttentionPool().withBatch(source, image, [label], [label], []);
  const loaded = { ...image, data: image.data.slice() }; paint(loaded, 45, 28, 5, 16, 80);
  pool.observe(frame(1, [item]), loaded);
  const dim = { ...loaded, data: loaded.data.slice() }; paint(dim, 45, 28, 5, 16, 87);
  const missing = frame(2, [], true); pool.observe(missing, dim);
  const held = pool.window(missing, [], 5)[0];
  expect(held.tracking?.pixelReferenceFrameId).toBe("f1"); expect(held.tracking?.sourceFrameId).toBe("f0"); expect(held.score).toBe(2.5);
  const again = frame(3, [], true); pool.observe(again, dim);
  expect(pool.window(again, [], 5)[0].tracking?.pixelReferenceFrameId).toBe("f1");
  const restored = frame(4, [item]); pool.observe(restored, loaded);
  const normal = pool.window(restored, [], 5)[0];
  expect(normal.type).toBe("dom"); expect(normal.regionId).toBe(item.id); expect(normal.tracking?.domEvidence).toBeUndefined();
  expect(normal.tracking?.sourceFrameId).toBe("f0");
  const missingAgain = frame(5, [], true); pool.observe(missingAgain, loaded);
  expect(pool.window(missingAgain, [], 5)[0].tracking?.pixelReferenceFrameId).toBe("f4");
});

test("successive image-only samples cannot drift or resurrect an invalidated target", () => {
  const { source, image, label, item } = fixture();
  const pool = new AttentionPool().withBatch(source, image, [label], [label], []);
  for (const [index, shade, count] of [[1, 107, 1], [2, 114, 0], [3, 100, 0]]) {
    const current = frame(index, [], true), changed = { ...image, data: image.data.slice() }; paint(changed, 45, 28, 5, 16, shade);
    pool.observe(current, changed); expect(pool.window(current, [], 5)).toHaveLength(count);
  }
  const restored = frame(4, [item]); pool.observe(restored, image); expect(pool.window(restored, [], 5)).toEqual([]);
  const second = new AttentionPool().withBatch(source, image, [label], [label], []);
  second.observe(frame(1, []), image); second.observe(frame(2, [], true), image); expect(second.size).toBe(0);
});

test("rescoring original targets replaces synthetic aliases including zero and keeps every compatible positive reserve", () => {
  const { source, image, label, item } = fixture();
  for (const value of [0, 1]) {
    let pool = new AttentionPool().withBatch(source, image, [label], [label], []);
    const current = frame(1, [], true); pool.observe(current, image); const snapshot = pool.snapshot();
    const fresh = { ...label, frameId: "f1", score: value }, measured = frame(1, [item]);
    pool = pool.withBatch(measured, image, [fresh], value ? [fresh] : [], snapshot);
    expect(pool.size).toBe(value ? 1 : 0);
    const window = pool.window(measured, [], 5); expect(window).toHaveLength(value ? 1 : 0);
    if (value) { expect(window[0].tracking).toBeUndefined(); expect(window[0].score).toBe(value); }
  }
  const items = Array.from({ length: 5 }, (_, i) => ({ ...item, id: `item${i}`, bbox: { x: 8 + i * 36, y: 80, width: 28, height: 30 } }));
  const all = pixels(); items.forEach(target => paint(all, target.bbox.x + 6, 88, 4, 12, 0));
  const initial = frame(0, items), labels = items.map(target => score(target, initial));
  const pool = new AttentionPool().withBatch(initial, all, labels, labels, []), current = frame(1, [], true);
  pool.observe(current, all); const window = pool.window(current, labels, 5);
  expect(window).toHaveLength(5); expect(new Set(window.map(trackedSourceId)).size).toBe(5);
  expect(window.every(held => held.tracking?.domEvidence === "unavailable")).toBe(true);
});

test("new viewport scores supersede pixel-held DOM and parented patches by current candidate geometry", () => {
  const { item, image } = fixture();
  const parent: Region = { id: "canvas", type: "dom", kind: "media", name: "Game", bbox: { x: 0, y: 0, width: 200, height: 200 } };
  for (const target of [item, { ...item, id: "detail", type: "visual-region" as const, kind: "color-boundary" as const, parentId: parent.id }]) {
    for (const value of [0, 1]) {
      const source = frame(0, [parent, target]), initial = score(target, source);
      let pool = new AttentionPool().withBatch(source, image, [initial], [initial], []);
      const current = frame(1, [], true); pool.observe(current, image);
      const proposal: Region = { id: "new-viewport-detail", type: "visual-region", kind: "image-patch", name: "Image detail", bbox: { ...target.bbox } };
      current.regions.push(proposal);
      const fresh = { ...score(proposal, current), score: value };
      pool = pool.withBatch(current, image, [fresh], value ? [fresh] : [], pool.snapshot());
      const window = pool.window(current, [], 5);
      expect(window).toHaveLength(value ? 1 : 0); expect(pool.size).toBe(value ? 1 : 0);
      if (value) { expect(window[0].regionId).toBe(proposal.id); expect(window[0].score).toBe(1); expect(window[0].tracking).toBeUndefined(); }
    }
    for (const box of [{ ...target.bbox, x: target.bbox.x + 25 }, { ...target.bbox, width: 6 }]) {
      const source = frame(0, [parent, target]), initial = score(target, source);
      let pool = new AttentionPool().withBatch(source, image, [initial], [initial], []);
      const current = frame(1, [], true); pool.observe(current, image);
      const unrelated: Region = { id: "other", type: "visual-region", kind: "image-patch", name: "Other pixels", bbox: box };
      current.regions.push(unrelated);
      pool = pool.withBatch(current, image, [{ ...score(unrelated, current), score: 0 }], [], pool.snapshot());
      expect(pool.window(current, [], 5)).toHaveLength(1);
    }
  }
});
