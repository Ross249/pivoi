import { expect, test } from "bun:test";
import { TemporalAttention } from "../src/attention";
import { selectRegions } from "../src/analyzer";
import type { AttentionLabel, Region, SampleFrame } from "../src/types";
import { detectChanges, type Raster } from "../src/visual-diff";

const region = (id = "button", x = 8): Region => ({ id, name: id, type: "dom", kind: "control", bbox: { x, y: 8, width: 20, height: 20 }, capture: { visualSignature: "same" } });
const frame = (time: number, regions: Region[]): SampleFrame => ({ id: String(time), timestampMs: time, screenshot: `${time}.png`, width: 64, height: 64, regions, labels: [], eventIds: [] });
const raster = (): Raster => ({ data: new Uint8Array(64 * 64 * 3), width: 64, height: 64, viewportWidth: 64, viewportHeight: 64 });
const label = (item: Region, score = 4): AttentionLabel => ({ frameId: "test", regionId: item.id, name: item.name, type: item.type, bbox: { ...item.bbox }, score, reason: "contrast", source: "jev" });
const paint = (image: Raster, x: number, y: number, color: number[]) => image.data.set(color, (y * image.width + x) * 3);

function sample(tracker: TemporalAttention, time: number, items: Region[], image = raster(), topN = 1): AttentionLabel[] {
  tracker.observe(frame(time, items), items, image, []);
  return tracker.rank(items.map(item => label(item)), topN);
}

test("static candidates stay visible while elapsed staleness is retained for competition", () => {
  const tracker = new TemporalAttention();
  const first = sample(tracker, 0, [region()])[0];
  const afterHalfLife = sample(tracker, 2000, [region()])[0];
  const afterTwo = sample(tracker, 4000, [region()])[0];
  expect(first.attention?.evidence).toEqual(["appeared"]);
  expect(afterHalfLife.score).toBe(4);
  expect(afterHalfLife.attention).toEqual({ score: 4, decay: 1, unchangedMs: 2000, evidence: [] });
  expect(afterTwo.attention?.score).toBe(4);
});

test("one changed pixel renews an evicted candidate and beats a stronger faded region", () => {
  const tracker = new TemporalAttention();
  const first = [region("old", 2), region("new", 30)];
  tracker.observe(frame(0, first), first, raster(), []);
  tracker.rank([label(first[0], 4), label(first[1], 2)], 1);
  const second = [region("old", 2), region("new", 30)], changed = raster();
  paint(changed, 40, 15, [0, 12, 0]);
  tracker.observe(frame(4000, second), second, changed, []);
  const labels = tracker.rank([label(second[0], 4), label(second[1], 2)], 1);
  expect(labels[0].regionId).toBe("new");
  expect(labels[0].attention?.evidence).toEqual(["pixels"]);
  expect(labels[0].attention?.score).toBe(2);
});

test("a candidate leaving Top N does not regain novelty when it returns", () => {
  const tracker = new TemporalAttention();
  const first = [region("a", 2), region("b", 30)];
  tracker.observe(frame(0, first), first, raster(), []);
  tracker.rank([label(first[0], 4), label(first[1], 2)], 1);
  const second = [region("a", 2), region("b", 30)];
  tracker.observe(frame(6000, second), second, raster(), []);
  const labels = tracker.rank([label(second[0], 2), label(second[1], 4)], 1);
  expect(labels[0].regionId).toBe("b");
  expect(labels[0].attention?.unchangedMs).toBe(6000);
  expect(labels[0].attention?.score).toBe(4);
});

test("replacement DOM identity starts fresh even at the same coordinates", () => {
  const tracker = new TemporalAttention();
  sample(tracker, 0, [region("old")]);
  const next = sample(tracker, 6000, [region("replacement")])[0];
  expect(next.attention?.evidence).toEqual(["appeared"]);
  expect(next.attention?.decay).toBe(1);
});

test("remounted active DOM scores migrate once and origin invalidation survives two replacements", () => {
  const tracker = new TemporalAttention(), image = raster();
  paint(image, 15, 15, [255, 255, 255]);
  const original = { ...region("old"), name: "Home", tag: "a" };
  tracker.observe(frame(0, [original]), [original], image, []);
  tracker.rank([label(original, 3.7)], 3);
  for (const [time, id] of [[500, "new"], [1000, "newer"]] as const) {
    const current = { ...original, id };
    tracker.observe(frame(time, [current]), [current], image, []);
    const held = tracker.rank([], 3);
    expect(held).toHaveLength(1);
    expect(held[0].regionId).toBe(id);
    expect(held[0].score).toBe(3.7);
    expect(held[0].tracking).toEqual({ mode: "held", sourceFrameId: "0", sourceTimestampMs: 0, sourceRegionId: "old" });
    expect(held[0].attention?.evidence).toEqual([]);
  }
  tracker.invalidateActive(["old"]);
  const returned = { ...original, id: "returned" };
  tracker.observe(frame(1500, [returned]), [returned], image, []);
  expect(tracker.rank([], 3)).toEqual([]);
  const fresh = tracker.rank([label(returned, 2.4)], 3)[0];
  expect(fresh.tracking).toBeUndefined();
  expect(fresh.score).toBe(2.4);
});

