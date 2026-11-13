import sharp from "sharp";
import type { Box, VisualChangeRegion } from "./types";

export interface Raster { data: Uint8Array; width: number; height: number; viewportWidth: number; viewportHeight: number }
export async function readRaster(path: string, viewport: { width: number; height: number }): Promise<Raster> {
  const { data, info } = await sharp(path).flatten({ background: "#fff" }).toColourspace("srgb")
    .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, viewportWidth: viewport.width, viewportHeight: viewport.height };
}

export function intersectionOverUnion(a: Box, b: Box): number {
  const area = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return area / (a.width * a.height + b.width * b.height - area || 1);
}

interface Component { left: number; top: number; right: number; bottom: number; pixels: number; delta: number }
function include(component: Component, x: number, y: number, delta: number) {
  component.left = Math.min(component.left, x); component.top = Math.min(component.top, y);
  component.right = Math.max(component.right, x); component.bottom = Math.max(component.bottom, y);
  component.pixels++; component.delta += delta;
}
const empty = (): Component => ({ left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity, pixels: 0, delta: 0 });

/** 8-connected RGB change components, split only when genuinely large. Bounds
 * remain local (<=160 CSS px per side), while even a two-pixel change survives.
 * This measures image change, independently of attention sampling/model output. */
export function detectChanges(previous: Raster, current: Raster, prior: VisualChangeRegion[] = []): { fraction: number; regions: VisualChangeRegion[] } {
  if (previous.width !== current.width || previous.height !== current.height || previous.data.length !== current.data.length) throw new Error("Visual comparison requires equal image dimensions.");
  const { width, height, data } = current;
  if (data.length !== width * height * 3) throw new Error("Visual comparison requires RGB pixels.");
  const count = width * height, mask = new Uint8Array(count), deltas = new Uint8Array(count);
  let changed = 0;
  for (let p = 0; p < count; p++) {
    const i = p * 3;
    const delta = Math.max(Math.abs(data[i] - previous.data[i]), Math.abs(data[i + 1] - previous.data[i + 1]), Math.abs(data[i + 2] - previous.data[i + 2]));
    // PNG captures are lossless. A small absolute threshold suppresses encoding
    // and rasterization noise without discarding low-area changes by percentage.
    if (delta >= 12) { mask[p] = 1; deltas[p] = delta; changed++; }
  }
  const queue = new Int32Array(count);
  let components: Component[] = [], dense = false;
  const cellWidth = Math.max(1, Math.floor(160 * width / current.viewportWidth));
  const cellHeight = Math.max(1, Math.floor(160 * height / current.viewportHeight));
  for (let start = 0; start < count; start++) {
    if (!mask[start]) continue;
    let head = 0, tail = 1;
    queue[0] = start; mask[start] = 0;
    const component = empty();
    // Retain exact per-cell bounds, not the whole component's enclosing grid.
    const cells = new Map<number, Component>();
    while (head < tail) {
      const p = queue[head++], x = p % width, y = Math.floor(p / width);
      include(component, x, y, deltas[p]);
      const key = Math.floor(y / cellHeight) * Math.ceil(width / cellWidth) + Math.floor(x / cellWidth);
      let cell = cells.get(key); if (!cell) { cell = empty(); cells.set(key, cell); }
      include(cell, x, y, deltas[p]);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (mask[next]) { mask[next] = 0; queue[tail++] = next; }
      }
    }
    // One raster pixel can represent a 2px CSS feature after downsampling;
    // preserve it once the absolute color threshold has been met.
    if (component.right - component.left + 1 <= cellWidth && component.bottom - component.top + 1 <= cellHeight) components.push(component);
    else components.push(...cells.values());
    if (components.length > 512) { dense = true; break; }
  }
  // Dense noise/particle fields must remain inspectable without quadratic
  // matching or megabytes of one-pixel boxes. Coalesce every changed pixel into
  // bounded spatial cells; no measured change is dropped by an area cutoff.
  if (dense) {
    const cells = new Map<number, Component>();
    for (let p = 0; p < count; p++) {
      if (!deltas[p]) continue;
      const x = p % width, y = Math.floor(p / width);
      const key = Math.floor(y / cellHeight) * Math.ceil(width / cellWidth) + Math.floor(x / cellWidth);
      let cell = cells.get(key); if (!cell) { cell = empty(); cells.set(key, cell); }
      include(cell, x, y, deltas[p]);
    }
    components = [...cells.values()];
  }
  const used = new Set<string>();
  const sx = current.viewportWidth / width, sy = current.viewportHeight / height;
  const regions = components.map(component => {
    const bbox = { x: component.left * sx, y: component.top * sy, width: (component.right - component.left + 1) * sx, height: (component.bottom - component.top + 1) * sy };
    const match = prior.filter(item => !used.has(item.id)).map(item => ({ item, overlap: intersectionOverUnion(item.bbox, bbox) })).sort((a, b) => b.overlap - a.overlap)[0];
    const base = match && match.overlap >= 0.15 ? match.item.id : `change-${Math.round(bbox.x / 8)}-${Math.round(bbox.y / 8)}-${Math.round(bbox.width / 8)}-${Math.round(bbox.height / 8)}`;
    let id = base, suffix = 1; while (used.has(id)) id = `${base}-${suffix++}`; used.add(id);
    return { id, bbox, changedPixels: component.pixels, meanDelta: component.delta / component.pixels };
  });
  return { fraction: count ? changed / count : 0, regions };
}

