import { intersectionOverUnion, type Raster } from "./visual-diff";
import type { AttentionEvidence, AttentionLabel, Box, CaptureEvent, Region, SampleFrame } from "./types";

export const ATTENTION_HALF_LIFE_MS = 2000;
const MAX_HISTORY = 256;
type Attention = NonNullable<AttentionLabel["attention"]>;
interface Memory { region: Region; localBox: Box; lastChangedMs: number; lastSeenMs: number }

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

/** One tracker per analysis run. It observes the bounded candidate pool before
 * model selection, so a static candidate cannot regain novelty by losing rank. */
export class TemporalAttention {
  private history = new Map<string, Memory>();
  private previous?: { frame: SampleFrame; raster: Raster };
  private serial = 0;
  private observed = new Map<string, Attention>();
  private activeIds: string[] = [];

  get hasPrevious(): boolean { return !!this.previous; }
  evidence(id: string): AttentionEvidence[] { return this.observed.get(id)?.evidence ?? []; }
  /** Retain a tiny active pixel target only while its current pixels and
   * surrounding context still exist. Every retained target is scored again. */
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
          if (raster.data[currentIndex + c] !== before.data[oldIndex + c]) return [];
          low[c] = Math.min(low[c], raster.data[currentIndex + c]); high[c] = Math.max(high[c], raster.data[currentIndex + c]);
        }
      }
      if (Math.max(...high.map((value, c) => value - low[c])) < 16) return [];
      return [{ ...memory.region, bbox, ...(parent ? { capture: parent.capture } : {}) }];
    });
  }

  activeRank(id: string): number { const rank = this.activeIds.indexOf(id); return rank < 0 ? Infinity : rank; }

  observe(frame: SampleFrame, regions: Region[], raster: Raster, events: CaptureEvent[]): void {
    this.observed.clear();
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
      if (!old) evidence.push("appeared");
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
    current.forEach(([id, memory]) => this.history.set(id, memory));
    const order = [...this.history.entries()].sort((a, b) => Number(used.has(b[0])) - Number(used.has(a[0])) || b[1].lastSeenMs - a[1].lastSeenMs);
    this.history = new Map(order.slice(0, MAX_HISTORY));
    this.previous = { frame, raster };
  }

  rank(labels: AttentionLabel[], topN: number): AttentionLabel[] {
    for (const label of labels) {
      const state = this.observed.get(label.regionId);
      if (state) label.attention = { ...state, evidence: [...state.evidence], score: label.score * state.decay };
    }
    const ranked = [...labels].sort((a, b) => (b.attention?.score ?? b.score) - (a.attention?.score ?? a.score) || b.score - a.score || a.regionId.localeCompare(b.regionId));
    const selected: AttentionLabel[] = [];
    for (const label of ranked) if (selected.length < topN && !selected.some(other => intersectionOverUnion(other.bbox, label.bbox) > 0.7)) selected.push(label);
    this.activeIds = selected.map(label => label.regionId);
    return selected;
  }
}