test("a remounted text run adopts its actual new parent without fabricating another identity", () => {
  const tracker = new TemporalAttention(), image = raster(); paint(image, 15, 15, [255, 255, 255]);
  const parent = { ...region("parent"), kind: "surface" as const };
  const word = { ...region("word"), kind: "text" as const, tag: "span", name: "Home", text: "Home", parentId: parent.id };
  tracker.observe(frame(0, [parent, word]), [word], image, []); tracker.rank([label(word)], 1);
  const newParent = { ...parent, id: "new-parent" }, newWord = { ...word, id: "new-word", parentId: newParent.id };
  tracker.observe(frame(500, [newParent, newWord]), [newWord], image, []);
  const held = tracker.rank([], 1)[0];
  expect(held.regionId).toBe("new-word");
  expect(newWord.id).toBe("new-word");
  expect(held.tracking?.sourceRegionId).toBe("word");
  expect(tracker.activeRegions()[0].parentId).toBe("new-parent");
});

test("a validated reserve promoted between model samples remains an honestly held incumbent", () => {
  const tracker = new TemporalAttention(), a = region("a"), b = region("b", 35);
  tracker.observe(frame(0, [a, b]), [a, b], raster(), []);
  tracker.rank([label(a, 4), label(b, 2)], 1);
  const current = frame(500, [b]);
  tracker.observe(current, [b], raster(), []);
  const held: AttentionLabel = { ...label(b, 2), frameId: current.id,
    tracking: { mode: "held", sourceFrameId: "0", sourceTimestampMs: 0 } };
  tracker.retainValidatedHeld([{ ...held, frameId: "other" }, { ...held, tracking: undefined }]);
  expect(tracker.rank([], 1)).toEqual([]);
  tracker.retainValidatedHeld([held]);
  const retained = tracker.rank([], 1)[0];
  expect(retained.regionId).toBe("b");
  expect(retained.score).toBe(2);
  expect(retained.tracking).toEqual(held.tracking);
  const changed = region("new", 2);
  tracker.observe(frame(1000, [b, changed]), [b, changed], raster(), []);
  expect(tracker.rank([label(changed, 3)], 1)[0].regionId).toBe("new");
});

test("a new nonpositive measurement removes the old positive score instead of filling a slot with zero", () => {
  for (const value of [0, -1]) {
    const tracker = new TemporalAttention(), target = region("target");
    tracker.observe(frame(0, [target]), [target], raster(), []); tracker.rank([label(target, 3)], 1);
    tracker.observe(frame(500, [target]), [target], raster(), []);
    expect(tracker.rank([label(target, value)], 1)).toEqual([]);
    tracker.observe(frame(1000, [target]), [target], raster(), []);
    expect(tracker.rank([], 1)).toEqual([]);
  }
});

test("layout evidence only associates targeted shifted elements, not unrelated mutation events", () => {
  const tracker = new TemporalAttention();
  sample(tracker, 0, [region()]);
  const next = region("button", 12);
  tracker.observe(frame(1000, [next]), [next], raster(), [
    { id: "shift", type: "layout-shift", timestampMs: 500, regionIds: ["button"] },
    { id: "mutation", type: "mutation", timestampMs: 500, regionIds: ["unrelated"] },
  ]);
  const result = tracker.rank([label(next)], 1)[0];
  expect(result.attention?.evidence).toEqual(["displacement", "layout-shift"]);
  const unchanged = region("button", 12);
  tracker.observe(frame(3000, [unchanged]), [unchanged], raster(), [
    { id: "aria", type: "mutation", timestampMs: 2000, regionIds: ["button"] },
  ]);
  expect(tracker.rank([label(unchanged)], 1)[0].attention?.unchangedMs).toBe(2000);
});

test("running no-op animation and unchanged video pixels age; visible animation renews", () => {
  const tracker = new TemporalAttention();
  const animated = (signature: string, mediaTime: number) => ({ ...region(), capture: { visualSignature: signature, animation: { running: true, count: 1 }, mediaTime } });
  sample(tracker, 0, [animated("transform-a", 0)]);
  const still = sample(tracker, 2000, [animated("transform-b", 2)])[0];
  expect(still.attention?.evidence).toEqual([]);
  expect(still.attention?.unchangedMs).toBe(2000);
  const pixels = raster(); paint(pixels, 12, 12, [255, 0, 0]);
  const moving = sample(tracker, 3000, [animated("transform-c", 3)], pixels)[0];
  expect(moving.attention?.evidence).toContain("animation");
  expect(moving.attention?.decay).toBe(1);
});

test("media patch identity follows parent movement but cannot migrate to another parent", () => {
  const tracker = new TemporalAttention();
  const parent = (id: string, x: number): Region => ({ id, name: "Canvas", type: "dom", kind: "media", bbox: { x, y: 0, width: 40, height: 40 } });
  const patch = (id: string, parentId: string, x: number): Region => ({ id, name: "Boundary", parentId, type: "visual-region", kind: "image-patch", bbox: { x, y: 5, width: 6, height: 12 } });
  const first = patch("old-coordinates", "canvas", 5);
  tracker.observe(frame(0, [parent("canvas", 0), first]), [first], raster(), []);
  tracker.rank([label(first)], 1);
  const next = patch("new-coordinates", "canvas", 20);
  tracker.observe(frame(2000, [parent("canvas", 15), next]), [next], raster(), []);
  expect(next.id).toBe("old-coordinates");
  expect(tracker.rank([label(next)], 1)[0].attention?.evidence).toEqual(["displacement"]);
  const other = patch("another-patch", "replacement", 20);
  tracker.observe(frame(3000, [parent("replacement", 15), other]), [other], raster(), []);
  expect(other.id).toBe("another-patch");
  expect(tracker.rank([label(other)], 1)[0].attention?.evidence).toContain("appeared");
});

