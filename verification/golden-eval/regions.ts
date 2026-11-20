export interface PaintPoint {
  x: number;
  y: number;
}
export interface PaintRect extends PaintPoint {
  width: number;
  height: number;
}
interface Edge {
  lo: number;
  hi: number;
  slope: number;
  intercept: number;
}
interface Cell {
  lo: number;
  hi: number;
  left: Edge;
  right: Edge;
}
const cache = new WeakMap<readonly PaintPoint[], Cell[]>();
const at = (edge: Edge, y: number) => edge.slope * y + edge.intercept;
function cells(points: readonly PaintPoint[]): Cell[] {
  const cached = cache.get(points);
  if (cached) return cached;
  const edges: Edge[] = [],
    cuts = new Set<number>();
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!,
      b = points[(i + 1) % points.length]!;
    cuts.add(a.y);
    if (a.y === b.y) continue;
    const slope = (b.x - a.x) / (b.y - a.y);
    edges.push({ lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y), slope, intercept: a.x - slope * a.y });
  }
  for (let i = 0; i < edges.length; i++)
    for (let j = i + 1; j < edges.length; j++) {
      const a = edges[i]!,
        b = edges[j]!;
      if (Math.abs(a.slope - b.slope) < 1e-12) continue;
      const y = (b.intercept - a.intercept) / (a.slope - b.slope);
      if (y > Math.max(a.lo, b.lo) && y < Math.min(a.hi, b.hi)) cuts.add(y);
    }
  const sorted = [...cuts].sort((a, b) => a - b),
    result: Cell[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const lo = sorted[i - 1]!,
      hi = sorted[i]!,
      y = (lo + hi) / 2;
    const active = edges.filter((e) => y > e.lo && y < e.hi).sort((a, b) => at(a, y) - at(b, y));
    for (let j = 0; j + 1 < active.length; j += 2)
      result.push({ lo, hi, left: active[j]!, right: active[j + 1]! });
  }
  cache.set(points, result);
  return result;
}
// Even-odd vertical cells match the SVG fill rule, including crossing strokes.
export function polygonArea(points: readonly PaintPoint[]): number {
  return cells(points).reduce(
    (sum, c) =>
      sum + Math.max(0, at(c.right, (c.lo + c.hi) / 2) - at(c.left, (c.lo + c.hi) / 2)) * (c.hi - c.lo),
    0,
  );
}
export function inRegion(point: PaintPoint, points: readonly PaintPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i]!,
      b = points[j]!;
    const cross = (point.x - a.x) * (b.y - a.y) - (point.y - a.y) * (b.x - a.x);
    if (
      Math.abs(cross) < 1e-10 &&
      point.x >= Math.min(a.x, b.x) &&
      point.x <= Math.max(a.x, b.x) &&
      point.y >= Math.min(a.y, b.y) &&
      point.y <= Math.max(a.y, b.y)
    )
      return true;
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x)
      inside = !inside;
  }
  return inside;
}
export function regionBounds(points: readonly PaintPoint[]): PaintRect {
  if (!points.length) return { x: 0, y: 0, width: 0, height: 0 };
  const x = Math.min(...points.map((p) => p.x)),
    y = Math.min(...points.map((p) => p.y));
  return {
    x,
    y,
    width: Math.max(...points.map((p) => p.x)) - x,
    height: Math.max(...points.map((p) => p.y)) - y,
  };
}
export function regionOverlap(points: readonly PaintPoint[], rect: PaintRect) {
  let intersection = 0;
  if (rect.width > 0 && rect.height > 0)
    for (const cell of cells(points)) {
      const lo = Math.max(cell.lo, rect.y),
        hi = Math.min(cell.hi, rect.y + rect.height);
      if (hi <= lo) continue;
      const cuts = [lo, hi];
      for (const edge of [cell.left, cell.right])
        if (Math.abs(edge.slope) > 1e-12)
          for (const x of [rect.x, rect.x + rect.width]) {
            const y = (x - edge.intercept) / edge.slope;
            if (y > lo && y < hi) cuts.push(y);
          }
      cuts.sort((a, b) => a - b);
      for (let i = 1; i < cuts.length; i++) {
        const a = cuts[i - 1]!,
          b = cuts[i]!,
          y = (a + b) / 2;
        intersection +=
          Math.max(0, Math.min(rect.x + rect.width, at(cell.right, y)) - Math.max(rect.x, at(cell.left, y))) *
          (b - a);
      }
    }
  const a = polygonArea(points),
    b = Math.max(0, rect.width) * Math.max(0, rect.height);
  intersection = Math.max(0, Math.min(intersection, a, b));
  const ratio = (n: number, d: number) => (d > 0 ? Math.max(0, Math.min(1, n / d)) : 0);
  return {
    intersection,
    iou: ratio(intersection, a + b - intersection),
    regionCoverage: ratio(intersection, a),
    nodeCoverage: ratio(intersection, b),
  };
}
function distance(p: PaintPoint, a: PaintPoint, b: PaintPoint) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    d = dx * dx + dy * dy;
  const t = d ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / d)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
export function simplifyStroke(points: readonly PaintPoint[], limit = 512): PaintPoint[] {
  const source = points.filter((p, i) => !i || p.x !== points[i - 1]!.x || p.y !== points[i - 1]!.y);
  if (source.length <= limit) return source;
  let tolerance = 0.00005;
  for (;;) {
    const keep = new Set([0, source.length - 1]),
      stack = [[0, source.length - 1]];
    while (stack.length) {
      const [first, last] = stack.pop()!;
      let best = tolerance,
        index = -1;
      for (let i = first! + 1; i < last!; i++) {
        const d = distance(source[i]!, source[first!]!, source[last!]!);
        if (d > best) {
          best = d;
          index = i;
        }
      }
      if (index >= 0) {
        keep.add(index);
        stack.push([first!, index], [index, last!]);
      }
    }
    if (keep.size <= limit) return [...keep].sort((a, b) => a - b).map((i) => source[i]!);
    tolerance *= 1.5;
  }
}
