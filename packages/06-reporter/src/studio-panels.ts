import type { CandidateFocus, DeviceReport, DiagnosticFinding } from "@pivoi/contracts";
import { escapeHtml } from "./escape.ts";

const symbols = {
  shift: '<rect x="4" y="2.5" width="16" height="6" rx="1.5" stroke-dasharray="2.5 2"/><path d="M12 8.5V14.5M9.5 12L12 14.5L14.5 12"/><rect x="4" y="15.5" width="16" height="6" rx="1.5" fill="currentColor" fill-opacity="0.15"/>',
  radar: '<path d="M20 12.5A8.5 8.5 0 1 1 11.5 4"/><circle cx="11.5" cy="12.5" r="2.5" fill="currentColor" fill-opacity="0.2"/><path d="M13.5 10.5L21 3M16 3H21V8"/>',
  layout: '<rect x="3" y="2.5" width="18" height="19" rx="2.5"/><path d="M3 8H21M11 8V21.5"/><rect x="13.5" y="10.8" width="5" height="8" rx="1" fill="currentColor" fill-opacity="0.14" stroke-dasharray="2 1.8" stroke-width="1.3"/>',
  type: '<path d="M5 6.5V3.5H19V6.5M12 3.5V20.5M8.5 20.5H15.5"/><path d="M17.5 14.5L20 17L17.5 19.5"/>',
  contrast: '<path d="M12 2.2C12 2.2 19.2 10 19.2 14.8A7.2 7.2 0 0 1 12 22V2.2Z" fill="currentColor" fill-opacity="0.22" stroke="none"/><path d="M12 2.2C12 2.2 4.8 10 4.8 14.8A7.2 7.2 0 0 0 19.2 14.8C19.2 10 12 2.2 12 2.2Z"/><path d="M12 2.5V21.8"/>',
  spacing: '<path d="M4 3.5H20M4 20.5H20M12 6.5V17.5M9 9.5L12 6.5L15 9.5M9 14.5L12 17.5L15 14.5"/>',
  loader: '<path d="M12 2.5V6M12 18V21.5M2.5 12H6M18 12H21.5M5.28 5.28L7.75 7.75M16.25 16.25L18.72 18.72M18.72 5.28L16.25 7.75M7.75 16.25L5.28 18.72"/>',
  checkCircle: '<circle cx="12" cy="12" r="9" fill="currentColor" fill-opacity="0.11"/><path d="M8.5 12.2L11 14.7L15.8 9.4"/>',
  cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" fill-opacity="0.11"/><rect x="10" y="10" width="4" height="4" rx="0.5"/><path d="M9.5 2.5V6.5M14.5 2.5V6.5M9.5 17.5V21.5M14.5 17.5V21.5M2.5 9.5H6.5M2.5 14.5H6.5M17.5 9.5H21.5M17.5 14.5H21.5"/>',
  liveWave: '<circle cx="12" cy="12" r="2.2" fill="currentColor" fill-opacity="0.25"/><path d="M7.8 7.8A6 6 0 0 0 7.8 16.2M16.2 7.8A6 6 0 0 1 16.2 16.2M4.8 4.8A10.2 10.2 0 0 0 4.8 19.2M19.2 4.8A10.2 10.2 0 0 1 19.2 19.2"/>',
  replay: '<path d="M4.5 12A7.5 7.5 0 1 1 7.2 17.8M4.5 6.5V12H10"/>',
  shieldCheck: '<path d="M12 2.5L20 5.8V11.8C20 16.8 16.5 20.1 12 21.5C7.5 20.1 4 16.8 4 11.8V5.8L12 2.5Z" fill="currentColor" fill-opacity="0.11"/><path d="M8.8 12.2L11.1 14.5L15.6 9.6"/>',
  alert: '<path d="M12 3L21.2 19.5H2.8L12 3Z" fill="currentColor" fill-opacity="0.12"/><path d="M12 9.5V13.8M12 16.8H12.01"/>',
  hourglass: '<path d="M7.5 17.5C7.5 15.6 10.2 14 12 13.2C13.8 14 16.5 15.6 16.5 17.5V21H7.5V17.5Z" fill="currentColor" fill-opacity="0.16" stroke="none"/><path d="M5.5 2.5H18.5M5.5 21.5H18.5M7 2.5V6.5C7 9.2 10.5 11.2 12 12C13.5 11.2 17 9.2 17 6.5V2.5M7 21.5V17.5C7 14.8 10.5 12.8 12 12C13.5 12.8 17 14.8 17 17.5V21.5"/>',
  flag: '<path d="M5 3H19.5L16.2 8.2L19.5 13.5H5Z" fill="currentColor" fill-opacity="0.12"/><path d="M5 3V21.5"/>',
  eyeOff: '<path d="M3 3L21 21M9.9 9.9A3 3 0 0 0 14.1 14.1M6.4 6.6C4.6 7.9 3.3 9.8 2.5 12C4.2 16.2 7.8 18.8 12 18.8C13.9 18.8 15.6 18.2 17.1 17.2M10.4 5.4C10.9 5.3 11.5 5.2 12 5.2C16.2 5.2 19.8 7.8 21.5 12C20.9 13.5 20 14.8 18.9 15.9"/>',
  heading: '<path d="M5.5 3.5V20.5M18.5 3.5V20.5M5.5 12H18.5M4 3.5H7M17 3.5H20M4 20.5H7M17 20.5H20"/>',
  button: '<rect x="3" y="4" width="14" height="10" rx="3" fill="currentColor" fill-opacity="0.1"/><path d="M13.5 11.5L21 15L17.5 16.3L16.2 19.8L13.5 11.5Z" fill="currentColor" fill-opacity="0.15"/>',
  link: '<path d="M9.5 14.5L14.5 9.5M11.2 6.8L13.4 4.6A4.2 4.2 0 1 1 19.4 10.6L17.2 12.8M12.8 17.2L10.6 19.4A4.2 4.2 0 1 1 4.6 13.4L6.8 11.2"/>',
  text: '<path d="M3 4.5H21M3 9.5H18M3 14.5H21M3 19.5H14"/>',
  image: '<path d="M6 21L15.5 10.5L21 16V18.5A2.5 2.5 0 0 1 18.5 21H6Z" fill="currentColor" fill-opacity="0.11" stroke="none"/><rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.5" cy="8.5" r="1.8" fill="currentColor" fill-opacity="0.14"/><path d="M21 16L15.5 10.5L6 20.5"/>',
  banner: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><rect x="3" y="3" width="18" height="6" rx="2" fill="currentColor" fill-opacity="0.18"/><path d="M7 13.5H17M7 17.2H13.5"/>',
  section: '<rect x="3" y="3" width="18" height="6" rx="2" fill="currentColor" fill-opacity="0.1" stroke="none"/><rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="M3 9H21M12 9V21"/>',
  skeleton: '<rect x="3" y="3" width="18" height="18" rx="2.5" stroke-dasharray="3 2.5"/><circle cx="8.5" cy="9" r="2.2" fill="currentColor" fill-opacity="0.12"/><path d="M13 8.2H17.5M6.5 14.5H17.5M6.5 17.8H13.5"/>',
  other: '<path d="M12 2.5L20 7L12 12L4 7Z" fill="currentColor" fill-opacity="0.12" stroke="none"/><path d="M12 2.5L20 7V17L12 21.5L4 17V7Z"/><path d="M12 12L20 7M12 12L4 7M12 12V21.5"/>',
  stopwatch: '<circle cx="12" cy="13.5" r="8" fill="currentColor" fill-opacity="0.08"/><path d="M9.5 2H14.5M12 2V5.5M12 13.5L16 9.5M18 6.5L19.5 5"/>',
  bolt: '<path d="M13.2 2L4.2 13.4H11.6L10.6 22L19.8 10.6H12.4L13.2 2Z" fill="currentColor" fill-opacity="0.12"/>',
  copy: '<rect x="9" y="9" width="11.5" height="12.5" rx="2" fill="currentColor" fill-opacity="0.1"/><path d="M6.5 15H5A2 2 0 0 1 3 13V4.5A2 2 0 0 1 5 2.5H13.5A2 2 0 0 1 15.5 4.5V6"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  layers: '<path d="M12 2.5L21 7.2L12 11.9L3 7.2Z" fill="currentColor" fill-opacity="0.12"/><path d="M3 12L12 16.7L21 12"/><path d="M3 16.8L12 21.5L21 16.8"/>',
  sliders: '<path d="M3 5H21M3 12H21M3 19H21"/><circle cx="8" cy="5" r="2.3" fill="var(--surface)"/><circle cx="16" cy="12" r="2.3" fill="var(--surface)"/><circle cx="10" cy="19" r="2.3" fill="var(--surface)"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  info: '<path stroke-width="2.6" d="M12 5.5v8.2"/><circle cx="12" cy="18" r="1.2" fill="currentColor" stroke="none"/>',
};