test("tiny active pixel detail survives an unchanged sample and expires if pixels disappear", () => {
  const tracker = new TemporalAttention(), pixels = raster();
  paint(pixels, 20, 20, [255, 0, 0]);
  const target: Region = { id: "change-dot", name: "Dot", type: "visual-region", kind: "pixel-change", bbox: { x: 20, y: 20, width: 1, height: 1 } };
  tracker.observe(frame(0, []), [target], pixels, []);
  tracker.rank([label(target)], 1);
  const retained = tracker.retainedPixels(frame(2000, []), pixels);
  expect(retained).toHaveLength(1);
  tracker.observe(frame(2000, []), retained, pixels, []);
  expect(tracker.rank(retained.map(item => label(item)), 1)[0].attention?.score).toBe(4);
  expect(tracker.retainedPixels(frame(3000, []), raster())).toEqual([]);
});

test("candidate selection reserves renewed DOM targets without losing semantic coverage", () => {
  const tracker = new TemporalAttention();
  const items = Array.from({ length: 9 }, (_, index) => ({ ...region(`nav-${index}`, index * 50), bbox: { x: index * 50, y: 20, width: 30, height: 20 } }));
  items.push({ ...region("heading", 10), kind: "text", bbox: { x: 10, y: 70, width: 200, height: 40 } });
  const image: Raster = { data: new Uint8Array(600 * 150 * 3), width: 600, height: 150, viewportWidth: 600, viewportHeight: 150 };
  const f = { ...frame(0, items), width: 600, height: 150 };
  const initial = selectRegions(f, image, tracker);
  tracker.rank(initial.map(item => label(item)), 3);
  const later = structuredClone(f); later.timestampMs = 4000;
  later.regions.find(item => item.id === "nav-8")!.capture!.visualSignature = "new-color";
  const changed = { ...image, data: image.data.slice() }; paint(changed, 410, 30, [255, 0, 0]);
  const candidates = selectRegions(later, changed, tracker);
  expect(candidates.map(item => item.id)).toContain("nav-8");
  expect(candidates.some(item => item.kind === "text")).toBe(true);
  expect(candidates).toHaveLength(8);
});


test("metadata-only DOM changes cannot refresh visual attention", () => {
  const tracker = new TemporalAttention();
  sample(tracker, 0, [region()]);
  const next = { ...region(), name: "New aria label", capture: { visualSignature: "unpainted-css-color" } };
  const result = sample(tracker, 2000, [next])[0];
  expect(result.attention?.evidence).toEqual([]);
  expect(result.attention?.unchangedMs).toBe(2000);
});


test("solid animated surfaces supply animation evidence to their changed pixel candidates", () => {
  const tracker = new TemporalAttention();
  const surface = (x: number): Region => ({ id: "moving-square", name: "Red square", type: "dom", kind: "surface",
    bbox: { x, y: 12, width: 20, height: 20 }, capture: { visualSignature: String(x), animation: { running: true, count: 1 } } });
  const imageAt = (x: number) => {
    const image = raster();
    for (let y = 12; y < 32; y++) for (let column = x; column < x + 20; column++) paint(image, column, y, [255, 0, 0]);
    return image;
  };
  const before = imageAt(8), after = imageAt(30);
  const initial = selectRegions(frame(0, [surface(8)]), before, tracker);
  tracker.rank(initial.map(item => label(item)), 3);
  const next = frame(1000, [surface(30)]); next.changes = detectChanges(before, after).regions;
  const candidates = selectRegions(next, after, tracker);
  const moving = candidates.find(item => item.parentId === "moving-square" && tracker.evidence(item.id).includes("animation"));
  expect(moving).toBeDefined();
  expect(tracker.evidence(moving!.id)).toContain("pixels");
});

test("a stable incumbent remains visible for long gaps without inventing fresh scores", () => {
  const tracker = new TemporalAttention();
  const original = sample(tracker, 100, [region()])[0];
  for (const time of [500, 4000, 15000]) {
    const current = region();
    tracker.observe(frame(time, [current]), [current], raster(), []);
    const [held] = tracker.rank([], 3);
    expect(held.frameId).toBe(String(time));
    expect(held.score).toBe(original.score);
    expect(held.attention).toEqual({ score: 4, decay: 1, unchangedMs: time - 100, evidence: [] });
    expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "100", sourceTimestampMs: 100 });
    expect(tracker.activeRegions().map(item => item.id)).toEqual([current.id]);
  }
});

