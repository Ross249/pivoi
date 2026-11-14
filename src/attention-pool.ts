import { trackLabels, trackedSourceId } from "./label-tracking";
import type { AttentionLabel, Region, SampleFrame } from "./types";
import { intersectionOverUnion, type Raster } from "./visual-diff";

export const MAX_ATTENTION_POOL = 32;
interface Anchor { frame: SampleFrame; raster: Raster }
interface Entry { key: string; anchor: Anchor; label: AttentionLabel; current: AttentionLabel; region?: Region }
export type AttentionPoolSnapshot = readonly Entry[];
const key = (label: AttentionLabel) => `${label.tracking?.sourceFrameId ?? label.frameId}\0${trackedSourceId(label)}`;
const positive = (label: AttentionLabel) => Number.isFinite(label.score) && label.score > 0;
const anchor = (frame: SampleFrame, raster: Raster): Anchor => ({ raster, frame: {
  id: frame.id, timestampMs: frame.timestampMs, width: frame.width, height: frame.height, screenshot: frame.screenshot,
  regions: structuredClone(frame.regions), labels: [], eventIds: [],
} });

/** Bounded measured candidates, independent of the displayed window. DOM
 * identity is checked continuously against its last validated appearance;
 * visual crops retain their original measurement raster to prevent drift.
 * Neither operation updates a score or its localization provenance. */
export class AttentionPool {
  private entries: Entry[] = [];

  get size(): number { return this.entries.length; }
  snapshot(): AttentionPoolSnapshot { return [...this.entries]; }

  observe(frame: SampleFrame, raster: Raster, lost: (ids: string[]) => void = () => {}): AttentionLabel[] {
    const next: Entry[] = [], removed: string[] = [];
    let currentAnchor: Anchor | undefined;
    for (const entry of this.entries) {
      const { frame: source, raster: pixels } = entry.anchor;
      const held = frame.timestampMs === source.timestampMs && frame.id === source.id ? structuredClone(entry.label)
        : trackLabels({ ...source, labels: [entry.label] }, frame, pixels, raster)[0];
      if (!held) { removed.push(trackedSourceId(entry.label)); continue; }
      const region = frame.regions.find(region => region.id === held.regionId);
      // The complete DOM snapshot preserves reverse ambiguity checks. A
      // successful remount also establishes its next node identity here.
      if (held.type === "dom") {
        currentAnchor ??= anchor(frame, raster);
        next.push({ ...entry, anchor: currentAnchor, label: held, current: held, region });
      } else next.push({ ...entry, current: held, region });
    }
    this.entries = next;
    if (removed.length) lost(removed);
    return next.map(entry => entry.current);
  }

  /** Start a private source-to-latest replay. Old entries must still be alive
   * now: a delayed response cannot seed them again from a historical snapshot.
   * New measurements replace the current identity even when their score is 0. */
  withBatch(frame: SampleFrame, raster: Raster, measured: AttentionLabel[], ranked: AttentionLabel[], source: AttentionPoolSnapshot): AttentionPool {
    const alive = new Set(this.entries.map(entry => entry.key));
    const sameTarget = (old: Entry, fresh: AttentionLabel) => {
      if (old.current.regionId === fresh.regionId) return true;
      const a = old.region, b = frame.regions.find(region => region.id === fresh.regionId);
      return a?.type === "visual-region" && b?.type === "visual-region" && a.kind === b.kind && a.parentId === b.parentId
        && intersectionOverUnion(old.current.candidateBbox ?? old.current.bbox, fresh.candidateBbox ?? fresh.bbox) > .7;
    };
    const carried = source.filter(entry => alive.has(entry.key) && !measured.some(label => sameTarget(entry, label)));
    for (const entry of carried) if (entry.region?.type === "visual-region" && !frame.regions.some(region => region.id === entry.region!.id)) frame.regions.push(structuredClone(entry.region));
    const currentAnchor = anchor(frame, raster);
    const fresh = measured.filter(label => positive(label) && (label.source === "jev" || ranked.some(selected => selected.regionId === label.regionId))).map(raw => {
      // A fresh prominence score may reuse independently verified geometry;
      // rank already records that older geometry's separate provenance.
      const selected = ranked.find(label => label.regionId === raw.regionId && !label.tracking);
      const label = structuredClone(selected ?? { ...raw, frameId: frame.id });
      return { key: key(label), anchor: currentAnchor, label, current: label, region: frame.regions.find(region => region.id === label.regionId) };
    });
    const result = new AttentionPool();
    result.entries = [...fresh, ...carried];
    return result;
  }

  /** Rank winners/surviving incumbents keep priority. Fill every compatible
   * vacancy from positive measured candidates, with a text-diversity pass. */
  window(frame: SampleFrame, preferred: AttentionLabel[], topN: number): AttentionLabel[] {
    const candidates = [...this.entries].sort((a, b) => b.current.score - a.current.score
      || (b.current.tracking?.sourceTimestampMs ?? b.anchor.frame.timestampMs) - (a.current.tracking?.sourceTimestampMs ?? a.anchor.frame.timestampMs)
      || a.key.localeCompare(b.key));
    const selected: AttentionLabel[] = [];
    const region = (label: AttentionLabel): Region | undefined => frame.regions.find(region => region.id === label.regionId);
    const group = (label: AttentionLabel) => {
      const item = region(label);
      return item?.kind === "text" ? `text:${item.parentId ?? item.domSource?.sourceId ?? item.selector ?? item.id}` : label.regionId;
    };
    const add = (label: AttentionLabel) => {
      if (positive(label) && selected.length < topN && !selected.some(other => other.regionId === label.regionId || intersectionOverUnion(other.bbox, label.bbox) > .7)) selected.push(label);
    };
    for (const preferredLabel of preferred) {
      const entry = candidates.find(entry => entry.key === key(preferredLabel));
      if (entry) add(entry.current);
    }
    for (const entry of candidates) if (!selected.some(label => group(label) === group(entry.current))) add(entry.current);
    for (const entry of candidates) add(entry.current);
    const selectedKeys = new Set(selected.map(key));
    // Bound both candidate and anchor memory. Active targets are retained;
    // newer measurements receive the remaining reserve capacity.
    this.entries.sort((a, b) => Number(selectedKeys.has(b.key)) - Number(selectedKeys.has(a.key))
      || (b.current.tracking?.sourceTimestampMs ?? b.anchor.frame.timestampMs) - (a.current.tracking?.sourceTimestampMs ?? a.anchor.frame.timestampMs)
      || b.current.score - a.current.score || a.key.localeCompare(b.key));
    this.entries = this.entries.slice(0, MAX_ATTENTION_POOL);
    return selected;
  }
}
