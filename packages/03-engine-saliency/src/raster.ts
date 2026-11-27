import {
  normalizedRatio,
  pixelCoord,
  saliencyWeight,
  type CapturedFrame,
  type ChangeMap,
  type FrameDelta,
  type LayoutShift,
  type NormalizedRatio,
  type Point,
  type SaliencyWeight,
  type Viewport,
} from "@pivoi/contracts";

interface Grid {
  columns: number;
  rows: number;
  pixelWidth: number;
  pixelHeight: number;
}
interface Raster extends Grid {
  data: Buffer;
}
interface Channels {
  staticValues: SaliencyWeight[];
  motion: SaliencyWeight[];
  shift: SaliencyWeight[];
  motionPeak: NormalizedRatio;
  staticPeak: NormalizedRatio;
  change: NormalizedRatio;
  motionPoint: Point | null;
  changeMap: ChangeMap;
}

export async function decodeRaster(frame: CapturedFrame, viewport: Viewport): Promise<Raster> {
  const { default: sharp } = await import("sharp");
  const columns = 36;
  const rows = Math.max(12, Math.min(48, Math.round((viewport.height / viewport.width) * columns)));
  const pixelWidth = columns * 5;
  const pixelHeight = rows * 5;
  const data = await sharp(Buffer.from(frame.png, "base64"), { limitInputPixels: 13_000_000 })
    .resize(pixelWidth, pixelHeight, { fit: "fill" })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer();
  return { columns, rows, pixelWidth, pixelHeight, data };
}

