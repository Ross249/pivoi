import {
  normalizedRatio, pixelCoord, score, type NormalizedRatio, type Point, type Rect,
  type SaliencyMap, type SaliencyWeight, type Score, type Viewport,
} from "@pivoi/contracts";

interface Channel {
  values: readonly SaliencyWeight[];
  weight: SaliencyWeight;
}

export function fuseSaliency(channels: readonly Channel[]): NormalizedRatio[] {
  const length = channels[0]?.values.length ?? 0;
  if (channels.some(channel => channel.values.length !== length)) throw new RangeError("Saliency channels must have identical dimensions");
  if (length === 0) return [];
  const logWeights = channels.map(({ weight }) => weight > 0 ? Math.log(weight) : -Infinity);
  const masses = new Float64Array(length);
  masses.fill(-Infinity);
  let max = -Infinity;
  for (let i = 0; i < length; i++) {
    let mass = -Infinity;
    for (const [index, channel] of channels.entries()) {
      const value = channel.values[i] ?? 0;
      const weight = logWeights[index] ?? -Infinity;
      if (value === 0 || weight === -Infinity) continue;
      const log = Math.log(value) + weight;
      const high = Math.max(mass, log);
      mass = high + Math.log1p(Math.exp(Math.min(mass, log) - high));
    }
    masses[i] = mass;
    max = Math.max(max, mass);
  }
  if (max === -Infinity) return Array.from({ length }, () => normalizedRatio(1 / length));
  const adjusted = masses.map(value => Math.exp(value - max));
  const total = adjusted.reduce((sum, value) => sum + value, 0);
  return Array.from(adjusted, value => normalizedRatio(value / total));
}

export function entropy(values: readonly NormalizedRatio[]): Score {
  if (values.length < 2) return score(0);
  let bits = 0;
  for (const probability of values) {
    if (probability > 0) bits -= probability * Math.log2(probability);
  }
  return score(Math.max(0, Math.min(Math.log2(values.length), bits)));
}

export function peakPoint(map: SaliencyMap, viewport: Viewport): Point {
  let index = 0;
  let value = -Infinity;
  for (const [i, probability] of map.values.entries()) {
    if (probability > value) {
      value = probability;
      index = i;
    }
  }
  return {
    x: pixelCoord((index % map.columns + 0.5) * viewport.width / map.columns),
    y: pixelCoord((Math.floor(index / map.columns) + 0.5) * viewport.height / map.rows),
  };
}

export function saliencyInRect(map: SaliencyMap, area: Rect, viewport: Viewport): NormalizedRatio {
  const x1 = Math.max(0, Math.floor(area.x / viewport.width * map.columns));
  const x2 = Math.min(map.columns, Math.ceil((area.x + area.width) / viewport.width * map.columns));
  const y1 = Math.max(0, Math.floor(area.y / viewport.height * map.rows));
  const y2 = Math.min(map.rows, Math.ceil((area.y + area.height) / viewport.height * map.rows));
  if (!area.width || !area.height || x1 >= x2 || y1 >= y2) return normalizedRatio(0);
  let localPeak = 0;
  let total = 0;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const value = map.values[y * map.columns + x] ?? 0;
      localPeak = Math.max(localPeak, value);
      total += value;
    }
  }
  const globalPeak = map.values.reduce((best, current) => Math.max(best, current), 0);
  if (globalPeak === 0) return normalizedRatio(0);
  return normalizedRatio(Math.min(1, (0.75 * localPeak + 0.25 * total / ((x2 - x1) * (y2 - y1))) / globalPeak));
}
