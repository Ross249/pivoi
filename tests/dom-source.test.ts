import { expect, test } from "bun:test";
import { domSourceMatch, resolveDomSource } from "../src/dom-source";
import type { Box, DomSource, Region, SampleFrame } from "../src/types";

const box: Box = { x: 100, y: 100, width: 8, height: 8 };
const frame = (): SampleFrame => ({ id: "frame-0001", timestampMs: 500, screenshot: "frame-0001.png", width: 800, height: 600, regions: [], labels: [], eventIds: [] });
const source = (id: string, bbox: Box = box, tag = "button"): DomSource => ({ id, name: id, tag, selector: `#${id}`, snippet: `<${tag} id="${id}">Start</${tag}>`, bbox, points: [] });
const region = (id: string, bbox: Box = box): Region => ({ ...source(id, bbox), type: "dom", kind: "control" });

test("legacy DOM candidates resolve their own captured snippet without altering precise bounds", () => {
  const f = frame(); f.regions = [region("start")];
  const target = { id: "start", bbox: { ...box } };
  expect(resolveDomSource(f, target)).toMatchObject({ status: "matched", evidence: "direct", coverage: 1, source: { id: "start", selector: "#start" } });
  expect(target.bbox).toEqual(box);
  f.regions = [];
  f.domSources = [source("start")];
  expect(resolveDomSource(f, target)).toMatchObject({ status: "matched", evidence: "direct", source: { id: "start" } });
});

test("actual hit points override a generating hero parent and retain a compact source link", () => {
  const f = frame();
  f.regions = [{ ...region("hero", { x: 0, y: 0, width: 800, height: 600 }), tag: "img", kind: "media" }];
  f.domSources = [{ ...source("heading", { x: 96, y: 96, width: 120, height: 40 }, "h1"), points: [{ x: 104, y: 104 }] }];
  const target = { id: "patch-hero", parentId: "hero", bbox: { ...box } };
  const result = resolveDomSource(f, target);
  expect(result).toMatchObject({ status: "matched", evidence: "hit-test", source: { id: "heading" } });
  expect(domSourceMatch(result)).toEqual({ sourceId: "heading", evidence: "hit-test", coverage: 1 });
  expect(target.bbox).toEqual(box);
});

test("a sampled hit is evidence only at its recorded point, with honest bbox coverage", () => {
  const f = frame();
  f.domSources = [{ ...source("glyph", { x: 100, y: 100, width: 4, height: 8 }), points: [{ x: 102, y: 102 }] }];
  expect(resolveDomSource(f, { bbox: box })).toMatchObject({ status: "matched", evidence: "hit-test", coverage: 0.5 });
  f.domSources[0].points = [{ x: 96, y: 96 }];
  expect(resolveDomSource(f, { bbox: box })).toEqual({ status: "unmatched", reason: "no-overlap" });
});

test("conflicting sampled owners stay ambiguous even when a parent or stored link exists", () => {
  const f = frame(); f.regions = [{ ...region("hero", { x: 0, y: 0, width: 800, height: 600 }), tag: "img", kind: "media" }];
  f.domSources = [source("one"), source("two")].map((item, index) => ({ ...item, points: [{ x: 102 + index, y: 102 }] }));
  const result = resolveDomSource(f, { bbox: box, parentId: "hero", domSource: { sourceId: "hero", evidence: "parent", coverage: 1 } });
  expect(result).toMatchObject({ status: "unmatched", reason: "ambiguous", matches: [{ source: { id: "one" }, evidence: "hit-test" }, { source: { id: "two" }, evidence: "hit-test" }] });
  expect(domSourceMatch(result)).toBeUndefined();
});

test("known semantic parent can identify a containing media host without expanding a 2px change", () => {
  const f = frame(); f.regions = [{ ...region("canvas", { x: 0, y: 0, width: 800, height: 600 }), tag: "canvas", kind: "media" }];
  const target = { id: "pixel-change", parentId: "canvas", bbox: { ...box, width: 2, height: 2 } };
  expect(resolveDomSource(f, target)).toMatchObject({ status: "matched", evidence: "parent", coverage: 1, source: { id: "canvas" } });
  expect(target.bbox.width * target.bbox.height).toBe(4);
});

test("old viewport patches can associate only with strongly overlapping same-frame DOM", () => {
  const f = frame(); f.regions = [region("start", { x: 99, y: 99, width: 30, height: 30 })];
  expect(resolveDomSource(f, { id: "patch-viewport-6-6", bbox: box })).toMatchObject({ status: "matched", evidence: "overlap", source: { id: "start" } });
  f.regions[0].bbox.x = 107;
  expect(resolveDomSource(f, { bbox: box })).toEqual({ status: "unmatched", reason: "no-overlap" });
});

test("broad page wrappers and nearby nodes cannot become fabricated patch owners", () => {
  const f = frame();
  f.domSources = [source("body", { x: 0, y: 0, width: 800, height: 600 }, "body"), source("wrapper", { x: 0, y: 0, width: 800, height: 600 }, "div"), source("nearby", { ...box, x: 109 })];
  expect(resolveDomSource(f, { bbox: box, parentId: "wrapper" })).toEqual({ status: "unmatched", reason: "no-overlap" });
});

test("overlapping different DOM owners are ambiguous while text runs of one owner are equivalent", () => {
  const f = frame(); f.regions = [region("one"), region("two")];
  expect(resolveDomSource(f, { bbox: box })).toMatchObject({ status: "unmatched", reason: "ambiguous", matches: [{ source: { id: "one" }, evidence: "overlap" }, { source: { id: "two" }, evidence: "overlap" }] });
  f.regions = f.regions.map(item => ({ ...item, parentId: "heading", kind: "text", tag: "h1" }));
  expect(resolveDomSource(f, { bbox: box })).toMatchObject({ status: "matched", evidence: "overlap" });
});

test("ambiguous results expose at most four unique captured nodes without choosing an owner", () => {
  const f = frame();
  f.domSources = Array.from({ length: 6 }, (_, index) => ({ ...source(`node-${index}`), points: [{ x: 101, y: 101 }] }));
  f.domSources.push(f.domSources[0]);
  for (const evidence of ["hit-test", "overlap"] as const) {
    const result = resolveDomSource(f, { bbox: box });
    expect(result).toMatchObject({ status: "unmatched", reason: "ambiguous" });
    if (result.status !== "unmatched") throw new Error("Expected ambiguous association");
    expect(result.matches).toHaveLength(4);
    expect(new Set(result.matches!.map(match => match.source.id)).size).toBe(4);
    expect(result.matches!.every(match => match.evidence === evidence && match.coverage === 1)).toBe(true);
    expect(domSourceMatch(result)).toBeUndefined();
    f.domSources.forEach(source => { source.points = []; });
  }
});

test("no-DOM historical frames and dangling saved references remain explicitly unmatched", () => {
  const f = frame();
  const result = resolveDomSource(f, { id: "patch-viewport-0-40", bbox: box, domSource: { sourceId: "later-node", evidence: "hit-test", coverage: 1 } });
  expect(result).toEqual({ status: "unmatched", reason: "no-dom-evidence" });
  expect(domSourceMatch(result)).toBeUndefined();
  expect(resolveDomSource(f, { bbox: { ...box, width: 0 } })).toEqual({ status: "unmatched", reason: "invalid-bounds" });
  expect(resolveDomSource(f, { bbox: { ...box, x: Number.NaN } })).toEqual({ status: "unmatched", reason: "invalid-bounds" });
});
