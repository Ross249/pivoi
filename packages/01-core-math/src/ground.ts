import {
  count,
  normalizedRatio,
  pixelCoord,
  pixelSize,
  type CandidateFocus,
  type CaptureBundle,
  type DomNode,
  type NormalizedRatio,
  type SaliencyFrame,
} from "@pivoi/contracts";
import { center, clipRect, contains, hitTest } from "./geometry.ts";
import { peakPoint, saliencyInRect } from "./grids.ts";

import { distinctUnits, fillSpatialSlot, usableRect } from "./candidates.ts";
import { changeInRect } from "./visual.ts";

const prominence: Record<DomNode["role"], number> = {
  banner: 0.45,
  heading: 0.26,
  button: 0.19,
  link: 0.07,
  image: 0.09,
  skeleton: 0.03,
  text: 0.02,
  section: -0.29,
  other: -0.29,
};

function ratio(value: number): NormalizedRatio {
  return normalizedRatio(Math.max(0, Math.min(1, value)));
}

function hasLayoutShiftBetween(bundle: CaptureBundle, aMs: number, bMs: number): boolean {
  const start = Math.min(aMs, bMs);
  const end = Math.max(aMs, bMs);
  return bundle.events.some(
    (event) =>
      event.kind === "LAYOUT_SHIFT" &&
      !event.hadRecentInput &&
      event.score > 0 &&
      event.timestampMs > start &&
      event.timestampMs <= end,
  );
}

function nearestAlignedNodes(
  bundle: CaptureBundle,
  index: number,
  saliency: SaliencyFrame,
): readonly DomNode[] {
  const current = bundle.frames[index];
  if (!current) return [];
  if (current.dom) return current.dom.nodes;
  if (saliency.staticReferenceFrame !== null && saliency.staticReferenceFrame !== undefined) {
    const reference = bundle.frames.find((frame) => frame.id === saliency.staticReferenceFrame);
    if (reference?.dom?.nodes.length && !hasLayoutShiftBetween(bundle, reference.timestampMs, current.timestampMs)) {
      return reference.dom.nodes;
    }
  }
  const canReuseReady = current.phase === "ready" && saliency.change < 0.08;
  const isStatic = saliency.change < 0.012;
  if (!canReuseReady && !isStatic) return [];
  let backward: CaptureBundle["frames"][number] | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = bundle.frames[i];
    if (!candidate) continue;
    if (hasLayoutShiftBetween(bundle, candidate.timestampMs, current.timestampMs)) break;
    if (current.phase !== undefined && candidate.phase !== current.phase && !isStatic) break;
    if (candidate.dom?.nodes.length) {
      backward = candidate;
      break;
    }
  }
  let forward: CaptureBundle["frames"][number] | undefined;
  for (let i = index + 1; i < bundle.frames.length; i++) {
    const candidate = bundle.frames[i];
    if (!candidate) continue;
    if (hasLayoutShiftBetween(bundle, current.timestampMs, candidate.timestampMs)) break;
    if (current.phase !== undefined && candidate.phase !== current.phase) break;
    if (candidate.dom?.nodes.length) {
      forward = candidate;
      break;
    }
  }
  if (!backward) return forward?.dom?.nodes ?? [];
  if (!forward) return backward.dom?.nodes ?? [];
  const beforeStaticRef =
    saliency.staticReferenceFrame !== null &&
    saliency.staticReferenceFrame !== undefined &&
    backward.id < saliency.staticReferenceFrame;
  const backwardGap = current.timestampMs - backward.timestampMs;
  const forwardGap = forward.timestampMs - current.timestampMs;
  const mountedOnTransition =
    saliency.motionPeak >= 0.05 &&
    forwardGap <= 1000 &&
    (forward.dom?.nodes.length ?? 0) > (backward.dom?.nodes.length ?? 0);
  if (beforeStaticRef || forwardGap < backwardGap || mountedOnTransition) {
    return forward.dom?.nodes ?? [];
  }
  return backward.dom?.nodes ?? [];
}

function priorAlignedNodes(bundle: CaptureBundle, index: number, saliency: SaliencyFrame): readonly DomNode[] {
  const current = bundle.frames[index];
  const immediate = bundle.frames[index - 1];
  if (!current || !immediate) return [];
  if (immediate.dom) return immediate.dom.nodes;
  if (hasLayoutShiftBetween(bundle, immediate.timestampMs, current.timestampMs)) return [];
  if (saliency.staticReferenceFrame !== null && saliency.staticReferenceFrame !== undefined) {
    const reference = bundle.frames.find((frame) => frame.id === saliency.staticReferenceFrame);
    if (
      reference &&
      reference.timestampMs < current.timestampMs &&
      reference.dom?.nodes.length &&
      !hasLayoutShiftBetween(bundle, reference.timestampMs, current.timestampMs)
    ) {
      return reference.dom.nodes;
    }
  }
  for (let i = index - 1; i >= 0; i--) {
    const candidate = bundle.frames[i];
    if (!candidate) continue;
    if (hasLayoutShiftBetween(bundle, candidate.timestampMs, current.timestampMs)) break;
    if (current.phase !== undefined && candidate.phase !== current.phase) break;
    if (candidate.dom?.nodes.length) return candidate.dom.nodes;
  }
  if (immediate.phase === "ready" && current.phase === "ready" && saliency.change < 0.08) {
    for (let i = index; i < bundle.frames.length; i++) {
      const candidate = bundle.frames[i];
      if (!candidate) continue;
      if (hasLayoutShiftBetween(bundle, immediate.timestampMs, candidate.timestampMs)) break;
      if (candidate.phase !== "ready") break;
      if (candidate.dom?.nodes.length) return candidate.dom.nodes;
    }
  }
  return [];
}

