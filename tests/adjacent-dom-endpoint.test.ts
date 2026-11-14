import { describe, expect, test } from "bun:test";
import { AdjacentDomEndpoint } from "../src/adjacent-dom-endpoint";
import type { BrowserSnapshot } from "../src/capture-observer";
import { bracketDomSnapshot } from "../src/dom-bracket";

const snapshot = (epochMs = 1000, documentTimeOrigin = 500): BrowserSnapshot => ({
  epochMs, documentTimeOrigin, ready: false,
  regions: [{ id: "dom-500-1", type: "dom", name: "Stable", tag: "button", selector: "#stable", kind: "control", text: "Stable",
    bbox: { x: 10, y: 20, width: 100, height: 50 }, capture: { visualSignature: "12345678" }, snippet: "<button>Stable</button>" }],
  domSources: [{ id: "dom-500-1", name: "Stable", tag: "button", selector: "#stable",
    bbox: { x: 10, y: 20, width: 100, height: 50 }, snippet: "<button>Stable</button>", points: [{ x: 30, y: 40 }] }],
});

describe("adjacent DOM endpoints", () => {
  test("an immediate successor can take the observation once within the inclusive age limit", () => {
    for (const now of [1000, 1500]) {
      const endpoint = new AdjacentDomEndpoint(), observed = snapshot();
      endpoint.save(observed, "frame-0001", 2, 3);
      expect(endpoint.take(now, 500, true, 2, 3)).toEqual({
        snapshot: observed, frameId: "frame-0001", navigationGeneration: 2, documentGeneration: 3,
      });
      expect(endpoint.take(now, 500, true, 2, 3)).toBeUndefined();
    }
  });

  test("expired, future and nonfinite ages discard the observation", () => {
    for (const now of [1500.001, 999.999, NaN, Infinity, -Infinity]) {
      const endpoint = new AdjacentDomEndpoint();
      endpoint.save(snapshot(), "frame-0001", 2, 3);
      expect(endpoint.take(now, 500, true, 2, 3)).toBeUndefined();
      expect(endpoint.take(1000, 500, true, 2, 3)).toBeUndefined();
    }
  });

  test("saving an invalid observation also clears the previous endpoint", () => {
    const invalid = [NaN, Infinity, -Infinity].flatMap(value => [snapshot(value), snapshot(1000, value)]);
    const missingDocument = snapshot();
    delete missingDocument.documentTimeOrigin;
    invalid.push(missingDocument);
    for (const observed of invalid) {
      const endpoint = new AdjacentDomEndpoint();
      endpoint.save(snapshot(), "frame-0001", 2, 3);
      endpoint.save(observed, "frame-0002", 2, 3);
      expect(endpoint.take(1000, 500, true, 2, 3)).toBeUndefined();
    }
  });

  test("scheduled idle prevents reuse even when the endpoint is young", () => {
    const endpoint = new AdjacentDomEndpoint();
    endpoint.save(snapshot(), "frame-0001", 2, 3);
    expect(endpoint.take(1010, 500, false, 2, 3)).toBeUndefined();
    expect(endpoint.take(1010, 500, true, 2, 3)).toBeUndefined();
  });

  test("either generation mismatch consumes the endpoint without returning it", () => {
    for (const [navigationGeneration, documentGeneration] of [[4, 3], [2, 4]]) {
      const endpoint = new AdjacentDomEndpoint();
      endpoint.save(snapshot(), "frame-0001", 2, 3);
      expect(endpoint.take(1010, 500, true, navigationGeneration, documentGeneration)).toBeUndefined();
      expect(endpoint.take(1010, 500, true, 2, 3)).toBeUndefined();
    }
  });

  test("clear removes saved evidence and a later save replaces the previous endpoint", () => {
    const endpoint = new AdjacentDomEndpoint();
    endpoint.save(snapshot(), "frame-0001", 2, 3);
    endpoint.clear();
    expect(endpoint.take(1010, 500, true, 2, 3)).toBeUndefined();
    endpoint.save(snapshot(), "frame-0001", 2, 3);
    const newer = snapshot(1020);
    endpoint.save(newer, "frame-0002", 2, 3);
    expect(endpoint.take(1030, 500, true, 2, 3)?.snapshot).toEqual(newer);
    expect(endpoint.take(1030, 500, true, 2, 3)).toBeUndefined();
  });

  test("published region and source mutations cannot change the saved observation", () => {
    const endpoint = new AdjacentDomEndpoint(), observed = snapshot(), original = structuredClone(observed);
    endpoint.save(observed, "frame-0001", 2, 3);
    observed.regions[0].name = "Later analysis";
    observed.regions[0].bbox.x = 200;
    observed.regions[0].capture!.visualSignature = "87654321";
    observed.domSources[0].selector = "#replacement";
    observed.domSources[0].bbox.width = 200;
    observed.domSources[0].points[0].x = 400;
    observed.domSources[0].points.push({ x: 500, y: 500 });
    const saved = endpoint.take(1010, 500, true, 2, 3)!;
    expect(saved.snapshot).toEqual(original);
    expect(saved.snapshot.regions[0]).not.toBe(observed.regions[0]);
    expect(saved.snapshot.domSources[0]).not.toBe(observed.domSources[0]);
    expect(saved.snapshot.domSources[0].points[0]).not.toBe(observed.domSources[0].points[0]);
  });

  test("matching region IDs cannot bracket observations from different documents", () => {
    const before = snapshot(1000), after = snapshot(1010);
    expect(bracketDomSnapshot(before, after)?.regions).toEqual(after.regions);
    // Origins can differ even when the rounded origin used in region IDs agrees.
    after.documentTimeOrigin = 500.1;
    expect(after.regions[0].id).toBe(before.regions[0].id);
    expect(bracketDomSnapshot(before, after)).toBeUndefined();
  });
});
