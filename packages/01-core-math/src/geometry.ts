import { normalizedRatio, pixelCoord, pixelSize, type DomNode, type NormalizedRatio, type Point, type Rect, type Viewport } from "@pivoi/contracts";

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x: pixelCoord(x), y: pixelCoord(y), width: pixelSize(width), height: pixelSize(height) };
}

export function clipRect(area: Rect, viewport: Viewport): Rect {
  const left = Math.max(0, Math.min(viewport.width, area.x));
  const top = Math.max(0, Math.min(viewport.height, area.y));
  return rect(left, top,
    Math.max(0, Math.min(viewport.width, area.x + area.width) - left),
    Math.max(0, Math.min(viewport.height, area.y + area.height) - top));
}

export function intersection(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return rect(x, y, Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y));
}

export function iou(a: Rect, b: Rect): NormalizedRatio {
  const overlap = intersection(a, b);
  if (!overlap.width || !overlap.height) return normalizedRatio(0);
  const area = overlap.width * overlap.height;
  const union = a.width * a.height + b.width * b.height - area;
  return normalizedRatio(Math.min(1, area / union));
}

export function contains(rectangle: Rect, point: Point): boolean {
  return rectangle.width > 0 && rectangle.height > 0 &&
    point.x >= rectangle.x && point.x < rectangle.x + rectangle.width &&
    point.y >= rectangle.y && point.y < rectangle.y + rectangle.height;
}

export function center(area: Rect): Point {
  return { x: pixelCoord(area.x + area.width / 2), y: pixelCoord(area.y + area.height / 2) };
}

export function distance(a: Point, b: Point): Rect["width"] {
  return pixelSize(Math.hypot(a.x - b.x, a.y - b.y));
}

function roleOrder(role: DomNode["role"]): number {
  switch (role) {
    case "heading":
    case "button":
    case "link":
    case "banner":
    case "image": return 2;
    case "text":
    case "skeleton": return 1;
    case "section":
    case "other": return 0;
  }
}

export function hitTest(nodes: readonly DomNode[], point: Point): DomNode | undefined {
  let best: DomNode | undefined;
  for (const node of nodes) {
    if (!contains(node.rect, point)) continue;
    const role = roleOrder(node.role);
    const current = best ? roleOrder(best.role) : -1;
    if (!best || role > current || role === current &&
      (node.depth > best.depth || node.depth === best.depth && node.rect.width * node.rect.height < best.rect.width * best.rect.height)) {
      best = node;
    }
  }
  return best;
}
