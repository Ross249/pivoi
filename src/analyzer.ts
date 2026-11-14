import { join } from "node:path";
import { TemporalAttention } from "./attention";
import { scoreWithJev, type JevOptions } from "./jev";
import { assessFrameWithJev } from "./frame-assessment";
import { aggregateReport } from "./metrics";
import { domSourceMatch, resolveDomSource } from "./dom-source";
import { colorBoundaryPatches, detectChanges, detailPatches, intersectionOverUnion, readRaster, type ColorBoundaryPatch, type Raster } from "./visual-diff";
import { trackLabels, trackedSourceId } from "./label-tracking";
import type { AttentionLabel, AuditConfig, Box, CaptureResult, CaptureEvent, ProgressCallback, Region, SampleFrame } from "./types";

const MAX_FRAMES = 8;

export function pixelDifference(previous: Uint8Array, current: Uint8Array): number {
  if (previous.length !== current.length || current.length % 3) throw new Error("RGB pixel buffers must have equal lengths.");
  if (!current.length) return 0;
  let changed = 0;
  for (let i = 0; i < current.length; i += 3) {
    if (Math.max(Math.abs(previous[i] - current[i]), Math.abs(previous[i + 1] - current[i + 1]), Math.abs(previous[i + 2] - current[i + 2])) > 25) changed++;
  }
  return changed / (current.length / 3);
}


export function selectFrames(frames: SampleFrame[], limit = MAX_FRAMES): SampleFrame[] {
  if (limit < 2) throw new Error("Frame budget must include the first and last frames.");
  if (frames.length <= limit) return [...frames];
  const selected = new Set([0, frames.length - 1]);
  const strongest = [...frames.keys()].slice(1).sort((a, b) => (frames[b].visualChange ?? 0) - (frames[a].visualChange ?? 0))[0];
  if (selected.size < limit) selected.add(strongest);
  // Reserve a sample for a small, high-contrast event too. Large image loads
  // should not monopolize both change-triggered samples.
  const smallChange = (frame: SampleFrame) => Math.max(0, ...(frame.changes ?? []).filter(change => change.bbox.width * change.bbox.height <= 4096).map(change => change.meanDelta / Math.sqrt(Math.max(1, change.changedPixels))));
  const local = [...frames.keys()].filter(index => !selected.has(index)).sort((a, b) => smallChange(frames[b]) - smallChange(frames[a]))[0];
  if (selected.size < limit && local !== undefined && smallChange(frames[local]) > 0) selected.add(local);
  while (selected.size < limit) {
    let bestIndex = -1, largestGap = -1;
    for (let i = 0; i < frames.length; i++) {
      if (selected.has(i)) continue;
      const gap = Math.min(...[...selected].map(index => Math.abs(frames[index].timestampMs - frames[i].timestampMs)));
      if (gap > largestGap) { largestGap = gap; bestIndex = i; }
    }
    selected.add(bestIndex);
  }
  return [...selected].sort((a, b) => a - b).map(index => frames[index]);
}

function clip(box: Box, frame: SampleFrame): Box | undefined {
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return;
  const x = Math.max(0, box.x), y = Math.max(0, box.y);
  const width = Math.min(frame.width, box.x + box.width) - x;
  const height = Math.min(frame.height, box.y + box.height) - y;
  if (width < 1 || height < 1) return;
  return { x, y, width, height };
}