type Icon = keyof typeof symbols;
type EventCode = DeviceReport["hijacks"][number]["category"] | DeviceReport["anomalies"][number]["code"];
type FrameChange = (index: number) => void;

export const studioSymbols = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>' +
  Object.entries(symbols).map(([name, paths]) =>
    `<symbol id="studio-icon-${name}" viewBox="0 0 24 24">${paths}</symbol>`).join("") + "</defs></svg>";

function icon(name: Icon, size = ""): string {
  return `<svg class="ic ${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#studio-icon-${name}"></use></svg>`;
}

function tip(label: string, title: string, description: string): string {
  return `<button type="button" class="abbr-tip" aria-label="Explain ${escapeHtml(label)}" aria-expanded="false" data-tip-title="${escapeHtml(title)}" data-tip-desc="${escapeHtml(description)}">${icon("info")}</button>`;
}

const formatMs = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const ms = (value: number) => `${formatMs.format(value)} ms`;

function metricStrip(report: DeviceReport): string {
  const m = report.metrics;
  const rows: [label: string, glyph: Icon, value: string, title: string, description: string, tone?: string][] = [
    ["TTFA", "stopwatch", m.TTFA === null ? "—" : ms(m.TTFA), "Time to first attention",
      "Elapsed time to the first captured frame with an estimated focus. A dash means no frame had a focus."],
    ["pCLS", "shift", m.pCLS.toFixed(3), "Perceptual cumulative layout shift",
      "Layout shift through time to interactive, weighted by attention on the affected area.", m.pCLS >= 0.05 ? "is-warn" : ""],
    ["HJ", "bolt", String(m.hijackCount), "Attention hijacks",
      "Count of attention jumps attributed to a disruptive change in the page.", m.hijackCount > 0 ? "is-alert" : ""],
    ["Gaze", "hourglass", ms(m.focalDeadGazeMs), "Focal dead gaze",
      "Longest interval spent focused on an interactive element while it awaited hydration." +
      (m.focalDeadGazeSelector ? ` Target element: ${m.focalDeadGazeSelector}` : ""), m.focalDeadGazeMs > 0 ? "is-warn" : ""],
  ];
  return `<dl id="studio-kpis" class="kpi-strip" aria-label="Core audit metrics">${rows.map(([label, glyph, value, title, description, tone]) =>
    `<div class="kpi-chip stat ${tone ?? ""}"><dt class="kpi-head">${icon(glyph)}<span class="kpi-label">${label}</span>${tip(label, title, description)}</dt><dd class="kpi-val">${value}</dd></div>`).join("")}</dl>`;
}

