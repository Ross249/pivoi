import type { DomNode } from "@pivoi/contracts";
import type { Region } from "./annotation.ts";
import type { Sample } from "./corpus.ts";
import { inRegion, regionOverlap, type PaintRect } from "./regions.ts";
export const acceptanceRule =
  "Focus point inside the human polygon, or >=60% human-region coverage by an aligned innermost large semantic unit; opaque overlays allow >=50%. Raw human polygons remain unchanged.";
export function normalizedRect(rect: PaintRect, viewport: { width: number; height: number }): PaintRect {
  return {
    x: Math.max(0, rect.x) / viewport.width,
    y: Math.max(0, rect.y) / viewport.height,
    width: Math.max(0, Math.min(viewport.width, rect.x + rect.width) - Math.max(0, rect.x)) / viewport.width,
    height:
      Math.max(0, Math.min(viewport.height, rect.y + rect.height) - Math.max(0, rect.y)) / viewport.height,
  };
}
export function semanticNode(node: DomNode): boolean {
  return (
    Boolean(node.label.trim()) &&
    node.role !== "section" &&
    (node.role !== "other" || node.selector.includes("#"))
  );
}
export function acceptedCandidates(sample: Sample, regions: Region[], nodes: readonly DomNode[] = []) {
  return sample.candidates.flatMap((c, index) => {
    const point = {
      x: (c.point?.x ?? c.rect.x + c.rect.width / 2) / sample.viewport.width,
      y: (c.point?.y ?? c.rect.y + c.rect.height / 2) / sample.viewport.height,
    };
    const node = nodes.find((n) => n.selector === c.selector),
      rect = normalizedRect(c.rect, sample.viewport);
    const matches = regions.flatMap((region) => {
      if (inRegion(point, region.points)) return [{ regionId: region.id, rule: "point" }];
      const overlap = regionOverlap(region.points, rect);
      if (c.isOpaqueOverlay && node?.isOpaqueOverlay && overlap.regionCoverage >= 0.5)
        return [{ regionId: region.id, rule: "opaque-overlay" }];
      const large =
        rect.width * rect.height >= 0.2 ||
        (rect.width >= 0.5 && rect.width / Math.max(rect.height, 1e-9) >= 4);
      if (!large || !node || !semanticNode(node) || overlap.regionCoverage < 0.6) return [];
      const inner = nodes.some(
        (n) =>
          n.selector !== node.selector &&
          n.semanticOwner !== node.selector &&
          semanticNode(n) &&
          n.depth > node.depth &&
          n.rect.x >= c.rect.x - 1 &&
          n.rect.y >= c.rect.y - 1 &&
          n.rect.x + n.rect.width <= c.rect.x + c.rect.width + 1 &&
          n.rect.y + n.rect.height <= c.rect.y + c.rect.height + 1 &&
          regionOverlap(region.points, normalizedRect(n.rect, sample.viewport)).regionCoverage >= 0.6,
      );
      return inner ? [] : [{ regionId: region.id, rule: "semantic-containment" }];
    });
    return matches.length ? [{ index, matches }] : [];
  });
}
