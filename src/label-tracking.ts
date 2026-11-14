import { domSourceMatch, resolveDomSource } from "./dom-source";
import type { AttentionLabel, Box, Region, SampleFrame } from "./types";
import type { Raster } from "./visual-diff";

function rebase(box: Box, before: Box, after: Box): Box {
  return { x: after.x + (box.x - before.x) / before.width * after.width,
    y: after.y + (box.y - before.y) / before.height * after.height,
    width: box.width / before.width * after.width, height: box.height / before.height * after.height };
}

function inside(box: Box, frame: SampleFrame): boolean {
  return [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0
    && box.x >= 0 && box.y >= 0 && box.x + box.width <= frame.width + 0.1 && box.y + box.height <= frame.height + 0.1;
}

function rgb(raster: Raster, x: number, y: number): number[] {
  const col = Math.max(0, Math.min(raster.width - 1, Math.floor(x / raster.viewportWidth * raster.width)));
  const row = Math.max(0, Math.min(raster.height - 1, Math.floor(y / raster.viewportHeight * raster.height)));
  const offset = (row * raster.width + col) * 3;
  return [raster.data[offset], raster.data[offset + 1], raster.data[offset + 2]];
}

function pixelContext(box: Box, frame: SampleFrame): Box {
  const x = Math.max(0, box.x - 2), y = Math.max(0, box.y - 2);
  return { x, y, width: Math.min(frame.width, box.x + box.width + 2) - x, height: Math.min(frame.height, box.y + box.height + 2) - y };
}

function hasFeature(raster: Raster, box: Box): boolean {
  const low = [255, 255, 255], high = [0, 0, 0];
  const columns = Math.max(1, Math.ceil(box.width * raster.width / raster.viewportWidth));
  const rows = Math.max(1, Math.ceil(box.height * raster.height / raster.viewportHeight));
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) rgb(raster, box.x + (x + 0.5) / columns * box.width, box.y + (y + 0.5) / rows * box.height)
    .forEach((value, channel) => { low[channel] = Math.min(low[channel], value); high[channel] = Math.max(high[channel], value); });
  return high.some((value, channel) => value - low[channel] >= 16);
}

/** Appearance is checked against the last measured crop, never an accumulating
 * chain of guesses. Foreground loss is measured separately from background so
 * a removed tiny mark cannot pass merely because its surrounding white stayed. */
function sameFeature(before: Raster, after: Raster, oldBox: Box, newBox: Box, exact: boolean): boolean {
  const columns = Math.max(1, Math.min(128, Math.ceil(oldBox.width * before.width / before.viewportWidth)));
  const rows = Math.max(1, Math.min(128, Math.ceil(oldBox.height * before.height / before.viewportHeight)));
  const samples: { old: number[]; current: number[]; error: number }[] = [];
  const mean = [0, 0, 0];
  let totalError = 0, changed = 0;
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const u = (x + 0.5) / columns, v = (y + 0.5) / rows;
    const old = rgb(before, oldBox.x + u * oldBox.width, oldBox.y + v * oldBox.height);
    const current = rgb(after, newBox.x + u * newBox.width, newBox.y + v * newBox.height);
    const error = Math.max(...old.map((value, channel) => Math.abs(value - current[channel])));
    if (exact && error >= 12) return false;
    if (error >= 24) changed++;
    totalError += error;
    old.forEach((value, channel) => { mean[channel] += value; });
    samples.push({ old, current, error });
  }
  mean.forEach((value, channel) => { mean[channel] = value / samples.length; });
  const foreground = samples.filter(sample => Math.max(...sample.old.map((value, channel) => Math.abs(value - mean[channel]))) >= 24);
  const lostForeground = foreground.filter(sample => sample.error >= 32).length;
  return totalError / samples.length <= 12 && changed / samples.length <= 0.15
    && (!foreground.length || lostForeground / foreground.length <= 0.25);
}

/** A fixed two-raster-pixel shell accommodates border rasterization and its
 * resize-kernel spill. Only text controls qualify; the entire retained interior
 * must still match strictly. Never search for whichever subcrop happens to fit. */
