import { expect, test } from "bun:test";
import { trackLabels, trackedSourceId } from "../src/label-tracking";
import { aggregateReport } from "../src/metrics";
import type { AttentionLabel, CaptureResult, Region, SampleFrame } from "../src/types";
import type { Raster } from "../src/visual-diff";

const raster = (): Raster => ({ data: new Uint8Array(200 * 200 * 3).fill(255), width: 200, height: 200, viewportWidth: 200, viewportHeight: 200 });
const region = (id = "button"): Region => ({ id, type: "dom", kind: "control", name: "Start", bbox: { x: 20, y: 20, width: 80, height: 40 } });
const label = (target: Region): AttentionLabel => ({ frameId: "a", regionId: target.id, name: target.name, type: target.type, bbox: { ...target.bbox }, candidateBbox: { ...target.bbox }, score: 3, source: "jev", reason: "contrast", attention: { score: 3, decay: 1, unchangedMs: 0, evidence: ["appeared"] } });
const frame = (id: string, timestampMs: number, regions: Region[], labels: AttentionLabel[] = []): SampleFrame => ({ id, timestampMs, width: 200, height: 200, screenshot: `${id}.png`, eventIds: [], regions, labels });
const paint = (image: Raster, x: number, y: number, width: number, height: number, rgb: number[]) => {
  for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) image.data.set(rgb, (row * image.width + col) * 3);
};

test("held DOM labels remain visible, relocate refined bounds, and retain their measurement source", () => {
  const target = region(), scored = label(target);
  scored.bbox = { x: 30, y: 30, width: 30, height: 10 }; scored.localization = "jev-box";
  const measured = frame("a", 0, [target], [scored]);
  const current = frame("b", 12_000, [{ ...target, bbox: { ...target.bbox, x: 50 } }]);
  const held = trackLabels(measured, current, raster(), raster())[0];
  expect(held.bbox).toEqual({ x: 60, y: 30, width: 30, height: 10 });
  expect(held.candidateBbox).toEqual({ x: 50, y: 20, width: 80, height: 40 });
  expect(held.attention).toEqual({ score: 3, decay: 1, unchangedMs: 12_000, evidence: [] });
  expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "a", sourceTimestampMs: 0 });
  expect(held.frameId).toBe("b");
  expect(scored.tracking).toBeUndefined();
  expect(scored.bbox.x).toBe(30);
});

test("tracking never invents labels before measurement or retains removed or replaced DOM text", () => {
  const target = { ...region(), kind: "text" as const, text: "Start" };
  const measured = frame("a", 500, [target], [label(target)]);
  expect(trackLabels(measured, frame("early", 400, [target]), raster(), raster())).toEqual([]);
  expect(trackLabels(measured, frame("removed", 600, []), raster(), raster())).toEqual([]);
  expect(trackLabels(measured, frame("replaced", 600, [{ ...target, text: "Loading" }]), raster(), raster())).toEqual([]);
});

test("changed DOM rendering retains the current candidate without stale Jev precision", () => {
  const target = { ...region(), capture: { visualSignature: "old-font" } };
  const scored = { ...label(target), localization: "jev-box" as const, localizationConfidence: 0.9, bbox: { x: 30, y: 30, width: 30, height: 10 } };
  const current = frame("b", 500, [{ ...target, capture: { visualSignature: "new-font" } }]);
  const held = trackLabels(frame("a", 0, [target], [scored]), current, raster(), raster())[0];
  expect(held.bbox).toEqual(target.bbox);
  expect(held.localization).toBe("candidate");
  expect(held.localizationConfidence).toBeUndefined();
  const oldPixels = raster(), newPixels = raster();
  paint(newPixels, 30, 30, 30, 10, [0, 0, 0]);
  expect(trackLabels(frame("a", 0, [target], [scored]), frame("b", 500, [target]), oldPixels, newPixels)[0].localization).toBe("candidate");
});

test("verified tiles preserve provenance while held and discard it after DOM rendering changes", () => {
  const target = { ...region(), capture: { visualSignature: "old" } }, scored = label(target);
  scored.bbox = { x: 30, y: 30, width: 30, height: 10 }; scored.localization = "jev-tile";
  scored.localizationConfidence = .23;
  scored.boundaryVerification = {method:"jev-tile",model:"jev-1.14.0",presence:.9,contrast:40,choiceConfidence:.23};
  const measured = frame("a", 0, [target], [scored]);
  const held = trackLabels(measured, frame("b",500,[target]), raster(),raster())[0];
  expect(held.localization).toBe("jev-tile");
  expect(held.bbox).toEqual(scored.bbox);
  expect(held.boundaryVerification).toEqual(scored.boundaryVerification);
  const changed = trackLabels(measured, frame("b",500,[{...target,capture:{visualSignature:"new"}}]), raster(),raster())[0];
  expect(changed.localization).toBe("candidate");
  expect(changed.localizationConfidence).toBeUndefined();
  expect(changed.boundaryVerification).toBeUndefined();
});