function contrast(box: Box, raster: Raster): number {
  const left = Math.max(0, Math.floor(box.x / raster.viewportWidth * raster.width));
  const top = Math.max(0, Math.floor(box.y / raster.viewportHeight * raster.height));
  const right = Math.min(raster.width, Math.ceil((box.x + box.width) / raster.viewportWidth * raster.width));
  const bottom = Math.min(raster.height, Math.ceil((box.y + box.height) / raster.viewportHeight * raster.height));
  const low = [255, 255, 255], high = [0, 0, 0];
  for (let y = top; y < bottom; y += Math.max(1, Math.floor((bottom - top) / 12))) for (let x = left; x < right; x += Math.max(1, Math.floor((right - left) / 12))) {
    const i = (y * raster.width + x) * 3;
    for (let c = 0; c < 3; c++) { low[c] = Math.min(low[c], raster.data[i + c]); high[c] = Math.max(high[c], raster.data[i + c]); }
  }
  return Math.max(0, ...high.map((value, channel) => value - low[channel]));
}

export function selectRegions(frame: SampleFrame, raster: Raster, tracker?: TemporalAttention, events: CaptureEvent[] = []): Region[] {
  const dom: Region[] = [], patches: Region[] = [];
  // Media can share the viewport or another parent's pixel bounds. Scan that
  // raster area once per selection; identities and parent-relative IDs remain
  // separate, and no evidence is reused across frames.
  const detailScans = new Map<string, Box[]>();
  const details = (bounds = { x: 0, y: 0, width: raster.viewportWidth, height: raster.viewportHeight }) => {
    const sx = raster.viewportWidth / raster.width, sy = raster.viewportHeight / raster.height;
    const key = [Math.max(0, Math.ceil(bounds.x / sx)), Math.max(0, Math.ceil(bounds.y / sy)),
      Math.min(raster.width, Math.floor((bounds.x + bounds.width) / sx)), Math.min(raster.height, Math.floor((bounds.y + bounds.height) / sy))].join(",");
    let boxes = detailScans.get(key);
    if (!boxes) { boxes = detailPatches(raster, bounds); detailScans.set(key, boxes); }
    return boxes.map(box => ({ ...box }));
  };
  const patch = (box: Box, parent?: Region): Region => ({ id: `patch-${parent?.id ?? "viewport"}-${Math.round((box.x - (parent?.bbox.x ?? 0)) / 16)}-${Math.round((box.y - (parent?.bbox.y ?? 0)) / 16)}`, type: "visual-region", kind: "image-patch", name: parent ? `${parent.name.slice(0, 48)} detail` : "Image detail", parentId: parent?.id, bbox: box });
  for (const region of frame.regions.filter(item => item.type === "dom")) {
    const bbox = clip(region.bbox, frame); if (!bbox) continue;
    const kind = region.kind ?? (/^(h[1-6]|p|span|a)$/i.test(region.tag ?? "") ? "text" : /^(button|input|select)$/i.test(region.tag ?? "") ? "control" : /^(img|svg|canvas|video)$/i.test(region.tag ?? "") ? "media" : "surface");
    // A genuinely measured word/glyph run can be taller than 160px in display
    // typography. Preserve its Range bounds; whole text/hero wrappers still
    // exceed the width, height, or viewport-relative area budget.
    const textRun = region.kind === "text";
    const maxArea = textRun ? Math.min(80_000, frame.width * frame.height * 0.1) : 40_000;
    const localized = bbox.width <= 360 && bbox.height <= (textRun ? 224 : 160) && bbox.width * bbox.height <= maxArea;
    if ((kind === "text" || kind === "control" || (kind === "media" && bbox.width <= 128 && bbox.height <= 128)) && localized) dom.push({ ...region, bbox, kind });
    else if (kind === "media" || kind === "surface") patches.push(...details(bbox).slice(0, 2).map(box => patch(box, region)));
  }
  patches.push(...details().map(box => patch(box)));
  // A viewport edge proposal on a glyph is still text, not a second media
  // feature. Keep those pixels represented by their measured DOM text/control.
  const semantic = frame.regions.filter(region => region.type === "dom"
    && (region.kind === "text" || region.kind === "control" || (!region.kind && /^(h[1-6]|p|span|a|button|input|select)$/i.test(region.tag ?? ""))));
  for (let index = patches.length - 1; index >= 0; index--) {
    const box = patches[index].bbox;
    if (semantic.some(region => {
      const overlap = Math.max(0, Math.min(region.bbox.x + region.bbox.width, box.x + box.width) - Math.max(region.bbox.x, box.x))
        * Math.max(0, Math.min(region.bbox.y + region.bbox.height, box.y + box.height) - Math.max(region.bbox.y, box.y));
      return overlap / (box.width * box.height) >= 0.5;
    })) patches.splice(index, 1);
  }
  // Chroma is measured separately from edge energy: large black lettering and
  // grain must not consume every candidate slot before a soft color transition.
  const colorPatches = colorBoundaryPatches(raster).filter(patch => patch.strength >= 0.08);
  const smoothBoundary = colorPatches.slice(1).find(patch => patch.smoothness >= 0.3);
  const orderedColors = [colorPatches[0], smoothBoundary, ...colorPatches].filter((patch): patch is ColorBoundaryPatch => !!patch)
    .filter((patch, index, all) => all.indexOf(patch) === index);
  const boundaries: Region[] = orderedColors.map(({ bbox }) => {
    const parent = frame.regions.filter(region => region.type === "dom" && region.kind === "media"
      && region.bbox.x <= bbox.x && region.bbox.y <= bbox.y
      && region.bbox.x + region.bbox.width >= bbox.x + bbox.width
      && region.bbox.y + region.bbox.height >= bbox.y + bbox.height)
      .sort((a, b) => a.bbox.width * a.bbox.height - b.bbox.width * b.bbox.height)[0];
    return { id: `color-${parent?.id ?? "viewport"}-${Math.round((bbox.x - (parent?.bbox.x ?? 0)) / 16)}-${Math.round((bbox.y - (parent?.bbox.y ?? 0)) / 16)}`,
      type: "visual-region", kind: "color-boundary", name: "Color transition boundary", parentId: parent?.id, bbox };
  });
  const changes: Region[] = (frame.changes ?? []).filter(change => change.bbox.width * change.bbox.height <= 4096)
    .sort((a, b) => b.meanDelta / Math.sqrt(Math.max(1, b.changedPixels)) - a.meanDelta / Math.sqrt(Math.max(1, a.changedPixels)))
    .slice(0, 24)
    .map(change => {
      const parent = frame.regions.filter(region => region.type === "dom" &&
        Math.max(0, Math.min(region.bbox.x + region.bbox.width, change.bbox.x + change.bbox.width) - Math.max(region.bbox.x, change.bbox.x))
        * Math.max(0, Math.min(region.bbox.y + region.bbox.height, change.bbox.y + change.bbox.height) - Math.max(region.bbox.y, change.bbox.y))
        >= change.bbox.width * change.bbox.height * 0.8)
        .sort((a, b) => a.bbox.width * a.bbox.height - b.bbox.width * b.bbox.height)[0];
      return { id: change.id, type: "visual-region", kind: "pixel-change", name: parent ? `${parent.name.slice(0, 48)} change` : "Local visual change", parentId: parent?.id, bbox: { ...change.bbox } };
    });
  for (const region of tracker?.retainedPixels(frame, raster) ?? []) {
    if (!changes.some(change => change.id === region.id || intersectionOverUnion(change.bbox, region.bbox) > 0.7)) changes.push(region);
  }
  const original = new Map(frame.regions.map(region => [region.id, region]));
  const textHeight = new Map<string, number>();
  for (const region of dom) if (region.kind === "text" && region.parentId) textHeight.set(region.parentId, Math.max(textHeight.get(region.parentId) ?? 0, region.bbox.height));
  const priority = (region: Region) => {
    const area = region.bbox.width * region.bbox.height;
    const raw = original.get(region.id)?.bbox ?? region.bbox;
    let clipped = Math.max(0, 1 - area / Math.max(1, raw.width * raw.height));
    // Captured text bounds may already be clipped. A shorter run touching the
    // top/bottom edge is compared with sibling runs from the same text element.
    if (region.kind === "text" && region.parentId && (region.bbox.y <= 0.5 || region.bbox.y + region.bbox.height >= frame.height - 0.5)) {
      clipped = Math.max(clipped, 1 - region.bbox.height / (textHeight.get(region.parentId) ?? region.bbox.height));
    }
    return (region.kind === "control" ? 3 : region.kind === "text" ? 2.5 : 1)
      + contrast(region.bbox, raster) / 128 + Math.min(1.5, region.bbox.height / 56)
      + (/^h[1-3]$/i.test(region.tag ?? "") ? 1.25 : 0)
      + (region.kind === "text" ? 0.35 * Math.log2(1 + area / 1024) - clipped * 1.5 : 0);
  };
  dom.sort((a, b) => priority(b) - priority(a));
  // Keep a visually prominent text run and an action in the bounded DOM pool.
  // Otherwise a row of high-contrast nav controls can displace every heading.
  const preferred = [dom.find(region => region.kind === "text"), dom.find(region => region.kind === "control"), ...dom]
    .filter((region): region is Region => !!region)
    .filter((region, index, all) => all.findIndex(item => item.id === region.id) === index);
  const pool = [...dom, ...boundaries, ...patches, ...changes];
  const hadPrevious = tracker?.hasPrevious;
  tracker?.observe(frame, pool, raster, events);
  const selected: Region[] = [];
  const duplicate = (a: Region, b: Region) => {
    if (a.id === b.id || intersectionOverUnion(a.bbox, b.bbox) > 0.7) return true;
    if (a.type !== "visual-region" || b.type !== "visual-region" || (a.parentId && b.parentId && a.parentId !== b.parentId)) return false;
    const area = Math.max(0, Math.min(a.bbox.x + a.bbox.width, b.bbox.x + b.bbox.width) - Math.max(a.bbox.x, b.bbox.x))
      * Math.max(0, Math.min(a.bbox.y + a.bbox.height, b.bbox.y + b.bbox.height) - Math.max(a.bbox.y, b.bbox.y));
    return area / Math.min(a.bbox.width * a.bbox.height, b.bbox.width * b.bbox.height) > 0.85;
  };
  const add = (region: Region, allowRepeatedText = false) => {
    const repeatedText = !allowRepeatedText && region.kind === "text" && region.parentId
      && selected.some(item => item.kind === "text" && item.parentId === region.parentId);
    if (selected.length < 8 && !repeatedText && !selected.some(item => duplicate(item, region))) selected.push(region);
  };
  boundaries.slice(0, 2).forEach(region => add(region));
  changes.slice(0, 2).forEach(region => add(region));
  preferred.slice(0, 2).forEach(region => add(region));
  const renewed = hadPrevious ? pool.filter(region => tracker!.evidence(region.id).length > 0)
    .sort((a, b) => tracker!.evidence(b.id).length - tracker!.evidence(a.id).length) : [];
  renewed.filter(region => !selected.some(item => duplicate(item, region))).slice(0, 1).forEach(region => add(region));
  const retained = tracker ? pool.filter(region => Number.isFinite(tracker.activeRank(region.id)))
    .sort((a, b) => tracker.activeRank(a.id) - tracker.activeRank(b.id)) : [];
  retained.filter(region => !selected.some(item => duplicate(item, region))).slice(0, 2).forEach(region => add(region));
  patches.slice(0, 2).forEach(region => add(region));
  [...renewed, ...preferred.slice(2), ...boundaries.slice(2), ...changes.slice(2), ...patches.slice(2)].forEach(region => add(region));
  preferred.forEach(region => add(region, true));
  return selected.map(region => ({ ...region, domSource: domSourceMatch(resolveDomSource(frame, region)) }));
}

