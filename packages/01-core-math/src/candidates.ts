import type { CandidateFocus, Count, DomNode, Rect, TimestampMs, Viewport } from "@pivoi/contracts";
import { intersection, iou } from "./geometry.ts";

export function usableRect(rect: Rect): boolean {
  return rect.width >= 12 && rect.height >= 12 && rect.width * rect.height >= 150;
}

export function qualityFlags(
  labels: readonly string[],
  stale: boolean,
  skew: TimestampMs | undefined,
  candidates: readonly CandidateFocus[],
): ("bot-challenge" | "single-candidate-fallback")[] {
  const flags: ("bot-challenge" | "single-candidate-fallback")[] = [];
  const words = labels.join(" ").replace(/\s+/gu, " ");
  if (
    /(?:enter|type) the (?:characters|letters|code) (?:seen |shown )?in the image|redirect to your (?:requested|intended)|(?:verify|checking) (?:that )?(?:you are |your browser)|just a moment.{0,200}(?:verification|security|wait)|reference\s+id\s*:\s*[\da-z-]{6,}|please wait(?:\s*\.{2,}|…)/iu.test(
      words,
    )
  )
    flags.push("bot-challenge");
  if (
    (skew === undefined ? stale : skew > 50) &&
    candidates.length <= 1 &&
    candidates.every((c) => c.selector === null)
  )
    flags.push("single-candidate-fallback");
  return flags;
}

export function distinctUnits(
  candidates: readonly CandidateFocus[],
  nodes: readonly DomNode[],
  viewport: Viewport,
  limit: Count,
): CandidateFocus[] {
  const owners = new Map(nodes.filter((n) => n.semanticOwner).map((n) => [n.selector, n.semanticOwner]));
  const available = new Map(
    candidates.filter((c) => c.interactive && usableRect(c.rect)).map((c) => [c.selector, c.rect]),
  );
  const accepted: CandidateFocus[] = [];
  const ranked = [...candidates].sort(
    (a, b) =>
      Number(!!b.isOpaqueOverlay) - Number(!!a.isOpaqueOverlay) ||
      b.saliency - a.saliency ||
      b.motion - a.motion,
  );
  for (const candidate of ranked) {
    if (!usableRect(candidate.rect) || /\{\s*[\w-]+\s*:|(?:^|[\s;{(])--[\w-]+/u.test(candidate.label))
      continue;
    const owner = candidate.selector && owners.get(candidate.selector);
    const container = owner ? available.get(owner) : undefined;
    if (container) {
      const cut = intersection(candidate.rect, container);
      if (
        cut.width * cut.height >= 0.85 * candidate.rect.width * candidate.rect.height ||
        iou(candidate.rect, container) >= 0.7
      )
        continue;
    }
    if (
      accepted.some((other) => {
        if (
          (candidate.selector && candidate.selector === other.selector) ||
          iou(candidate.rect, other.rect) >= 0.7
        )
          return true;
        const cut = intersection(candidate.rect, other.rect);
        const a = candidate.rect.width * candidate.rect.height,
          b = other.rect.width * other.rect.height;
        const related = Boolean(
          candidate.selector &&
            other.selector &&
            (owners.get(candidate.selector) === other.selector ||
              owners.get(other.selector) === candidate.selector ||
              candidate.selector.startsWith(other.selector + " > ") ||
              other.selector.startsWith(candidate.selector + " > ")),
        );
        return (
          (related || other.isOpaqueOverlay || Math.min(a, b) / Math.max(a, b) >= 0.65) &&
          cut.width * cut.height >= 0.85 * Math.min(a, b)
        );
      })
    )
      continue;
    accepted.push({ ...candidate });
    if (accepted.length >= limit) break;

  }
  const groups = new Map<string, CandidateFocus[]>();
  for (const c of accepted) {
    if (
      !/^(?:(?:svg|video|image|img|span|iframe|input|button|canvas|media|icon|div|text)(?: region| element)?)$/iu.test(
        c.label,
      )
    )
      continue;
    const key = c.label.toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(c);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const used = new Set<string>();
    for (const [i, c] of group.entries()) {
      const id = /^#([\w-]+)$/u.exec(c.selector ?? "")?.[1];
      const side =
        c.point.x < viewport.width / 3 ? "left" : c.point.x > (viewport.width * 2) / 3 ? "right" : "center";
      const band =
        c.point.y < viewport.height / 3 ? "top" : c.point.y > (viewport.height * 2) / 3 ? "bottom" : "middle";
      const nearest = nodes
        .filter(
          (n) =>
            n.role === "heading" &&
            n.label &&
            Math.abs(n.rect.y - c.rect.y) < viewport.height * 0.25 &&
            Math.min(n.rect.x + n.rect.width, c.rect.x + c.rect.width) > Math.max(n.rect.x, c.rect.x),
        )
        .sort((a, b) => Math.abs(a.rect.y - c.rect.y) - Math.abs(b.rect.y - c.rect.y))[0];
      const hint = (id ?? nearest?.label ?? band + "-" + side).slice(0, 90);
      c.label += " · " + (used.has(hint) ? hint + " " + (i + 1) : hint);
      used.add(hint);
    }
  }
  return accepted;
}

/** Fill a spare slot with changed content from an uncovered vertical third or an omitted dominant changed region. */
export function fillSpatialSlot(
  selected: CandidateFocus[], pool: readonly CandidateFocus[], viewport: Viewport, limit: Count,
): CandidateFocus[] {
  if (selected.length >= limit) return selected;
  const minArea = viewport.width * viewport.height * 0.002;
  const band = (c: CandidateFocus) => Math.min(2, Math.floor((c.point.y / viewport.height) * 3));
  const extra = pool.find(
    (c) =>
      (c.visualChange?.mean ?? 0) >= 0.05 &&
      c.rect.width * c.rect.height >= minArea &&
      !selected.some((s) => band(s) === band(c) || (s.selector !== null && s.selector === c.selector)),
  );
  if (extra) return [...selected, extra];
  const substantiveChange = (c: CandidateFocus) =>
    (c.visualChange?.mean ?? 0) >= 0.05 &&
    (c.visualChange?.share ?? 0) >= 0.2 &&
    (c.visualChange?.changedArea ?? 0) >= 0.25 &&
    c.rect.width * c.rect.height >= minArea;
  if (selected.some(substantiveChange)) return selected;
  const dominant = pool
    .filter(
      (c) =>
        substantiveChange(c) &&
        !selected.some((s) => s.selector !== null && s.selector === c.selector),
    )
    .sort(
      (a, b) =>
        (b.visualChange?.share ?? 0) - (a.visualChange?.share ?? 0) ||
        Number(b.prevRect === undefined) - Number(a.prevRect === undefined) ||
        b.saliency - a.saliency,
    )[0];
  return dominant ? [...selected, dominant] : selected;
}
