import { join } from "node:path";
import sharp from "sharp";
import { scoreWithJev, type JevOptions } from "./jev";
import { aggregateReport } from "./metrics";
import type { AttentionLabel, AuditConfig, Box, CaptureResult, ProgressCallback, Region, SampleFrame } from "./types";

const GRID = 96;
const MAX_FRAMES = 8;

export function pixelDifference(previous: Uint8Array, current: Uint8Array): number {
  if (previous.length !== current.length || current.length % 3) throw new Error("RGB pixel buffers must have equal lengths.");
  if (!current.length) return 0;
  let changed = 0;
  for (let i = 0; i < current.length; i += 3) {
    if (Math.max(Math.abs(previous[i] - current[i]), Math.abs(previous[i + 1] - current[i + 1]), Math.abs(previous[i + 2] - current[i + 2])) > 25) changed++;
  }
  return changed / (current.length / 3);
}

export function selectFrames(frames: SampleFrame[], limit = MAX_FRAMES): SampleFrame[] {
  if (limit < 2) throw new Error("Frame budget must include the first and last frames.");
  if (frames.length <= limit) return [...frames];
  const selected = new Set([0, frames.length - 1]);
  // Add two strongest visual changes, then cover time gaps rather than frame indices.
  [...frames.keys()].slice(1).sort((a, b) => (frames[b].visualChange ?? 0) - (frames[a].visualChange ?? 0)).slice(0, 2).forEach(index => { if (selected.size < limit) selected.add(index); });
  while (selected.size < limit) {
    let bestIndex = -1, largestGap = -1;
    for (let i = 0; i < frames.length; i++) {
      if (selected.has(i)) continue;
      const gap = Math.min(...[...selected].map(index => Math.abs(frames[index].timestampMs - frames[i].timestampMs)));
      if (gap > largestGap) { largestGap = gap; bestIndex = i; }
    }
    selected.add(bestIndex);
  }
  return [...selected].sort((a, b) => a - b).map(index => frames[index]);
}

function clip(box: Box, frame: SampleFrame): Box | undefined {
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return;
  const x = Math.max(0, box.x), y = Math.max(0, box.y);
  const width = Math.min(frame.width, box.x + box.width) - x;
  const height = Math.min(frame.height, box.y + box.height) - y;
  if (width < 5 || height < 5) return;
  return { x, y, width, height };
}

function overlap(a: Box, b: Box): number {
  const area = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return area / (a.width * a.height + b.width * b.height - area);
}

export function selectRegions(frame: SampleFrame, rgb: Uint8Array): Region[] {
  const candidates: Region[] = [];
  const dom = frame.regions.filter(region => region.type === "dom")
    .map(region => ({ ...region, bbox: clip(region.bbox, frame) }))
    .filter((region): region is Region => !!region.bbox)
    .sort((a, b) => {
      const weight = (region: Region) => Math.sqrt(region.bbox.width * region.bbox.height) * (/^(section|header)$/i.test(region.tag ?? "") ? 0.1 : /^(h[1-3]|button|img|canvas|video)$/i.test(region.tag ?? "") ? 1.5 : 1);
      return weight(b) - weight(a);
    });
  for (const region of dom) {
    if (/^(section|header)$/i.test(region.tag ?? "") && candidates.some(existing => /^(section|header)$/i.test(existing.tag ?? ""))) continue;
    if (!candidates.some(existing => overlap(existing.bbox, region.bbox) > 0.85)) candidates.push(region);
    if (candidates.length === 6) break;
  }
  // Coarse coordinate regions also cover details inside canvas/background imagery.
  // Variance avoids sending blank tiles. IDs stay tied to viewport coordinates.
  const tiles: { region: Region; variance: number }[] = [];
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
    let sum = 0, square = 0;
    for (let y = row * 32; y < (row + 1) * 32; y++) for (let x = col * 32; x < (col + 1) * 32; x++) {
      const i = (y * GRID + x) * 3;
      const value = (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3;
      sum += value; square += value * value;
    }
    const variance = square / 1024 - (sum / 1024) ** 2;
    tiles.push({ variance, region: {
      id: `visual-tile-${row}-${col}`, type: "visual-region", name: `Visual region ${row + 1}.${col + 1}`,
      bbox: { x: col * frame.width / 3, y: row * frame.height / 3, width: frame.width / 3, height: frame.height / 3 },
    } });
  }
  for (const tile of tiles.sort((a, b) => b.variance - a.variance)) {
    if (tile.variance > 25 && !candidates.some(region => overlap(region.bbox, tile.region.bbox) > 0.85)) candidates.push(tile.region);
    if (candidates.length >= 8) break;
  }
  return candidates;
}