test("a local color boundary follows a translated media parent only while the feature persists", () => {
  const parent: Region = { ...region("image"), kind: "media", bbox: { x: 10, y: 10, width: 120, height: 120 } };
  const patch: Region = { id: "color", name: "Color transition boundary", type: "visual-region", kind: "color-boundary", parentId: parent.id, bbox: { x: 30, y: 30, width: 32, height: 32 } };
  const original = raster(), translated = raster();
  for (let x = 0; x < 32; x++) {
    const color = [220 - x * 3, 80 + x * 4, 220];
    paint(original, 30 + x, 30, 1, 32, color); paint(translated, 60 + x, 40, 1, 32, color);
  }
  const measured = frame("a", 0, [parent, patch], [label(patch)]);
  const current = frame("b", 500, [{ ...parent, bbox: { ...parent.bbox, x: 40, y: 20 } }]);
  const labels = trackLabels(measured, current, original, translated);
  expect(labels).toHaveLength(1);
  expect(labels[0].bbox).toEqual({ x: 60, y: 40, width: 32, height: 32 });
  expect(current.regions.find(item => item.id === "color")?.bbox).toEqual(labels[0].bbox);
  expect(trackLabels(measured, frame("gone", 1000, current.regions.filter(item => item.type === "dom")), original, raster())).toEqual([]);
  expect(trackLabels(measured, frame("no-parent", 1000, []), original, translated)).toEqual([]);
});

test("white background cannot conceal loss of a tiny feature inside a larger visual patch", () => {
  const target: Region = { id: "detail", name: "Detail", type: "visual-region", kind: "image-patch", bbox: { x: 20, y: 20, width: 96, height: 96 } };
  const original = raster(); paint(original, 60, 60, 2, 2, [0, 0, 0]);
  const measured = frame("a", 0, [target], [label(target)]);
  expect(trackLabels(measured, frame("same", 500, []), original, original)).toHaveLength(1);
  expect(trackLabels(measured, frame("gone", 500, []), original, raster())).toEqual([]);
  const tiny = { ...target, kind: "pixel-change" as const, bbox: { x: 60, y: 60, width: 2, height: 2 } };
  expect(trackLabels(frame("a", 0, [tiny], [label(tiny)]), frame("gone", 500, []), original, raster())).toEqual([]);
});

test("tracked timeline samples do not inflate model measurements or repeat prominence diagnostics", () => {
  const target = region(), measured = frame("a", 0, [target], [label(target)]);
  measured.analysis = "analyzed";
  const current = frame("b", 500, [target]);
  current.labels = trackLabels(measured, current, raster(), raster()); current.analysis = "tracked";
  const last = frame("c", 1000, [target], [{ ...label(target), frameId: "c", score: 4 }]); last.analysis = "analyzed";
  const capture: CaptureResult = { frames: [measured, current, last], events: [], durationMs: 1000, viewport: { width: 200, height: 200 }, finalUrl: "https://example.com", readyReached: false, warnings: [] };
  const report = aggregateReport(capture, [measured, last], "jev");
  expect(report.analyzedFrames).toBe(2);
  expect(report.timelines[0].samples).toHaveLength(3);
  expect(report.timelines[0].samples[1].tracking?.sourceFrameId).toBe("a");
  expect(report.timelines[0].persistence).toBe(1);
  expect(report.diagnostics.filter(item => item.type === "prominence")).toHaveLength(1);
  expect(report.notes.join(" ")).toContain("1 additional frames");
});

test("a tracked color-coverage label retains its selection explanation and raw score", () => {
  const target = region(), scored = label(target);
  scored.attention!.selection = "feature-coverage";
  const held = trackLabels(frame("a", 0, [target], [scored]), frame("b", 500, [target]), raster(), raster())[0];
  expect(held.attention?.selection).toBe("feature-coverage");
  expect(held.score).toBe(scored.score);
  expect(held.tracking?.sourceFrameId).toBe("a");
});

