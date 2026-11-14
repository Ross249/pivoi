import { validateBoundaryPixels } from "./boundary-validation";
import { remountedDom, trackedSourceId } from "./label-tracking";
import { intersectionOverUnion, type Raster } from "./visual-diff";
import type { AttentionEvidence, AttentionLabel, Box, CaptureEvent, Region, SampleFrame } from "./types";

export const ATTENTION_HALF_LIFE_MS = 2000;
const MAX_HISTORY = 256;
type Attention = NonNullable<AttentionLabel["attention"]>;
interface Memory { region: Region; localBox: Box; lastChangedMs: number; lastSeenMs: number }
interface ActiveLabel { label: AttentionLabel; sourceFrameId: string; sourceTimestampMs: number; sourceRegionId: string }

function localBox(region: Region, frame: SampleFrame): Box {
  const parent = region.parentId && frame.regions.find(item => item.id === region.parentId);
  if (!parent || parent.bbox.width <= 0 || parent.bbox.height <= 0) return { ...region.bbox };
  return { x: (region.bbox.x - parent.bbox.x) / parent.bbox.width, y: (region.bbox.y - parent.bbox.y) / parent.bbox.height,
    width: region.bbox.width / parent.bbox.width, height: region.bbox.height / parent.bbox.height };
}

function moved(a: Box, b: Box): boolean {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) >= 2;
}

/** Compare actual changed pixels inside a candidate, not a coarse enclosing
 * change-component rectangle. This retains even a one-pixel color change. */
export function pixelsChanged(box: Box, previous: Raster, current: Raster): boolean {
  if (previous.width !== current.width || previous.height !== current.height || previous.viewportWidth !== current.viewportWidth || previous.viewportHeight !== current.viewportHeight) return true;
  const left = Math.max(0, Math.floor(box.x / current.viewportWidth * current.width));
  const top = Math.max(0, Math.floor(box.y / current.viewportHeight * current.height));
  const right = Math.min(current.width, Math.ceil((box.x + box.width) / current.viewportWidth * current.width));
  const bottom = Math.min(current.height, Math.ceil((box.y + box.height) / current.viewportHeight * current.height));
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const i = (y * current.width + x) * 3;
    for (let channel = 0; channel < 3; channel++) if (Math.abs(previous.data[i + channel] - current.data[i + channel]) >= 12) return true;
  }
  return false;
}

/** Fraction of feature pixels that still match after translating/scaling the
 * candidate. Sampling is bounded and only validates an already active target. */
function appearanceSimilarity(before: Box, after: Box, previous: Raster, current: Raster): number {
  const sx = current.width / current.viewportWidth, sy = current.height / current.viewportHeight;
  const left = Math.floor(after.x * sx), top = Math.floor(after.y * sy);
  const right = Math.ceil((after.x + after.width) * sx), bottom = Math.ceil((after.y + after.height) * sy);
  if (before.width <= 0 || before.height <= 0 || after.width <= 0 || after.height <= 0 || left < 0 || top < 0 || right > current.width || bottom > current.height) return 0;
  const pairs: { before: number; after: number }[] = [];
  const mean = [0, 0, 0];
  const step = Math.max(1, Math.ceil(Math.sqrt((right - left) * (bottom - top) / 65536)));
  for (let y = top; y < bottom; y += step) for (let x = left; x < right; x += step) {
    const oldX = Math.floor((before.x + ((x + 0.5) / sx - after.x) / after.width * before.width) / previous.viewportWidth * previous.width);
    const oldY = Math.floor((before.y + ((y + 0.5) / sy - after.y) / after.height * before.height) / previous.viewportHeight * previous.height);
    if (oldX < 0 || oldY < 0 || oldX >= previous.width || oldY >= previous.height) return 0;
    const a = (oldY * previous.width + oldX) * 3, b = (y * current.width + x) * 3;
    pairs.push({ before: a, after: b });
    for (let c = 0; c < 3; c++) mean[c] += previous.data[a + c];
  }
  if (!pairs.length) return 0;
  for (let c = 0; c < 3; c++) mean[c] /= pairs.length;
  let same = 0, matchedFeatureWeight = 0, featureWeight = 0;
  for (const { before: a, after: b } of pairs) {
    const weight = Math.max(...mean.map((value, c) => Math.abs(previous.data[a + c] - value)));
    featureWeight += weight;
    if ([0, 1, 2].every(c => Math.abs(previous.data[a + c] - current.data[b + c]) < 12)) {
      same++; matchedFeatureWeight += weight;
    }
  }
  // Background agreement cannot hide the loss of a small contrasting mark.
  return Math.min(same / pairs.length, featureWeight > 0.000001 ? matchedFeatureWeight / featureWeight : 1);
}

