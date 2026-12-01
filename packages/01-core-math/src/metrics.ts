import {
  count, normalizedRatio, pixelSize, score, timestampMs,
  type Anomaly, type CandidateFocus, type CaptureBundle, type FocusFrame, type Hijack,
  type LayoutShift, type MetricResult, type NormalizedRatio, type Point, type Rect, type SaliencyFrame,
  type Score, type ShiftAttribution, type TimestampMs, type Viewport,
} from "@pivoi/contracts";
import { diagnose } from "./diagnostics.ts";
import { clipRect, contains, distance, intersection } from "./geometry.ts";
import { saliencyInRect } from "./grids.ts";

function area(rect: Rect): number {
  return rect.width * rect.height;
}

function visibleShift(shift: LayoutShift, viewport: Viewport): boolean {
  return !shift.hadRecentInput && shift.score > 0 &&
    (!shift.sources.length || shift.sources.some(source => area(clipRect(source.current, viewport)) > 0
      || area(clipRect(source.previous, viewport)) > 0));
}

export function weightedShift(shift: LayoutShift, viewport: Viewport, weight: NormalizedRatio): Score {
  return score(visibleShift(shift, viewport) ? shift.score * weight : 0);
}

export function churn(points: readonly Point[]): { value: Score; closedLoopDistance: Rect["width"] } {
  let traveled = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (a && b) traveled += distance(a, b);
  }
  const first = points[0], last = points.at(-1);
  const direct = first && last ? distance(first, last) : 0;
  if (direct < 1) return { value: score(1), closedLoopDistance: pixelSize(traveled) };
  return { value: score(Math.max(1, traveled / direct)), closedLoopDistance: pixelSize(0) };
}

export function significantJump(previous: Point, next: Point, threshold: Rect["width"]): boolean {
  return distance(previous, next) >= threshold;
}

export function deadGaze(first: TimestampMs, hydrated: TimestampMs, until: TimestampMs): TimestampMs {
  return timestampMs(Math.max(0, Math.min(hydrated, until) - first));
}

function focusWeight(shift: LayoutShift, prior: CandidateFocus | null, saliency: SaliencyFrame, viewport: Viewport): NormalizedRatio {
  if (!prior) return normalizedRatio(0);
  let weight = 0;
  for (const source of shift.sources) {
    const old = clipRect(source.previous, viewport);
    if (!area(old)) continue;
    if (source.selector && source.selector === prior.selector || contains(old, prior.point)) {
      weight = Math.max(weight, prior.saliency);
      continue;
    }
    const overlap = intersection(old, prior.rect);
    if (area(overlap) > 0) weight = Math.max(weight, saliencyInRect(saliency.map, overlap, viewport) * prior.saliency);
  }
  return normalizedRatio(weight);
}

function maxWindow(events: readonly { timestampMs: TimestampMs; value: Score }[]): Score {
  let max = 0, total = 0, previous = 0;
  let start: TimestampMs | undefined;
  for (const event of events) {
    if (start === undefined || event.timestampMs - previous >= 1000 || event.timestampMs - start >= 5000) {
      start = event.timestampMs;
      total = 0;
    }
    total += event.value;
    previous = event.timestampMs;
    max = Math.max(total, max);
  }
  return score(max);
}

function hydrationWindow(bundle: CaptureBundle, frames: readonly FocusFrame[]): { value: TimestampMs; frame: FocusFrame | undefined } {
  let value = timestampMs(0);
  let first: FocusFrame | undefined;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i], target = frame?.focus;
    if (!frame || !target?.selector || !target.interactive) continue;
    const element = target.selector;
    const hydration = bundle.events.find(event => event.kind === "HYDRATED" && event.selector === element);
    if (!target.pendingHydration && !hydration) continue;
    const stop = frames.slice(i + 1).find(item => item.focus?.selector !== element)?.timestampMs ?? bundle.ttiMs;
    const duration = deadGaze(frame.timestampMs, hydration?.timestampMs ?? bundle.ttiMs, stop);
    if (duration > value) {
      value = duration;
      first = frame;
    }
  }
  return { value, frame: first };
}