test("unique pixel-identical DOM remounts retain the score origin across repeated node replacements", () => {
  const target = { ...region("old"), tag: "button", selector: "#old > button" }, original = raster();
  paint(original, 20, 20, 80, 40, [0, 0, 0]);
  paint(original, 30, 30, 8, 8, [255, 255, 255]);
  const measured = frame("a", 0, [target], [label(target)]);
  const first = frame("b", 500, [{ ...target, id: "new", selector: "#hydrated > button" }]);
  first.labels = trackLabels(measured, first, original, original);
  const second = frame("c", 1000, [{ ...target, id: "newer" }]);
  second.labels = trackLabels(first, second, original, original);
  expect(second.labels).toHaveLength(1);
  expect(second.labels[0].regionId).toBe("newer");
  expect(second.labels[0].tracking).toEqual({ mode: "held", sourceFrameId: "a", sourceTimestampMs: 0, sourceRegionId: "old" });
  expect(second.labels[0].score).toBe(3);
  expect(second.labels[0].attention?.evidence).toEqual([]);
  expect(second.labels[0].attention?.unchangedMs).toBe(1000);
  expect(trackedSourceId(second.labels[0])).toBe("old");
  expect(trackLabels(measured, second, original, original)[0].regionId).toBe("newer");
});

test("remount matching rejects ambiguous candidates, competing sources, changed semantics and empty pixels", () => {
  const target = { ...region("old"), tag: "button" }, original = raster();
  paint(original, 20, 20, 80, 40, [0, 0, 0]);
  paint(original, 30, 30, 8, 8, [255, 255, 255]);
  const measured = frame("a", 0, [target], [label(target)]), replacement = { ...target, id: "new" };
  for (const current of [
    [replacement, { ...replacement, id: "other" }],
    [{ ...replacement, name: "Delete" }], [{ ...replacement, tag: "a" }],
    [{ ...replacement, bbox: { ...replacement.bbox, x: 30 } }],
  ]) expect(trackLabels(measured, frame("b", 500, current), original, original)).toEqual([]);
  const duplicate = { ...target, id: "old-copy" };
  expect(trackLabels(frame("a", 0, [target, duplicate], [label(target), label(duplicate)]), frame("b", 500, [replacement]), original, original)).toEqual([]);
  expect(trackLabels(frame("a", 0, [target, duplicate], [label(target)]), frame("b", 500, [replacement, duplicate]), original, original)).toEqual([]);
  expect(trackLabels(measured, frame("b", 500, [replacement]), raster(), raster())).toEqual([]);
  const adjacent = raster(); paint(adjacent, 18, 20, 2, 40, [0, 0, 0]);
  expect(trackLabels(measured, frame("b", 500, [replacement]), adjacent, adjacent)).toEqual([]);
  expect(trackLabels(measured, frame("b", 500, [replacement]), original, raster())).toEqual([]);
  expect(trackLabels(measured, frame("b", 500, [target, replacement]), original, original)[0].regionId).toBe("old");
});

test("a captured icon anchors an icon-only remount despite changed transparent padding", () => {
  const target: Region = { id: "old", type: "dom", kind: "control", tag: "a", name: "Home", text: "", selector: "#old > a", bbox: { x: 0, y: 0, width: 44, height: 44 } };
  const child: Region = { id: "svg-old", type: "dom", kind: "media", tag: "svg", name: "svg region", text: "", selector: "#old > a > div > svg", bbox: { x: 10, y: 6, width: 17, height: 24 } };
  const original = raster(), changed = raster();
  paint(original, 0, 0, 36, 36, [30, 30, 30]); paint(original, 14, 9, 5, 16, [255, 255, 255]);
  paint(changed, 0, 0, 44, 44, [160, 40, 200]); paint(changed, 0, 0, 36, 36, [30, 30, 30]); paint(changed, 14, 9, 5, 16, [255, 255, 255]);
  const measured = frame("a", 0, [target, child], [label(target)]);
  const current = () => frame("b", 500, [{ ...target, id: "new", selector: "#new > a" }, { ...child, id: "svg-new", selector: "#new > a > div > svg" }]);
  expect(trackLabels(measured, current(), original, changed)[0].regionId).toBe("new");
  const absentChild = current(); absentChild.regions.pop();
  expect(trackLabels(measured, absentChild, original, changed)).toEqual([]);
  const unrelatedChild = current(); unrelatedChild.regions[1].selector = "#other > svg";
  expect(trackLabels(measured, unrelatedChild, original, changed)).toEqual([]);
  paint(changed, 14, 9, 5, 16, [30, 30, 30]);
  expect(trackLabels(measured, current(), original, changed)).toEqual([]);
  paint(changed, 20, 9, 5, 16, [255, 255, 255]);
  expect(trackLabels(measured, current(), original, changed)).toEqual([]);
});

function borderedControl() {
  const target: Region = { ...region("old"), name: "Contact us", text: "Contact us", tag: "a", capture: { visualSignature: "same-rendering" } };
  const original = raster(); paint(original, 34, 30, 7, 16, [0, 0, 0]); paint(original, 48, 30, 7, 16, [0, 0, 0]);
  const changed = { ...original, data: original.data.slice() };
  paint(changed, 20, 20, 1, 40, [80, 80, 80]); paint(changed, 99, 20, 1, 40, [80, 80, 80]);
  paint(changed, 20, 59, 80, 1, [120, 120, 120]);
  paint(changed, 20, 58, 80, 1, [231, 231, 231]); // resize-kernel spill into the second row
  return { target, original, changed, measured: frame("a", 0, [target], [label(target)]), replacement: { ...target, id: "new" } };
}