const eventLabels: Record<EventCode, [string, string, Icon, string]> = {
  CLS_HIJACK: ["CLS", "Layout shift hijack", "shift", "A layout shift moved attention to a different element."],
  PERIPHERAL_MOTION_DISTRACTION: ["PMD", "Peripheral motion", "radar", "Motion near the edge of the viewport drew attention."],
  SKELETON_TOPOLOGY_MISMATCH: ["STM", "Skeleton topology mismatch", "layout", "The placement of the loaded content differed from its placeholder."],
  FONT_SWAP: ["FONT", "Font swap and text reflow", "type", "A font change altered the rendered text layout."],
  SECTION_COLOR_DISCONTINUITY: ["ΔE", "Section color discontinuity", "contrast", "The capture detected an abrupt color change between page sections."],
  SECTION_SPACING_DISCONTINUITY: ["SPACE", "Section spacing discontinuity", "spacing", "The capture detected an abrupt change in spacing between page sections."],
};

function eventsCard(report: DeviceReport): string {
  const hijackKeys = new Set(report.hijacks.map(e => `${e.frameId}:${e.category}`));
  const events = [
    ...report.hijacks.map(e => ({ ...e, code: e.category, kind: "hijack" })),
    ...report.anomalies.filter(e => !hijackKeys.has(`${e.frameId}:${e.code}`)).map(e => ({ ...e, kind: "anomaly" })),
  ].sort((a, b) => a.timestampMs - b.timestampMs || Number(b.kind === "hijack") - Number(a.kind === "hijack") || a.frameId - b.frameId);
  const rows = events.map(event => {
    const [abbr, title, glyph, explanation] = eventLabels[event.code];
    const label = `${event.kind === "hijack" ? "Hijack" : "Anomaly"} · ${title} at ${ms(event.timestampMs)}${event.selector ? ` · ${event.selector}` : ""}`;
    return `<div class="ev-item ev-item--${event.kind}">
      <span class="ev-icon">${icon(glyph)}</span><span class="ev-main"><span class="ev-time">${ms(event.timestampMs)}</span><span class="ev-kind">
      <button type="button" class="ev-code" data-frame="${event.frameId}" data-time-ms="${event.timestampMs}" data-kind="${event.kind}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${abbr}</button>
      ${tip(abbr, title, explanation)}</span> <span class="ev-target">${escapeHtml(event.selector ?? "—")}</span></span></div>`;
  });
  return `<section class="insp-card" aria-label="Attention events">
    <div class="card-top"><h2 class="card-heading"><span class="rail-icon">${icon("bolt")}</span>Events</h2><span class="count-pill">${events.length}</span></div>
    <div class="events-list">${rows.join("") || '<div class="ev-item" style="cursor:default"><span class="rail-icon"></span><span class="ev-target">No attention events</span></div>'}</div></section>`;
}

