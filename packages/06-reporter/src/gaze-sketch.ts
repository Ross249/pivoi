import type { DeviceReport, FrameId, Point } from "@pivoi/contracts";

interface GazeSketchElement {
  readonly tag: "path" | "circle";
  readonly attrs: Readonly<Record<string, string>>;
}

interface GazeSketchGroup {
  readonly role:
    | "segment-history"
    | "segment-active"
    | "node-history"
    | "node-history-hijack"
    | "node-active"
    | "node-active-hijack";
  readonly attrs: Readonly<Record<string, string>>;
  readonly elements: readonly GazeSketchElement[];
}

interface GazeSketchScene {
  readonly paths: readonly GazeSketchGroup[];
  readonly nodes: readonly GazeSketchGroup[];
}

interface FilmstripMarkInput {
  readonly previous?: Point;
  readonly current: Point;
  readonly hijack: boolean;
}

interface FilmstripMarkPaths {
  readonly badge: string;
  readonly halo?: string;
  readonly ribbon?: string;
  readonly arrow?: string;
}

/** Self-contained deterministic hand-drawn gaze scanpath generator, also embedded in the offline HTML player. */
export function buildGazeSketch(report: DeviceReport, frameId: FrameId): GazeSketchScene {
  const { frames, viewport } = report;
  const frameIndex = frames.findIndex(entry => entry.frameId === frameId);
  if (frameIndex < 0) return { paths: [], nodes: [] };

  const hijacked = new Set(report.hijacks.map(event => event.frameId));
  const scale = viewport.width / (report.device === "mobile" ? 245 : 740);
  const gazeColor = "#ffb938";
  const hijackColor = "#ff5468";
  const ink = "#191a18";
  const paper = "#fffdf7";

  const valid = (point: Point | undefined): point is Point =>
    point !== undefined &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.y >= 0 &&
    point.x <= viewport.width &&
    point.y <= viewport.height;

  const hash = (seed: number): number => {
    const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
    return (value - Math.floor(value)) * 2 - 1;
  };

  const fmt = (value: number): string => {
    const rounded = Math.round(value * 100) / 100;
    return String(rounded === 0 ? 0 : rounded);
  };

  interface XY {
    readonly x: number;
    readonly y: number;
  }

  const catmull = (pts: readonly XY[], closed: boolean): string => {
    const first = pts[0];
    const count = pts.length;
    if (!first || count < 2) return "";
    let d = "M" + fmt(first.x) + " " + fmt(first.y);
    const segments = closed ? count : count - 1;
    for (let i = 0; i < segments; i++) {
      const p0 = pts[(i - 1 + count) % count] ?? first;
      const p1 = pts[i % count] ?? first;
      const p2 = pts[(i + 1) % count] ?? first;
      const p3 = pts[(i + 2) % count] ?? first;
      const u0 = !closed && i === 0 ? p1 : p0;
      const u3 = !closed && i === count - 2 ? p2 : p3;
      const c1x = p1.x + (p2.x - u0.x) / 6;
      const c1y = p1.y + (p2.y - u0.y) / 6;
      const c2x = p2.x - (u3.x - p1.x) / 6;
      const c2y = p2.y - (u3.y - p1.y) / 6;
      d += " C" + fmt(c1x) + " " + fmt(c1y) + " " + fmt(c2x) + " " + fmt(c2y) + " " + fmt(p2.x) + " " + fmt(p2.y);
    }
    return closed ? d + "Z" : d;
  };

  const handLoop = (cx: number, cy: number, radius: number, seed: number, sweepDeg: number, jitter: number): string => {
    const start = hash(seed) * 0.68 - 0.52;
    const sweep = (sweepDeg * Math.PI) / 180;
    const closed = sweepDeg <= 360;
    const steps = closed ? 9 : Math.max(10, Math.round(sweepDeg / 32));
    const count = closed ? steps : steps + 1;
    const a1 = jitter * (0.5 + 0.45 * Math.abs(hash(seed + 1)));
    const a2 = jitter * 0.45 * hash(seed + 2);
    const phase1 = hash(seed + 3) * Math.PI;
    const phase2 = hash(seed + 4) * Math.PI;
    const tilt = 1 + jitter * 0.36 * hash(seed + 5);
    const pts: XY[] = [];
    for (let i = 0; i < count; i++) {
      const t = i / steps;
      const angle = start + t * sweep;
      const spiral = closed ? 1 : 1 + (t - 0.5) * jitter * 0.72;
      const mod = (1 + a1 * Math.cos(angle + phase1) + a2 * Math.sin(2 * angle + phase2)) * spiral;
      pts.push({
        x: cx + Math.cos(angle) * radius * mod * tilt,
        y: cy + Math.sin(angle) * radius * mod / Math.sqrt(tilt),
      });
    }
    return catmull(pts, closed);
  };

  const handLine = (x1: number, y1: number, x2: number, y2: number, seed: number, bend: number): string => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return "M" + fmt(x1) + " " + fmt(y1) + "L" + fmt(x2) + " " + fmt(y2);
    const nx = -dy / len;
    const ny = dx / len;
    const offset = bend * len * hash(seed);
    return "M" + fmt(x1) + " " + fmt(y1) + " Q" + fmt((x1 + x2) / 2 + nx * offset) + " " +
      fmt((y1 + y2) / 2 + ny * offset) + " " + fmt(x2) + " " + fmt(y2);
  };

  const handChevron = (tipX: number, tipY: number, ux: number, uy: number, size: number, seed: number): string => {
    const angle = Math.atan2(uy, ux);
    const spread1 = 2.5 + 0.07 * hash(seed);
    const spread2 = 2.5 + 0.07 * hash(seed + 1);
    const len1 = size * (0.94 + 0.11 * hash(seed + 2));
    const len2 = size * (0.94 + 0.11 * hash(seed + 3));
    const w1x = tipX + Math.cos(angle + spread1) * len1;
    const w1y = tipY + Math.sin(angle + spread1) * len1;
    const w2x = tipX + Math.cos(angle - spread2) * len2;
    const w2y = tipY + Math.sin(angle - spread2) * len2;
    const m1x = (w1x + tipX) / 2 - uy * size * 0.07;
    const m1y = (w1y + tipY) / 2 + ux * size * 0.07;
    const m2x = (w2x + tipX) / 2 + uy * size * 0.07;
    const m2y = (w2y + tipY) / 2 - ux * size * 0.07;
    return "M" + fmt(w1x) + " " + fmt(w1y) + " Q" + fmt(m1x) + " " + fmt(m1y) + " " + fmt(tipX) + " " + fmt(tipY) +
      " Q" + fmt(m2x) + " " + fmt(m2y) + " " + fmt(w2x) + " " + fmt(w2y);
  };

  const handSparkStar = (cx: number, cy: number, outerR: number, innerR: number, seed: number): string => {
    const axes: readonly [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    const diags: readonly [number, number][] = [[1, -1], [1, 1], [-1, 1], [-1, -1]];
    const tips: XY[] = axes.map(([dx, dy], i) => {
      const len = outerR * (0.96 + 0.08 * hash(seed + i));
      const sway = outerR * 0.035 * hash(seed + 8 + i);
      return { x: cx + dx * len - dy * sway, y: cy + dy * len + dx * sway };
    });
    const first = tips[0];
    if (!first) return "";
    let d = "M" + fmt(first.x) + " " + fmt(first.y);
    for (let i = 0; i < 4; i++) {
      const next = tips[(i + 1) % 4] ?? first;
      const diag = diags[i];
      if (!diag) continue;
      const ctrl = innerR * (0.93 + 0.11 * hash(seed + 16 + i));
      d += " Q" + fmt(cx + diag[0] * ctrl) + " " + fmt(cy + diag[1] * ctrl) + " " + fmt(next.x) + " " + fmt(next.y);
    }
    return d + "Z";
  };

  const handDiamond = (cx: number, cy: number, radius: number, seed: number): string => {
    const pts: readonly XY[] = [
      { x: cx + radius * 0.04 * hash(seed), y: cy - radius * (1.05 + 0.05 * hash(seed + 1)) },
      { x: cx + radius * (1 + 0.05 * hash(seed + 2)), y: cy + radius * 0.04 * hash(seed + 3) },
      { x: cx + radius * 0.04 * hash(seed + 4), y: cy + radius * (1.05 + 0.05 * hash(seed + 5)) },
      { x: cx - radius * (1 + 0.05 * hash(seed + 6)), y: cy + radius * 0.04 * hash(seed + 7) },
    ];
    const first = pts[0];
    if (!first) return "";
    let d = "M" + fmt(first.x) + " " + fmt(first.y);
    for (let i = 0; i < 4; i++) {
      const a = pts[i] ?? first;
      const b = pts[(i + 1) % 4] ?? first;
      const mx = (a.x + b.x) / 2 + (cx - (a.x + b.x) / 2) * 0.12;
      const my = (a.y + b.y) / 2 + (cy - (a.y + b.y) / 2) * 0.12;
      d += " Q" + fmt(mx) + " " + fmt(my) + " " + fmt(b.x) + " " + fmt(b.y);
    }
    return d + "Z";
  };

  interface SaccadeGeometry {
    readonly path: string;
    readonly ribbon: (baseWidth: number) => string;
    readonly endX: number;
    readonly endY: number;
    readonly arrUx: number;
    readonly arrUy: number;
    readonly midX: number;
    readonly midY: number;
    readonly midUx: number;
    readonly midUy: number;
    readonly dist: number;
    readonly effectiveLen: number;
  }

  const handSaccade = (
    p0: Point,
    p1: Point,
    seed: number,
    isHijack: boolean,
    trimStart: number,
    trimEnd: number,
  ): SaccadeGeometry | null => {
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const dist = Math.hypot(dx, dy);
    const effectiveLen = dist - trimStart - trimEnd;
    if (effectiveLen <= 2 * scale || dist < 1e-3) return null;

    const ux = dx / dist;
    const uy = dy / dist;
    const nx = -uy;
    const ny = ux;
    let bow = isHijack
      ? Math.min(60 * scale, Math.max(16 * scale, dist * (0.21 + 0.03 * hash(seed))))
      : Math.min(28 * scale, Math.max(5.5 * scale, dist * (0.075 + 0.025 * hash(seed))));
    const centerMidX = (p0.x + p1.x) / 2;
    const centerMidY = (p0.y + p1.y) / 2;
    const margin = 16 * scale;
    if (
      centerMidX + nx * bow < margin ||
      centerMidX + nx * bow > viewport.width - margin ||
      centerMidY + ny * bow < margin ||
      centerMidY + ny * bow > viewport.height - margin
    ) {
      bow = -bow;
    }

    const b1 = bow * (0.88 + 0.14 * hash(seed + 1));
    const b2 = bow * (1.06 + 0.14 * hash(seed + 2));
    const c1x = p0.x + dx * (0.31 + 0.03 * hash(seed + 3)) + nx * b1;
    const c1y = p0.y + dy * (0.31 + 0.03 * hash(seed + 3)) + ny * b1;
    const c2x = p0.x + dx * (0.69 + 0.03 * hash(seed + 4)) + nx * b2;
    const c2y = p0.y + dy * (0.69 + 0.03 * hash(seed + 4)) + ny * b2;

    const startDx = c1x - p0.x;
    const startDy = c1y - p0.y;
    const startLen = Math.hypot(startDx, startDy) || 1;
    const startTrim = Math.min(trimStart, dist * 0.25);
    const sx = p0.x + (startDx / startLen) * startTrim;
    const sy = p0.y + (startDy / startLen) * startTrim;

    const endDx = p1.x - c2x;
    const endDy = p1.y - c2y;
    const endLen = Math.hypot(endDx, endDy) || 1;
    const arrUx = endDx / endLen;
    const arrUy = endDy / endLen;
    const endTrim = Math.min(trimEnd, dist * 0.35);
    const ex = p1.x - arrUx * endTrim;
    const ey = p1.y - arrUy * endTrim;

    const cubicPt = (t: number): XY => {
      const mt = 1 - t;
      return {
        x: mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * ex,
        y: mt * mt * mt * sy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ey,
      };
    };

    const cubicTan = (t: number): { ux: number; uy: number } => {
      const mt = 1 - t;
      const tx = 3 * mt * mt * (c1x - sx) + 6 * mt * t * (c2x - c1x) + 3 * t * t * (ex - c2x);
      const ty = 3 * mt * mt * (c1y - sy) + 6 * mt * t * (c2y - c1y) + 3 * t * t * (ey - c2y);
      const len = Math.hypot(tx, ty) || 1;
      return { ux: tx / len, uy: ty / len };
    };

    const wobbleAmp = Math.min(2.5 * scale, dist * 0.0085);
    const phase = hash(seed + 11) * 2.2;
    const organicPt = (t: number): { x: number; y: number; ux: number; uy: number } => {
      const pt = cubicPt(t);
      const tan = cubicTan(t);
      const wob = wobbleAmp * Math.sin(t * Math.PI * 2 + phase) * Math.sin(t * Math.PI);
      return { x: pt.x - tan.uy * wob, y: pt.y + tan.ux * wob, ux: tan.ux, uy: tan.uy };
    };

    const knots = [0, 0.25, 0.5, 0.75, 1].map(organicPt);
    const mid = knots[2] ?? organicPt(0.5);

    const ribbon = (baseWidth: number): string => {
      const steps = 18;
      const left: XY[] = [];
      const right: XY[] = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const sample = organicPt(t);
        const pressure = 0.56 + 0.44 * Math.sin(Math.pow(t, 0.85) * Math.PI) + 0.22 * t;
        const half = (baseWidth * pressure) / 2;
        left.push({ x: sample.x - sample.uy * half, y: sample.y + sample.ux * half });
        right.push({ x: sample.x + sample.uy * half, y: sample.y - sample.ux * half });
      }
      const head = left[0];
      if (!head) return "";
      let d = "M" + fmt(head.x) + " " + fmt(head.y);
      for (let i = 1; i < left.length; i++) {
        const pt = left[i];
        if (pt) d += " L" + fmt(pt.x) + " " + fmt(pt.y);
      }
      for (let i = right.length - 1; i >= 0; i--) {
        const pt = right[i];
        if (pt) d += " L" + fmt(pt.x) + " " + fmt(pt.y);
      }
      return d + "Z";
    };

    return {
      path: catmull(knots, false),
      ribbon,
      endX: ex,
      endY: ey,
      arrUx,
      arrUy,
      midX: mid.x,
      midY: mid.y,
      midUx: mid.ux,
      midUy: mid.uy,
      dist,
      effectiveLen,
    };
  };

  interface Stop {
    frameId: FrameId;
    point: Point;
    isHijack: boolean;
    active: boolean;
    dwell: number;
  }

  const stops: Stop[] = [];
  for (let i = 0; i <= frameIndex; i++) {
    const entry = frames[i];
    const point = entry?.focus?.point;
    if (!entry || !valid(point)) continue;
    const isHijack = hijacked.has(entry.frameId);
    const active = i === frameIndex;
    const previousStop = stops[stops.length - 1];
    if (previousStop && Math.hypot(point.x - previousStop.point.x, point.y - previousStop.point.y) < 4 * scale) {
      previousStop.dwell += 1;
      previousStop.isHijack = previousStop.isHijack || isHijack;
      previousStop.active = active;
      previousStop.frameId = entry.frameId;
    } else {
      stops.push({ frameId: entry.frameId, point, isHijack, active, dwell: 1 });
    }
  }

  const lastStop = stops[stops.length - 1];
  const activeStop = lastStop?.active ? lastStop : undefined;
  const paths: GazeSketchGroup[] = [];
  const nodes: GazeSketchGroup[] = [];

  for (let idx = 1; idx < stops.length; idx++) {
    const prev = stops[idx - 1];
    const curr = stops[idx];
    if (!prev || !curr) continue;
    const age = stops.length - 1 - idx;
    const isLatest = idx === stops.length - 1 && curr.active;
    const color = curr.isHijack ? hijackColor : gazeColor;
    const seed = prev.point.x * 0.13 + prev.point.y * 0.29 + curr.point.x * 0.17 + curr.point.y * 0.37 + idx * 7.3;
    const trimStart = 7 * scale;
    const trimEnd = isLatest ? 20.5 * scale : 8 * scale;
    const seg = handSaccade(prev.point, curr.point, seed, curr.isHijack, trimStart, trimEnd);
    if (!seg) continue;

    if (isLatest) {
      const baseWidth = (curr.isHijack ? 2.9 : 2.65) * scale;
      const elements: GazeSketchElement[] = [
        {
          tag: "path",
          attrs: {
            d: seg.ribbon(baseWidth),
            fill: color,
            stroke: ink,
            "stroke-opacity": "0.62",
            "stroke-width": fmt(1.1 * scale),
            "paint-order": "stroke",
          },
        },
      ];
      const arrowSize = (curr.isHijack ? 11.2 : 9.2) * scale;
      if ((curr.isHijack && seg.effectiveLen > arrowSize * 0.85) || seg.effectiveLen > arrowSize * 1.15) {
        const arrowPath = handChevron(seg.endX, seg.endY, seg.arrUx, seg.arrUy, arrowSize, seed + 20);
        elements.push(
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: ink,
              "stroke-opacity": "0.58",
              "stroke-width": fmt((curr.isHijack ? 3.8 : 3.4) * scale),
            },
          },
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: color,
              "stroke-width": fmt((curr.isHijack ? 2.65 : 2.3) * scale),
            },
          },
        );
      }
      paths.push({ role: "segment-active", attrs: { "data-gaze-segment": "active" }, elements });
    } else {
      const groupOpacity = curr.isHijack ? Math.max(0.78, 0.94 - age * 0.04) : Math.max(0.66, 0.9 - age * 0.07);
      const strokeWidth = (curr.isHijack ? 2.2 : 1.95) * scale;
      const dash = curr.isHijack
        ? fmt(9.5 * scale) + " " + fmt(5.2 * scale)
        : fmt(7.5 * scale) + " " + fmt(5.4 * scale);
      const elements: GazeSketchElement[] = [
        {
          tag: "path",
          attrs: {
            d: seg.path,
            stroke: ink,
            "stroke-opacity": "0.34",
            "stroke-width": fmt(strokeWidth + 0.9 * scale),
            "stroke-dasharray": dash,
          },
        },
        {
          tag: "path",
          attrs: {
            d: seg.path,
            stroke: color,
            "stroke-width": fmt(strokeWidth),
            "stroke-dasharray": dash,
          },
        },
      ];
      if (curr.isHijack && seg.effectiveLen > 10 * scale) {
        const arrowPath = handChevron(seg.endX, seg.endY, seg.arrUx, seg.arrUy, 8.8 * scale, seed + 20);
        elements.push(
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: ink,
              "stroke-opacity": "0.38",
              "stroke-width": fmt(strokeWidth + 0.9 * scale),
            },
          },
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: color,
              "stroke-width": fmt(strokeWidth),
            },
          },
        );
      } else if (seg.dist > 54 * scale) {
        const arrowPath = handChevron(seg.midX, seg.midY, seg.midUx, seg.midUy, 6.4 * scale, seed + 30);
        elements.push(
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: ink,
              "stroke-opacity": "0.35",
              "stroke-width": fmt(strokeWidth + 0.8 * scale),
            },
          },
          {
            tag: "path",
            attrs: {
              d: arrowPath,
              stroke: color,
              "stroke-width": fmt(strokeWidth * 0.92),
            },
          },
        );
      }
      paths.push({
        role: "segment-history",
        attrs: { opacity: fmt(groupOpacity), "data-gaze-segment": "history" },
        elements,
      });
    }
  }

  const drawnHistory: Point[] = [];
  for (let idx = 0; idx < stops.length; idx++) {
    const curr = stops[idx];
    if (!curr || curr.active) continue;
    if (activeStop && Math.hypot(curr.point.x - activeStop.point.x, curr.point.y - activeStop.point.y) < 13 * scale) {
      continue;
    }
    if (drawnHistory.some(point => Math.hypot(curr.point.x - point.x, curr.point.y - point.y) < 8 * scale)) {
      continue;
    }
    drawnHistory.push(curr.point);

    const age = stops.length - 1 - idx;
    const opacity = Math.max(0.76, 0.96 - age * 0.05);
    const pt = curr.point;
    const seed = pt.x * 0.21 + pt.y * 0.37 + idx * 11.1;
    const transform = "translate(" + fmt(pt.x) + " " + fmt(pt.y) + ") scale(" + fmt(scale) +
      ") translate(" + fmt(-pt.x) + " " + fmt(-pt.y) + ")";

    if (curr.isHijack) {
      nodes.push({
        role: "node-history-hijack",
        attrs: { "data-gaze-node": "history-hijack", transform, opacity: fmt(opacity) },
        elements: [
          {
            tag: "path",
            attrs: {
              d: handDiamond(pt.x, pt.y, 5.6, seed),
              fill: hijackColor,
              stroke: ink,
              "stroke-width": "2.2",
              "paint-order": "stroke",
            },
          },
          { tag: "circle", attrs: { cx: fmt(pt.x), cy: fmt(pt.y), r: "1.45", fill: paper } },
        ],
      });
    } else {
      const ringPath = handLoop(pt.x, pt.y, 4.5, seed, 360, 0.085);
      nodes.push({
        role: "node-history",
        attrs: { "data-gaze-node": "history", transform, opacity: fmt(opacity) },
        elements: [
          { tag: "path", attrs: { d: ringPath, fill: paper, stroke: ink, "stroke-width": "2.8" } },
          { tag: "path", attrs: { d: ringPath, fill: "none", stroke: gazeColor, "stroke-width": "1.85" } },
          { tag: "circle", attrs: { cx: fmt(pt.x), cy: fmt(pt.y), r: "1.15", fill: gazeColor } },
        ],
      });
    }
  }

  if (activeStop) {
    const pt = activeStop.point;
    const isHijack = activeStop.isHijack;
    const color = isHijack ? hijackColor : gazeColor;
    const seed = pt.x * 0.19 + pt.y * 0.31 + activeStop.frameId * 5.7;
    const transform = "translate(" + fmt(pt.x) + " " + fmt(pt.y) + ") scale(" + fmt(scale) +
      ") translate(" + fmt(-pt.x) + " " + fmt(-pt.y) + ")";
    const sweep = activeStop.dwell >= 2 ? 418 : 384;
    const loopPath = handLoop(pt.x, pt.y, 16.8, seed, sweep, 0.088);
    const elements: GazeSketchElement[] = [
      { tag: "path", attrs: { d: loopPath, fill: "none", stroke: ink, "stroke-opacity": "0.72", "stroke-width": "3.6" } },
    ];
    if (isHijack) {
      elements.push({
        tag: "path",
        attrs: { d: loopPath, fill: "none", stroke: paper, "stroke-opacity": "0.92", "stroke-width": "2.6" },
      });
    }
    elements.push({ tag: "path", attrs: { d: loopPath, fill: "none", stroke: color, "stroke-width": "2" } });

    if (isHijack) {
      for (let k = 0; k < 4; k++) {
        const angle = Math.PI / 4 + (k * Math.PI) / 2 + 0.045 * hash(seed + 40 + k);
        const tickPath = handLine(
          pt.x + Math.cos(angle) * 19.2,
          pt.y + Math.sin(angle) * 19.2,
          pt.x + Math.cos(angle) * 24.4,
          pt.y + Math.sin(angle) * 24.4,
          seed + 50 + k,
          0.06,
        );
        elements.push(
          { tag: "path", attrs: { d: tickPath, fill: "none", stroke: ink, "stroke-opacity": "0.76", "stroke-width": "3.3" } },
          { tag: "path", attrs: { d: tickPath, fill: "none", stroke: paper, "stroke-width": "2.2" } },
          { tag: "path", attrs: { d: tickPath, fill: "none", stroke: hijackColor, "stroke-width": "1.55" } },
        );
      }
    }

    const starPath = handSparkStar(pt.x, pt.y, isHijack ? 13 : 12.2, isHijack ? 2.9 : 3.2, seed + 25);
    elements.push(
      { tag: "path", attrs: { d: starPath, fill: color, stroke: ink, "stroke-width": "3.6" } },
      { tag: "path", attrs: { d: starPath, fill: color, stroke: paper, "stroke-width": "1.7" } },
      { tag: "path", attrs: { d: starPath, fill: color, stroke: "none" } },
      { tag: "circle", attrs: { cx: fmt(pt.x), cy: fmt(pt.y), r: "1.75", fill: ink } },
    );

    nodes.push({
      role: isHijack ? "node-active-hijack" : "node-active",
      attrs: {
        "data-gaze-node": isHijack ? "active-hijack" : "active",
        "data-dwell": String(activeStop.dwell),
        transform,
      },
      elements,
    });
  }

  return { paths, nodes };
}