test("the window retains unscored incumbents and replaces them atomically with scored newcomers", () => {
  const tracker = new TemporalAttention();
  const old = [region("old-a", 0), region("old-b", 24)];
  sample(tracker, 0, old, raster(), 2);
  const next = [...old.map(item => structuredClone(item)), { ...region("incoming", 46), bbox: { x: 46, y: 8, width: 18, height: 20 } }];
  tracker.observe(frame(12000, next), next, raster(), []);
  const beforeScore = tracker.rank([], 2);
  expect(beforeScore.map(item => item.regionId)).toEqual(["old-a", "old-b"]);
  expect(beforeScore.every(item => item.attention?.decay === 1 && item.tracking?.sourceFrameId === "0")).toBe(true);
  const replaced = tracker.rank([label(next[2], 2)], 2);
  expect(replaced).toHaveLength(2);
  expect(replaced.map(item => item.regionId)).toContain("incoming");
  expect(replaced.filter(item => item.tracking?.mode === "held")).toHaveLength(1);
  expect(replaced.find(item => item.regionId === "incoming")?.tracking).toBeUndefined();
  expect(replaced.every(item => item.attention?.decay === 1)).toBe(true);
});

test("removal clears an incumbent and same-ID reentry needs a new score", () => {
  const tracker = new TemporalAttention();
  sample(tracker, 0, [region()]);
  tracker.observe(frame(1000, []), [], raster(), []);
  expect(tracker.rank([], 3)).toEqual([]);
  expect(tracker.activeRegions()).toEqual([]);
  const returned = region();
  tracker.observe(frame(2000, [returned]), [returned], raster(), []);
  expect(tracker.rank([], 3)).toEqual([]);
  const refreshed = tracker.rank([label(returned, 2)], 3)[0];
  expect(refreshed.attention?.evidence).toContain("appeared");
  expect(refreshed.tracking).toBeUndefined();
  tracker.observe(frame(3000, [returned]), [returned], raster(), []);
  expect(tracker.rank([], 3)[0].tracking).toEqual({ mode: "held", sourceFrameId: "2000", sourceTimestampMs: 2000 });
});

test("a held score cannot transfer to wholly different pixels at the same visual coordinates", () => {
  const tracker = new TemporalAttention();
  const target: Region = { id: "image-detail", name: "Feature", type: "visual-region", kind: "image-patch", bbox: { x: 10, y: 10, width: 20, height: 20 } };
  const before = raster();
  for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) paint(before, x, y, [255, 0, 0]);
  sample(tracker, 0, [target], before);
  const changed = structuredClone(target);
  tracker.observe(frame(1000, [changed]), [changed], raster(), []);
  expect(tracker.rank([], 3)).toEqual([]);
  expect(tracker.activeRegions()).toEqual([]);
});

test("held refined bounds follow a visibly matching parent and preserve their score origin", () => {
  const tracker = new TemporalAttention();
  const first = region("moving", 5);
  tracker.observe(frame(0, [first]), [first], raster(), []);
  tracker.rank([{ ...label(first), localization: "jev-box", localizationConfidence: 0.9,
    candidateBbox: first.bbox, bbox: { x: 10, y: 10, width: 5, height: 8 } }], 1);
  const next = region("moving", 15);
  tracker.observe(frame(1000, [next]), [next], raster(), []);
  const held = tracker.rank([], 1)[0];
  expect(held.bbox).toEqual({ x: 20, y: 10, width: 5, height: 8 });
  expect(held.localization).toBe("jev-box");
  expect(held.tracking?.sourceFrameId).toBe("0");
  expect(held.attention?.evidence).toEqual(["displacement"]);
});

test("distinct text parents leave room for a low-scoring visible boundary without boosting it", () => {
  const tracker = new TemporalAttention();
  const words: Region[] = [0, 1, 2].map(index => ({ ...region(`word-${index}`, index * 20), kind: "text", parentId: "heading", bbox: { x: index * 20, y: 0, width: 18, height: 10 } }));
  const action = { ...region("action"), bbox: { x: 0, y: 30, width: 20, height: 10 } };
  const boundary: Region = { id: "boundary", name: "Color boundary", type: "visual-region", kind: "color-boundary", bbox: { x: 35, y: 30, width: 5, height: 30 } };
  const items = [...words, action, boundary];
  tracker.observe(frame(0, items), items, raster(), []);
  const result = tracker.rank([...words.map(item => label(item, 3.2)), label(action, 2), label(boundary, 0.7)], 3);
  expect(result.map(item => item.regionId)).toEqual(["word-0", "action", "boundary"]);
  expect(result[2].score).toBe(0.7);
  expect(result[2].attention?.score).toBe(0.7);
  const fill = tracker.rank(words.map(item => label(item, 3.2)), 5);
  expect(fill).toHaveLength(5);
  expect(fill.filter(item => item.regionId.startsWith("word"))).toHaveLength(3);
});

test("small score noise does not swap a heading word until another word visibly changes", () => {
  const tracker = new TemporalAttention();
  const words = [region("word-a", 0), region("word-b", 30)].map(item => ({ ...item, kind: "text" as const, parentId: "heading" }));
  tracker.observe(frame(0, words), words, raster(), []);
  expect(tracker.rank([label(words[0], 3.2), label(words[1], 3.1)], 1)[0].regionId).toBe("word-a");
  tracker.observe(frame(1000, words), words, raster(), []);
  expect(tracker.rank([label(words[0], 3.1), label(words[1], 3.2)], 1)[0].regionId).toBe("word-a");
  const pixels = raster(); paint(pixels, 35, 10, [0, 255, 0]);
  tracker.observe(frame(2000, words), words, pixels, []);
  expect(tracker.rank([label(words[0], 3.1), label(words[1], 3.2)], 1)[0].regionId).toBe("word-b");
});