const findingHeadings: Record<DiagnosticFinding["code"], string> = {
  UNSIZED_MEDIA_SHIFT: "Media shifted the layout",
  INJECTED_CONTENT_HIJACK: "New content moved the focus",
  FONT_REFLOW_SHIFT: "Font swap moved text",
  SKELETON_MISMATCH: "Content shifted after its placeholder",
  PERIPHERAL_ANIMATION_DISTRACTION: "Motion near the page edge",
  HYDRATION_DEAD_GAZE: "Focused control wasn’t ready",
};

function fixPrompt(report: DeviceReport, finding: DiagnosticFinding): string {
  return [
    `Fix “${findingHeadings[finding.code]}” on ${report.url}.`,
    `Pivoi recorded this on ${report.device} (${report.viewport.width} × ${report.viewport.height}) at ${ms(finding.timestampMs)} (frame ${finding.frameId}).`,
    finding.explanation,
    finding.culpritSelector && `Suspected source: ${finding.culpritSelector}`,
    finding.victimSelector && `Affected element: ${finding.victimSelector}`,
    finding.remediation,
    `Rerun Pivoi at the same viewport. Check that ${finding.code} no longer appears here and compare ${finding.impactMetric} before and after.`,
  ].filter(Boolean).join("\n");
}

function diagnosticsCard(report: DeviceReport): string {
  if (!report.findings.length) return "";
  const selectorRow = (label: string, value: string | null) => value === null ? "" : `
    <div class="finding-selector"><span class="finding-key">${label}</span><div class="selector-pill">
      <code class="selector-text">${escapeHtml(value)}</code>
      <button type="button" class="copy-btn" aria-label="Copy ${label.toLowerCase()} selector" data-hover-tip="Copy selector">${icon("copy", "ic--sm")}</button>
      <span class="sr-only" role="status"></span></div></div>`;
  const cards = report.findings.map(finding => `<article class="finding">
    <div class="finding-heading">
      <h3><button type="button" class="finding-jump" data-frame="${finding.frameId}" data-hover-tip="Show frame at ${ms(finding.timestampMs)}">${escapeHtml(findingHeadings[finding.code])}</button></h3>
      <span class="finding-severity" data-severity="${finding.severity}">${finding.severity}</span>
    </div>
    <div class="finding-actions">
      <button type="button" class="copy-btn finding-copy" aria-label="Copy fix prompt">${icon("copy", "rail-icon")}<span>Copy fix prompt</span></button>
      <details class="finding-evidence"><summary aria-label="Diagnostic evidence" data-hover-tip="Diagnostic evidence">${icon("chevron", "ic--sm drawer-chevron")}</summary>
        <p>${escapeHtml(finding.explanation)}</p>
        ${selectorRow("Culprit", finding.culpritSelector)}${selectorRow("Victim", finding.victimSelector)}
      </details>
    </div>
    <pre class="finding-prompt" aria-label="Fix prompt" hidden>${escapeHtml(fixPrompt(report, finding))}</pre>
    <span class="sr-only" role="status"></span></article>`);
  return `<section class="insp-card" aria-label="Diagnostics">
    <div class="card-top"><h2 class="card-heading"><span class="rail-icon">${icon("layout")}</span>Diagnostics</h2><span class="count-pill">${cards.length}</span></div>
    ${cards.join("")}</section>`;
}