function sameControlInterior(source: Region, target: Region, before: Raster, after: Raster): boolean {
  if (source.kind !== "control" || !source.name.trim() || !source.text?.trim() || !source.capture?.visualSignature
    || source.capture.visualSignature !== target.capture?.visualSignature || before.width !== after.width || before.height !== after.height) return false;
  const a = source.bbox, b = target.bbox;
  if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) > .25) return false;
  const dx = 2 * before.viewportWidth / before.width, dy = 2 * before.viewportHeight / before.height;
  if (dx > 3 || dy > 3) return false;
  const inset = (box: Box): Box => ({ x: box.x + dx, y: box.y + dy, width: box.width - 2 * dx, height: box.height - 2 * dy });
  const oldInterior = inset(a), currentInterior = inset(b);
  if (oldInterior.width <= 0 || oldInterior.height <= 0 || currentInterior.width <= 0 || currentInterior.height <= 0
    || oldInterior.width * oldInterior.height < a.width * a.height * .75 || currentInterior.width * currentInterior.height < b.width * b.height * .75) return false;
  // sameFeature caps its grid at 128: do not use this exception for a crop
  // large enough to skip interior pixels under that sampling budget.
  if (Math.ceil(oldInterior.width * before.width / before.viewportWidth) > 128 || Math.ceil(oldInterior.height * before.height / before.viewportHeight) > 128
    || Math.ceil(currentInterior.width * after.width / after.viewportWidth) > 128 || Math.ceil(currentInterior.height * after.height / after.viewportHeight) > 128) return false;
  return hasFeature(before, oldInterior) && sameFeature(before, after, oldInterior, currentInterior, true);
}

/** A remount can change a captured node ID without changing the visible target.
 * Require one-to-one semantic, geometric and pixel agreement; a blank matching
 * background or a second plausible node is not identity evidence. */
export function remountedDom(old: Region, measured: SampleFrame, frame: SampleFrame, before: Raster, after: Raster): Region | undefined {
  if (old.type !== "dom" || frame.regions.some(region => region.id === old.id) || !inside(old.bbox, measured)
    || before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight) return;
  const compatible = (source: Region, target: Region) => {
    if (source.type !== "dom" || target.type !== "dom" || !source.kind || source.kind !== target.kind || !source.tag || source.tag !== target.tag) return false;
    if (source.text !== target.text || source.name !== target.name) return false;
    if (!(source.text?.trim() || source.name.trim()) && (!source.selector || source.selector !== target.selector)) return false;
    const a = source.bbox, b = target.bbox;
    return inside(b, frame) && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) <= 2
      && Math.abs(a.width / b.width - 1) <= .05 && Math.abs(a.height / b.height - 1) <= .05;
  };
  const pixelsMatch = (source: Region, target: Region) => {
    if (hasFeature(before, source.bbox) && sameFeature(before, after, source.bbox, target.bbox, true)) return true;
    if (sameControlInterior(source, target, before, after)) return true;
    // A captured icon can establish an icon-only control's continuity even
    // when transparent padding exposes a newly painted page background. Its
    // selector must prove descent from each control; never invent a crop from
    // whichever subset of pixels happened to stay unchanged.
    if (source.kind !== "control" || source.text?.trim() || !source.name.trim() || !source.selector || !target.selector
      || source.bbox.width > 128 || source.bbox.height > 128) return false;
    const children = measured.regions.filter(child => child.type === "dom" && child.kind === "media"
      && child.selector?.startsWith(`${source.selector} > `) && child.bbox.width >= 8 && child.bbox.height >= 8
      && child.bbox.width * child.bbox.height >= source.bbox.width * source.bbox.height * .1
      && child.bbox.x >= source.bbox.x && child.bbox.y >= source.bbox.y
      && child.bbox.x + child.bbox.width <= source.bbox.x + source.bbox.width && child.bbox.y + child.bbox.height <= source.bbox.y + source.bbox.height);
    if (children.length !== 1) return false;
    const child = children[0], selector = target.selector + child.selector!.slice(source.selector.length);
    const counterparts = frame.regions.filter(region => region.selector === selector && compatible(child, region));
    return counterparts.length === 1 && hasFeature(before, child.bbox)
      && sameFeature(before, after, child.bbox, counterparts[0].bbox, true);
  };
  const matches = frame.regions.filter(region => compatible(old, region) && pixelsMatch(old, region));
  if (matches.length !== 1) return;
  const target = matches[0];
  if (measured.regions.some(source => source.id === target.id)) return;
  const sources = measured.regions.filter(source => compatible(source, target) && pixelsMatch(source, target));
  return sources.length === 1 ? target : undefined;
}