test("pixel retention tolerates invisible raster jitter while rejecting a lost feature", () => {
  const tracker = new TemporalAttention(), pixels = raster();
  paint(pixels, 20, 20, [255, 0, 0]);
  const target: Region = { id: "pixel", name: "Pixel", type: "visual-region", kind: "pixel-change", bbox: { x: 20, y: 20, width: 1, height: 1 } };
  sample(tracker, 0, [target], pixels);
  const jitter = { ...pixels, data: pixels.data.slice() }; paint(jitter, 20, 20, [254, 0, 0]);
  const retained = tracker.retainedPixels(frame(12000, []), jitter);
  expect(retained).toHaveLength(1);
  tracker.observe(frame(12000, []), retained, jitter, []);
  const held = tracker.rank([], 1)[0];
  expect(held.attention?.evidence).toEqual([]);
  expect(held.attention?.decay).toBe(1);
  expect(held.tracking?.sourceTimestampMs).toBe(0);
  expect(tracker.retainedPixels(frame(13000, []), raster())).toEqual([]);
});

test("a scored candidate beyond the history budget remains valid and retains its identity", () => {
  const tracker = new TemporalAttention();
  const items = Array.from({ length: 257 }, (_, index) => region(`candidate-${index}`));
  tracker.observe(frame(0, items), items, raster(), []);
  expect(tracker.rank([label(items[256])], 1)[0].regionId).toBe("candidate-256");
  expect(tracker.activeRegions()[0].id).toBe("candidate-256");
  const next = items.map(item => structuredClone(item));
  tracker.observe(frame(12000, next), next, raster(), []);
  const held = tracker.rank([], 1)[0];
  expect(held.tracking?.sourceTimestampMs).toBe(0);
  expect(held.attention?.evidence).toEqual([]);
  expect(held.attention?.unchangedMs).toBe(12000);
});

test("unchanged background cannot conceal a lost tiny feature in a larger held patch", () => {
  const tracker = new TemporalAttention();
  const pixels: Raster = { data: new Uint8Array(96 * 96 * 3).fill(255), width: 96, height: 96, viewportWidth: 96, viewportHeight: 96 };
  for (let y = 45; y < 47; y++) for (let x = 45; x < 47; x++) paint(pixels, x, y, [0, 0, 0]);
  const target: Region = { id: "tiny-feature-patch", name: "Small mark", type: "visual-region", kind: "image-patch", bbox: { x: 0, y: 0, width: 96, height: 96 } };
  const first = { ...frame(0, [target]), width: 96, height: 96 };
  tracker.observe(first, [target], pixels, []);
  tracker.rank([label(target)], 1);
  const blank = { ...pixels, data: new Uint8Array(96 * 96 * 3).fill(255) };
  tracker.observe({ ...first, id: "gone", timestampMs: 1000 }, [structuredClone(target)], blank, []);
  expect(tracker.rank([], 1)).toEqual([]);
});

function coverageScene(): Region[] {
  return [
    { ...region("heading"), kind: "text", parentId: "headline", bbox: { x: 0, y: 0, width: 20, height: 12 } },
    { ...region("news"), kind: "text", parentId: "announcement", bbox: { x: 30, y: 0, width: 20, height: 12 } },
    { ...region("cookie"), bbox: { x: 0, y: 30, width: 20, height: 12 } },
    { id: "gradient", name: "Color transition", type: "visual-region", kind: "color-boundary", bbox: { x: 35, y: 30, width: 6, height: 30 } },
  ];
}
const coverageLabels = (items: Region[], boundaryScore = 0.7) => items.map((item, index) => label(item, index === 3 ? boundaryScore : 3.5 - index * 0.5));

test("feature coverage reserves one validated boundary without changing its low Jev score", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  tracker.observe(frame(0, items), items, raster(), []);
  const selected = tracker.rank(coverageLabels(items), 3);
  expect(selected.map(item => item.regionId)).toEqual(["heading", "news", "gradient"]);
  expect(selected[2].score).toBe(0.7);
  expect(selected[2].attention?.score).toBe(0.7);
  expect(selected[2].attention?.selection).toBe("feature-coverage");
  expect(selected.filter(item => item.attention?.selection)).toHaveLength(1);
});

test("feature coverage leaves Top 1/2 and zero or subthreshold boundary scores unchanged", () => {
  for (const [topN, score] of [[1, 0.7], [2, 0.7], [3, 0], [3, 0.49]]) {
    const tracker = new TemporalAttention(), items = coverageScene();
    tracker.observe(frame(0, items), items, raster(), []);
    const selected = tracker.rank(coverageLabels(items, score), topN);
    expect(selected).toHaveLength(topN);
    expect(selected.some(item => item.regionId === "gradient")).toBe(false);
    expect(selected.some(item => item.attention?.selection)).toBe(false);
  }
  const tracker = new TemporalAttention(), items = coverageScene();
  tracker.observe(frame(0, items), items, raster(), []);
  expect(tracker.rank(coverageLabels(items, 0.5), 3).at(-1)?.attention?.selection).toBe("feature-coverage");
});

