import { expect, test } from "bun:test";
import { bracketDomSnapshot } from "../src/dom-bracket";
import type { BrowserSnapshot } from "../src/capture-observer";
import type { DomSource, Region } from "../src/types";

const region: Region = { id: "node", type: "dom", name: "Stable", tag: "button", selector: "#stable", kind: "control", text: "Stable",
  bbox: { x: 0, y: 0, width: 100, height: 50 }, capture: { visualSignature: "12345678" }, snippet: "<button>Stable</button>" };
const source: DomSource = { id: region.id, name: region.name, tag: region.tag!, selector: region.selector!, bbox: region.bbox, snippet: region.snippet, points: [{ x: 20, y: 20 }, { x: 80, y: 20 }] };
const snapshot = (epochMs: number): BrowserSnapshot => structuredClone({ regions: [region], domSources: [source], ready: true, epochMs });

test("stable identity and geometry keep only hit points observed on both sides", () => {
  const before = snapshot(10), after = snapshot(20);
  after.domSources[0].points = [{ x: 20, y: 20 }, { x: 50, y: 20 }];
  expect(bracketDomSnapshot(before, after)).toEqual({ ...after, domSources: [{ ...source, points: [{ x: 20, y: 20 }] }] });
  // A control and media candidate can share a node ID without being the same region kind.
  after.regions.push({ ...after.regions[0], kind: "media" });
  expect(bracketDomSnapshot(before, after)?.regions).toEqual([after.regions[0]]);
});

test("post-only loaded media cannot re-enter through a pre-existing hit-test source", () => {
  const before = snapshot(10), after = snapshot(20);
  before.regions = [];
  const result = bracketDomSnapshot(before, after)!;
  expect(result.regions).toEqual([]); expect(result.domSources).toEqual([]);
  expect(result.ready).toBe(true);
});

test("moving, replaced, restyled or changed-resource regions lose geometry and owner associations", () => {
  const changes: Partial<Region>[] = [
    { id: "replacement" }, { name: "Future HUD" }, { text: "Future text" }, { parentId: "new-parent" }, { selector: "#replacement" },
    { bbox: { ...region.bbox, x: .01 } }, { bbox: { ...region.bbox, width: NaN } },
    { capture: { visualSignature: "87654321" } }, { capture: undefined },
    { capture: { visualSignature: "12345678", resourceSignature: "new-source" } },
    { capture: { visualSignature: "12345678", resourceUncertain: true } },
    { snippet: '<img src="new-image.png">' }, { snippetTruncated: true },
  ];
  for (const change of changes) {
    const before = snapshot(10), after = snapshot(20);
    after.regions[0] = { ...after.regions[0], ...change };
    after.domSources[0].id = after.regions[0].id;
    const result = bracketDomSnapshot(before, after)!;
    expect(result.regions).toEqual([]); expect(result.domSources).toEqual([]);
  }
});

test("source-only resource changes and oversized identities cannot supply DOM associations", () => {
  for (const change of [{ resourceSignature: "changed" }, { resourceUncertain: true }]) {
    const before = snapshot(10), after = snapshot(20);
    before.regions = []; after.regions = [];
    Object.assign(after.domSources[0], change);
    expect(bracketDomSnapshot(before, after)?.domSources).toEqual([]);
  }
});

test("missing or reversed bracket endpoints never reuse geometry", () => {
  expect(bracketDomSnapshot(undefined, snapshot(20))).toBeUndefined();
  expect(bracketDomSnapshot(snapshot(10), undefined)).toBeUndefined();
  expect(bracketDomSnapshot(snapshot(20), snapshot(10))).toBeUndefined();
  expect(bracketDomSnapshot(snapshot(NaN), snapshot(20))).toBeUndefined();
});