/** One tracker per analysis run. It observes the bounded candidate pool before
 * model selection, so a static candidate cannot regain novelty by losing rank. */
export class TemporalAttention {
  private history = new Map<string, Memory>();
  private previous?: { frame: SampleFrame; raster: Raster };
  private beforeCurrent?: Raster;
  private serial = 0;
  private observed = new Map<string, Attention>();
  private observedRegions = new Map<string, Region>();
  private activeIds: string[] = [];
  private activeLabels = new Map<string, ActiveLabel>();

  get hasPrevious(): boolean { return !!this.previous; }
  evidence(id: string): AttentionEvidence[] { return this.observed.get(id)?.evidence ?? []; }
  /** Retain a tiny active pixel target only while its current pixels and
   * surrounding context still exist within the pixel-change tolerance. */
  retainedPixels(frame: SampleFrame, raster: Raster): Region[] {
    if (!this.previous) return [];
    const before = this.previous.raster;
    if (before.width !== raster.width || before.height !== raster.height || before.viewportWidth !== raster.viewportWidth || before.viewportHeight !== raster.viewportHeight) return [];
    return this.activeIds.flatMap(id => {
      const memory = this.history.get(id);
      if (!memory || memory.region.kind !== "pixel-change") return [];
      const old = memory.region.bbox;
      const parent = memory.region.parentId && frame.regions.find(region => region.id === memory.region.parentId);
      if (memory.region.parentId && !parent) return [];
      const bbox = parent ? { x: parent.bbox.x + memory.localBox.x * parent.bbox.width, y: parent.bbox.y + memory.localBox.y * parent.bbox.height,
        width: memory.localBox.width * parent.bbox.width, height: memory.localBox.height * parent.bbox.height } : { ...old };
      if (Math.abs(bbox.width - old.width) > 0.1 || Math.abs(bbox.height - old.height) > 0.1 || bbox.x < 0 || bbox.y < 0 || bbox.x + bbox.width > frame.width || bbox.y + bbox.height > frame.height) return [];
      const sx = raster.width / raster.viewportWidth, sy = raster.height / raster.viewportHeight;
      const offsetX = Math.round((old.x - bbox.x) * sx), offsetY = Math.round((old.y - bbox.y) * sy);
      const left = Math.max(0, Math.floor((bbox.x - 2) * sx)), right = Math.min(raster.width, Math.ceil((bbox.x + bbox.width + 2) * sx));
      const top = Math.max(0, Math.floor((bbox.y - 2) * sy)), bottom = Math.min(raster.height, Math.ceil((bbox.y + bbox.height + 2) * sy));
      const low = [255, 255, 255], high = [0, 0, 0];
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        if (x + offsetX < 0 || x + offsetX >= before.width || y + offsetY < 0 || y + offsetY >= before.height) return [];
        const currentIndex = (y * raster.width + x) * 3, oldIndex = ((y + offsetY) * before.width + x + offsetX) * 3;
        for (let c = 0; c < 3; c++) {
          if (Math.abs(raster.data[currentIndex + c] - before.data[oldIndex + c]) >= 12) return [];
          low[c] = Math.min(low[c], raster.data[currentIndex + c]); high[c] = Math.max(high[c], raster.data[currentIndex + c]);
        }
      }
      if (Math.max(...high.map((value, c) => value - low[c])) < 16) return [];
      return [{ ...memory.region, bbox, ...(parent ? { capture: parent.capture } : {}) }];
    });
  }

  /** Current observed source candidates for the selected window, including
   * incumbents omitted from the model's bounded scoring batch. */
  activeRegions(): Region[] {
    return this.activeIds.flatMap(id => {
      const region = this.observedRegions.get(id);
      return region ? [structuredClone(region)] : [];
    });
  }

  /** Losing a visible target invalidates its carried score, not its identity. */
  invalidateActive(ids: Iterable<string>): void {
    const lost = new Set(ids);
    for (const [id, active] of this.activeLabels) if (lost.has(active.sourceRegionId)) lost.add(id);
    for (const id of lost) this.activeLabels.delete(id);
    this.activeIds = this.activeIds.filter(id => !lost.has(id));
  }

  activeRank(id: string): number { const rank = this.activeIds.indexOf(id); return rank < 0 ? Infinity : rank; }

  /** The live lane has already validated these held incumbents on this exact
   * screenshot. Preserve a promoted reserve if this model batch omits it. */
  retainValidatedHeld(labels: AttentionLabel[]): void {
    for (const label of labels) {
      const origin = label.tracking;
      if (!origin || label.frameId !== this.previous?.frame.id || !this.observed.has(label.regionId)
        || this.activeLabels.has(label.regionId) || label.source !== "jev" || !Number.isFinite(label.score) || label.score <= 0
        || origin.sourceTimestampMs > this.previous.frame.timestampMs) continue;
      this.activeLabels.set(label.regionId, { label: structuredClone(label), sourceFrameId: origin.sourceFrameId,
        sourceTimestampMs: origin.sourceTimestampMs, sourceRegionId: trackedSourceId(label) });
      this.activeIds.push(label.regionId);
    }
  }

  observe(frame: SampleFrame, regions: Region[], raster: Raster, events: CaptureEvent[]): void {
    const incumbents = Array.from(this.activeLabels);
    if (this.previous) for (const [id, active] of incumbents) {
      const old = this.history.get(id);
      if (!old || regions.some(region => region.id === id)) continue;
      const current = remountedDom(old.region, this.previous.frame, frame, this.previous.raster, raster);
      if (!current || !regions.some(region => region.id === current.id) || this.activeLabels.has(current.id)) continue;
      this.activeLabels.delete(id);
      this.activeLabels.set(current.id, { ...active, label: { ...active.label, regionId: current.id } });
      this.activeIds = this.activeIds.map(item => item === id ? current.id : item);
      this.history.delete(id);
      const rebound = { ...old.region, id: current.id, parentId: current.parentId };
      this.history.set(current.id, { ...old, region: rebound, localBox: localBox(rebound, frame) });
    }
    this.observed.clear();
    this.observedRegions.clear();
    const used = new Set<string>();
    const current: [string, Memory][] = [];
    const intervalEvents = this.previous ? events.filter(event => event.timestampMs > this.previous!.frame.timestampMs && event.timestampMs <= frame.timestampMs) : [];
    for (const region of regions) {
      const local = localBox(region, frame);
      const compatible = (memory: Memory) => memory.region.type === region.type && memory.region.kind === region.kind && memory.region.parentId === region.parentId;
      let old = this.history.get(region.id);
      if (old && (!compatible(old) || (region.type === "visual-region" && intersectionOverUnion(local, old.localBox) < 0.55))) old = undefined;
      if (!old && region.type === "visual-region") {
        const match = [...this.history.entries()].filter(([id, item]) => !used.has(id) && compatible(item))
          .map(([id, item]) => ({ id, item, overlap: intersectionOverUnion(local, item.localBox) }))
          .filter(item => item.overlap >= (region.parentId ? 0.55 : 0.7))
          .sort((a, b) => b.overlap - a.overlap || b.item.lastSeenMs - a.item.lastSeenMs)[0];
        if (match) { region.id = match.id; old = match.item; }
      }
      if (used.has(region.id) || (!old && this.history.has(region.id))) region.id = `${region.id}-track-${++this.serial}`;
      used.add(region.id);
      const evidence: AttentionEvidence[] = [];
      if (!old || old.lastSeenMs !== this.previous?.frame.timestampMs) evidence.push("appeared");
      const geometryChanged = !!old && moved(region.bbox, old.region.bbox);
      const pixelChange = !!this.previous && pixelsChanged(region.bbox, this.previous.raster, raster);
      if (pixelChange) evidence.push("pixels");
      if (geometryChanged) evidence.push("displacement");
      const parent = region.parentId && frame.regions.find(item => item.id === region.parentId);
      const captured = region.capture ?? (parent ? parent.capture : undefined);
      if (captured) region.capture = captured;
      const priorCaptured = old?.region.capture;
      const signatureChanged = !!old && !!captured && !!priorCaptured && captured.visualSignature !== priorCaptured.visualSignature;
      const textChanged = !!old && (region.text !== old.region.text || (region.type === "dom" && region.name !== old.region.name));
      const related = (event: CaptureEvent) => event.regionIds?.some(id => id === region.id || id === region.parentId);
      if ((pixelChange || geometryChanged) && (signatureChanged || textChanged || intervalEvents.some(event => event.type === "mutation" && related(event)))) evidence.push("dom-change");
      if (geometryChanged && intervalEvents.some(event => event.type === "layout-shift" && related(event))) evidence.push("layout-shift");
      const mediaAdvanced = captured?.mediaTime !== undefined && priorCaptured?.mediaTime !== undefined && Math.abs(captured.mediaTime - priorCaptured.mediaTime) > 0.001;
      if ((pixelChange || geometryChanged) && (captured?.animation?.running || priorCaptured?.animation?.running || mediaAdvanced)) evidence.push("animation");
      const lastChangedMs = evidence.length ? frame.timestampMs : old!.lastChangedMs;
      const unchangedMs = Math.max(0, frame.timestampMs - lastChangedMs);
      this.observed.set(region.id, { score: 0, decay: 2 ** (-unchangedMs / ATTENTION_HALF_LIFE_MS), unchangedMs, evidence });
      current.push([region.id, { region: { ...region, bbox: { ...region.bbox }, ...(captured ? { capture: structuredClone(captured) } : {}) }, localBox: local, lastChangedMs, lastSeenMs: frame.timestampMs }]);
    }
    current.forEach(([id, memory]) => { this.history.set(id, memory); this.observedRegions.set(id, memory.region); });
    const order = [...this.history.entries()].sort((a, b) => Number(used.has(b[0]) && this.activeLabels.has(b[0])) - Number(used.has(a[0]) && this.activeLabels.has(a[0]))
      || Number(used.has(b[0])) - Number(used.has(a[0])) || b[1].lastSeenMs - a[1].lastSeenMs);
    this.history = new Map(order.slice(0, MAX_HISTORY));
    // An absent current candidate cannot be revived later from its old score.
    // History may preserve identity, but only a new measurement can refill it.
    for (const id of this.activeLabels.keys()) if (!this.observed.has(id)) this.activeLabels.delete(id);
    this.activeIds = this.activeIds.filter(id => this.activeLabels.has(id));
    this.beforeCurrent = this.previous?.raster;
    this.previous = { frame, raster };
  }

  rank(labels: AttentionLabel[], topN: number): AttentionLabel[] {
    if (!this.previous) return [];
    const frame = this.previous.frame;
    const measured = new Map(labels.filter(label => !label.tracking && this.observed.has(label.regionId))
      .map(label => [label.regionId, label]));
    const candidates = new Map<string, ActiveLabel>();
    const verifiedLocalization = ({ label }: ActiveLabel) => (label.localization === "jev-box" || label.localization === "jev-tile")
      && label.boundaryVerification?.method === label.localization;
    const geometryVerification = (active: ActiveLabel): NonNullable<AttentionLabel["boundaryVerification"]> => ({
      ...active.label.boundaryVerification!,
      sourceFrameId: active.label.boundaryVerification?.sourceFrameId ?? active.sourceFrameId,
      sourceTimestampMs: active.label.boundaryVerification?.sourceTimestampMs ?? active.sourceTimestampMs,
    });
    for (const [id, active] of this.activeLabels) {
      if (measured.has(id)) continue;
      const region = this.observedRegions.get(id), state = this.observed.get(id);
      if (!region || !state) continue;
      const candidate = region.bbox;
      const prior = active.label.candidateBbox ?? active.label.bbox;
      const mapped = prior.width > 0 && prior.height > 0 ? {
        x: candidate.x + (active.label.bbox.x - prior.x) / prior.width * candidate.width,
        y: candidate.y + (active.label.bbox.y - prior.y) / prior.height * candidate.height,
        width: active.label.bbox.width / prior.width * candidate.width,
        height: active.label.bbox.height / prior.height * candidate.height,
      } : { ...candidate };
      const similarity = active.label.frameId === frame.id ? 1
        : this.beforeCurrent ? appearanceSimilarity(active.label.bbox, mapped, this.beforeCurrent, this.previous.raster) : 0;
      // A matching coordinate alone cannot transfer a score to completely new
      // image content. DOM candidates instead have observed element identity.
      if (region.type === "visual-region" && similarity < 0.8) continue;
      const canMapRefinement = (active.label.localization === "jev-box" || active.label.localization === "jev-tile") && similarity >= 0.98;
      const bbox = canMapRefinement ? mapped : { ...candidate };
      const held: AttentionLabel = { ...active.label, frameId: frame.id, regionId: id, name: region.name,
        type: region.type, bbox, candidateBbox: { ...candidate }, localization: canMapRefinement ? active.label.localization : "candidate",
        tracking: { mode: "held", sourceFrameId: active.sourceFrameId, sourceTimestampMs: active.sourceTimestampMs,
          ...(active.sourceRegionId !== id ? { sourceRegionId: active.sourceRegionId } : {}) } };
      if (!canMapRefinement) { delete held.localizationConfidence; delete held.boundaryVerification; }
      else if (held.boundaryVerification) held.boundaryVerification = geometryVerification(active);
      candidates.set(id, { ...active, label: held });
    }
    for (const [id, fresh] of measured) {
      // A current nonpositive measurement supersedes the old score, but is
      // not itself a visible attention candidate merely to fill a slot.
      if (!Number.isFinite(fresh.score) || fresh.score <= 0) continue;
      const label = { ...fresh, frameId: frame.id };
      delete label.tracking;
      const active = this.activeLabels.get(id), region = this.observedRegions.get(id);
      if (active && region?.kind === "color-boundary" && verifiedLocalization(active)
        && (!label.localization || label.localization === "candidate") && this.beforeCurrent) {
        const prior = active.label.candidateBbox ?? active.label.bbox, candidate = region.bbox;
        if (prior.width > 0 && prior.height > 0) {
          const mapped = { x: candidate.x + (active.label.bbox.x - prior.x) / prior.width * candidate.width,
            y: candidate.y + (active.label.bbox.y - prior.y) / prior.height * candidate.height,
            width: active.label.bbox.width / prior.width * candidate.width, height: active.label.bbox.height / prior.height * candidate.height };
          if (appearanceSimilarity(active.label.bbox, mapped, this.beforeCurrent, this.previous.raster) >= 0.98
            && validateBoundaryPixels(this.previous.raster, mapped)) {
            // Prominence is fresh; localization still belongs to its original
            // verified frame. No new model-presence result is implied.
            label.bbox = mapped; label.candidateBbox = { ...candidate };
            label.localization = active.label.localization;
            label.localizationConfidence = active.label.localizationConfidence;
            label.boundaryVerification = geometryVerification(active);
          }
        }
      }
      candidates.set(id, { label, sourceFrameId: frame.id, sourceTimestampMs: frame.timestampMs, sourceRegionId: id });
    }
    for (const [id, { label }] of candidates) {
      const state = this.observed.get(id)!;
      // Staleness affects competition, never whether an incumbent remains
      // visible. The complete next window replaces the old one atomically.
      label.attention = { ...state, evidence: [...state.evidence], score: label.score, decay: 1 };
    }
    const priority = ({ label }: ActiveLabel) => label.score * this.observed.get(label.regionId)!.decay;
    const ranked = [...candidates.values()].sort((a, b) => priority(b) - priority(a)
      || this.activeRank(a.label.regionId) - this.activeRank(b.label.regionId)
      || b.label.score - a.label.score || a.label.regionId.localeCompare(b.label.regionId));
    const selected: ActiveLabel[] = [];
    const groups = new Set<string>();
    const group = ({ label }: ActiveLabel) => {
      const region = this.observedRegions.get(label.regionId);
      if (!region) return label.regionId;
      return region.kind === "text" ? `text:${region.parentId ?? region.domSource?.sourceId ?? region.selector ?? region.id}` : region.id;
    };
    const add = (entry: ActiveLabel) => {
      if (selected.length < topN && !selected.some(other => other.label.regionId === entry.label.regionId || intersectionOverUnion(other.label.bbox, entry.label.bbox) > 0.7)) {
        selected.push(entry); groups.add(group(entry));
      }
    };
    // Distinct visual targets get the first pass; splitting one heading into
    // words must not consume every slot. Fill remaining slots if necessary.
    for (const entry of ranked) {
      if (groups.has(group(entry))) continue;
      const unchangedChallenger = !this.activeLabels.has(entry.label.regionId) && !this.observed.get(entry.label.regionId)!.evidence.length;
      const incumbent = unchangedChallenger && group(entry).startsWith("text:")
        ? ranked.find(other => group(other) === group(entry) && this.activeLabels.has(other.label.regionId) && priority(other) >= priority(entry) * 0.9) : undefined;
      add(incumbent ?? entry);
    }
    for (const entry of ranked) add(entry);
    // Top N >= 3 keeps one model-validated color boundary inspectable even
    // when global prominence favors text and controls. This is coverage, not
    // a change to the model's score, and its selection basis is explicit.
    const boundary = (entry: ActiveLabel) => this.observedRegions.get(entry.label.regionId)?.kind === "color-boundary";
    const selectedBoundary = selected.some(boundary);
    const selectedVerified = selected.some(entry => boundary(entry) && verifiedLocalization(entry));
    if (topN >= 3 && !selectedVerified) {
      // Prefer a verified local feature for this explicit coverage slot only.
      // Stable sorting retains ordinary priority within each localization tier.
      // Verified local geometry can be useful even when its global prominence
      // is low. Unrefined candidates retain the stronger prominence floor.
      const features = ranked.filter(entry => boundary(entry) && entry.label.source === "jev"
        && (verifiedLocalization(entry) ? entry.label.score > 0 : entry.label.score >= 0.5)
        && (!selectedBoundary || verifiedLocalization(entry)))
        .sort((a, b) => Number(verifiedLocalization(b)) - Number(verifiedLocalization(a)));
      for (const feature of features) {
        const duplicates = (entry: ActiveLabel) => entry.label.regionId === feature.label.regionId || intersectionOverUnion(entry.label.bbox, feature.label.bbox) > 0.7;
        if (selected.length < topN && !selected.some(duplicates)) selected.push(feature);
        else {
          const replaceable = selected.map((entry, index) => ({ entry, index }))
            .filter(({ index }) => !selected.some((entry, otherIndex) => otherIndex !== index && duplicates(entry)))
            .sort((a, b) => Number(selectedBoundary && boundary(b.entry) && !verifiedLocalization(b.entry))
              - Number(selectedBoundary && boundary(a.entry) && !verifiedLocalization(a.entry))
              || priority(a.entry) - priority(b.entry) || b.index - a.index)[0];
          if (!replaceable) continue;
          selected.splice(replaceable.index, 1, feature);
        }
        feature.label.attention!.selection = "feature-coverage";
        break;
      }
    }
    this.activeIds = selected.map(({ label }) => label.regionId);
    this.activeLabels = new Map(selected.map(entry => [entry.label.regionId, structuredClone(entry)]));
    // A scored tail candidate may have been beyond the history budget during
    // observe. Keep selected identities before pruning older inactive memory.
    for (const id of this.activeIds) if (!this.history.has(id)) {
      const region = this.observedRegions.get(id)!;
      this.history.set(id, { region: structuredClone(region), localBox: localBox(region, frame),
        lastChangedMs: frame.timestampMs - this.observed.get(id)!.unchangedMs, lastSeenMs: frame.timestampMs });
    }
    this.history = new Map([...this.history.entries()].sort((a, b) => Number(this.activeLabels.has(b[0])) - Number(this.activeLabels.has(a[0]))
      || b[1].lastSeenMs - a[1].lastSeenMs).slice(0, MAX_HISTORY));
    return selected.map(entry => entry.label);
  }
}