test("heuristic scores cannot masquerade as Jev-validated feature coverage", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  tracker.observe(frame(0, items), items, raster(), []);
  const labels = coverageLabels(items).map(item => ({ ...item, source: "heuristic" as const }));
  const selected = tracker.rank(labels, 3);
  expect(selected.some(item => item.regionId === "gradient")).toBe(false);
  expect(selected.some(item => item.attention?.selection)).toBe(false);
});

test("coverage provenance stays honest while a held boundary persists and a newer boundary replaces it", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  tracker.observe(frame(0, items), items, raster(), []);
  tracker.rank(coverageLabels(items), 3);
  tracker.observe(frame(2000, items), items, raster(), []);
  const held = tracker.rank(coverageLabels(items).slice(0, 3), 3).find(item => item.regionId === "gradient")!;
  expect(held.attention?.selection).toBe("feature-coverage");
  expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "0", sourceTimestampMs: 0 });
  expect(held.score).toBe(0.7);
  const newer: Region = { ...items[3], id: "new-gradient", bbox: { x: 50, y: 30, width: 6, height: 30 } };
  const next = [...items, newer];
  tracker.observe(frame(4000, next), next, raster(), []);
  const replaced = tracker.rank([...coverageLabels(items).slice(0, 3), label(newer, 0.6)], 3);
  expect(replaced).toHaveLength(3);
  expect(replaced.some(item => item.regionId === "gradient")).toBe(false);
  const selected = replaced.find(item => item.regionId === "new-gradient")!;
  expect(selected.attention?.selection).toBe("feature-coverage");
  expect(selected.tracking).toBeUndefined();
  expect(selected.score).toBe(0.6);
});

test("ordinary ranking clears a stale feature-coverage selection basis", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  tracker.observe(frame(0, items), items, raster(), []);
  expect(tracker.rank(coverageLabels(items), 3).at(-1)?.attention?.selection).toBe("feature-coverage");
  tracker.observe(frame(1000, items), items, raster(), []);
  const selected = tracker.rank(coverageLabels(items, 3.9), 3);
  expect(selected[0].regionId).toBe("gradient");
  expect(selected[0].attention?.selection).toBeUndefined();
  expect(selected.filter(item => item.regionId === "gradient")).toHaveLength(1);
});

test("coverage replaces an overlapping candidate without producing duplicate overlays", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  items[3].bbox = { ...items[2].bbox };
  tracker.observe(frame(0, items), items, raster(), []);
  const selected = tracker.rank(coverageLabels(items), 3);
  expect(selected).toHaveLength(3);
  expect(selected.map(item => item.regionId)).toEqual(["heading", "news", "gradient"]);
  expect(selected[2].attention?.selection).toBe("feature-coverage");
});

test("coverage skips a boundary that would duplicate multiple retained overlays", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  items[1].bbox = { x: 5, y: 0, width: 20, height: 12 };
  items[3].bbox = { x: 2.5, y: 0, width: 20, height: 12 };
  tracker.observe(frame(0, items), items, raster(), []);
  const selected = tracker.rank(coverageLabels(items), 3);
  expect(selected.map(item => item.regionId)).toEqual(["heading", "news", "cookie"]);
  expect(selected.some(item => item.attention?.selection)).toBe(false);
});

test("coverage prefers a verified localized boundary over a stronger unrefined candidate", () => {
  for (const method of ["jev-box", "jev-tile"] as const) {
    const tracker = new TemporalAttention(), items = coverageScene();
    const local: Region = { ...items[3], id: "localized-gradient", bbox: { x: 50, y: 30, width: 6, height: 30 } };
    const candidates = [...items, local];
    tracker.observe(frame(0, candidates), candidates, raster(), []);
    const refined: AttentionLabel = { ...label(local, 0.55), localization: method,
      candidateBbox: local.bbox, bbox: { x: 50, y: 40, width: 4, height: 10 },
      boundaryVerification: { method, model: "jev-1.14.0", presence: 0.91, contrast: 32,
        ...(method === "jev-tile" ? { choiceConfidence: 0.82, choiceProbability: 0.9 } : {}) } };
    const result = tracker.rank([...coverageLabels(items, 0.6), refined], 3);
    expect(result.map(item => item.regionId)).toEqual(["heading", "news", "localized-gradient"]);
    expect(result[2].localization).toBe(method);
    expect(result[2].attention?.selection).toBe("feature-coverage");
    expect(result[2].score).toBe(0.55);
    expect(result[2].boundaryVerification).toEqual(refined.boundaryVerification);
  }
});

test("coverage falls back to ordinary priority when boundaries lack matching verification", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  const second: Region = { ...items[3], id: "unverified-gradient", bbox: { x: 50, y: 30, width: 6, height: 30 } };
  const candidates = [...items, second];
  tracker.observe(frame(0, candidates), candidates, raster(), []);
  const mismatched: AttentionLabel = { ...label(second, 0.55), localization: "jev-tile",
    boundaryVerification: { method: "jev-box", model: "jev-1.14.0", presence: 0.9, contrast: 30 } };
  const result = tracker.rank([...coverageLabels(items, 0.6), mismatched], 3);
  expect(result.at(-1)?.regionId).toBe("gradient");
  expect(result.at(-1)?.score).toBe(0.6);
});

