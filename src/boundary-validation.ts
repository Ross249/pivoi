import type { Box } from "./types";
import type { Raster } from "./visual-diff";

export interface BoundaryPixels { contrast: number; chromaticCoverage: number; axis: "x" | "y" }

/** Validate the model's returned rectangle without moving any of its edges.
 * Opponent colors ignore neutral typography. Parallel strips must contain a
 * coherent transition stronger than their chromatic texture. */
export function validateBoundaryPixels(raster: Raster, box: Box): BoundaryPixels | undefined {
  const { width, height, viewportWidth, viewportHeight, data } = raster;
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return;
  const left = Math.max(0, Math.floor(box.x / viewportWidth * width));
  const top = Math.max(0, Math.floor(box.y / viewportHeight * height));
  const right = Math.min(width, Math.ceil((box.x + box.width) / viewportWidth * width));
  const bottom = Math.min(height, Math.ceil((box.y + box.height) / viewportHeight * height));
  if (right - left < 4 || bottom - top < 4) return;
  const mean = (x1: number, y1: number, x2: number, y2: number) => {
    let u = 0, v = 0, squared = 0, colored = 0, total = 0;
    const step = Math.max(1, Math.ceil(Math.sqrt((x2 - x1) * (y2 - y1) / 4096)));
    for (let y = y1; y < y2; y += step) for (let x = x1; x < x2; x += step) {
      const i = (y * width + x) * 3, r = data[i], g = data[i + 1], b = data[i + 2];
      total++;
      if (Math.max(r, g, b) - Math.min(r, g, b) < 12) continue;
      const a = r - g, c = b - g;
      u += a; v += c; squared += a * a + c * c; colored++;
    }
    if (!total || colored / total < 0.6) return;
    u /= colored; v /= colored;
    return { u, v, variance: Math.max(0, squared / colored - u * u - v * v), coverage: colored / total };
  };
  const norm = (u: number, v: number) => Math.max(Math.abs(u), Math.abs(v), Math.abs(u - v));
  const accepted: BoundaryPixels[] = [];
  for (const axis of ["x", "y"] as const) {
    const horizontal = axis === "x";
    const middle = Math.floor(horizontal ? (left + right) / 2 : (top + bottom) / 2);
    const strips = [];
    for (let i = 0; i < 3; i++) {
      const start = Math.floor((horizontal ? top : left) + (horizontal ? bottom - top : right - left) * i / 3);
      const end = Math.floor((horizontal ? top : left) + (horizontal ? bottom - top : right - left) * (i + 1) / 3);
      const a = horizontal ? mean(left, start, middle, end) : mean(start, top, end, middle);
      const b = horizontal ? mean(middle, start, right, end) : mean(start, middle, end, bottom);
      if (a && b) strips.push({ u: b.u - a.u, v: b.v - a.v, variance: (a.variance + b.variance) / 2, coverage: Math.min(a.coverage, b.coverage) });
    }
    if (strips.length < 2) continue;
    const u = strips.reduce((s, p) => s + p.u, 0) / strips.length;
    const v = strips.reduce((s, p) => s + p.v, 0) / strips.length;
    const contrast = norm(u, v);
    const coherence = contrast / (strips.reduce((s, p) => s + norm(p.u, p.v), 0) / strips.length || 1);
    const noise = Math.sqrt(strips.reduce((s, p) => s + p.variance, 0) / strips.length);
    const agreeing = strips.filter(p => norm(p.u, p.v) >= 8 && p.u * u + p.v * v > 0).length;
    const chromaticCoverage = strips.reduce((s, p) => s + p.coverage, 0) / 3;
    if (contrast >= 12 && coherence >= 0.8 && contrast >= noise * 0.65 && agreeing >= 2 && chromaticCoverage >= 0.8) {
      accepted.push({ contrast, axis, chromaticCoverage });
    }
  }
  return accepted.sort((a, b) => b.contrast - a.contrast)[0];
}