function captureCard(report: DeviceReport): string {
  const { degradations, metrics } = report;
  const endDescriptions = {
    QUIET: "Network activity, CPU activity and the viewport settled during the quiet window.",
    READY_WINDOW: "The capture reached the end of its observation window after readiness.",
    HARD_TIMEOUT: "The capture reached its maximum allowed duration.",
  };
  const model = report.saliencyModel === "heuristic" ? "Heuristic" : report.saliencyModel.toUpperCase();
  const mode = report.mode === "off" ? "local" : `${report.mode === "on" ? "live" : "replay"} Jev`;
  const method = `${report.saliencyModel} saliency · ${report.mode === "off" ? "local (no Jev)" : mode}`;
  const modeDescription = {
    off: "The local engine selected the focus using the saliency estimates.",
    on: "The Jev service evaluated the candidates during capture.",
    replay: "The arbiter used previously recorded Jev responses.",
  };
  const info = (label: string, value: string, valueHelp = "", labelHelp = "") =>
    `<dt class="kv-k"><span>${label}</span>${labelHelp}</dt><dd class="kv-v"><span>${escapeHtml(value)}</span>${valueHelp}</dd>`;
  const warningDetails: Partial<Record<DeviceReport["degradations"][number]["code"], [string, string]>> = {
    DOM_SNAPSHOT_STALE: ["Stale DOM snapshot", "The screenshot and the DOM snapshot were too far apart in time to ground a focus reliably."],
    CAPTURE_BACKPRESSURE: ["Capture backpressure", "Frame updates exceeded the capture buffer. Intermediate frames were dropped."],
    SALIENCY_MODEL_UNAVAILABLE: ["Saliency model unavailable", "The requested model was unavailable. Check the recorded saliency model for this capture."],
  };
  const warnings = degradations.map(d => {
    const readable = d.code.toLowerCase().replaceAll("_", " ");
    const [title, explanation] = warningDetails[d.code] ?? [readable.charAt(0).toUpperCase() + readable.slice(1), d.message];
    return `<li class="deg-card"><div class="deg-card-head"><span class="deg-card-code"><code>${escapeHtml(d.code)}</code></span>${tip(d.code, title, explanation)}</div><p class="deg-card-msg">${escapeHtml(d.message)}</p></li>`;
  });
  return `<section class="insp-card insp-card--flush" aria-label="Capture details">
    <details class="details-accordion"><summary><span class="details-summary-left"><span class="rail-icon">${icon("sliders")}</span><span class="details-summary-label">Capture</span>
    ${warnings.length ? `<span class="deg-indicator" aria-label="${warnings.length} capture warnings"><span class="deg-dot"></span>${warnings.length}</span>` : ""}</span>${icon("chevron", "ic--sm drawer-chevron")}</summary>
    <div class="drawer-clip"><div class="details-body"><dl class="kv-grid">
      ${info("Viewport", `${report.viewport.width} × ${report.viewport.height}`)}
      ${info("raw CLS", metrics.rawCLS.toFixed(3), "", tip("raw CLS", "Cumulative layout shift", "Unweighted layout shift recorded through time to interactive."))}
      ${info("TTI", ms(report.ttiMs), "", tip("TTI", "Time to interactive", "Time from capture start to the interaction boundary used for scoring."))}
      ${report.readyAtMs !== undefined && Math.round(report.ttiMs) !== Math.round(report.readyAtMs) ? info("Ready", ms(report.readyAtMs)) : ""}
      ${info("End", report.captureEnd, tip(report.captureEnd, "Capture end condition", endDescriptions[report.captureEnd]))}
      ${info("Model", `${model} · ${mode}`, tip("model", method, `${modeDescription[report.mode]} Model ID: ${report.modelId}`))}
      </dl>${warnings.length ? `<ul class="deg-list">${warnings.join("")}</ul>` : ""}</div></div></details></section>`;
}

export function studioPanels(report: DeviceReport): { kpis: string; inspector: string } {
  const focus = `<section class="insp-card" aria-label="Current frame focus">
    <div class="focus-header"><span class="role-icon-pill" id="focus-role" role="img"></span><h2 class="focus-label" id="focus"></h2></div>
    <div class="selector-pill"><code class="selector-text" id="selector"></code><button type="button" id="copy-selector" class="copy-btn" aria-label="Copy CSS selector" data-hover-tip="Copy selector">${icon("copy", "ic--sm")}</button><span class="sr-only" id="copy-status" role="status"></span></div>
    <div class="meta-pills" id="observation"></div>
    <details class="drawer" id="candidate-drawer"><summary><span class="drawer-title"><span class="rail-icon">${icon("layers")}</span>Candidates <span id="candidate-count" class="drawer-count">0</span></span>${icon("chevron", "ic--sm drawer-chevron")}</summary>
    <div class="drawer-clip"><div id="candidate-list" class="cand-list"></div></div></details></section>`;
  return { kpis: metricStrip(report), inspector: `<aside id="studio-inspector" class="inspector-col" aria-label="Frame inspector and diagnostics">${focus}${eventsCard(report)}${diagnosticsCard(report)}${captureCard(report)}</aside>` };
}