test("verified localization leaves Top 1/2 unchanged and zero scores ineligible for coverage", () => {
  for (const [topN, score] of [[1, 0.45], [2, 0.45], [3, 0]]) {
    const tracker = new TemporalAttention(), items = coverageScene();
    tracker.observe(frame(0, items), items, raster(), []);
    const labels = coverageLabels(items, score);
    labels[3].localization = "jev-tile";
    labels[3].boundaryVerification = { method: "jev-tile", model: "jev-1.14.0", presence: 0.9, contrast: 30 };
    const result = tracker.rank(labels, topN);
    expect(result).toHaveLength(topN);
    expect(result.some(item => item.regionId === "gradient")).toBe(false);
  }
});

test("held Box and Tile boundary methods and verification follow matching parent geometry", () => {
  for (const method of ["jev-box", "jev-tile"] as const) {
    const tracker = new TemporalAttention();
    const parent = (x: number): Region => ({ id: "media", name: "Canvas", type: "dom", kind: "media", bbox: { x, y: 0, width: 40, height: 40 } });
    const first: Region = { id: "boundary", parentId: "media", name: "Gradient", type: "visual-region", kind: "color-boundary", bbox: { x: 5, y: 5, width: 12, height: 20 } };
    const verification: NonNullable<AttentionLabel["boundaryVerification"]> = { method, model: "jev-1.14.0", presence: 0.92, contrast: 30,
      ...(method === "jev-tile" ? { choiceConfidence: 0.8, choiceProbability: 0.9 } : {}) };
    tracker.observe(frame(0, [parent(0), first]), [first], raster(), []);
    tracker.rank([{ ...label(first), localization: method, localizationConfidence: 0.9, candidateBbox: first.bbox,
      bbox: { x: 7, y: 7, width: 6, height: 10 }, boundaryVerification: verification }], 1);
    const next: Region = { ...first, bbox: { ...first.bbox, x: 15 } };
    tracker.observe(frame(1000, [parent(10), next]), [next], raster(), []);
    const held = tracker.rank([], 1)[0];
    expect(held.bbox).toEqual({ x: 17, y: 7, width: 6, height: 10 });
    expect(held.localization).toBe(method);
    expect(held.boundaryVerification).toEqual({ ...verification, sourceFrameId: "0", sourceTimestampMs: 0 });
    expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "0", sourceTimestampMs: 0 });
  }
});

test("held refinement loses verification when changed appearance requires candidate bounds", () => {
  for (const method of ["jev-box", "jev-tile"] as const) {
    const tracker = new TemporalAttention();
    const first = region("target");
    tracker.observe(frame(0, [first]), [first], raster(), []);
    tracker.rank([{ ...label(first), localization: method, localizationConfidence: 0.9,
      candidateBbox: first.bbox, bbox: { x: 10, y: 10, width: 10, height: 10 },
      boundaryVerification: { method, model: "jev-1.14.0", presence: 0.9, contrast: 32 } }], 1);
    const changed = raster();
    for (let x = 10; x < 14; x++) paint(changed, x, 10, [255, 0, 0]);
    tracker.observe(frame(1000, [first]), [first], changed, []);
    const held = tracker.rank([], 1)[0];
    expect(held.localization).toBe("candidate");
    expect(held.bbox).toEqual(first.bbox);
    expect(held.localizationConfidence).toBeUndefined();
    expect(held.boundaryVerification).toBeUndefined();
    expect(held.tracking?.sourceTimestampMs).toBe(0);
  }
});

function stableBoundary() {
  const target: Region = { id: "stable-boundary", name: "Boundary", type: "visual-region", kind: "color-boundary", bbox: { x: 8, y: 8, width: 20, height: 20 } };
  const pixels = raster();
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) paint(pixels, x, y, x < 18 ? [210, 30, 10] : [10, 30, 210]);
  const measured: AttentionLabel = { ...label(target, 0.8), localization: "jev-tile", candidateBbox: target.bbox,
    bbox: { x: 12, y: 12, width: 12, height: 12 }, boundaryVerification: { method: "jev-tile", model: "jev-1.14.0", presence: 0.91, contrast: 400, choiceConfidence: 0.3, choiceProbability: 0.4 } };
  return { target, pixels, measured };
}

test("fresh candidate scores reuse matching verified geometry with separate location provenance", () => {
  const tracker = new TemporalAttention(), { target, pixels, measured } = stableBoundary();
  tracker.observe(frame(100, [target]), [target], pixels, []);
  tracker.rank([measured], 1);
  for (const [time, score] of [[2000, 0.55], [4000, 0.62]]) {
    tracker.observe(frame(time, [target]), [target], pixels, []);
    const current = tracker.rank([{ ...label(target, score), localization: "candidate" }], 1)[0];
    expect(current.score).toBe(score);
    expect(current.frameId).toBe(String(time));
    expect(current.tracking).toBeUndefined();
    expect(current.localization).toBe("jev-tile");
    expect(current.bbox).toEqual(measured.bbox);
    expect(current.boundaryVerification).toEqual({ ...measured.boundaryVerification!, sourceFrameId: "100", sourceTimestampMs: 100 });
  }
});

