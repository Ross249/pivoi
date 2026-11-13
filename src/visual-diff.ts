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

export interface ColorBoundaryPatch {
  bbox: Box;
  /** Chromatic contrast/support confidence, normalized to 0..1. */
  strength: number;
  /** Radius of the supporting probe in CSS pixels. */
  scale: number;
  /** 0..1: contrast gained by averaging more broadly than the fine probe. */
  smoothness: number;
}

/** Propose color-transition bands independently of DOM/media enumeration.
 * Averaging chromatic pixels at several scales preserves soft, grainy gradients
 * without letting black typography or a grey card overwhelm the color field.
 * Opponent-color differences also retain equal-luminance hue transitions. */
export function colorBoundaryPatches(raster: Raster, bounds?: Box): ColorBoundaryPatch[] {
  const { data, width, height, viewportWidth, viewportHeight } = raster;
  if (width < 1 || height < 1 || viewportWidth <= 0 || viewportHeight <= 0 || data.length !== width * height * 3) return [];
  const sx = viewportWidth / width, sy = viewportHeight / height;
  const area = bounds ?? { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
  if (![sx, sy, area.x, area.y, area.width, area.height].every(Number.isFinite)) return [];
  const left = Math.max(0, Math.ceil(area.x / sx)), top = Math.max(0, Math.ceil(area.y / sy));
  const right = Math.min(width, Math.floor((area.x + area.width) / sx)), bottom = Math.min(height, Math.floor((area.y + area.height) / sy));
  if (right - left < 8 || bottom - top < 8) return [];

  // Integrals make broad probes cost the same as fine probes. Neutral pixels
  // contribute no color: occluding black/white text cannot create a false hue
  // edge merely by changing the amount of background visible in a window.
  const stride = right - left + 1, rows = bottom - top + 1;
  const weights = new Float64Array(stride * rows), redGreen = new Float64Array(stride * rows), blueGreen = new Float64Array(stride * rows), squares = new Float64Array(stride * rows);
  for (let y = top; y < bottom; y++) {
    let w = 0, u = 0, v = 0, squared = 0;
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 3, r = data[i], g = data[i + 1], b = data[i + 2];
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const weight = Math.max(0, Math.min(1, (chroma - 6) / 18));
      w += weight; u += (r - g) * weight; v += (b - g) * weight;
      squared += ((r - g) ** 2 + (b - g) ** 2) * weight;
      const p = (y - top + 1) * stride + x - left + 1;
      weights[p] = weights[p - stride] + w;
      redGreen[p] = redGreen[p - stride] + u;
      blueGreen[p] = blueGreen[p - stride] + v;
      squares[p] = squares[p - stride] + squared;
    }
  }
  const sum = (field: Float64Array, x1: number, y1: number, x2: number, y2: number) => {
    const a = (y1 - top) * stride + x1 - left, b = (y2 - top) * stride + x2 - left;
    return field[b] - field[(y1 - top) * stride + x2 - left] - field[(y2 - top) * stride + x1 - left] + field[a];
  };
  const mean = (x1: number, y1: number, x2: number, y2: number) => {
    const w = sum(weights, x1, y1, x2, y2);
    if (w < (x2 - x1) * (y2 - y1) * 0.35) return undefined;
    const u = sum(redGreen, x1, y1, x2, y2) / w, v = sum(blueGreen, x1, y1, x2, y2) / w;
    return { u, v, variance: Math.max(0, sum(squares, x1, y1, x2, y2) / w - u * u - v * v), coverage: w / ((x2 - x1) * (y2 - y1)) };
  };
  const distance = (u: number, v: number) => Math.max(Math.abs(u), Math.abs(v), Math.abs(u - v));
  const probe = (x: number, y: number, rx: number, ry: number, horizontal: boolean) => {
    // Three parallel strips must agree on the transition direction. This
    // rejects random chromatic texture while tolerating a small occlusion.
    const changes: { u: number; v: number; contrast: number; coverage: number; variance: number }[] = [];
    for (let strip = 0; strip < 3; strip++) {
      const a = Math.round((horizontal ? y - ry : x - rx) + strip * (horizontal ? 2 * ry : 2 * rx) / 3);
      const b = Math.round((horizontal ? y - ry : x - rx) + (strip + 1) * (horizontal ? 2 * ry : 2 * rx) / 3);
      const before = horizontal ? mean(x - rx, a, x, b) : mean(a, y - ry, b, y);
      const after = horizontal ? mean(x, a, x + rx, b) : mean(a, y, b, y + ry);
      if (!before || !after) continue;
      const u = after.u - before.u, v = after.v - before.v;
      changes.push({ u, v, contrast: distance(u, v), coverage: Math.min(before.coverage, after.coverage), variance: (before.variance + after.variance) / 2 });
    }
    if (changes.length < 2) return undefined;
    const u = changes.reduce((n, c) => n + c.u, 0) / changes.length;
    const v = changes.reduce((n, c) => n + c.v, 0) / changes.length;
    const contrast = distance(u, v);
    return {
      contrast,
      coherence: contrast / (changes.reduce((n, c) => n + c.contrast, 0) / changes.length || 1),
      coverage: changes.reduce((n, c) => n + c.coverage, 0) / 3,
      spread: Math.sqrt(changes.reduce((n, c) => n + c.variance, 0) / changes.length),
      agreeing: changes.filter(c => c.contrast >= 12 && c.u * u + c.v * v > 0).length,
    };
  };
  const candidates: { x: number; y: number; strength: number; radius: number; smoothness: number; horizontal: boolean }[] = [];
  const stepX = Math.max(1, Math.round(8 / sx)), stepY = Math.max(1, Math.round(8 / sy));
  for (const radius of [8, 16, 32, 48]) {
    const rx = Math.max(2, Math.round(radius / sx)), ry = Math.max(2, Math.round(radius / sy));
    for (let y = top + ry; y <= bottom - ry; y += stepY) for (let x = left + rx; x <= right - rx; x += stepX) {
      const localX = Math.max(1, Math.round(4 / sx)), localY = Math.max(1, Math.round(4 / sy));
      // Broad evidence surrounding an opaque card cannot label its neutral
      // center. There must be visible color at the proposed attention point.
      if (sum(weights, x - localX, y - localY, x + localX, y + localY) < localX * localY * 4 * 0.35) continue;
      for (const horizontal of [true, false]) {
        const field = probe(x, y, rx, ry, horizontal);
        if (!field || field.contrast < 18 || field.coherence < 0.8 || field.agreeing < 2 || field.contrast < field.spread * 0.65) continue;
        // A multicolored emoji/icon on a neutral card is an image detail, not
        // a background transition. Demand chromatic context beyond the small
        // probe; clipping permits a real gradient exposed along a viewport edge.
        const contextX = Math.max(rx, Math.round(32 / sx)), contextY = Math.max(ry, Math.round(32 / sy));
        const x1 = Math.max(left, x - contextX), x2 = Math.min(right, x + contextX);
        const y1 = Math.max(top, y - contextY), y2 = Math.min(bottom, y + contextY);
        if (sum(weights, x1, y1, x2, y2) < (x2 - x1) * (y2 - y1) * 0.3) continue;
        // Prefer a clear narrow transition to the same contrast spread over a
        // much broader area, without imposing an adjacent-pixel edge threshold.
        const strength = Math.min(1, field.contrast / 160) * field.coherence * field.coverage * (1 - radius / 240);
        const fineRadius = Math.min(8, radius / 2);
        const fine = probe(x, y, Math.max(2, Math.round(fineRadius / sx)), Math.max(2, Math.round(fineRadius / sy)), horizontal);
        const smoothness = fine ? Math.max(0, 1 - fine.contrast / field.contrast) : 0;
        candidates.push({ x: x * sx, y: y * sy, strength, radius, smoothness, horizontal });
      }
    }
  }
  const patches: ColorBoundaryPatch[] = [];
  const visible = { x: left * sx, y: top * sy, width: (right - left) * sx, height: (bottom - top) * sy };
  for (const candidate of candidates.sort((a, b) => b.strength - a.strength || a.y - b.y || a.x - b.x)) {
    // The box must stay at the scale actually examined. Expanding a tiny
    // exposed strip to a 96px patch would label the adjacent menu/card instead.
    let narrow = Math.min(64, candidate.radius * 2), along = candidate.radius * 2;
    const box = () => {
      const w = Math.min(candidate.horizontal ? narrow : along, visible.width), h = Math.min(candidate.horizontal ? along : narrow, visible.height);
      return { x: Math.max(visible.x, Math.min(visible.x + visible.width - w, candidate.x - w / 2)), y: Math.max(visible.y, Math.min(visible.y + visible.height - h, candidate.y - h / 2)), width: w, height: h };
    };
    let bbox = box();
    // Keep a visible band compact when a neutral overlay hides its continuation.
    // Trim along the boundary first, preserving the cross-color comparison.
    while (along > 16 || narrow > 16) {
      const x1 = Math.ceil(bbox.x / sx), x2 = Math.floor((bbox.x + bbox.width) / sx);
      const y1 = Math.ceil(bbox.y / sy), y2 = Math.floor((bbox.y + bbox.height) / sy);
      if (sum(weights, x1, y1, x2, y2) >= (x2 - x1) * (y2 - y1) * 0.65) break;
      if (along > 16) along = Math.max(16, along / 2); else narrow = Math.max(16, narrow / 2);
      bbox = box();
    }
    // The final displayed rectangle, not only its wider supporting probe,
    // must still contain a meaningful transition after clipping or trimming.
    const centerX = Math.round(candidate.x / sx), centerY = Math.round(candidate.y / sy);
    const localX = Math.min(centerX - Math.ceil(bbox.x / sx), Math.floor((bbox.x + bbox.width) / sx) - centerX);
    const localY = Math.min(centerY - Math.ceil(bbox.y / sy), Math.floor((bbox.y + bbox.height) / sy) - centerY);
    if (localX < 2 || localY < 2) continue;
    const local = probe(centerX, centerY, localX, localY, candidate.horizontal);
    if (!local || local.contrast < 12 || local.coherence < 0.8 || local.agreeing < 2 || local.contrast < local.spread * 0.65) continue;
    if (patches.some(patch => intersectionOverUnion(patch.bbox, bbox) >= 0.1 || Math.hypot(patch.bbox.x + patch.bbox.width / 2 - candidate.x, patch.bbox.y + patch.bbox.height / 2 - candidate.y) < 96)) continue;
    patches.push({ bbox, strength: candidate.strength, scale: candidate.radius, smoothness: candidate.smoothness });
    if (patches.length === 12) break;
  }
  return patches;
}