export function measure(bundle: CaptureBundle, saliency: readonly SaliencyFrame[], frames: readonly FocusFrame[]): MetricResult {
  const layout = bundle.events.filter((event): event is LayoutShift => event.kind === "LAYOUT_SHIFT" && !event.hadRecentInput);
  const shifts: ShiftAttribution[] = [];
  const hijacks: Hijack[] = [];
  const anomalies: Anomaly[] = saliency.flatMap(frame => frame.anomalies);
  const threshold = pixelSize(Math.max(48, Math.min(bundle.viewport.width, bundle.viewport.height) * 0.075));
  const weights = new Map<LayoutShift, Score>();
  const firstPaint = bundle.events.find(event => event.kind === "FIRST_PAINT")?.timestampMs ?? bundle.frames[0]?.timestampMs ?? 0;
  const firstFrame = frames[0];
  const lastFrame = frames.at(-1);
  for (const shift of layout) {
    if (!firstFrame || !lastFrame || shift.timestampMs < firstPaint || shift.timestampMs > bundle.ttiMs
      || !visibleShift(shift, bundle.viewport)) continue;
    const afterIndex = frames.findIndex((frame, index) => index > 0 && frame.timestampMs >= shift.timestampMs);
    const before = frames[afterIndex - 1], after = frames[afterIndex];
    const prior = saliency[afterIndex - 1];
    if (!before || !after || !prior || shift.timestampMs < before.timestampMs) continue;
    const weighted = weightedShift(shift, bundle.viewport, focusWeight(shift, before.focus, prior, bundle.viewport));
    shifts.push({ timestampMs: shift.timestampMs, before: before.frameId, after: after.frameId, weighted });
    weights.set(shift, weighted);
    if (weighted < 0.012 || !before.focus || !after.focus || before.focus.selector === after.focus.selector
      || !significantJump(before.focus.point, after.focus.point, threshold)) continue;
    if (after.attribution === "NORMAL") continue;
    if (!hijacks.some(event => event.frameId === after.frameId && event.category === "CLS_HIJACK")) {
      hijacks.push({ timestampMs: shift.timestampMs, frameId: after.frameId, selector: after.focus.selector,
        category: "CLS_HIJACK", distance: distance(before.focus.point, after.focus.point) });
    }
  }

  for (let i = 1; i < frames.length; i++) {
    const earlier = frames[i - 1]?.focus, frame = frames[i], now = frame?.focus;
    const sense = saliency[i];
    if (!earlier || !frame || !now || !sense || earlier.selector && earlier.selector === now.selector ||
      !significantJump(earlier.point, now.point, threshold)) continue;
    if (frame.attribution === "NORMAL") continue;
    const anomaly = sense.anomalies.find(item => item.code === "PERIPHERAL_MOTION_DISTRACTION"
      && (item.selector === null || item.selector === now.selector));
    if (!anomaly || now.motion < 0.22) continue;
    hijacks.push({ timestampMs: frame.timestampMs, frameId: frame.frameId, selector: now.selector,
      category: "PERIPHERAL_MOTION_DISTRACTION", distance: distance(earlier.point, now.point) });
  }
  hijacks.sort((a, b) => a.timestampMs - b.timestampMs);
  const scoped = layout.filter(event => event.timestampMs <= bundle.ttiMs);
  const rawCLS = maxWindow(scoped.map(event => ({ timestampMs: event.timestampMs, value: event.score })));
  const pCLS = maxWindow(scoped.map(event => ({ timestampMs: event.timestampMs, value: weights.get(event) ?? score(0) })));
  const path = churn(frames.flatMap(frame => frame.focus ? [frame.focus.point] : []));
  const hydration = hydrationWindow(bundle, frames);
  const firstFocus = frames.find(frame => frame.focus !== null);
  const eligible = Math.max(0, frames.filter(frame => frame.focus !== null).length - 1);
  const orphans = scoped.filter(shift => shift.timestampMs >= firstPaint && visibleShift(shift, bundle.viewport)
    && !weights.has(shift));
  return {
    metrics: {
      pCLS, rawCLS, TTFA: firstFocus?.timestampMs ?? null,
      AHI: normalizedRatio(eligible === 0 ? 0 : Math.min(1, hijacks.length / eligible)),
      churn: path.value, closedLoopDistance: path.closedLoopDistance, hijackCount: count(hijacks.length),
      focalDeadGazeMs: hydration.value, focalDeadGazeSelector: hydration.frame?.focus?.selector ?? null,
      entropy: frames.map((frame, index) => ({ frameId: frame.frameId, timestampMs: frame.timestampMs,
        bits: saliency[index]?.entropy ?? score(0) })),
    },
    shifts, hijacks, anomalies, findings: diagnose(bundle, frames, saliency, { shifts, hijacks }, hydration),
    degradations: orphans.length ? [{ code: "SHIFT_ATTRIBUTION_MISSING", message: `${orphans.length} visible layout shift(s) lacked a frame interval.` }] : [],
  };
}