test("new localization supersedes reused geometry and becomes its next provenance source", () => {
  const tracker = new TemporalAttention(), { target, pixels, measured } = stableBoundary();
  tracker.observe(frame(0, [target]), [target], pixels, []); tracker.rank([measured], 1);
  tracker.observe(frame(1000, [target]), [target], pixels, []);
  const refreshed = { ...measured, bbox: { x: 11, y: 11, width: 14, height: 14 }, score: 0.6 };
  expect(tracker.rank([refreshed], 1)[0].boundaryVerification?.sourceFrameId).toBeUndefined();
  tracker.observe(frame(2000, [target]), [target], pixels, []);
  const reused = tracker.rank([{ ...label(target, 0.7), localization: "candidate" }], 1)[0];
  expect(reused.bbox).toEqual(refreshed.bbox);
  expect(reused.boundaryVerification?.sourceTimestampMs).toBe(1000);
});

test("changed pixels and a vanished chromatic transition cannot inherit old verification", () => {
  for (const neutral of [false, true]) {
    const tracker = new TemporalAttention(), { target, pixels, measured } = stableBoundary();
    if (neutral) for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) paint(pixels, x, y, x < 18 ? [30, 0, 10] : [10, 0, 30]);
    tracker.observe(frame(0, [target]), [target], pixels, []); tracker.rank([measured], 1);
    const changed = raster();
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) paint(changed, x, y, neutral ? [20, 0, 20] : x < 18 ? [10, 30, 210] : [210, 30, 10]);
    tracker.observe(frame(1000, [target]), [target], changed, []);
    const current = tracker.rank([{ ...label(target, 0.6), localization: "candidate" }], 1)[0];
    expect(current.localization).toBe("candidate");
    expect(current.boundaryVerification).toBeUndefined();
    expect(current.bbox).toEqual(target.bbox);
  }
});

test("removed boundary geometry cannot be resurrected by a new candidate score", () => {
  const tracker = new TemporalAttention(), { target, pixels, measured } = stableBoundary();
  tracker.observe(frame(0, [target]), [target], pixels, []); tracker.rank([measured], 1);
  tracker.observe(frame(1000, []), [], pixels, []); tracker.rank([], 1);
  tracker.observe(frame(2000, [target]), [target], pixels, []);
  const current = tracker.rank([{ ...label(target, 0.7), localization: "candidate" }], 1)[0];
  expect(current.localization).toBe("candidate");
  expect(current.boundaryVerification).toBeUndefined();
});

test("verified coverage replaces an ordinary unverified color while retaining semantic targets", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  const verified: Region = { ...items[3], id: "verified-gradient", bbox: { x: 50, y: 30, width: 6, height: 30 } };
  const all = [...items, verified];
  tracker.observe(frame(0, all), all, raster(), []);
  const source: AttentionLabel = { ...label(verified, 0.55), localization: "jev-tile", boundaryVerification: { method: "jev-tile", model: "jev-1.14.0", presence: 0.9, contrast: 20 } };
  const ordinary = coverageLabels(items, 3.2); ordinary[2].score = 0.2;
  const selected = tracker.rank([...ordinary, source], 3);
  expect(selected.map(item => item.regionId)).toEqual(["heading", "verified-gradient", "news"]);
  expect(selected.find(item => item.regionId === "verified-gradient")?.attention?.selection).toBe("feature-coverage");
  expect(selected.find(item => item.regionId === "verified-gradient")?.score).toBe(0.55);
});


test("a verified low-prominence boundary wins coverage over a stronger unrefined candidate", () => {
  for (const method of ["jev-box", "jev-tile"] as const) {
    const tracker = new TemporalAttention(), items = coverageScene();
    const verified: Region = { ...items[3], id: "verified-left", bbox: { x: 50, y: 30, width: 6, height: 30 } };
    const all = [...items, verified];
    tracker.observe(frame(0, all), all, raster(), []);
    const source: AttentionLabel = { ...label(verified, 0.45), localization: method,
      boundaryVerification: { method, model: "jev-1.14.0", presence: 0.83, contrast: 30 } };
    const selected = tracker.rank([...coverageLabels(items, 0.56), source], 3);
    expect(selected).toHaveLength(3);
    expect(selected.map(item => item.regionId)).toEqual(["heading", "news", "verified-left"]);
    expect(selected[2].score).toBe(0.45);
    expect(selected[2].attention?.score).toBe(0.45);
    expect(selected[2].attention?.selection).toBe("feature-coverage");
    expect(selected[2].boundaryVerification?.presence).toBe(0.83);
  }
});

test("zero-score verification cannot displace an eligible unrefined coverage candidate", () => {
  const tracker = new TemporalAttention(), items = coverageScene();
  const verified: Region = { ...items[3], id: "zero-verified", bbox: { x: 50, y: 30, width: 6, height: 30 } };
  const all = [...items, verified];
  tracker.observe(frame(0, all), all, raster(), []);
  const source: AttentionLabel = { ...label(verified, 0), localization: "jev-tile",
    boundaryVerification: { method: "jev-tile", model: "jev-1.14.0", presence: 0.99, contrast: 50 } };
  const selected = tracker.rank([...coverageLabels(items, 0.56), source], 3);
  expect(selected.map(item => item.regionId)).toEqual(["heading", "news", "gradient"]);
  expect(selected[2].score).toBe(0.56);
  expect(selected[2].attention?.selection).toBe("feature-coverage");
});
