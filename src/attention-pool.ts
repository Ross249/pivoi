import { trackImageOnlyLabel, trackLabels, trackedSourceId } from "./label-tracking";
import type { AttentionLabel, Region, SampleFrame } from "./types";
import { intersectionOverUnion, type Raster } from "./visual-diff";

export const MAX_ATTENTION_POOL = 32;
interface Anchor { frame: SampleFrame; raster: Raster }
interface Entry { key: string; anchor: Anchor; label: AttentionLabel; current: AttentionLabel; region?: Region }
export type AttentionPoolSnapshot = readonly Entry[];
const key = (label: AttentionLabel) => `${label.tracking?.sourceFrameId ?? label.frameId}\0${trackedSourceId(label)}`;
const positive = (label: AttentionLabel) => Number.isFinite(label.score) && label.score > 0;
const compatible = (a: AttentionLabel, b: AttentionLabel) => a.regionId !== b.regionId && intersectionOverUnion(a.bbox, b.bbox) <= .7;
const anchor = (frame: SampleFrame, raster: Raster): Anchor => ({ raster, frame: {
  id: frame.id, timestampMs: frame.timestampMs, width: frame.width, height: frame.height, screenshot: frame.screenshot,
  regions: structuredClone(frame.regions), labels: [], eventIds: [],
  ...(frame.domObservation ? { domObservation: structuredClone(frame.domObservation) } : {}),
} });

/** A retained winner can block two mutually compatible reserves. Repair only
 * underfilled windows; ordinary full windows keep their ranking and stability.
 * Cardinality comes first, then retained preferences and verified coverage.
 * The hard limits bound sampling work even for adversarial overlap graphs. */
function fillCompatible(candidates: Entry[], selected: AttentionLabel[], preferred: Set<string>, topN: number): AttentionLabel[] {
  if (selected.length >= topN || topN > 10) return selected;
  const coverage = (label: AttentionLabel) => Number(label.attention?.selection === "feature-coverage");
  const verified = (label: AttentionLabel) => Number(Boolean(label.boundaryVerification && label.boundaryVerification.method === label.localization));
  const selectedKeys = new Set(selected.map(key));
  const ordered = candidates.filter(entry => positive(entry.current)).sort((a, b) => Number(selectedKeys.has(b.key)) - Number(selectedKeys.has(a.key))
    || Number(preferred.has(b.key)) - Number(preferred.has(a.key)) || coverage(b.current) - coverage(a.current)
    || verified(b.current) - verified(a.current)).slice(0, 40);
  const labels = ordered.map(entry => entry.current);
  const edges = labels.map(a => labels.map(b => compatible(a, b)));
  const value = (indices: number[]) => [indices.length, indices.filter(i => preferred.has(ordered[i].key)).length,
    indices.reduce((sum, i) => sum + coverage(labels[i]), 0), indices.reduce((sum, i) => sum + verified(labels[i]), 0)];
  const better = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  };
  let best = selected.map(label => ordered.findIndex(entry => entry.key === key(label))), bestValue = value(best), visited = 0;
  // Every color contains mutually incompatible candidates, so a valid window
  // can take at most one from each color. This is an upper bound, not a choice.
  const colorBound = (remaining: number[]) => {
    const colors: number[][] = [];
    for (const i of remaining) {
      const color = colors.find(group => group.every(j => !edges[i][j]));
      if (color) color.push(i); else colors.push([i]);
    }
    return colors.length;
  };
  const search = (chosen: number[], remaining: number[]) => {
    if (++visited > 20_000) return;
    const current = value(chosen);
    if (better(current, bestValue)) { best = chosen; bestValue = current; }
    const space = topN - chosen.length;
    if (!space) return;
    const potential = value(remaining);
    const upper = [chosen.length + Math.min(space, colorBound(remaining)),
      ...current.slice(1).map((count, i) => count + Math.min(space, potential[i + 1]))];
    if (!better(upper, bestValue)) return;
    for (let i = 0; i < remaining.length && visited < 20_000; i++) {
      if (chosen.length + remaining.length - i < best.length) break;
      const next = remaining[i];
      search([...chosen, next], remaining.slice(i + 1).filter(other => edges[next][other]));
    }
  };
  search([], ordered.map((_, index) => index));
  return best.map(index => labels[index]);
}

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
        : trackLabels({ ...source, labels: [entry.label] }, frame, pixels, raster)[0]
          ?? trackImageOnlyLabel(entry.label, entry.current, source, frame, pixels, raster);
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
      const pixelsOnly = old.current.tracking?.domEvidence === "unavailable";
      if (pixelsOnly && old.label.regionId === fresh.regionId) return true;
      // Without DOM evidence, a new viewport proposal can name the same
      // visible crop differently. Its score (including zero) supersedes the
      // held score by current candidate geometry, not stale DOM kind/parent.
      if (pixelsOnly && intersectionOverUnion(old.current.candidateBbox ?? old.current.bbox, fresh.candidateBbox ?? fresh.bbox) > .7) return true;
      const a = pixelsOnly ? old.anchor.frame.regions.find(region => region.id === old.label.regionId) : old.region;
      const b = frame.regions.find(region => region.id === fresh.regionId);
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
    let selected: AttentionLabel[] = [];
    const region = (label: AttentionLabel): Region | undefined => frame.regions.find(region => region.id === label.regionId);
    const group = (label: AttentionLabel) => {
      const item = region(label);
      return item?.kind === "text" ? `text:${item.parentId ?? item.domSource?.sourceId ?? item.selector ?? item.id}` : label.regionId;
    };
    const add = (label: AttentionLabel) => {
      if (positive(label) && selected.length < topN && selected.every(other => compatible(other, label))) selected.push(label);
    };
    for (const preferredLabel of preferred) {
      const entry = candidates.find(entry => entry.key === key(preferredLabel));
      if (entry) add(entry.current);
    }
    for (const entry of candidates) if (!selected.some(label => group(label) === group(entry.current))) add(entry.current);
    for (const entry of candidates) add(entry.current);
    selected = fillCompatible(candidates, selected, new Set(preferred.map(key)), topN);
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
