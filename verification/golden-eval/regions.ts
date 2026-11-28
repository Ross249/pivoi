export interface PaintPoint {
  x: number;
  y: number;
}
export interface PaintRect extends PaintPoint {
  width: number;
  height: number;
}
export function regionArea(rect: PaintRect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}
export function inRegion(point: PaintPoint, rect: PaintRect): boolean {
  return rect.width > 0 && rect.height > 0 && point.x >= rect.x && point.x <= rect.x + rect.width &&
    point.y >= rect.y && point.y <= rect.y + rect.height;
}
export function regionOverlap(region: PaintRect, rect: PaintRect) {
  const a = regionArea(region), b = regionArea(rect);
  const width = Math.max(0, Math.min(region.x + region.width, rect.x + rect.width) - Math.max(region.x, rect.x));
  const height = Math.max(0, Math.min(region.y + region.height, rect.y + rect.height) - Math.max(region.y, rect.y));
  const intersection = Math.min(a, b, width * height);
  const ratio = (n: number, d: number) => d > 0 ? Math.max(0, Math.min(1, n / d)) : 0;
  return {
    intersection,
    iou: ratio(intersection, a + b - intersection),
    regionCoverage: ratio(intersection, a),
    nodeCoverage: ratio(intersection, b),
  };
}
