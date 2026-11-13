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

test("static candidates decay with elapsed time while raw Jev prominence stays unchanged", () => {
  const tracker = new TemporalAttention();
  const first = sample(tracker, 0, [region()])[0];
  const afterHalfLife = sample(tracker, 2000, [region()])[0];
  const afterTwo = sample(tracker, 4000, [region()])[0];
  expect(first.attention?.evidence).toEqual(["appeared"]);
  expect(afterHalfLife.score).toBe(4);
  expect(afterHalfLife.attention).toEqual({ score: 2, decay: 0.5, unchangedMs: 2000, evidence: [] });
  expect(afterTwo.attention?.score).toBe(1);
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
  expect(labels[0].attention?.score).toBe(0.5);
});

test("replacement DOM identity starts fresh even at the same coordinates", () => {
  const tracker = new TemporalAttention();
  sample(tracker, 0, [region("old")]);
  const next = sample(tracker, 6000, [region("replacement")])[0];
  expect(next.attention?.evidence).toEqual(["appeared"]);
  expect(next.attention?.decay).toBe(1);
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
  expect(tracker.rank([label(unchanged)], 1)[0].attention?.decay).toBe(0.5);
});

test("running no-op animation and unchanged video pixels decay; visible animation renews", () => {
  const tracker = new TemporalAttention();
  const animated = (signature: string, mediaTime: number) => ({ ...region(), capture: { visualSignature: signature, animation: { running: true, count: 1 }, mediaTime } });
  sample(tracker, 0, [animated("transform-a", 0)]);
  const still = sample(tracker, 2000, [animated("transform-b", 2)])[0];
  expect(still.attention?.evidence).toEqual([]);
  expect(still.attention?.decay).toBe(0.5);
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
  expect(tracker.rank(retained.map(item => label(item)), 1)[0].attention?.score).toBe(2);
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
  expect(result.attention?.score).toBe(2);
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