/** Origin of the score, independent of the current DOM node after a remount. */
export const trackedSourceId = (label: AttentionLabel): string => label.tracking?.sourceRegionId ?? label.regionId;

const sameBox = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Check every raster pixel, including a fixed neighboring shell. Large crops
 * are rejected instead of subsampled: a changed glyph must not hide between
 * probes. The feature must belong to the target, not just its surroundings. */
function fixedPixels(before: Raster, after: Raster, box: Box, frame: SampleFrame): boolean {
  const context = pixelContext(box, frame);
  const sx = before.width / before.viewportWidth, sy = before.height / before.viewportHeight;
  const left = Math.max(0, Math.floor(context.x * sx)), top = Math.max(0, Math.floor(context.y * sy));
  const right = Math.min(before.width, Math.ceil((context.x + context.width) * sx));
  const bottom = Math.min(before.height, Math.ceil((context.y + context.height) * sy));
  if (right - left > 128 || bottom - top > 128 || right <= left || bottom <= top) return false;
  const low = [255, 255, 255], high = [0, 0, 0];
  let targetPixels = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const inTarget = (x + .5) / sx >= box.x && (x + .5) / sx < box.x + box.width
      && (y + .5) / sy >= box.y && (y + .5) / sy < box.y + box.height;
    if (inTarget) targetPixels++;
    for (let c = 0; c < 3; c++) {
      const i = (y * before.width + x) * 3 + c, value = before.data[i];
      if (Math.abs(value - after.data[i]) >= 12) return false;
      if (inTarget) { low[c] = Math.min(low[c], value); high[c] = Math.max(high[c], value); }
    }
  }
  return targetPixels >= 4 && high.some((value, channel) => value - low[channel] >= 16);
}

/** A timeout is missing evidence, not evidence of disappearance. Preserve only
 * the previously displayed location proven by a frozen, complete-DOM raster.
 * The synthetic visual region deliberately contains no current DOM claims. */
export function trackImageOnlyLabel(label: AttentionLabel, previous: AttentionLabel, measured: SampleFrame, frame: SampleFrame, before: Raster, after: Raster): AttentionLabel | undefined {
  const observation = frame.domObservation, reference = measured.domObservation;
  if (observation?.status !== "unavailable" || observation.reason !== "postcheck-timeout" || reference?.status !== "complete"
    || !Number.isFinite(reference.documentTimeOrigin) || reference.documentTimeOrigin !== observation.documentTimeOrigin
    || !Number.isFinite(observation.beforeTimestampMs) || frame.timestampMs <= measured.timestampMs
    || !Number.isFinite(label.score) || label.score <= 0 || !Number.isFinite(previous.score) || previous.score <= 0 || label.tracking?.domEvidence
    || trackedSourceId(label) !== trackedSourceId(previous) || !sameBox(label.bbox, previous.bbox)
    || !sameBox(label.candidateBbox ?? label.bbox, previous.candidateBbox ?? previous.bbox)
    || measured.width !== frame.width || measured.height !== frame.height
    || before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight
    || before.width !== after.width || before.height !== after.height || before.data.length !== before.width * before.height * 3
    || after.data.length !== before.data.length) return;
  const old = measured.regions.find(region => region.id === label.regionId);
  if (!old || !(old.type === "dom" || measured.regions.some(region => region.id === old.parentId && region.type === "dom")) || !inside(label.bbox, frame)
    || !inside(label.candidateBbox ?? old.bbox, frame)
    || !fixedPixels(before, after, label.bbox, frame)
    || (!sameBox(label.bbox, label.candidateBbox ?? old.bbox) && !fixedPixels(before, after, label.candidateBbox ?? old.bbox, frame))) return;
  const id = `held-pixels-${label.tracking?.sourceFrameId ?? measured.id}-${trackedSourceId(label)}`;
  const region: Region = { id, type: "visual-region", name: label.name, kind: old.kind, bbox: { ...(label.candidateBbox ?? old.bbox) } };
  const existing = frame.regions.find(item => item.id === id);
  if (existing && (existing.type !== "visual-region" || !sameBox(existing.bbox, region.bbox)
    || existing.name !== region.name || existing.kind !== region.kind || existing.parentId || existing.selector || existing.tag || existing.text
    || existing.snippet || existing.domSource || existing.capture)) return;
  if (!existing) frame.regions.push(region);
  return { ...label, frameId: frame.id, regionId: id, type: "visual-region", bbox: { ...label.bbox },
    candidateBbox: { ...(label.candidateBbox ?? old.bbox) },
    tracking: { ...(label.tracking ?? { mode: "held", sourceFrameId: measured.id, sourceTimestampMs: measured.timestampMs }),
      sourceRegionId: trackedSourceId(label), domEvidence: "unavailable", pixelReferenceFrameId: measured.id },
    attention: { score: label.score, decay: 1, unchangedMs: (label.attention?.unchangedMs ?? 0) + frame.timestampMs - measured.timestampMs,
      evidence: [], ...(label.attention?.selection ? { selection: label.attention.selection } : {}) } };
}