export function createFrameComparator(): FrameDelta {
  const sharpPromise = import("sharp");
  const cache = new Map<string, { columns: number; rows: number; data: Buffer }>();
  async function sample(png: string, columns: number, rows: number): Promise<Buffer> {
    const key = `${columns}x${rows}:${png}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit.data;
    }
    const { default: sharp } = await sharpPromise;
    const data = await sharp(Buffer.from(png, "base64"), { limitInputPixels: 13_000_000 })
      .resize(columns * 2, rows * 2, { fit: "fill", kernel: "linear" })
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer();
    cache.set(key, { columns, rows, data });
    if (cache.size > 4) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return data;
  }
  return async (previousPng, currentPng, viewport) => {
    if (previousPng === currentPng) return { mean: normalizedRatio(0), peak: normalizedRatio(0) };
    const columns = 36;
    const rows = Math.max(12, Math.min(48, Math.round((viewport.height / viewport.width) * columns)));
    const width = columns * 2;
    const height = rows * 2;
    const [previous, current] = await Promise.all([
      sample(previousPng, columns, rows),
      sample(currentPng, columns, rows),
    ]);
    const cells = new Float64Array(columns * rows);
    let total = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        const delta = difference(current, i, previous, i);
        if (!delta) continue;
        total += delta;
        const cell = (y >> 1) * columns + (x >> 1);
        cells[cell] = (cells[cell] ?? 0) + delta;
      }
    }
    let peak = 0;
    for (const cell of cells) peak = Math.max(peak, cell / 4);
    return {
      mean: normalizedRatio(Math.min(1, total / (width * height))),
      peak: normalizedRatio(Math.min(1, peak)),
    };
  };
}

function difference(a: Buffer, i: number, b: Buffer, j: number): number {
  return (
    (Math.abs((a[i] ?? 0) - (b[j] ?? 0)) +
      Math.abs((a[i + 1] ?? 0) - (b[j + 1] ?? 0)) +
      Math.abs((a[i + 2] ?? 0) - (b[j + 2] ?? 0))) /
    765
  );
}

export function channels(
  raster: Raster,
  previous: Raster | undefined,
  shifts: readonly LayoutShift[],
  viewport: Viewport,
): Channels {
  const { columns, rows, pixelWidth, pixelHeight, data } = raster;
  const staticSum = new Float64Array(columns * rows);
  const motionSum = new Float64Array(columns * rows);
  const motionHeatSqSum = new Float64Array(columns * rows);
  const shiftValues = new Float64Array(columns * rows);
  for (let y = 0; y < pixelHeight; y++) {
    for (let x = 0; x < pixelWidth; x++) {
      const i = (y * pixelWidth + x) * 3;
      const j = Math.floor(y / 5) * columns + Math.floor(x / 5);
      const r = data[i] ?? 0,
        g = data[i + 1] ?? 0,
        b = data[i + 2] ?? 0;
      const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
      const horizontal = x + 1 < pixelWidth ? difference(data, i, data, i + 3) : 0;
      const vertical = y + 1 < pixelHeight ? difference(data, i, data, i + pixelWidth * 3) : 0;
      staticSum[j] = (staticSum[j] ?? 0) + Math.max(horizontal, vertical) * 0.78 + chroma ** 3 * 0.22;
      if (previous) {
        const delta = difference(data, i, previous.data, i);
        if (!delta) continue;
        motionSum[j] = (motionSum[j] ?? 0) + delta;
        const prevR = previous.data[i] ?? 0;
        const prevG = previous.data[i + 1] ?? 0;
        const prevB = previous.data[i + 2] ?? 0;
        const pairLuma = (0.2126 * (r + prevR) + 0.7152 * (g + prevG) + 0.0722 * (b + prevB)) / 2;
        const gain = Math.max(1, Math.min(1.5, 64 / (16 + pairLuma)));
        const heat = delta * gain;
        motionHeatSqSum[j] = (motionHeatSqSum[j] ?? 0) + heat * heat;
      }
    }
  }

  for (const shift of shifts) {
    for (const source of shift.sources) {
      for (const rect of [source.previous, source.current]) {
        const x1 = Math.max(0, Math.floor((rect.x / viewport.width) * columns));
        const y1 = Math.max(0, Math.floor((rect.y / viewport.height) * rows));
        const x2 = Math.min(columns, Math.ceil(((rect.x + rect.width) / viewport.width) * columns));
        const y2 = Math.min(rows, Math.ceil(((rect.y + rect.height) / viewport.height) * rows));
        for (let y = y1; y < y2; y++) {
          for (let x = x1; x < x2; x++) {
            const index = y * columns + x;
            shiftValues[index] = Math.max(shiftValues[index] ?? 0, shift.score);
          }
        }
      }
    }
  }

  let peak = 0,
    peakIndex = 0,
    staticPeak = 0,
    change = 0;
  const staticValues = Array.from(staticSum, (value, index) => {
    staticPeak = Math.max(staticPeak, value / 25);
    const bias = 1.05 - Math.abs(((index % columns) + 0.5) / columns - 0.44) * 0.24;
    return saliencyWeight((value / 25) ** 1.6 * bias);
  });
  const motion = Array.from(motionSum, (value, index) => {
    const mean = value / 25;
    change += mean;
    if (mean > peak) {
      peak = mean;
      peakIndex = index;
    }
    return saliencyWeight(Math.sqrt((motionHeatSqSum[index] ?? 0) / 25));
  });
  return {
    staticValues,
    motion,
    shift: Array.from(shiftValues, (value) => saliencyWeight(value)),
    changeMap: {
      columns,
      rows,
      values: Array.from(motionSum, (value) => normalizedRatio(Math.min(1, value / 25))),
    },
    motionPeak: normalizedRatio(Math.min(1, peak)),
    staticPeak: normalizedRatio(Math.min(1, staticPeak)),
    change: normalizedRatio(Math.min(1, change / motion.length)),
    motionPoint:
      peak > 0
        ? {
            x: pixelCoord((((peakIndex % columns) + 0.5) / columns) * viewport.width),
            y: pixelCoord(((Math.floor(peakIndex / columns) + 0.5) / rows) * viewport.height),
          }
        : null,
  };
}
