import { hitTest } from "@pivoi/core-math";
import {
  score, type Anomaly, type CaptureBundle, type CapturedFrame, type DomNode, type SaliencyFrame, type Score,
} from "@pivoi/contracts";

function lab(color: string): [number, number, number] | undefined {
  const parts = color.match(/[\d.]+/gu)?.map(Number);
  if (!parts || parts.length < 3 || parts[3] === 0) return;
  const linear = (component: number) => {
    const value = component / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [linear(parts[0] ?? 0), linear(parts[1] ?? 0), linear(parts[2] ?? 0)] as const;
  const convert = (value: number) => value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
  const x = convert((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = convert(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = convert((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function labDelta(a: string, b: string): number {
  const left = lab(a), right = lab(b);
  if (!left || !right) return 0;
  return Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
}

function styleDeltas(
  nodes: readonly DomNode[],
  previous: readonly DomNode[],
  record: (code: Anomaly["code"], node: DomNode, amount: number) => void,
  recordStatic: (code: Anomaly["code"], node: DomNode, amount: number) => void,
): void {
  const sections = nodes.filter(node => node.role === "section").sort((a, b) => a.rect.y - b.rect.y);
  const old = new Map(previous.map(node => [node.selector, node]));
  for (const node of sections) {
    const before = old.get(node.selector);
    if (!before) continue;
    const difference = labDelta(before.background, node.background);
    if (difference >= 18) record("SECTION_COLOR_DISCONTINUITY", node, difference);
  }
  const gaps = sections.flatMap((current, i) => {
    const before = sections[i - 1];
    if (!before || current.rect.y < before.rect.y + before.rect.height
      || current.rect.x >= before.rect.x + before.rect.width || before.rect.x >= current.rect.x + current.rect.width) return [];
    const difference = labDelta(before.background, current.background);
    if (difference >= 18) recordStatic("SECTION_COLOR_DISCONTINUITY", current, difference);
    return [current.rect.y - before.rect.y - before.rect.height];
  });
  if (gaps.length >= 2) {
    const mean = gaps.reduce((total, gap) => total + gap, 0) / gaps.length;
    const variation = Math.sqrt(gaps.reduce((total, gap) => total + (gap - mean) ** 2, 0) / gaps.length);
    const last = sections.at(-1);
    if (last && variation >= 35) recordStatic("SECTION_SPACING_DISCONTINUITY", last, variation);
  }
}

export function detectAnomalies(
  bundle: CaptureBundle, frame: CapturedFrame, prior: CapturedFrame | undefined,
  sense: Omit<SaliencyFrame, "anomalies">, earlier: SaliencyFrame | undefined,
  seenStatic?: Map<string, Score>,
): Anomaly[] {
  const out: Anomaly[] = [];
  const nodes = frame.dom?.nodes ?? [];
  const previous = prior?.dom?.nodes ?? [];
  const record = (code: Anomaly["code"], node: DomNode | undefined, amount: number) => {
    out.push({ code, frameId: frame.id, timestampMs: frame.timestampMs, selector: node?.selector ?? null, magnitude: score(amount) });
  };
  const recordStatic = (code: Anomaly["code"], node: DomNode, amount: number) => {
    const key = `${code}:${node.selector}`;
    const lastAmount = seenStatic?.get(key);
    if (lastAmount !== undefined && Math.abs(lastAmount - amount) < 10) return;
    seenStatic?.set(key, score(amount));
    record(code, node, amount);
  };

  if (prior && earlier) {
    const entropyJump = Math.abs(sense.entropy - earlier.entropy);
    const skeletons = previous.filter(node => node.role === "skeleton");
    if (skeletons.length > 0 && nodes.length > 0 && !nodes.some(node => node.role === "skeleton") && entropyJump >= 0.35) {
      record("SKELETON_TOPOLOGY_MISMATCH", nodes.find(node => node.role === "banner" || node.role === "image"), entropyJump);
    }
    const hasFontSwap = bundle.events.some(event => event.kind === "FONT_SWAP"
      && event.timestampMs >= prior.timestampMs - 28 && event.timestampMs <= frame.timestampMs + 28);
    if (hasFontSwap && sense.change >= 0.008) {
      const old = new Map(previous.map(node => [node.selector, node]));
      const changed = nodes.find(node => {
        if (!["heading", "text", "button"].includes(node.role)) return false;
        const earlier = old.get(node.selector);
        return earlier && (Math.abs(node.rect.x - earlier.rect.x) + Math.abs(node.rect.y - earlier.rect.y)
          + Math.abs(node.rect.width - earlier.rect.width) + Math.abs(node.rect.height - earlier.rect.height)) >= 5;
      });
      record("FONT_SWAP", changed ?? nodes.find(node => node.role === "heading"), sense.change);
    }
  }
  styleDeltas(nodes, previous, record, recordStatic);

  const point = sense.motionPoint;
  const viewport = bundle.viewport;
  if (prior && point && sense.change < 0.17 && sense.motionPeak >= 0.22
    && (point.x < viewport.width * 0.23 || point.x > viewport.width * 0.77)
    && (point.y < viewport.height * 0.23 || point.y > viewport.height * 0.77)) {
    record("PERIPHERAL_MOTION_DISTRACTION", hitTest(nodes, point), sense.motionPeak);
  }
  return out;
}