export function ground(bundle: CaptureBundle, saliency: SaliencyFrame): CandidateFocus[] {
  const index = bundle.frames.findIndex((value) => value.id === saliency.frameId);
  const current = index >= 0 ? bundle.frames[index] : undefined;
  if (!current || (saliency.staticPeak < 0.014 && saliency.motionPeak < 0.03)) return [];
  const { viewport } = bundle;
  const nodes = nearestAlignedNodes(bundle, index, saliency).filter(
    (node) => !/^image (?:unavailable|not found)$/iu.test(node.label.trim()),
  );
  const mapPeak = peakPoint(saliency.map, viewport);
  const candidates: CandidateFocus[] = [];
  const previous = priorAlignedNodes(bundle, index, saliency);
  const prior = new Map(previous.map((node) => [node.selector, node]));
  for (const node of nodes) {
    if (!node.label || node.role === "section" || node.role === "other") continue;
    const rect = clipRect(node.rect, viewport);
    if (!usableRect(rect)) continue;
    const local = saliencyInRect(saliency.map, rect, viewport);
    const atPeak = contains(rect, mapPeak);
    const visualChange = saliency.changeMap ? changeInRect(saliency.changeMap, rect, viewport) : undefined;
    const motion =
      saliency.motionPoint && contains(rect, saliency.motionPoint) ? saliency.motionPeak : normalizedRatio(0);
    const textBoost =
      node.role === "heading" || node.role === "banner" ? Math.min(0.17, node.fontSize / 510) : 0;
    const weight = ratio(
      local * 0.67 + prominence[node.role] + textBoost + Number(atPeak) * 0.04 + motion * 0.19,
    );
    if (weight < 0.19) continue;
    const old = prior.get(node.selector);
    candidates.push({
      frameId: current.id,
      selector: node.selector,
      label: node.label,
      role: node.role,
      ...(node.fullLabel ? { fullLabel: node.fullLabel } : {}),
      ...(old ? { prevRect: clipRect(old.rect, viewport) } : {}),
      ...(node.isOpaqueOverlay ? { isOpaqueOverlay: true } : {}),
      rect,
      point: center(rect),
      saliency: weight,
      motion,
      ...(visualChange ? { visualChange } : {}),
      interactive: node.interactive,
      pendingHydration: node.pendingHydration,
    });
  }
  candidates.sort(
    (a, b) =>
      b.saliency - a.saliency ||
      b.motion - a.motion ||
      a.rect.width * a.rect.height - b.rect.width * b.rect.height ||
      (a.selector ?? "").localeCompare(b.selector ?? "", "en"),
  );
  const unique = distinctUnits(candidates, nodes, viewport, count(7));
  const motionPoint = saliency.motionPoint;
  const corner =
    motionPoint &&
    (motionPoint.x < viewport.width * 0.23 || motionPoint.x > viewport.width * 0.77) &&
    (motionPoint.y < viewport.height * 0.23 || motionPoint.y > viewport.height * 0.77);
  if (nodes.length > 0 && corner && motionPoint && saliency.motionPeak >= 0.22 && saliency.change <= 0.17) {
    const hit = hitTest(
      nodes.filter(
        (node) => node.role !== "section" && node.role !== "other" && usableRect(clipRect(node.rect, viewport)),
      ),
      motionPoint,
    );
    const node = hit?.semanticOwner ? nodes.find((n) => n.selector === hit.semanticOwner) ?? hit : hit;
    const x = pixelCoord(motionPoint.x - 38);
    const y = pixelCoord(motionPoint.y - 26);
    const existing = unique.find((candidate) => node && node.selector === candidate.selector);
    const weight = ratio(0.6 + saliency.motionPeak * 0.39);
    if (existing) {
      existing.saliency = ratio(Math.max(existing.saliency, weight));
      existing.motion = saliency.motionPeak;
    } else {
      const priorNode = node ? prior.get(node.selector) : undefined;
      unique.push({
        frameId: current.id,
        selector: node?.selector ?? null,
        role: node?.role ?? "other",
        label: node?.label || "Peripheral motion",
        point: motionPoint,
        ...(node?.fullLabel ? { fullLabel: node.fullLabel } : {}),
        ...(node?.isOpaqueOverlay ? { isOpaqueOverlay: true } : {}),
        ...(priorNode ? { prevRect: clipRect(priorNode.rect, viewport) } : {}),
        rect: node
          ? clipRect(node.rect, viewport)
          : clipRect({ x, y, width: pixelSize(76), height: pixelSize(52) }, viewport),
        saliency: weight,
        motion: saliency.motionPeak,
        interactive: node?.interactive ?? false,
        pendingHydration: node?.pendingHydration ?? false,
      });
    }
  }
  if (unique.length === 0 && nodes.length === 0 && saliency.staticPeak > 0.055) {
    unique.push({
      frameId: current.id,
      selector: null,
      label: "Visual focus",
      role: "other",
      point: mapPeak,
      rect: clipRect(
        {
          x: pixelCoord(mapPeak.x - 15),
          y: pixelCoord(mapPeak.y - 15),
          width: pixelSize(30),
          height: pixelSize(30),
        },
        viewport,
      ),
      saliency: ratio(Math.max(0.28, saliency.staticPeak * 0.75)),
      motion: normalizedRatio(0),
      interactive: false,
      pendingHydration: false,
    });
  }
  const shortlist = distinctUnits(unique, nodes, viewport, count(8));
  return fillSpatialSlot(shortlist, distinctUnits(candidates, nodes, viewport, count(candidates.length || 1)), viewport, count(8));
}
