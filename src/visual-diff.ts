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

/** Find compact image detail using local edge contrast. These are candidate
 * patches, not claims that an entire hero/image attracts attention. */
export function detailPatches(raster: Raster, bounds?: Box): Box[] {
  const { data, width, height, viewportWidth, viewportHeight } = raster;
  const sx = viewportWidth / width, sy = viewportHeight / height;
  const stepX = Math.max(8, Math.round(64 / sx)), stepY = Math.max(8, Math.round(64 / sy));
  const cells: { x: number; y: number; weight: number; peak: number }[] = [];
  for (let top = 2; top < height - 1; top += stepY) for (let left = 2; left < width - 1; left += stepX) {
    let weight = 0, peak = 0, peakX = left, peakY = top;
    for (let y = top; y < Math.min(height - 1, top + stepY); y += 2) for (let x = left; x < Math.min(width - 1, left + stepX); x += 2) {
      const cssX = x * sx, cssY = y * sy;
      if (bounds && (cssX < bounds.x || cssY < bounds.y || cssX >= bounds.x + bounds.width || cssY >= bounds.y + bounds.height)) continue;
      const p = (y * width + x) * 3;
      let edge = 0;
      for (let c = 0; c < 3; c++) edge = Math.max(edge, Math.abs(data[p + c] - data[p - 3 + c]), Math.abs(data[p + c] - data[p - 6 + c]), Math.abs(data[p + c] - data[p - width * 3 + c]), Math.abs(data[p + c] - data[p - width * 6 + c]));
      if (edge >= 16) weight += edge;
      if (edge > peak) { peak = edge; peakX = x; peakY = y; }
    }
    if (weight >= 80) cells.push({ x: peakX * sx, y: peakY * sy, weight, peak });
  }
  const result: Box[] = [];
  for (const cell of cells.sort((a, b) => b.weight - a.weight || b.peak - a.peak)) {
    const area = bounds ?? { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
    const w = Math.min(128, area.width), h = Math.min(128, area.height);
    const box = { x: Math.max(area.x, Math.min(area.x + area.width - w, cell.x - w / 2)), y: Math.max(area.y, Math.min(area.y + area.height - h, cell.y - h / 2)), width: w, height: h };
    if (result.some(existing => intersectionOverUnion(existing, box) > 0.2)) continue;
    result.push(box); if (result.length >= 12) break;
  }
  return result;
}