function heuristicLabels(frame: SampleFrame, candidates: Region[]): AttentionLabel[] {
  return candidates.map(region => {
    const area = region.bbox.width * region.bbox.height / (frame.width * frame.height);
    const cx = (region.bbox.x + region.bbox.width / 2) / frame.width;
    const cy = (region.bbox.y + region.bbox.height / 2) / frame.height;
    const centrality = Math.max(0, 1 - Math.hypot(cx - 0.5, cy - 0.5));
    return { frameId: frame.id, regionId: region.id, name: region.name, type: region.type, bbox: { ...region.bbox }, score: Math.min(4, Math.sqrt(area) * 4 + centrality), reason: area > 0.12 ? "size" : "position", source: "heuristic" };
  });
}

export async function analyzeCapture(capture: CaptureResult, config: AuditConfig, outputDir: string, onProgress: ProgressCallback = () => {}, options: JevOptions = {}) {
  if (config.analyzer === "jev" && !(options.apiKey ?? process.env.JEV_API_KEY)) throw new Error("JEV_API_KEY is required for Jev analysis.");
  const pixels = new Map<string, Uint8Array>();
  let previousPixels: Uint8Array | undefined;
  capture.events = capture.events.filter(event => event.type !== "visual-change");
  for (const frame of capture.frames) {
    frame.labels = [];
    frame.analysis = "skipped";
    frame.eventIds = frame.eventIds.filter(id => !id.startsWith("visual-change-"));
    const rgb = await sharp(join(outputDir, frame.screenshot)).flatten({ background: "#fff" }).toColourspace("srgb").resize(GRID, GRID, { fit: "fill" }).removeAlpha().raw().toBuffer();
    pixels.set(frame.id, rgb);
    frame.visualChange = previousPixels ? pixelDifference(previousPixels, rgb) : 0;
    if (frame.visualChange >= 0.01) {
      const id = `visual-change-${frame.id}`;
      capture.events.push({ id, type: "visual-change", timestampMs: frame.timestampMs, value: frame.visualChange, detail: "Fraction of downsampled pixels whose maximum RGB-channel change exceeds 25/255." });
      frame.eventIds.push(id);
    }
    previousPixels = rgb;
  }
  const selected = selectFrames(capture.frames);
  let previous: SampleFrame | undefined;
  const models = new Set<string>();
  for (let i = 0; i < selected.length; i++) {
    const frame = selected[i];
    onProgress(`Analyzing sample ${i + 1}/${selected.length} at ${Math.round(frame.timestampMs)} ms`);
    const candidates = selectRegions(frame, pixels.get(frame.id)!);
    frame.regions = [...frame.regions.filter(region => region.type === "dom"), ...candidates.filter(region => region.type === "visual-region")];
    let labels: AttentionLabel[];
    if (config.analyzer === "jev" && candidates.length) {
      const result = await scoreWithJev(frame, candidates, previous, outputDir, options);
      labels = result.labels;
      models.add(result.model);
    } else labels = config.analyzer === "heuristic" ? heuristicLabels(frame, candidates) : [];
    frame.labels = labels.sort((a, b) => b.score - a.score || a.regionId.localeCompare(b.regionId)).slice(0, config.topN);
    frame.analysis = "analyzed";
    previous = frame;
  }
  capture.events.sort((a, b) => a.timestampMs - b.timestampMs);
  const model = config.analyzer === "heuristic" ? "Local geometry heuristic (not Jev)" : [...models].join(", ") || "Jev not called: no visible candidates";
  const report = aggregateReport(capture, selected, model);
  report.notes.push("Visual change is a coarse RGB pixel difference on 96×96 thumbnails; it is not a perceptual similarity score.");
  if (config.analyzer === "heuristic") report.notes.unshift("Heuristic mode uses only region size and viewport position. It does not interpret image content or use Jev.");
  return report;
}