/** Find local RGB boundaries at two scales. Chroma differences remain visible
 * even at equal luminance; wider probes also find a soft color transition whose
 * adjacent pixels barely differ. The scan is anchored to the media rectangle,
 * and neither probes nor returned patches can leak into neighboring elements. */
export function detailPatches(raster: Raster, bounds?: Box): Box[] {
  const { data, width, height, viewportWidth, viewportHeight } = raster;
  if (width < 1 || height < 1 || data.length !== width * height * 3) return [];
  const sx = viewportWidth / width, sy = viewportHeight / height;
  const area = bounds ?? { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
  const left = Math.max(0, Math.ceil(area.x / sx)), top = Math.max(0, Math.ceil(area.y / sy));
  const right = Math.min(width, Math.floor((area.x + area.width) / sx)), bottom = Math.min(height, Math.floor((area.y + area.height) / sy));
  if (right - left < 3 || bottom - top < 3) return [];
  const stepX = Math.max(1, Math.round(64 / sx)), stepY = Math.max(1, Math.round(64 / sy));
  const strideX = Math.max(1, Math.round(2 / sx)), strideY = Math.max(1, Math.round(2 / sy));
  const colorDistance = (ax: number, ay: number, bx: number, by: number) => {
    const a = (ay * width + ax) * 3, b = (by * width + bx) * 3;
    return Math.max(Math.abs(data[a] - data[b]), Math.abs(data[a + 1] - data[b + 1]), Math.abs(data[a + 2] - data[b + 2]));
  };
  const cells: { x: number; y: number; weight: number; horizontal: number; vertical: number; sharp: boolean }[] = [];
  for (let cellY = top; cellY < bottom; cellY += stepY) for (let cellX = left; cellX < right; cellX += stepX) {
    let weight = 0, peak = 0, sumX = 0, sumY = 0, count = 0, horizontal = 0, vertical = 0, sharp = false;
    for (let y = cellY; y < Math.min(bottom, cellY + stepY); y += strideY) for (let x = cellX; x < Math.min(right, cellX + stepX); x += strideX) {
      const distances = [2, 12].map(radius => {
        const rx = Math.max(1, Math.round(radius / sx)), ry = Math.max(1, Math.round(radius / sy));
        return {
          x: x - rx >= left && x + rx < right ? colorDistance(x - rx, y, x + rx, y) : 0,
          y: y - ry >= top && y + ry < bottom ? colorDistance(x, y - ry, x, y + ry) : 0,
        };
      });
      // Symmetric probes can alias repeating 1px/4px textures. Retain an
      // immediate one-sided neighbor contrast even when both outer colors agree.
      distances[0].x = Math.max(distances[0].x,
        x > left ? colorDistance(x, y, x - 1, y) : 0,
        x + 1 < right ? colorDistance(x, y, x + 1, y) : 0);
      distances[0].y = Math.max(distances[0].y,
        y > top ? colorDistance(x, y, x, y - 1) : 0,
        y + 1 < bottom ? colorDistance(x, y, x, y + 1) : 0);
      const fine = Math.max(distances[0].x, distances[0].y), broad = Math.max(distances[1].x, distances[1].y);
      // A broad gradient needs meaningful color separation, while fine edges
      // need enough contrast to reject small rasterization/noise fluctuations.
      const edge = Math.max(fine >= 20 ? fine : 0, broad >= 28 ? broad * 0.7 : 0);
      if (!edge) continue;
      weight += edge;
      if (edge > peak + 1) { peak = edge; sumX = 0; sumY = 0; count = 0; }
      if (edge >= peak - 1) {
        sumX += x; sumY += y; count++;
        const dominant = fine >= broad * 0.7 ? distances[0] : distances[1];
        horizontal = dominant.x; vertical = dominant.y; sharp = fine >= broad * 0.7;
      }
    }
    if (weight >= 80 && count) cells.push({ x: sumX / count * sx, y: sumY / count * sy, weight, horizontal, vertical, sharp });
  }
  const result: Box[] = [];
  const visible = { x: left * sx, y: top * sy, width: (right - left) * sx, height: (bottom - top) * sy };
  for (const cell of cells.sort((a, b) => b.weight - a.weight || a.y - b.y || a.x - b.x)) {
    const narrow = cell.sharp ? 32 : 64;
    const w = Math.min(cell.horizontal > cell.vertical * 1.5 ? narrow : 96, visible.width);
    const h = Math.min(cell.vertical > cell.horizontal * 1.5 ? narrow : 96, visible.height);
    const box = { x: Math.max(visible.x, Math.min(visible.x + visible.width - w, cell.x - w / 2)), y: Math.max(visible.y, Math.min(visible.y + visible.height - h, cell.y - h / 2)), width: w, height: h };
    if (result.some(existing => intersectionOverUnion(existing, box) >= 0.2)) continue;
    result.push(box); if (result.length >= 12) break;
  }
  return result;
}
