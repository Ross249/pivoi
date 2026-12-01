import type {
  CaptureBundle, CssSelector, DiagnosticFinding, DomNode, FocusFrame, MetricResult, SaliencyFrame, TimestampMs,
} from "@pivoi/contracts";
import { contains, iou } from "./geometry.ts";

type Code = DiagnosticFinding["code"];
type ShiftCause = { code: "UNSIZED_MEDIA_SHIFT" | "INJECTED_CONTENT_HIJACK"; node: DomNode };
type Rule = Pick<DiagnosticFinding, "title" | "severity" | "impactMetric" | "remediation">;

const rules: Record<Code, Rule> = {
  UNSIZED_MEDIA_SHIFT: { severity: "warning", impactMetric: "pCLS", title: "Media expanded into the layout",
    remediation: "Set width and height attributes or a CSS aspect-ratio so the browser reserves space before the media loads." },
  INJECTED_CONTENT_HIJACK: { severity: "critical", impactMetric: "hijackCount", title: "Inserted content displaced the focus",
    remediation: "Reserve the banner’s space in the initial HTML with min-height, or show it after user interaction." },
  FONT_REFLOW_SHIFT: { severity: "warning", impactMetric: "pCLS", title: "Text reflowed during a font swap",
    remediation: "Use font-display: optional or match fallback font metrics with size-adjust, ascent-override and descent-override." },
  SKELETON_MISMATCH: { severity: "warning", impactMetric: "churn", title: "The placeholder and final layout differ",
    remediation: "Match the skeleton’s dimensions and grid tracks to the component that replaces it." },
  PERIPHERAL_ANIMATION_DISTRACTION: { severity: "warning", impactMetric: "churn", title: "Motion appeared at the viewport edge",
    remediation: "Defer peripheral animation until the page is ready and honor prefers-reduced-motion." },
  HYDRATION_DEAD_GAZE: { severity: "warning", impactMetric: "focalDeadGazeMs", title: "Focus arrived before the control was interactive",
    remediation: "Prioritize hydration of the focused control and split or defer noncritical main-thread work." },
};

const injectedBlockTags = new Set(["div", "aside", "header", "section", "nav", "article", "dialog", "form", "footer"]);

function finding(code: Code, frame: FocusFrame, at: TimestampMs, victim: CssSelector | null, culprit: CssSelector | null,
  explanation: string): DiagnosticFinding {
  return { ...rules[code], code, id: `${code}:${frame.frameId}:${victim ?? "viewport"}`,
    frameId: frame.frameId, timestampMs: at, victimSelector: victim, culpritSelector: culprit, explanation };
}

function isAncestor(outer: DomNode, inner: DomNode): boolean {
  if (outer.selector === inner.selector) return false;
  if (inner.semanticOwner === outer.selector || inner.selector.startsWith(`${outer.selector} > `)) return true;
  return outer.depth < inner.depth && outer.rect.x <= inner.rect.x + 1 && outer.rect.y <= inner.rect.y + 1 &&
    outer.rect.x + outer.rect.width >= inner.rect.x + inner.rect.width - 1 &&
    outer.rect.y + outer.rect.height >= inner.rect.y + inner.rect.height - 1;
}

function preferCause(current: ShiftCause, next: ShiftCause): ShiftCause | undefined {
  if (isAncestor(current.node, next.node)) return current;
  if (isAncestor(next.node, current.node)) return next;
  if (current.code !== next.code) return current.code === "UNSIZED_MEDIA_SHIFT" ? current : next;
  if ((current.node.role === "banner") !== (next.node.role === "banner")) {
    return current.node.role === "banner" ? current : next;
  }
  return undefined;
}

