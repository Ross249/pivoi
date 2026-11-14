import { describe, expect, test } from "bun:test";
import type { BrowserSnapshot } from "../src/capture-observer";
import { bracketDomSnapshot, describeDomObservation } from "../src/dom-bracket";

const snapshot = (epochMs = 1000, documentTimeOrigin = 900): BrowserSnapshot => ({
  regions: [], domSources: [], ready: false, epochMs, documentTimeOrigin,
});
const observation = (overrides: Partial<Parameters<typeof describeDomObservation>[0]> = {}) => describeDomObservation({
  before: snapshot(), sameDocument: true, contextLost: false, recovery: false, expiredPrecheck: false, postcheckTimeout: true,
  screenshotStartedAt: 1050, captureStartedAt: 950, ...overrides,
});

describe("DOM observation metadata", () => {
  test("a completed bracket with no regions or sources is complete evidence", () => {
    const before = snapshot(), after = snapshot(1100), bracket = bracketDomSnapshot(before, after);
    expect(bracket?.regions).toEqual([]);
    expect(bracket?.domSources).toEqual([]);
    expect(observation({ before, after, bracket, postcheckTimeout: false })).toEqual({
      status: "complete", documentTimeOrigin: 900,
    });
  });

  test("a timed-out postcheck preserves only the valid precheck identity and relative time", () => {
    expect(observation()).toEqual({
      status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 900, beforeTimestampMs: 50,
    });
    expect(observation({ before: snapshot(1000.6) })).toEqual({
      status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 900, beforeTimestampMs: 51,
    });
    expect(observation({ before: snapshot(1050.6) })).toMatchObject({ status: "unavailable", reason: "postcheck-timeout" });
    // Equal boundaries are ordered observations, including a precheck at capture start.
    expect(observation({ before: snapshot(950, 950), screenshotStartedAt: 950 })).toEqual({
      status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 950, beforeTimestampMs: 0,
    });
  });

  test("nonfinite or missing precheck timestamps cannot qualify for timeout continuity", () => {
    const invalid = [NaN, Infinity, -Infinity].flatMap(value => [snapshot(value), snapshot(1000, value)]);
    invalid.push({ ...snapshot(), documentTimeOrigin: undefined });
    for (const before of invalid) {
      expect(observation({ before })).toEqual({ status: "unavailable", reason: "observer-missing" });
    }
  });

  test("a precheck must follow its document and capture starts and precede screenshot dispatch", () => {
    for (const before of [snapshot(1000, 1000.1), snapshot(949.9), snapshot(1051.1)]) {
      expect(observation({ before })).toEqual({ status: "unavailable", reason: "observer-missing" });
    }
    expect(observation({ captureStartedAt: 1100, screenshotStartedAt: 1050 })).toEqual({
      status: "unavailable", reason: "observer-missing",
    });
  });

  test("recovery, context loss, document generation changes and expired prechecks are ineligible", () => {
    const cases = [
      { flags: { recovery: true }, reason: "precheck-recovery" },
      { flags: { contextLost: true }, reason: "context-lost" },
      { flags: { sameDocument: false }, reason: "document-changed" },
      { flags: { expiredPrecheck: true }, reason: "precheck-expired" },
    ] as const;
    for (const { flags, reason } of cases) {
      expect(observation(flags)).toEqual({ status: "unavailable", reason });
    }
  });

  test("different document origins invalidate timeout identity even if the generation check passed", () => {
    expect(observation({ after: snapshot(1100, 900.1) })).toEqual({
      status: "unavailable", reason: "document-changed",
    });
    expect(observation({ after: { ...snapshot(1100), documentTimeOrigin: undefined } })).toEqual({
      status: "unavailable", reason: "document-changed",
    });
  });

  test("missing prechecks and missing observations without a postcheck timeout are ineligible", () => {
    expect(observation({ before: undefined })).toEqual({ status: "unavailable", reason: "observer-missing" });
    expect(observation({ postcheckTimeout: false })).toEqual({ status: "unavailable", reason: "observer-missing" });
  });

  test("a document generation change also invalidates an otherwise completed bracket", () => {
    const before = snapshot(), after = snapshot(1100), bracket = bracketDomSnapshot(before, after);
    expect(observation({ before, after, bracket, sameDocument: false, postcheckTimeout: false })).toEqual({
      status: "unavailable", reason: "document-changed",
    });
  });
});