/** Carry a measured label only onto a currently visible, geometrically located
 * target. This function does not score candidates or infer change evidence. */
export function trackLabels(measured: SampleFrame, frame: SampleFrame, before: Raster, after: Raster): AttentionLabel[] {
  if (frame.timestampMs <= measured.timestampMs || before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight) return [];
  const labels: AttentionLabel[] = [];
  for (const label of measured.labels) {
    // Pixel-only outputs cannot become a new tracking anchor. AttentionPool
    // retains their last complete reference separately, avoiding gradual drift.
    if (label.tracking?.domEvidence === "unavailable") continue;
    const old = measured.regions.find(region => region.id === label.regionId);
    if (!old || !inside(old.bbox, measured)) continue;
    if (frame.domObservation?.status === "unavailable" && (old.type === "dom" || old.parentId)) continue;
    let current: Region | undefined;
    if (old.type === "dom") {
      current = frame.regions.find(region => region.type === "dom" && region.id === old.id) ?? remountedDom(old, measured, frame, before, after);
      if (!current || (old.text !== undefined && old.text !== current.text)) continue;
    } else if (old.parentId) {
      const oldParent = measured.regions.find(region => region.type === "dom" && region.id === old.parentId);
      const parent = frame.regions.find(region => region.type === "dom" && region.id === old.parentId);
      if (!oldParent || !parent || oldParent.bbox.width <= 0 || oldParent.bbox.height <= 0) continue;
      current = { ...old, bbox: rebase(old.bbox, oldParent.bbox, parent.bbox), capture: parent.capture };
    } else current = { ...old, bbox: { ...old.bbox } };
    if (!inside(current.bbox, frame)) continue;
    const candidateBbox = rebase(label.candidateBbox ?? old.bbox, old.bbox, current.bbox);
    let bbox = rebase(label.bbox, old.bbox, current.bbox);
    if (!inside(bbox, frame) || !inside(candidateBbox, frame)) continue;
    if (old.kind === "pixel-change") {
      const oldContext = pixelContext(label.bbox, measured), context = pixelContext(bbox, frame);
      // A removal is a real pixel-change event, but its now-empty location is
      // not a visual target that should persist into later screenshots.
      if (!hasFeature(before, oldContext) || !sameFeature(before, after, oldContext, context, true)) continue;
    }
    if (old.type === "visual-region" && !sameFeature(before, after, label.bbox, bbox, old.kind === "pixel-change")) continue;
    const staleRefinement = old.type === "dom" && (label.localization === "jev-box" || label.localization === "jev-tile")
      && ((old.capture && current.capture && old.capture.visualSignature !== current.capture.visualSignature)
        || !sameFeature(before, after, label.bbox, bbox, false));
    if (staleRefinement) bbox = { ...candidateBbox };
    const tracking = { ...(label.tracking ?? { mode: "held" as const, sourceFrameId: measured.id, sourceTimestampMs: measured.timestampMs }),
      ...(current.id !== label.regionId ? { sourceRegionId: trackedSourceId(label) } : {}) };
    const next: AttentionLabel = { ...label, frameId: frame.id, regionId: current.id, bbox, candidateBbox, tracking,
      attention: { score: label.score, decay: 1, unchangedMs: (label.attention?.unchangedMs ?? 0) + frame.timestampMs - measured.timestampMs, evidence: [],
        ...(label.attention?.selection ? { selection: label.attention.selection } : {}) } };
    if (staleRefinement) { next.localization = "candidate"; delete next.localizationConfidence; delete next.boundaryVerification; }
    if (current.type === "visual-region" && !frame.regions.some(region => region.id === current!.id)) {
      frame.regions.push({ ...current, domSource: domSourceMatch(resolveDomSource(frame, current)) });
    }
    labels.push(next);
  }
  return labels;
}
