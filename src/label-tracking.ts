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

/** Carry a measured label only onto a currently visible, geometrically located
 * target. This function does not score candidates or infer change evidence. */
export function trackLabels(measured: SampleFrame, frame: SampleFrame, before: Raster, after: Raster): AttentionLabel[] {
  if (frame.timestampMs <= measured.timestampMs || before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight) return [];
  const labels: AttentionLabel[] = [];
  for (const label of measured.labels) {
    const old = measured.regions.find(region => region.id === label.regionId);
    if (!old || !inside(old.bbox, measured)) continue;
    let current: Region | undefined;
    if (old.type === "dom") {
      current = frame.regions.find(region => region.type === "dom" && region.id === old.id);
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
    const tracking = label.tracking ?? { mode: "held" as const, sourceFrameId: measured.id, sourceTimestampMs: measured.timestampMs };
    const next: AttentionLabel = { ...label, frameId: frame.id, bbox, candidateBbox, tracking,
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