function shiftCause(
  previous: Map<CssSelector, DomNode>, current: Map<CssSelector, DomNode>, victim: DomNode, moved: DomNode, hijack: boolean,
): ShiftCause | undefined {
  const down = moved.rect.y - victim.rect.y;
  let best: ShiftCause | undefined;
  let error = Infinity;
  let ambiguous = false;
  for (const node of current.values()) {
    const old = previous.get(node.selector);
    const growth = node.rect.height - (old?.rect.height ?? 0);
    const tag = node.tag ?? "";
    const media = node.hasExplicitAspectRatio === false &&
      (old?.hasExplicitAspectRatio === false || node.intrinsicSize !== undefined || tag === "iframe" || tag === "svg") &&
      ["img", "video", "iframe", "svg"].includes(tag);
    if (growth <= 0 || node.outOfFlow) continue;
    if (media && node.selector === victim.selector) return { code: "UNSIZED_MEDIA_SHIFT", node };
    if (node.rect.y > victim.rect.y + 1 || node.rect.y + node.rect.height > moved.rect.y + 2 ||
      node.rect.x >= moved.rect.x + moved.rect.width || node.rect.x + node.rect.width <= moved.rect.x || down <= 0) continue;
    const injectedBlock = node.role === "banner" || injectedBlockTags.has(tag) || tag.includes("-");
    if (!media && (!hijack || old || node.rect.height <= 16 || !injectedBlock)) continue;
    const mismatch = Math.abs(growth - down);
    if (mismatch > Math.max(8, down * 0.25) || mismatch > error) continue;
    const candidate: ShiftCause = { code: media ? "UNSIZED_MEDIA_SHIFT" : "INJECTED_CONTENT_HIJACK", node };
    if (mismatch < error) {
      best = candidate;
      error = mismatch;
      ambiguous = false;
      continue;
    }
    if (ambiguous || !best) continue;
    best = preferCause(best, candidate);
    ambiguous = !best;
  }
  return ambiguous ? undefined : best;
}