test("a fixed small border shell can change while a uniquely remounted text control keeps its full interior", () => {
  const { original, changed, measured, replacement } = borderedControl();
  const held = trackLabels(measured, frame("b", 500, [replacement]), original, changed);
  expect(held).toHaveLength(1);
  expect(held[0].regionId).toBe("new");
  expect(held[0].score).toBe(3);
  expect(held[0].tracking).toEqual({ mode: "held", sourceFrameId: "a", sourceTimestampMs: 0, sourceRegionId: "old" });
  expect(held[0].attention?.evidence).toEqual([]);
});

test("border exceptions reject interior changes, removed ink, icon-only controls and ambiguous remounts", () => {
  const { target, original, changed, measured, replacement } = borderedControl();
  const current = () => frame("b", 500, [replacement]);
  const removed = { ...changed, data: changed.data.slice() }; paint(removed, 34, 30, 21, 16, [255, 255, 255]);
  expect(trackLabels(measured, current(), original, removed)).toEqual([]);
  const changedInk = { ...changed, data: changed.data.slice() }; paint(changedInk, 34, 30, 1, 1, [12, 12, 12]);
  expect(trackLabels(measured, current(), original, changedInk)).toEqual([]);
  const thickEdge = { ...changed, data: changed.data.slice() }; paint(thickEdge, 20, 57, 80, 1, [231, 231, 231]);
  expect(trackLabels(measured, current(), original, thickEdge)).toEqual([]);
  const icon = { ...target, text: "" }, iconReplacement = { ...replacement, text: "" };
  expect(trackLabels(frame("a", 0, [icon], [label(icon)]), frame("b", 500, [iconReplacement]), original, changed)).toEqual([]);
  expect(trackLabels(measured, frame("b", 500, [replacement, { ...replacement, id: "duplicate" }]), original, changed)).toEqual([]);
  const duplicate = { ...target, id: "old-copy" };
  expect(trackLabels(frame("a", 0, [target, duplicate], [label(target)]), current(), original, changed)).toEqual([]);
  for (const candidate of [
    { ...replacement, capture: undefined }, { ...replacement, capture: { visualSignature: "changed" } },
    { ...replacement, bbox: { ...replacement.bbox, x: 21 } },
  ]) expect(trackLabels(measured, frame("b", 500, [candidate]), original, changed)).toEqual([]);
});

test("border-only targets and crops outside the fixed shell budget cannot borrow interior evidence", () => {
  const { target, measured, replacement } = borderedControl();
  const border = raster(), changed = raster();
  paint(border, 20, 20, 1, 40, [0, 0, 0]); paint(changed, 20, 20, 1, 40, [100, 100, 100]);
  expect(trackLabels(measured, frame("b", 500, [replacement]), border, changed)).toEqual([]);
  const check = (box: Region["bbox"], scale = 1) => {
    const old = { ...target, bbox: box }, next = { ...replacement, bbox: box }, original = raster();
    const viewport = 200 * scale; original.viewportWidth = viewport; original.viewportHeight = viewport;
    paint(original, Math.round((box.x + box.width / 2) / scale), Math.round((box.y + box.height / 2) / scale), 2, 2, [0, 0, 0]);
    const after = { ...original, data: original.data.slice() };
    paint(after, Math.floor(box.x / scale), Math.floor(box.y / scale), 1, Math.floor(box.height / scale), [100, 100, 100]);
    const a = { ...frame("a", 0, [old], [label(old)]), width: viewport, height: viewport };
    const b = { ...frame("b", 500, [next]), width: viewport, height: viewport };
    expect(trackLabels(a, b, original, after)).toEqual([]);
  };
  check({ x: 20, y: 20, width: 12, height: 12 }); // less than 75% interior
  check({ x: 20, y: 20, width: 160, height: 40 }); // exceeds 128-pixel checker
  check({ x: 40, y: 40, width: 160, height: 80 }, 2); // shell would exceed 3 CSS px
});

test("a border-remounted control still disappears and cannot return from its old held score", () => {
  const { original, changed, measured, replacement } = borderedControl();
  const rebound = frame("b", 500, [replacement]); rebound.labels = trackLabels(measured, rebound, original, changed);
  expect(rebound.labels).toHaveLength(1);
  const removed = frame("c", 600, []); removed.labels = trackLabels(rebound, removed, changed, raster());
  expect(removed.labels).toEqual([]);
  expect(trackLabels(removed, frame("d", 700, [replacement]), raster(), changed)).toEqual([]);
});