/** Generate deterministic hand-drawn SVG paths for a filmstrip tile marker and optional hijack jump. */
export function buildFilmstripMark({ previous, current, hijack }: FilmstripMarkInput): FilmstripMarkPaths {
  const hash = (seed: number): number => {
    const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
    return (value - Math.floor(value)) * 2 - 1;
  };
  const fmt = (value: number): string => {
    const rounded = Math.round(value * 100) / 100;
    return String(rounded === 0 ? 0 : rounded);
  };
  interface XY {
    readonly x: number;
    readonly y: number;
  }
  const catmull = (pts: readonly XY[], closed: boolean): string => {
    const first = pts[0];
    const count = pts.length;
    if (!first || count < 2) return "";
    let d = "M" + fmt(first.x) + " " + fmt(first.y);
    const segments = closed ? count : count - 1;
    for (let i = 0; i < segments; i++) {
      const p0 = pts[(i - 1 + count) % count] ?? first;
      const p1 = pts[i % count] ?? first;
      const p2 = pts[(i + 1) % count] ?? first;
      const p3 = pts[(i + 2) % count] ?? first;
      const u0 = !closed && i === 0 ? p1 : p0;
      const u3 = !closed && i === count - 2 ? p2 : p3;
      d += " C" + fmt(p1.x + (p2.x - u0.x) / 6) + " " + fmt(p1.y + (p2.y - u0.y) / 6) + " " +
        fmt(p2.x - (u3.x - p1.x) / 6) + " " + fmt(p2.y - (u3.y - p1.y) / 6) + " " + fmt(p2.x) + " " + fmt(p2.y);
    }
    return closed ? d + "Z" : d;
  };

  const loop = (cx: number, cy: number, radius: number, seed: number, sweepDeg: number, jitter: number): string => {
    const start = hash(seed) * 0.65 - 0.5;
    const sweep = (sweepDeg * Math.PI) / 180;
    const closed = sweepDeg <= 360;
    const steps = closed ? 9 : 12;
    const count = closed ? steps : steps + 1;
    const a1 = jitter * (0.5 + 0.4 * Math.abs(hash(seed + 1)));
    const a2 = jitter * 0.4 * hash(seed + 2);
    const p1 = hash(seed + 3) * Math.PI;
    const p2 = hash(seed + 4) * Math.PI;
    const pts: XY[] = [];
    for (let i = 0; i < count; i++) {
      const t = i / steps;
      const ang = start + t * sweep;
      const spiral = closed ? 1 : 1 + (t - 0.5) * jitter * 0.7;
      const mod = (1 + a1 * Math.cos(ang + p1) + a2 * Math.sin(2 * ang + p2)) * spiral;
      pts.push({ x: cx + Math.cos(ang) * radius * mod, y: cy + Math.sin(ang) * radius * mod });
    }
    return catmull(pts, closed);
  };

  const diamond = (cx: number, cy: number, radius: number, seed: number): string => {
    const pts: readonly XY[] = [
      { x: cx + radius * 0.04 * hash(seed), y: cy - radius * (1.04 + 0.04 * hash(seed + 1)) },
      { x: cx + radius * (1.02 + 0.04 * hash(seed + 2)), y: cy + radius * 0.04 * hash(seed + 3) },
      { x: cx + radius * 0.04 * hash(seed + 4), y: cy + radius * (1.04 + 0.04 * hash(seed + 5)) },
      { x: cx - radius * (1.02 + 0.04 * hash(seed + 6)), y: cy + radius * 0.04 * hash(seed + 7) },
    ];
    const first = pts[0];
    if (!first) return "";
    let d = "M" + fmt(first.x) + " " + fmt(first.y);
    for (let i = 0; i < 4; i++) {
      const a = pts[i] ?? first;
      const b = pts[(i + 1) % 4] ?? first;
      const mx = (a.x + b.x) / 2 + (cx - (a.x + b.x) / 2) * 0.1;
      const my = (a.y + b.y) / 2 + (cy - (a.y + b.y) / 2) * 0.1;
      d += " Q" + fmt(mx) + " " + fmt(my) + " " + fmt(b.x) + " " + fmt(b.y);
    }
    return d + "Z";
  };

  const seed = current.x * 0.19 + current.y * 0.37;
  const badge = hijack ? diamond(current.x, current.y, 12.2, seed) : loop(current.x, current.y, 10, seed, 360, 0.075);
  if (!hijack) return { badge };

  const halo = loop(current.x, current.y, 15.2, seed + 12, 384, 0.085);
  if (!previous) return { badge, halo };

  const dx = current.x - previous.x;
  const dy = current.y - previous.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= 26) return { badge, halo };

  const ctrlX = (previous.x + current.x) / 2;
  const ctrlY = Math.max(9, Math.min(previous.y, current.y) - Math.min(34, Math.max(18, dist * 0.12)));
  const startDx = ctrlX - previous.x;
  const startDy = ctrlY - previous.y;
  const startLen = Math.hypot(startDx, startDy) || 1;
  const sx = previous.x + (startDx / startLen) * 11;
  const sy = previous.y + (startDy / startLen) * 11;

  const endDx = current.x - ctrlX;
  const endDy = current.y - ctrlY;
  const endLen = Math.hypot(endDx, endDy) || 1;
  const arrUx = endDx / endLen;
  const arrUy = endDy / endLen;
  const ex = current.x - arrUx * 16.5;
  const ey = current.y - arrUy * 16.5;

  const left: XY[] = [];
  const right: XY[] = [];
  const steps = 16;
  const phase = hash(seed + 19) * 2;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const px = mt * mt * sx + 2 * mt * t * ctrlX + t * t * ex;
    const py = mt * mt * sy + 2 * mt * t * ctrlY + t * t * ey;
    const tx = 2 * mt * (ctrlX - sx) + 2 * t * (ex - ctrlX);
    const ty = 2 * mt * (ctrlY - sy) + 2 * t * (ey - ctrlY);
    const tl = Math.hypot(tx, ty) || 1;
    const ux = tx / tl;
    const uy = ty / tl;
    const wob = 1.4 * Math.sin(t * Math.PI * 2 + phase) * Math.sin(t * Math.PI);
    const ox = px - uy * wob;
    const oy = py + ux * wob;
    const half = (2.85 * (0.58 + 0.42 * Math.sin(Math.pow(t, 0.85) * Math.PI) + 0.2 * t)) / 2;
    left.push({ x: ox - uy * half, y: oy + ux * half });
    right.push({ x: ox + uy * half, y: oy - ux * half });
  }
  const head = left[0];
  let ribbon = head ? "M" + fmt(head.x) + " " + fmt(head.y) : "";
  for (let i = 1; i < left.length; i++) {
    const pt = left[i];
    if (pt) ribbon += " L" + fmt(pt.x) + " " + fmt(pt.y);
  }
  for (let i = right.length - 1; i >= 0; i--) {
    const pt = right[i];
    if (pt) ribbon += " L" + fmt(pt.x) + " " + fmt(pt.y);
  }
  if (ribbon) ribbon += "Z";

  const angle = Math.atan2(arrUy, arrUx);
  const w1x = ex + Math.cos(angle + 2.52) * 9.5;
  const w1y = ey + Math.sin(angle + 2.52) * 9.5;
  const w2x = ex + Math.cos(angle - 2.48) * 9.2;
  const w2y = ey + Math.sin(angle - 2.48) * 9.2;
  const arrow = "M" + fmt(w1x) + " " + fmt(w1y) + " Q" + fmt((w1x + ex) / 2 - arrUy * 0.6) + " " +
    fmt((w1y + ey) / 2 + arrUx * 0.6) + " " + fmt(ex) + " " + fmt(ey) + " Q" +
    fmt((w2x + ex) / 2 + arrUy * 0.6) + " " + fmt((w2y + ey) / 2 - arrUx * 0.6) + " " + fmt(w2x) + " " + fmt(w2y);

  return { badge, halo, ribbon, arrow };
}
