import type { BrowserSnapshot } from "./capture-observer";
import type { Box, DomSource, Region, SampleFrame } from "./types";

const validBox = (box: Box) => [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0;
const sameBox = (a: Box, b: Box) => validBox(a) && validBox(b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const sameIdentity = (a: Region | DomSource, b: Region | DomSource) => a.id === b.id && a.name === b.name
  && a.tag === b.tag && a.selector === b.selector && sameBox(a.bbox, b.bbox);
const sameRegion = (a: Region, b: Region) => sameIdentity(a, b) && a.type === "dom" && b.type === "dom"
  && a.kind === b.kind && a.text === b.text && a.parentId === b.parentId
  && a.snippet === b.snippet && a.snippetTruncated === b.snippetTruncated
  && !a.capture?.resourceUncertain && !b.capture?.resourceUncertain && a.capture?.resourceSignature === b.capture?.resourceSignature
  && typeof a.capture?.visualSignature === "string" && a.capture.visualSignature === b.capture?.visualSignature;

/** Equal endpoints support conservative DOM association, not an atomic pixel
 * observation. Never remount, interpolate bounds, or reuse filtered geometry. */
export function bracketDomSnapshot(before: BrowserSnapshot | undefined, after: BrowserSnapshot | undefined): BrowserSnapshot | undefined {
  if (!before || !after || !Number.isFinite(before.epochMs) || !Number.isFinite(after.epochMs) || before.epochMs > after.epochMs) return;
  if (before.documentTimeOrigin !== after.documentTimeOrigin) return;
  const regions = after.regions.filter(region => before.regions.some(previous => sameRegion(previous, region)));
  const rejectedOwners = new Set(after.regions.filter(region => !regions.includes(region)).flatMap(region => [region.id, ...(region.parentId ? [region.parentId] : [])]));
  const domSources = after.domSources.flatMap(source => {
    // A hit-tested image placeholder can exist before its pixels load. If its
    // localized region is new/changed, the source record cannot bypass rejection.
    if (rejectedOwners.has(source.id) || source.resourceUncertain) return [];
    const previous = before.domSources.find(item => sameIdentity(item, source)
      && item.snippet === source.snippet && item.snippetTruncated === source.snippetTruncated
      && !item.resourceUncertain && item.resourceSignature === source.resourceSignature);
    if (!previous) return [];
    const points = source.points.filter(point => Number.isFinite(point.x) && Number.isFinite(point.y)
      && previous.points.some(old => old.x === point.x && old.y === point.y));
    return points.length ? [{ ...source, points }] : [];
  });
  return { ...after, regions, domSources };
}

/** Describe missing evidence without treating it as proof that a node vanished.
 * A valid precheck alone never supplies current DOM geometry. */
export function describeDomObservation(input: {
  before?: BrowserSnapshot; after?: BrowserSnapshot; bracket?: BrowserSnapshot;
  sameDocument: boolean; contextLost: boolean; recovery: boolean; expiredPrecheck: boolean; postcheckTimeout: boolean;
  screenshotStartedAt: number; captureStartedAt: number;
}): NonNullable<SampleFrame["domObservation"]> {
  const { before, after } = input;
  if (!input.sameDocument || (before && after && before.documentTimeOrigin !== after.documentTimeOrigin)) return { status: "unavailable", reason: "document-changed" };
  if (input.contextLost) return { status: "unavailable", reason: "context-lost" };
  if (input.recovery) return { status: "unavailable", reason: "precheck-recovery" };
  if (input.expiredPrecheck) return { status: "unavailable", reason: "precheck-expired" };
  if (input.bracket) return { status: "complete", ...(Number.isFinite(input.bracket.documentTimeOrigin) ? { documentTimeOrigin: input.bracket.documentTimeOrigin } : {}) };
  // Browser performance epochs have sub-millisecond precision; host Date.now
  // dispatch times do not. Compare their shared millisecond, not a false future
  // caused by truncating the host clock (observed in actual CDP traces).
  if (input.postcheckTimeout && before && Number.isFinite(before.documentTimeOrigin) && Number.isFinite(before.epochMs)
    && before.epochMs >= before.documentTimeOrigin! && before.epochMs >= input.captureStartedAt && Math.floor(before.epochMs) <= input.screenshotStartedAt)
    return { status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: before.documentTimeOrigin!, beforeTimestampMs: Math.round(before.epochMs - input.captureStartedAt) };
  return { status: "unavailable", reason: "observer-missing" };
}