export function mountPanels(report: DeviceReport, highlight: (candidate: CandidateFocus | null) => void): FrameChange {
  const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const inspector = get("studio-inspector");
  const label = get("focus");
  const roleIcon = get("focus-role");
  const selector = get("selector");
  const copy = get<HTMLButtonElement>("copy-selector");
  const status = get("copy-status");
  const meta = get("observation");
  const candidates = get("candidate-list");
  const count = get("candidate-count");
  const drawer = get<HTMLDetailsElement>("candidate-drawer");
  const events = inspector.querySelectorAll<HTMLButtonElement>("button[data-frame]");
  const svgNs = "http://www.w3.org/2000/svg";

  function glyph(name: string, size = "") {
    const svg = document.createElementNS(svgNs, "svg");
    for (const [key, value] of Object.entries({
      class: `ic ${size}`, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
    })) svg.setAttribute(key, value);
    const use = document.createElementNS(svgNs, "use");
    use.setAttribute("href", "#studio-icon-" + name);
    svg.append(use);
    return svg;
  }

  function span(className: string, content?: string) {
    const node = document.createElement("span");
    node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function pill(text: string, name: string, title: string, explanation = "", tone = "") {
    const node = span("micro-pill " + tone);
    const value = document.createElement("strong");
    value.textContent = text;
    node.append(glyph(name, "ic--xs"), value);
    if (explanation) {
      const help = document.createElement("button");
      help.type = "button";
      help.className = "abbr-tip";
      help.setAttribute("aria-label", "Explain " + text);
      help.setAttribute("aria-expanded", "false");
      help.dataset.tipTitle = title;
      help.dataset.tipDesc = explanation;
      help.append(glyph("info"));
      node.append(help);
    } else {
      node.dataset.hoverTip = title;
      node.setAttribute("aria-label", title);
    }
    return node;
  }

  let index = -1;
  function bindCopy(button: HTMLButtonElement, field: HTMLElement, feedback: HTMLElement) {
    const symbol = button.querySelector("use");
    const caption = button.querySelector("span");
    const isPrompt = field.classList.contains("finding-prompt");
    let attempt = 0;
    let timer: number | undefined;
    function reset() {
      attempt++;
      window.clearTimeout(timer);
      symbol?.setAttribute("href", "#studio-icon-copy");
      if (caption) caption.textContent = "Copy fix prompt";
      else button.dataset.hoverTip = "Copy selector";
      feedback.textContent = "";
    }
    const onCopy = async () => {
      const value = field.textContent;
      if (!value || button.disabled) return;
      const current = ++attempt;
      let copied = false;
      try {
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(value);
          copied = true;
        }
      } catch { copied = false; }
      if (attempt !== current || !button.isConnected || button.onclick !== onCopy) return;
      if (!copied) {
        if (isPrompt) field.hidden = false;
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(field);
          selection.removeAllRanges();
          selection.addRange(range);
          try { copied = typeof document.execCommand === "function" && document.execCommand("copy"); }
          catch { copied = false; }
        }
      }
      if (isPrompt) field.hidden = copied;
      const message = isPrompt
        ? (copied ? "Fix prompt copied" : "Select and copy the fix prompt")
        : (copied ? "Selector copied" : "Select and copy the CSS selector");
      if (caption) caption.textContent = copied ? "Copied" : "Copy manually";
      else button.dataset.hoverTip = message;
      feedback.textContent = message;
      symbol?.setAttribute("href", copied ? "#studio-icon-check" : "#studio-icon-copy");
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (button.onclick === onCopy && attempt === current) reset();
      }, 1100);
    };
    button.onclick = onCopy;
    reset();
    return reset;
  }
  const resetCopyFeedback = bindCopy(copy, selector, status);
  for (const row of inspector.querySelectorAll(".finding, .finding-selector .selector-pill")) {
    const button = row.querySelector<HTMLButtonElement>(".copy-btn");
    const field = row.querySelector<HTMLElement>(":scope > code, :scope > pre");
    const feedback = row.querySelector<HTMLElement>(':scope > [role="status"]');
    if (button && field && feedback) bindCopy(button, field, feedback);
  }
  for (const button of events) {
    button.onclick = () => document.dispatchEvent(new CustomEvent("pivoi-seek", { detail: Number(button.dataset.frame) }));
  }

  function renderCandidates() {
    const frame = report.frames[index];
    if (!frame) return;
    const { candidates: choices } = frame;
    let hovered: number | undefined;
    let focused: number | undefined;
    let pinned: number | undefined;
    function updateHighlight() {
      const active = hovered ?? focused ?? pinned;
      for (const [rank, row] of rows.entries()) {
        row.classList.toggle("is-highlighted", rank === active);
        row.setAttribute("aria-pressed", String(rank === pinned));
      }
      highlight(active === undefined ? null : choices[active] ?? null);
    }
    const rows = choices.map((candidate, rank) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "cand-row";
      row.setAttribute("aria-pressed", "false");
      row.onpointerenter = row.onpointermove = event => {
        if (event.pointerType === "touch" || hovered === rank) return;
        hovered = rank;
        updateHighlight();
      };
      row.onpointerleave = () => {
        hovered = undefined;
        updateHighlight();
      };
      row.onfocus = () => {
        if (row.matches(":focus-visible")) {
          focused = rank;
          hovered = undefined;
        }
        updateHighlight();
      };
      row.onblur = () => {
        focused = undefined;
        updateHighlight();
      };
      row.onclick = () => {
        pinned = pinned === rank ? undefined : rank;
        focused = hovered = undefined;
        updateHighlight();
      };
      const role = span("rail-icon");
      role.dataset.hoverTip = candidate.selector ? candidate.role.charAt(0).toUpperCase() + candidate.role.slice(1) + " element" : "Visual region";
      role.append(glyph(candidate.role));
      const text = span("cand-label", candidate.label);
      text.title = candidate.fullLabel ?? candidate.label;
      const pct = Math.round(candidate.saliency * 100);
      const score = span("cand-score");
      score.title = `Saliency ${pct}%`;
      const track = span("cand-bar");
      const fill = span("cand-bar-fill");
      fill.style.width = pct + "%";
      track.append(fill);
      score.append(span("", pct + "%"), track);
      row.append(role, text, score);
      return row;
    });
    if (rows.length) candidates.replaceChildren(...rows);
    else {
      const empty = document.createElement("div");
      empty.className = "cand-row";
      empty.append(span("rail-icon"), span("ev-target", "No candidates"));
      candidates.replaceChildren(empty);
    }
    highlight(null);
  }
  drawer.ontoggle = () => { if (!drawer.open) renderCandidates(); };
  const sources: Record<DeviceReport["frames"][number]["source"], [Icon, string, string]> = {
    local: ["cpu", "Local arbitration", "The local arbiter estimated focus from saliency and changes between frames."],
    live: ["liveWave", "Live Jev arbitration", "The Jev service evaluated the candidates during this capture."],
    replay: ["replay", "Recorded Jev arbitration", "The arbiter reused a Jev response recorded for these candidates."],
  };
  return frameIndex => {
    const frame = report.frames[frameIndex];
    if (!frame || frameIndex === index) return;
    index = frameIndex;
    const focus = frame.focus;
    label.textContent = focus?.label ?? "No focus observed";
    label.title = focus?.fullLabel ?? focus?.label ?? "";
    label.classList.toggle("is-empty", !focus);
    roleIcon.dataset.hoverTip = focus ? focus.role.charAt(0).toUpperCase() + focus.role.slice(1) + " element" : "No observed focus";
    roleIcon.setAttribute("aria-label", roleIcon.dataset.hoverTip);
    roleIcon.replaceChildren(glyph(focus?.role ?? "eyeOff"));
    selector.textContent = focus?.selector ?? (frame.staleDom ? "DOM evidence unavailable" : "—");
    selector.title = focus?.selector ?? "";
    selector.classList.toggle("is-muted", !focus?.selector);
    copy.disabled = !focus?.selector;
    resetCopyFeedback();

    const chips: HTMLElement[] = [];
    if (frame.phase) chips.push(pill(frame.phase, frame.phase === "ready" ? "checkCircle" : "loader", "Capture phase: " + frame.phase));
    chips.push(pill(frame.source, ...sources[frame.source]));
    const pct = Math.round(frame.confidence * 100) + "%";
    chips.push(pill(pct, "shieldCheck", "Estimated focus confidence: " + pct));
    if (focus?.pendingHydration) chips.push(pill("HYDRATING", "hourglass", "Pending hydration", "The focused element is visible and awaiting hydration before it can handle interactions.", "micro-pill--warn"));
    if (frame.staleDom) chips.push(pill("STALE", "alert", "Stale DOM snapshot", "A corresponding DOM snapshot was unavailable or too far from this frame in time.", "micro-pill--warn"));
    for (const flag of frame.qualityFlags) {
      const bot = flag === "bot-challenge";
      chips.push(pill(bot ? "BOT" : "FALLBACK", "flag", bot ? "Anti-bot challenge" : "Single-candidate fallback",
        bot ? "The viewport contains text associated with a bot challenge." : "The engine used one visual candidate because DOM evidence was unavailable.", "micro-pill--alert"));
    }
    meta.replaceChildren(...chips);
    count.textContent = String(frame.candidates.length);
    renderCandidates();
    for (const button of events) {
      const current = Number(button.dataset.frame) === frame.frameId;
      button.closest(".ev-item")?.classList.toggle("is-active", current);
      button.closest(".finding")?.classList.toggle("is-active", current);
      if (current) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  };
}