export function heuristicLabels(frame: SampleFrame, candidates: Region[], raster: Raster): AttentionLabel[] {
  return candidates.map(region => {
    const detail = contrast(region.bbox, raster) / 255;
    const change = region.kind === "pixel-change" ? frame.changes?.find(item => intersectionOverUnion(item.bbox, region.bbox) > 0.7) : undefined;
    const score = Math.min(4, 1 + detail * 2 + (change ? change.meanDelta / 255 : region.kind === "control" ? 0.5 : 0));
    return { frameId: frame.id, regionId: region.id, name: region.name, type: region.type, bbox: { ...region.bbox }, candidateBbox: { ...region.bbox }, localization: "candidate", score, reason: change ? "motion" : "contrast", source: "heuristic" };
  });
}

export async function analyzeCapture(capture: CaptureResult, config: AuditConfig, outputDir: string, onProgress: ProgressCallback = () => {}, options: JevOptions = {}) {
  if (config.analyzer === "jev" && !(options.apiKey ?? process.env.JEV_API_KEY)) throw new Error("JEV_API_KEY is required for Jev analysis.");
  let previousRaster: Raster | undefined, previousFrame: SampleFrame | undefined;
  capture.events = capture.events.filter(event => event.type !== "visual-change");
  for (const frame of capture.frames) {
    frame.labels = []; frame.analysis = "skipped";
    delete frame.assessment;
    frame.regions = frame.regions.filter(region => region.type === "dom");
    frame.eventIds = frame.eventIds.filter(id => !id.startsWith("visual-change-"));
    const raster = await readRaster(join(outputDir, frame.screenshot), frame);
    const changes = previousRaster ? detectChanges(previousRaster, raster, previousFrame?.changes) : { fraction: 0, regions: [] };
    frame.visualChange = changes.fraction;
    frame.changes = changes.regions.map(change => ({ ...change, domSource: domSourceMatch(resolveDomSource(frame, change)) }));
    frame.diffResolution = { width: raster.width, height: raster.height };
    if (changes.regions.length) {
      const id = `visual-change-${frame.id}`;
      capture.events.push({ id, type: "visual-change", timestampMs: frame.timestampMs, value: frame.visualChange, regionIds: changes.regions.map(region => region.id), detail: `${changes.regions.length} local visual changes` });
      frame.eventIds.push(id);
    }
    previousRaster = raster; previousFrame = frame;
  }
  const selected = selectFrames(capture.frames);
  const models = new Set<string>(), warnings = new Set<string>();
  const tracker = new TemporalAttention();
  let sampledRaster: Raster | undefined;
  for (let i = 0; i < selected.length; i++) {
    const frame = selected[i];
    onProgress(`Analyzing sample ${i + 1}/${selected.length} at ${Math.round(frame.timestampMs)} ms`);
    // Read only selected frames again; retaining full-resolution rasters for
    // every recorded frame would make long mobile/desktop audits memory-heavy.
    const raster = await readRaster(join(outputDir, frame.screenshot), frame);
    const previous = selected[i - 1];
    const sampleChanges = sampledRaster ? detectChanges(sampledRaster, raster).regions : [];
    const sampledFrame = { ...frame, changes: sampleChanges };
    const candidates = selectRegions(sampledFrame, raster, tracker, capture.events);
    frame.regions = [...frame.regions.filter(region => region.type === "dom"), ...candidates.filter(region => region.type === "visual-region")];
    let labels: AttentionLabel[];
    if (config.analyzer === "jev" && candidates.length) {
      const result = await scoreWithJev(frame, candidates, previous, outputDir, { ...options, refineLimit: options.refineLimit ?? config.topN });
      labels = result.labels; models.add(result.model); result.warnings.forEach(warning => warnings.add(warning));
    } else if (config.analyzer === "jev") {
      frame.assessment = await assessFrameWithJev(frame, outputDir, options);
      models.add(frame.assessment.model);
      labels = [];
    } else labels = config.analyzer === "heuristic" ? heuristicLabels(sampledFrame, candidates, raster) : [];
    frame.labels = tracker.rank(labels, config.topN);
    for (const region of tracker.activeRegions()) if (!frame.regions.some(item => item.id === region.id)) frame.regions.push(region);
    frame.analysis = "analyzed";
    sampledRaster = raster;
  }
  // Fill only forward from an already measured attention window. A skipped
  // screenshot can track a visible target, but cannot invent its Jev score.
  let measured: SampleFrame | undefined, measuredRaster: Raster | undefined;
  let visibleIds = new Set<string>();
  for (const frame of capture.frames) {
    if (frame.analysis === "analyzed") {
      measured = frame;
      measuredRaster = await readRaster(join(outputDir, frame.screenshot), frame);
      visibleIds = new Set(frame.labels.map(trackedSourceId));
    } else if (measured && measuredRaster && visibleIds.size) {
      const raster = await readRaster(join(outputDir, frame.screenshot), frame);
      frame.labels = trackLabels({ ...measured, labels: measured.labels.filter(label => visibleIds.has(trackedSourceId(label))) }, frame, measuredRaster, raster);
      // Once a target disappears, don't resurrect its stale score on a later
      // unmeasured frame just because similar pixels return at that location.
      visibleIds = new Set(frame.labels.map(trackedSourceId));
      frame.analysis = frame.labels.length ? "tracked" : "skipped";
    }
  }
  capture.events.sort((a, b) => a.timestampMs - b.timestampMs);
  const model = config.analyzer === "heuristic" ? "Local visual heuristic (not Jev)" : [...models].join(", ") || "Jev not called: no sampled frames";
  const report = aggregateReport(capture, selected, model);
  report.notes.push("Every recorded frame retains local RGB changes measured at up to 1024 pixels per side (12/255 channel threshold), even when not selected for Jev. Dense changes are grouped into bounded local regions.");
  if (config.analyzer === "jev") report.notes.push(`${selected.filter(frame => frame.assessment).length} selected frames without localized candidates received an explicit full-screenshot Jev assessment. Blank/content judgments preserve the model's blank confidence; uncertain or contradictory answers stay uncertain. These assessments do not create focus boxes.`);
  report.notes.push("Prominence scores describe candidateBbox in the original viewport. Jev Box localizes a feature within it; that feature is not independently rescored. Jev Box uses zoomed crops and a presence/confidence gate of 0.5; this application threshold is experimental. Candidate bounds are retained when refinement is unavailable or unsupported.");
  report.notes.push("Color boundaries can fall back to Jev ranking nine smaller overlapping tiles. At most three plausible options per boundary enter one independent verification batch; the original choice is preferred and an explicit none is respected. Acceptance requires model presence >=0.8 and coherent chromatic differences. Alternatives retain their rank and probability, not the original winner's confidence. Jev-tile identifies a transition area, not a Box contour. Localization metadata is preserved only while the feature remains visible.");
  report.notes.push("Top N is a sliding attention window: visible incumbents stay at full visibility until a measured challenger replaces them or their target disappears. Age affects replacement priority, not display opacity. Tracked labels retain their original score source and do not constitute new Jev measurements. Pixel and geometry evidence compares consecutive analyzed samples; running animation alone does not imply visible motion. Candidate history is bounded to 256 regions.");
  report.notes.push("Top N of at least three can reserve one verified color boundary with positive Jev prominence; unverified candidates still require >=0.5. This explicit local-feature coverage is separate from global prominence: raw scores stay unchanged and selection is marked feature-coverage. Reused boundary geometry retains its original verification frame separately from fresh prominence. Text fragments from the same DOM element share coverage.");
  report.notes.push(...warnings);
  if (config.analyzer === "heuristic") report.notes.unshift("Heuristic mode ranks local pixel contrast and changes without interpreting content or calling Jev.");
  return report;
}
