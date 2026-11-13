import type { Box, DomSource, DomSourceMatch, Region, SampleFrame } from "./types";

export type DomSourceResolution =
  | { status: "matched"; source: DomSource; evidence: DomSourceMatch["evidence"]; coverage: number }
  | { status: "unmatched"; reason: "no-dom-evidence" | "no-overlap" | "ambiguous" | "invalid-bounds";
      matches?: { source: DomSource; evidence: "hit-test" | "overlap"; coverage: number }[] };

export interface DomSourceTarget { id?: string; parentId?: string; bbox: Box; domSource?: DomSourceMatch }

const area = (box: Box) => box.width * box.height;
const valid = (box: Box) => [box.x, box.y, box.width, box.height, area(box)].every(Number.isFinite) && box.width > 0 && box.height > 0;
const coverage = (target: Box, source: Box) => Math.max(0, Math.min(target.x + target.width, source.x + source.width) - Math.max(target.x, source.x))
  * Math.max(0, Math.min(target.y + target.height, source.y + source.height) - Math.max(target.y, source.y)) / area(target);
const contains = (box: Box, point: { x: number; y: number }) => point.x >= box.x && point.x < box.x + box.width && point.y >= box.y && point.y < box.y + box.height;

function fromRegion(region: Region): DomSource {
  return { id: region.id, name: region.name, selector: region.selector ?? "", tag: region.tag ?? "", bbox: region.bbox,
    snippet: region.snippet, snippetTruncated: region.snippetTruncated, points: [] };
}

/** Resolve only evidence recorded with this frame. Geometry is association, not pixel ownership. */
export function resolveDomSource(frame: SampleFrame, target: DomSourceTarget): DomSourceResolution {
  if (!valid(target.bbox)) return { status: "unmatched", reason: "invalid-bounds" };
  const regions = frame.regions.filter(region => region.type === "dom" && valid(region.bbox) && (region.selector || region.snippet));
  const captured = (frame.domSources ?? []).filter(source => valid(source.bbox) && (source.selector || source.snippet));
  const sources = [...captured, ...regions.map(fromRegion)];
  if (!sources.length) return { status: "unmatched", reason: "no-dom-evidence" };
  const match = (source: DomSource, evidence: DomSourceMatch["evidence"]): DomSourceResolution => ({ status: "matched", source, evidence, coverage: coverage(target.bbox, source.bbox) });
  const ambiguous = (candidates: DomSource[], evidence: "hit-test" | "overlap", owner: (source: DomSource) => string): DomSourceResolution => {
    const unique = new Map<string, DomSource>();
    const ordered = [...candidates].sort((a, b) => coverage(target.bbox, b.bbox) - coverage(target.bbox, a.bbox) || area(a.bbox) - area(b.bbox) || a.id.localeCompare(b.id));
    for (const source of ordered) if (!unique.has(owner(source))) unique.set(owner(source), source);
    return { status: "unmatched", reason: "ambiguous", matches: [...unique.values()].slice(0, 4).map(source => ({ source, evidence, coverage: coverage(target.bbox, source.bbox) })) };
  };
  const direct = [...regions.map(fromRegion), ...captured].find(source => source.id === target.id);
  if (direct && coverage(target.bbox, direct.bbox) >= 0.8) return match(direct, "direct");

  // A patch generated within a large image can contain an overlaid heading.
  // Actual sampled hit points take precedence over that generating parent.
  const hits = captured.filter(source => source.points.some(point => contains(target.bbox, point) && contains(source.bbox, point)));
  const hitOwners = new Set(hits.map(source => source.id));
  if (hitOwners.size > 1) return ambiguous(hits, "hit-test", source => source.id);
  if (hits.length) return match(hits[0], "hit-test");

  const eligible = (source: DomSource) => {
    const tag = source.tag.toLowerCase();
    if (["html", "body", "main", "header", "footer", "section", "nav", "article", "aside"].includes(tag)) return false;
    const region = regions.find(region => region.id === source.id || region.parentId === source.id);
    // Large media is a meaningful containing host (not an internal canvas/SVG
    // object). Generic viewport containers provide no useful ownership evidence.
    if (/^(img|picture|canvas|video|svg|iframe|object|embed)$/.test(tag) || region?.kind === "media") return true;
    const semantic = /^(h[1-6]|p|span|a|button|input|select|textarea|label|li|strong|em|path|circle|rect)$/.test(tag) || region?.kind === "text" || region?.kind === "control";
    return area(source.bbox) <= Math.min(semantic ? 160_000 : 40_000, frame.width * frame.height * 0.35);
  };
  const parentId = target.parentId ?? (target.domSource?.evidence === "parent" ? target.domSource.sourceId : undefined);
  const parent = parentId ? sources.find(source => source.id === parentId && eligible(source) && coverage(target.bbox, source.bbox) >= 0.8) : undefined;
  if (parent) return match(parent, "parent");

  const overlaps = sources.filter(source => eligible(source) && coverage(target.bbox, source.bbox) >= 0.8);
  const owner = (source: DomSource) => regions.find(region => region.id === source.id)?.parentId ?? source.id;
  // Several measured text runs from the same element are one DOM association.
  // Overlapping different nodes are ambiguous; choosing the smallest or nearest
  // would claim ownership that was never captured.
  const owners = new Set(overlaps.map(owner));
  if (owners.size > 1) return ambiguous(overlaps, "overlap", owner);
  if (!overlaps.length) return { status: "unmatched", reason: "no-overlap" };
  overlaps.sort((a, b) => coverage(target.bbox, b.bbox) - coverage(target.bbox, a.bbox) || area(a.bbox) - area(b.bbox));
  return match(overlaps[0], "overlap");
}

/** Persist a compact link while keeping captured HTML and bounds in their source record. */
export function domSourceMatch(result: DomSourceResolution): DomSourceMatch | undefined {
  return result.status === "matched" ? { sourceId: result.source.id, evidence: result.evidence, coverage: result.coverage } : undefined;
}