export function bindStudioTips(): void {
  const popup = document.createElement("div");
  popup.id = "pivoi-tooltip";
  popup.hidden = true;
  popup.setAttribute("role", "tooltip");
  const title = document.createElement("strong");
  title.className = "tip-title";
  const description = document.createElement("span");
  description.className = "tip-desc";
  popup.append(title, description);
  document.body.append(popup);
  let anchor: HTMLElement | null = null;
  let pinned = false;
  const trigger = (target: EventTarget | null) => target instanceof Element
    ? target.closest<HTMLElement>("[data-hover-tip],button[data-tip-title][data-tip-desc]") : null;
  const observeFrame = new MutationObserver(() => {
    if (anchor && !anchor.isConnected) close();
    else if (anchor?.dataset.hoverTip) title.textContent = anchor.dataset.hoverTip;
  });
  function close() {
    observeFrame.disconnect();
    if (anchor?.classList.contains("abbr-tip")) anchor.setAttribute("aria-expanded", "false");
    anchor?.removeAttribute("aria-describedby");
    anchor = null;
    pinned = false;
    popup.hidden = true;
    popup.style.left = "";
    popup.style.top = "";
  }
  function show(button: HTMLElement, pin: boolean) {
    close();
    anchor = button;
    pinned = pin;
    title.textContent = button.dataset.hoverTip ?? button.dataset.tipTitle ?? "";
    description.textContent = button.dataset.tipDesc ?? "";
    if (button.classList.contains("abbr-tip")) button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-describedby", popup.id);
    popup.style.left = "0px";
    popup.style.top = "0px";
    popup.hidden = false;
    const bounds = button.getBoundingClientRect();
    const width = popup.offsetWidth, height = popup.offsetHeight, pad = 10;
    const left = bounds.left + (bounds.width - width) / 2;
    const above = bounds.top - height - 8;
    popup.style.left = Math.round(Math.max(pad, Math.min(left, innerWidth - width - pad))) + "px";
    popup.style.top = Math.round(Math.max(pad, Math.min(above >= pad ? above : bounds.bottom + 8, innerHeight - height - pad))) + "px";
    const frameRegion = button.closest("#observation, #candidate-list");
    if (frameRegion) observeFrame.observe(frameRegion, { childList: true });
    else if (button.hasAttribute("data-hover-tip")) observeFrame.observe(button, { attributes: true, attributeFilter: ["data-hover-tip"] });
  }
  document.addEventListener("focusin", event => {
    const button = trigger(event.target);
    if (button) show(button, false);
    else close();
  });
  document.addEventListener("focusout", event => { if (trigger(event.target) === anchor && !pinned) close(); });
  document.addEventListener("pointerover", event => {
    const button = trigger(event.target);
    if (event.pointerType !== "touch" && button && button !== anchor && !pinned) show(button, false);
  });
  document.addEventListener("pointerout", event => {
    if (!pinned && anchor && trigger(event.target) === anchor && trigger(event.relatedTarget) !== anchor && document.activeElement !== anchor) close();
  });
  document.addEventListener("click", event => {
    const button = trigger(event.target);
    if (!button?.classList.contains("abbr-tip") || (button === anchor && pinned)) close();
    else show(button, true);
  });
  document.addEventListener("keydown", event => { if (event.key === "Escape") close(); });
  document.addEventListener("scroll", close, { capture: true, passive: true });
  window.addEventListener("resize", close);
}
