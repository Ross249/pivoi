import type { SaliencyMap } from "@pivoi/contracts";

/** Self-contained RGBA grid, also embedded in the offline HTML player. */
export function heatPixels(map: SaliencyMap): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(map.values.length * 4);
  let peak = 0, floor = Infinity;
  for (const value of map.values) {
    peak = Math.max(peak, value);
    floor = Math.min(floor, value);
  }
  if (!peak || (peak - floor) / peak <= 1e-6) return pixels;
  const cyan: readonly [number, number, number] = [0x22, 0xd3, 0xee];
  const yellow: readonly [number, number, number] = [0xfa, 0xcc, 0x15];
  const red: readonly [number, number, number] = [0xff, 0x4d, 0x2e];
  for (const [i, value] of map.values.entries()) {
    const ratio = value / peak;
    if (ratio <= 0.07) continue;
    const high = ratio > 0.65;
    const from = high ? yellow : cyan, to = high ? red : yellow;
    const t = high ? (ratio - 0.65) / 0.35 : (ratio - 0.07) / 0.58;
    pixels[4 * i] = from[0] + (to[0] - from[0]) * t;
    pixels[4 * i + 1] = from[1] + (to[1] - from[1]) * t;
    pixels[4 * i + 2] = from[2] + (to[2] - from[2]) * t;
    pixels[4 * i + 3] = 255 * 0.58 * (ratio - 0.07) / 0.93;
  }
  return pixels;
}