export function diagnose(bundle: CaptureBundle, frames: readonly FocusFrame[], saliency: readonly SaliencyFrame[],
  evidence: Pick<MetricResult, "shifts" | "hijacks">, hydration: { value: TimestampMs; frame: FocusFrame | undefined }): DiagnosticFinding[] {
  const findings = new Map<string, DiagnosticFinding>();
  function record(item: DiagnosticFinding) {
    const key = item.frameId + ":" + item.code;
    if (!findings.has(key)) findings.set(key, item);
  }
  const nodes = bundle.frames.map(frame => frame.dom && new Map(frame.dom.nodes.map(node => [node.selector, node])));
  for (let i = 1; i < frames.length; i++) {
    const prior = frames[i - 1], frame = frames[i], sense = saliency[i];
    const before = nodes[i - 1], after = nodes[i];
    if (!prior || !frame || !sense) continue;
    const victim = prior.focus?.selector && before?.get(prior.focus.selector);
    const moved = victim && after?.get(victim.selector);
    const point = prior.focus?.point;
    if (before && after && victim && moved && point) {
      const shifts = evidence.shifts.filter(shift => shift.before === prior.frameId && shift.after === frame.frameId && shift.weighted > 0);
      for (const shift of shifts) {
        const events = bundle.events.filter(e => e.kind === "LAYOUT_SHIFT" && !e.hadRecentInput && e.timestampMs === shift.timestampMs);
        const down = moved.rect.y - victim.rect.y;
        const matched = events.some(event => event.kind === "LAYOUT_SHIFT" && event.sources.some(source => {
          if (source.selector !== victim.selector && !contains(source.previous, point)) return false;
          const dy = source.current.y - source.previous.y;
          return down > 0 ? dy > 0 && Math.abs(dy - down) <= Math.max(8, down * 0.25) :
            source.selector === victim.selector && (dy !== 0 || source.current.x !== source.previous.x);
        }));
        if (!matched) continue;
        const hijack = evidence.hijacks.some(h => h.category === "CLS_HIJACK" && h.frameId === frame.frameId);
        const cause = shiftCause(before, after, victim, moved, hijack);
        if (cause) record(finding(cause.code, frame, shift.timestampMs, victim.selector, cause.node.selector,
          cause.code === "UNSIZED_MEDIA_SHIFT" ? "Media without a reserved aspect ratio expanded during a layout shift affecting the prior focus." :
            `A new ${Math.round(cause.node.rect.height)} px block appeared above the focus as it moved down and attention shifted.`));
      }
    }
    for (const anomaly of sense.anomalies) {
      const node = anomaly.selector && after?.get(anomaly.selector);
      if (anomaly.code === "FONT_SWAP" && node && (node.role === "heading" || node.selector === frame.focus?.selector ||
        node.selector === prior.focus?.selector) && ["heading", "text", "button", "link"].includes(node.role)) {
        const old = before?.get(node.selector);
        const font = bundle.events.find(event => event.kind === "FONT_SWAP" && event.timestampMs >= prior.timestampMs - 28 &&
          event.timestampMs <= frame.timestampMs + 28);
        if (old && font?.kind === "FONT_SWAP" &&
          Math.max(...(["x", "y", "width", "height"] as const).map(key => Math.abs(node.rect[key] - old.rect[key]))) >= 5) {
          record(finding("FONT_REFLOW_SHIFT", frame, anomaly.timestampMs, node.selector, node.selector,
            `Text bounds changed by at least 5 px when the browser loaded ${font.families.slice(0, 2).join(", ") || "a web font"}.`));
        }
      }
      if (anomaly.code === "SKELETON_TOPOLOGY_MISMATCH" && before && after) {
        const target = (frame.focus?.selector && after.get(frame.focus.selector)) || node;
        const placeholders = [...before.values()].filter(n => n.role === "skeleton");
        if (target && placeholders.length && placeholders.every(n => iou(n.rect, target.rect) < 0.7)) {
          record(finding("SKELETON_MISMATCH", frame, anomaly.timestampMs, prior.focus?.selector ?? null, target.selector,
            "The placeholder boxes disappeared and the final focus occupies a different area."));
        }
      }
    }
    const peripheralHijack = evidence.hijacks.find(h => h.category === "PERIPHERAL_MOTION_DISTRACTION" && h.frameId === frame.frameId);
    const peripheralAnomaly = frame.attribution === "PERIPHERAL_MOTION_DISTRACTION" && prior.focus
      ? sense.anomalies.find(a => a.code === "PERIPHERAL_MOTION_DISTRACTION" && a.selector !== prior.focus?.selector)
      : undefined;
    const motion = peripheralHijack ?? peripheralAnomaly;
    const motionPoint = sense.motionPoint ?? (motion?.selector && frame.focus?.selector === motion.selector ? frame.focus.point : null);
    if (motion && motionPoint && (!prior.focus?.selector || motion.selector !== prior.focus.selector)) {
      const x = motionPoint.x / bundle.viewport.width, y = motionPoint.y / bundle.viewport.height;
      const continuous = saliency[i - 1]?.anomalies.some(item => item.code === "PERIPHERAL_MOTION_DISTRACTION" && item.selector === motion.selector);
      if (!continuous && (x < 0.23 || x > 0.77 || y < 0.23 || y > 0.77)) {
        record(finding("PERIPHERAL_ANIMATION_DISTRACTION", frame, motion.timestampMs, prior.focus?.selector ?? null,
          motion.selector, "A localized motion peak occurred in the outer band of the viewport."));
      }
    }
  }
  const start = hydration.frame;
  if (start?.focus?.interactive && start.focus.selector && hydration.value >= 250) {
    const end = start.timestampMs + hydration.value;
    const task = bundle.events.filter(event => event.kind === "LONG_TASK").filter(event =>
      event.timestampMs < end && event.timestampMs + event.durationMs > start.timestampMs)
      .sort((a, b) => b.durationMs - a.durationMs)[0];
    const detail = task ? ` A ${Math.round(task.durationMs)} ms main-thread task began at ${Math.round(task.timestampMs)} ms and overlapped this interval.` : "";
    record(finding("HYDRATION_DEAD_GAZE", start, start.timestampMs, start.focus.selector, null,
      `The control was in focus for ${Math.round(hydration.value)} ms while awaiting hydration.${detail}`));
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  return [...findings.values()].sort((a, b) => rank[a.severity] - rank[b.severity] || a.timestampMs - b.timestampMs ||
    (a.id < b.id ? -1 : Number(a.id > b.id)));
}
