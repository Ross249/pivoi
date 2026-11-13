import type { Annotation, Audit, AuditConfig, Box, Device, SampleFrame, VisualChangeRegion } from "../src/types";

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing interface element: ${id}`);
  return element as T;
};
const field = (id: string) => $<HTMLInputElement | HTMLSelectElement>(id);
const palette = ["#d96b3b", "#718f5a", "#627ca3", "#a27d38", "#9b7397"];
let current: Audit | undefined;
let frameIndex = 0;
let selectedRegion: string | undefined;
let selectedChange: string | undefined;
let overlayMode: "focus" | "changes" = "focus";
let stream: EventSource | undefined;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let playTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let annotating = false;
let jevConfigured = false;
let busy = false;
let selectionVersion = 0;
let cancelAnnotationDrag = () => {};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function seconds(value: number | undefined): string {
  return value === undefined ? "—" : `${(value / 1000).toFixed(2)}s`;
}

function domain(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

function color(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

function toast(message: string): void {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

function showError(message: string): void {
  $("form-error").textContent = message;
  $("form-error").hidden = false;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const body: { error?: string } = await response.json();
      if (body.error) message = body.error;
    } catch { /* A proxy or interrupted server may return a non-JSON error. */ }
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function screenshot(audit: Audit, frame: SampleFrame): string {
  return `/api/audits/${encodeURIComponent(audit.id)}/frames/${encodeURIComponent(frame.screenshot)}`;
}

function updateMethodNote(): void {
  $("method-note").textContent = field("analyzer").value === "jev"
    ? "Jev sends selected screenshots and region metadata to TypeSafe's API."
    : "Local contrast and changes. No screenshots are sent to Jev.";
}

function updateReadyField(): void {
  const type = field("ready-type").value;
  $("ready-value-field").hidden = type === "timeout";
  $<HTMLInputElement>("ready-value").required = type !== "timeout";
  $("ready-value-label").textContent = type === "window-flag" ? "Window flag name" : "CSS selector";
  $<HTMLInputElement>("ready-value").placeholder = type === "window-flag" ? "appReady" : "#app-ready";
}

function setSelect(id: string, value: string): void {
  const select = $<HTMLSelectElement>(id);
  if (![...select.options].some(option => option.value === value)) {
    const option = element("option", "", value);
    option.value = value;
    select.append(option);
  }
  select.value = value;
}

function setCaptureDevice(device: Device): void {
  field("device").value = device;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-capture-device]")) button.setAttribute("aria-pressed", String(button.dataset.captureDevice === device));
}

function fillConfig(config: AuditConfig): void {
  setCaptureDevice(config.device);
  for (const [id, value] of Object.entries({ duration: config.durationMs, interval: config.intervalMs, "top-n": config.topN, analyzer: config.analyzer, network: config.network ?? "public", "ready-type": config.ready.type })) setSelect(id, String(value));
  field("ready-value").value = config.ready.type === "selector" ? config.ready.selector : config.ready.type === "window-flag" ? config.ready.name : "";
  updateReadyField();
  updateMethodNote();
}

function readConfig(): AuditConfig {
  const readyType = field("ready-type").value;
  const value = field("ready-value").value.trim();
  return {
    url: field("url").value.trim(),
    device: field("device").value as AuditConfig["device"],
    durationMs: Number(field("duration").value),
    intervalMs: Number(field("interval").value),
    topN: Number(field("top-n").value),
    analyzer: field("analyzer").value as AuditConfig["analyzer"],
    network: field("network").value as AuditConfig["network"],
    ready: readyType === "selector" ? { type: "selector", selector: value } : readyType === "window-flag" ? { type: "window-flag", name: value } : { type: "timeout" },
  };
}

function setBusy(value: boolean): void {
  busy = value;
  $<HTMLButtonElement>("analyze").disabled = value;
  $("analyze").textContent = value ? "Running…" : "Analyze ↗";
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-capture-device]")) button.disabled = value;
}

function stopPlayback(): void {
  clearTimeout(playTimer);
  playTimer = undefined;
  $("play").textContent = "▶";
  $("play").setAttribute("aria-label", "Play frames");
}

function stopWatching(): void {
  stream?.close();
  stream = undefined;
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function receiveAudit(audit: Audit): void {
  const changedAudit = current?.id !== audit.id;
  const wasComplete = current?.status === "complete";
  current = audit;
  if (changedAudit) { frameIndex = 0; selectedRegion = undefined; selectedChange = undefined; stopPlayback(); toggleAnnotation(false); }
  if (audit.status === "complete" && (changedAudit || !wasComplete)) frameIndex = Math.max(0, (audit.capture?.frames.length ?? 1) - 1);
  const running = !["complete", "failed"].includes(audit.status);
  $<HTMLButtonElement>("annotate").disabled = audit.status !== "complete";
  if (audit.status !== "complete") toggleAnnotation(false);
  setBusy(running);
  $("progress-panel").hidden = !running;
  $("progress-status").textContent = audit.status;
  $("progress-message").textContent = audit.progress || "Preparing analysis…";
  for (const step of document.querySelectorAll<HTMLElement>("[data-step]")) step.dataset.active = String(step.dataset.step === audit.status);
  if (!running) stopWatching();
  if (audit.status === "failed") showError(audit.error || "This analysis failed. Please try again.");
  const showReport = Boolean(audit.capture?.frames.length) && !running;
  document.body.classList.toggle("has-report", showReport);
  $("report").hidden = !showReport;
  if (showReport) renderReport(audit);
}

function watchAudit(id: string): void {
  stopWatching();
  stream = new EventSource(`/api/audits/${encodeURIComponent(id)}/events`);
  stream.onmessage = event => {
    if (current?.id !== id) return;
    try { receiveAudit(JSON.parse(event.data) as Audit); } catch { toast("Could not read an analysis update. Reconnecting…"); }
  };
  stream.onerror = () => {
    stream?.close();
    stream = undefined;
    const poll = async () => {
      if (current?.id !== id || !busy) return;
      try {
        receiveAudit(await api<Audit>(`/api/audits/${encodeURIComponent(id)}`));
      } catch {
        $("progress-message").textContent = "Connection interrupted. Retrying…";
      }
      if (current?.id === id && busy) pollTimer = setTimeout(() => { void poll(); }, 1500);
    };
    void poll();
  };
}

async function openAudit(id: string, changeLocation = true): Promise<void> {
  const version = ++selectionVersion;
  stopWatching();
  stopPlayback();
  toggleAnnotation(false);
  try {
    const audit = await api<Audit>(`/api/audits/${encodeURIComponent(id)}`);
    if (version !== selectionVersion) return;
    $("form-error").hidden = true;
    field("url").value = audit.config.url;
    fillConfig(audit.config);
    receiveAudit(audit);
    if (changeLocation) history.replaceState(null, "", `?audit=${encodeURIComponent(id)}`);
    if (busy) watchAudit(id);
  } catch (error) {
    if (version === selectionVersion) {
      setBusy(false);
      showError(error instanceof Error ? error.message : "Could not load this analysis.");
    }
  }
}

function metric(label: string, value: string, detail: string): HTMLElement {
  const node = element("div", "metric");
  node.append(element("p", "metric-label", label), element("p", "metric-value", value));
  node.title = detail;
  node.setAttribute("aria-label", `${label}: ${value}. ${detail}`);
  return node;
}

function renderReport(audit: Audit): void {
  const capture = audit.capture!;
  const report = audit.report;
  const created = new Date(audit.createdAt);
  $("report-domain").textContent = created.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  $("report-domain").title = `${created.toLocaleString()} · ${audit.config.url}`;
  $("report-domain").setAttribute("aria-label", `Audit at ${created.toLocaleString()}`);
  $("report-meta").textContent = `${capture.viewport.width} × ${capture.viewport.height}`;
  $("report-device").textContent = audit.config.device === "mobile" ? "Mobile" : "Desktop";
  $("report-device").title = capture.deviceProfile?.name ?? audit.config.device;
  $<HTMLAnchorElement>("export").href = `/api/audits/${encodeURIComponent(audit.id)}/report`;
  const accessProblem = capture.pageAccess === "challenge" ? "Access challenge" : capture.pageAccess === "http-error" ? `HTTP ${capture.httpStatus ?? "error"}` : "";
  $("report-warning").textContent = audit.status === "failed" ? "Analysis failed · Partial report" : accessProblem;
  $("report-warning").title = capture.pageTitle ?? "";
  $("report-warning").hidden = audit.status !== "failed" && !accessProblem;
  $("metrics").replaceChildren(
    metric("Duration", seconds(capture.durationMs), "Observation window"),
    metric("Frames", `${report?.analyzedFrames ?? 0}/${capture.frames.length}`, `Analyzed / captured; top ${audit.config.topN} focus regions`),
    metric("CLS", report ? report.cls.toFixed(3) : "—", "Cumulative layout shift, measured within the capture"),
    metric("FCP", seconds(report?.fcpMs), `First contentful paint; LCP ${seconds(report?.lcpMs)}`),
  );
  const filmstrip = $("filmstrip");
  filmstrip.replaceChildren();
  capture.frames.forEach((frame, index) => {
    const button = element("button", "film-frame");
    button.type = "button";
    button.setAttribute("aria-label", `Frame ${index + 1}, ${seconds(frame.timestampMs)}`);
    button.dataset.index = String(index);
    const img = element("img");
    img.src = screenshot(audit, frame);
    img.alt = "";
    img.loading = "lazy";
    button.append(img, element("span", "", seconds(frame.timestampMs)));
    button.addEventListener("click", () => { stopPlayback(); selectFrame(index); });
    filmstrip.append(button);
  });
  $<HTMLInputElement>("timeline").max = String(capture.frames.length - 1);
  $("capture-end").textContent = `${capture.readyReached ? "✓ " : ""}${seconds(capture.durationMs)}`;
  $("capture-end").title = capture.readyReached ? "Ready condition reached" : "Observation ended";
  renderTimelines(audit);
  renderDiagnostics(audit);
  const notes = new Set([
    ...capture.warnings,
    ...(report?.notes ?? []),
    "CLS is the maximum session-window layout shift during this capture. FCP and LCP are browser-observed paint timings.",
    `Device: ${audit.config.device}, ${capture.viewport.width} × ${capture.viewport.height}. Interval: ${audit.config.intervalMs} ms. Network: ${audit.config.network ?? "public"}.`,
    "Focus scores are experimental prominence ratings from 0 to 4, not eye-tracking measurements. Changes are local image differences from the previous captured frame.",
    `Analyzer: ${audit.config.analyzer}. Recorded: ${created.toLocaleString()}. URL: ${audit.config.url}.`,
  ]);
  if (audit.config.analyzer === "heuristic") notes.add("Heuristic labels use local contrast and changes, without Jev.");
  $("report-notes").replaceChildren(...[...notes].map(note => element("li", "", note)));
  if (report?.model) $("report-notes").append(element("li", "", `Analysis model: ${report.model}`));
  selectFrame(frameIndex);
}

function selectFrame(index: number): void {
  const frames = current?.capture?.frames;
  if (!current || !frames?.length) return;
  cancelAnnotationDrag();
  frameIndex = Math.max(0, Math.min(index, frames.length - 1));
  const frame = frames[frameIndex];
  $<HTMLInputElement>("timeline").value = String(frameIndex);
  $("timeline").setAttribute("aria-valuetext", `Frame ${frameIndex + 1} at ${seconds(frame.timestampMs)}`);
  $("frame-position").textContent = `${frameIndex + 1} / ${frames.length}`;
  $("frame-position").setAttribute("aria-label", `Frame ${frameIndex + 1} of ${frames.length}`);
  $("frame-time").textContent = seconds(frame.timestampMs);
  $("frame-pixel-change").textContent = frame.visualChange === undefined ? "" : `Δ ${(frame.visualChange * 100).toFixed(frame.visualChange > 0 && frame.visualChange < 0.001 ? 3 : 1)}%`;
  $("frame-pixel-change").title = "Pixel change from the previous captured frame";
  $("change-count").textContent = String(frame.changes?.length ?? 0);
  const image = $<HTMLImageElement>("frame-image");
  image.src = screenshot(current, frame);
  image.alt = `Captured frame of ${domain(current.config.url)} at ${seconds(frame.timestampMs)}`;
  image.width = frame.width;
  image.height = frame.height;
  $("frame-stage").style.aspectRatio = `${frame.width} / ${frame.height}`;
  for (const thumb of $("filmstrip").querySelectorAll<HTMLElement>(".film-frame")) {
    const active = thumb.dataset.index === String(frameIndex);
    thumb.classList.toggle("active", active);
    thumb.setAttribute("aria-current", String(active));
    if (active) {
      const strip = $("filmstrip");
      const bounds = strip.getBoundingClientRect();
      const item = thumb.getBoundingClientRect();
      if (item.left < bounds.left) strip.scrollLeft -= bounds.left - item.left;
      else if (item.right > bounds.right) strip.scrollLeft += item.right - bounds.right;
    }
  }
  $<HTMLButtonElement>("previous").disabled = frameIndex === 0;
  $<HTMLButtonElement>("next").disabled = frameIndex === frames.length - 1;
  renderFrameDetails(frame);
  renderOverlay(frame);
}

function emptyState(title: string): HTMLElement {
  const node = element("p", "empty-copy", "—");
  node.title = title;
  node.setAttribute("aria-label", title);
  return node;
}

function changeTitle(change: VisualChangeRegion, frame: SampleFrame): string {
  const resolution = frame.diffResolution ? ` at ${frame.diffResolution.width} × ${frame.diffResolution.height}` : "";
  return `${Math.round(change.bbox.width)} × ${Math.round(change.bbox.height)} CSS px; ${change.changedPixels} changed samples${resolution}; mean difference ${change.meanDelta.toFixed(1)}/255`;
}

function selectRegion(id: string, frame: SampleFrame): void {
  selectedRegion = selectedRegion === id ? undefined : id;
  renderFrameDetails(frame);
  renderOverlay(frame);
}

function renderFrameDetails(frame: SampleFrame): void {
  if (!current?.capture) return;
  const changes = frame.changes ?? [];
  $("regions-heading").textContent = overlayMode === "focus" ? "Focus" : "Changes";
  $("regions-heading").title = overlayMode === "focus" ? "Experimental prominence, scored 0–4. Not measured gaze." : "Local differences from the previous captured frame";
  $("label-count").textContent = String(overlayMode === "focus" ? frame.labels.length : changes.length);
  $("frame-labels").hidden = overlayMode !== "focus";
  $("frame-changes").hidden = overlayMode !== "changes";
  const labels = $("frame-labels");
  labels.replaceChildren();
  for (const [index, label] of frame.labels.entries()) {
    const button = element("button", "label-item");
    button.type = "button";
    const selected = selectedRegion === label.regionId;
    button.classList.toggle("selected", selected);
    button.style.setProperty("--label-color", color(label.regionId));
    const name = element("span", "label-name", label.name);
    const region = frame.regions.find(candidate => candidate.id === label.regionId);
    button.title = `${label.name} · ${label.localization === "jev-box" ? "candidate score " : ""}${label.score.toFixed(1)}/4 · ${label.reason} · ${label.source}${region?.selector ? ` · ${region.selector}` : ""}`;
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-expanded", String(selected));
    button.append(element("span", "rank-dot", String(index + 1)), name, element("span", "score", String(Number(label.score.toFixed(1)))));
    if (selected) {
      button.append(element("span", "label-reason", label.reason));
      if (region?.selector) button.append(element("span", "label-selector", region.selector));
    }
    button.addEventListener("click", () => { selectRegion(label.regionId, frame); });
    labels.append(button);
  }
  if (!frame.labels.length) labels.append(emptyState(frame.analysis === "skipped" ? "Frame not selected for focus analysis" : "No focus regions"));
  $("frame-changes").replaceChildren(...changes.map((change, index) => {
    const button = element("button", "change-item");
    button.type = "button";
    button.title = changeTitle(change, frame);
    button.setAttribute("aria-label", `Change ${index + 1}: ${button.title}`);
    button.classList.toggle("selected", selectedChange === change.id);
    button.append(element("span", "change-number", `Δ${index + 1}`), element("span", "", `${Math.round(change.bbox.width)} × ${Math.round(change.bbox.height)}`));
    button.addEventListener("click", () => { selectedChange = selectedChange === change.id ? undefined : change.id; renderFrameDetails(frame); renderOverlay(frame); });
    return button;
  }));
  if (!changes.length) $("frame-changes").append(emptyState(frame.changes === undefined ? "Change regions are unavailable in this older report" : "No changed regions"));
  const names: Record<string, string> = { "dom-content-loaded": "DOM", "layout-shift": "Shift", "visual-change": "Δ", "mutation": "DOM", "timeout": "End", "fcp": "FCP", "lcp": "LCP", "load": "Load", "ready": "Ready" };
  const events = current.capture.events.filter(event => frame.eventIds.includes(event.id));
  $("event-count").textContent = String(events.length);
  $("frame-events").replaceChildren(...events.map(event => {
    const node = element("div", "event-item");
    node.title = `${event.type}${event.detail ? ` · ${event.detail}` : ""}${event.value !== undefined ? ` · ${event.value}` : ""}`;
    node.append(element("strong", "", names[event.type] ?? event.type), element("span", "", seconds(event.timestampMs)));
    return node;
  }));
  if (!events.length) $("frame-events").append(emptyState("No events"));
  renderHumanMarks(frame);
}

function placeBox(node: HTMLElement, box: Box, frame: SampleFrame): void {
  node.style.left = `${box.x / frame.width * 100}%`;
  node.style.top = `${box.y / frame.height * 100}%`;
  node.style.width = `${box.width / frame.width * 100}%`;
  node.style.height = `${box.height / frame.height * 100}%`;
}

function renderOverlay(frame: SampleFrame): void {
  const overlay = $("overlay");
  overlay.replaceChildren();
  if ($<HTMLInputElement>("show-labels").checked && overlayMode === "focus") {
    frame.labels.forEach((label, index) => {
      const box = element("button", "focus-box");
      box.type = "button";
      box.style.setProperty("--label-color", color(label.regionId));
      box.classList.toggle("selected", selectedRegion === label.regionId);
      box.classList.toggle("candidate-box", label.localization !== "jev-box");
      box.title = `${label.name} · ${label.localization === "jev-box" ? "candidate score " : ""}${label.score.toFixed(1)}/4 · ${label.reason} · ${label.source}${label.localization === "jev-box" ? " · localized" : " · candidate region"}`;
      box.setAttribute("aria-label", box.title);
      box.append(element("span", "label-badge", String(index + 1)));
      placeBox(box, label.bbox, frame);
      box.addEventListener("click", () => { selectRegion(label.regionId, frame); });
      overlay.append(box);
    });
  }
  if ($<HTMLInputElement>("show-labels").checked && overlayMode === "changes") {
    (frame.changes ?? []).forEach((change, index) => {
      const box = element("button", "change-box");
      box.type = "button";
      box.title = `Change ${index + 1}: ${changeTitle(change, frame)}`;
      box.setAttribute("aria-label", box.title);
      box.classList.toggle("selected", selectedChange === change.id);
      placeBox(box, change.bbox, frame);
      box.addEventListener("click", () => { selectedChange = selectedChange === change.id ? undefined : change.id; renderFrameDetails(frame); renderOverlay(frame); });
      overlay.append(box);
    });
  }
  if ($<HTMLInputElement>("show-human").checked) for (const annotation of current?.annotations ?? []) {
    if (annotation.frameId !== frame.id) continue;
    const box = element("div", "focus-box human");
    box.title = annotation.note;
    box.append(element("span", "label-badge", "H"));
    placeBox(box, annotation.bbox, frame);
    overlay.append(box);
  }
}

function renderHumanMarks(frame: SampleFrame): void {
  const holder = $("human-marks");
  holder.replaceChildren();
  const annotations = current?.annotations.filter(mark => mark.frameId === frame.id) ?? [];
  if (!annotations.length) return;
  holder.append(element("h4", "human-title", "Marks"));
  for (const annotation of annotations) {
    const row = element("div", "human-item");
    const remove = element("button", "", "×");
    remove.type = "button";
    remove.disabled = current?.status !== "complete";
    remove.setAttribute("aria-label", `Remove ${annotation.note}`);
    remove.addEventListener("click", () => { void removeAnnotation(annotation, remove); });
    row.append(element("span", "", annotation.note || "Human mark"), remove);
    holder.append(row);
  }
}

async function removeAnnotation(annotation: Annotation, button: HTMLButtonElement): Promise<void> {
  const audit = current;
  if (!audit || audit.status !== "complete") return;
  button.disabled = true;
  try {
    await api(`/api/audits/${encodeURIComponent(audit.id)}/annotations/${encodeURIComponent(annotation.id)}`, { method: "DELETE" });
    audit.annotations = audit.annotations.filter(mark => mark.id !== annotation.id);
    if (current?.id === audit.id) selectFrame(frameIndex);
  } catch (error) { toast(error instanceof Error ? error.message : "Could not remove annotation."); button.disabled = false; }
}

function jumpToTime(timestampMs: number): void {
  const frames = current?.capture?.frames;
  if (!frames?.length) return;
  let nearest = 0;
  for (let index = 1; index < frames.length; index++) if (Math.abs(frames[index].timestampMs - timestampMs) < Math.abs(frames[nearest].timestampMs - timestampMs)) nearest = index;
  stopPlayback();
  selectFrame(nearest);
}

function renderTimelines(audit: Audit): void {
  const holder = $("label-timelines");
  holder.replaceChildren();
  const timelines = audit.report?.timelines ?? [];
  $("timeline-count").textContent = String(timelines.length);
  if (!timelines.length) { holder.append(emptyState("No label timelines")); return; }
  const duration = Math.max(audit.capture?.durationMs ?? 1, 1);
  for (const timeline of timelines) {
    const row = element("div", "timeline-row");
    const name = element("div", "timeline-name", timeline.name);
    name.append(element("small", "", `FIRST ${seconds(timeline.firstAppearanceMs)}`));
    const track = element("div", "timeline-track");
    for (const sample of timeline.samples) {
      const point = element("button", "timeline-point");
      point.type = "button";
      point.style.left = `${Math.min(98, sample.timestampMs / duration * 100)}%`;
      point.style.height = `${Math.max(8, sample.score / 4 * 100)}%`;
      point.style.backgroundColor = color(timeline.regionId);
      point.title = `${timeline.name} · ${seconds(sample.timestampMs)} · ${sample.score}/4 · rank ${sample.rank}`;
      point.setAttribute("aria-label", point.title);
      point.addEventListener("click", () => { selectedRegion = timeline.regionId; jumpToTime(sample.timestampMs); });
      track.append(point);
    }
    const persistence = element("span", "timeline-percent", `${Math.round(timeline.persistence * 100)}%`);
    persistence.title = "Persistence among analyzed samples";
    row.append(name, track, persistence);
    holder.append(row);
  }
}

function renderDiagnostics(audit: Audit): void {
  const holder = $("diagnostics");
  holder.replaceChildren();
  const diagnostics = audit.report?.diagnostics ?? [];
  $("diagnostic-count").textContent = String(diagnostics.length);
  if (!diagnostics.length) { holder.append(emptyState("No diagnostics")); return; }
  for (const diagnostic of diagnostics) {
    const row = element("div", "diagnostic-row");
    const jump = element("button", "diagnostic-time", seconds(diagnostic.timestampMs));
    jump.type = "button";
    jump.setAttribute("aria-label", `Inspect ${diagnostic.type} at ${seconds(diagnostic.timestampMs)}`);
    jump.addEventListener("click", () => { jumpToTime(diagnostic.timestampMs); });
    const content = element("div");
    content.append(element("strong", "", diagnostic.type.replaceAll("-", " ")), element("p", "", diagnostic.detail));
    row.append(jump, content);
    holder.append(row);
  }
}


function toggleAnnotation(value: boolean): void {
  value = value && current?.status === "complete";
  annotating = value;
  if (!value) cancelAnnotationDrag();
  if (value) stopPlayback();
  $("annotate").setAttribute("aria-pressed", String(value));
  $("annotate").textContent = value ? "✓" : "＋";
  $("annotate").title = value ? "Done marking" : "Mark a region";
  $("annotate").setAttribute("aria-label", value ? "Done marking" : "Mark a region");
  $("annotation-help").hidden = !value;
  $("frame-stage").classList.toggle("annotating", value);
}

function setupAnnotation(): void {
  const stage = $("frame-stage");
  let drag: { x: number; y: number; frame: SampleFrame; audit: Audit; node: HTMLElement; pointerId: number } | undefined;
  cancelAnnotationDrag = () => {
    const cancelled = drag;
    drag = undefined;
    if (cancelled && stage.hasPointerCapture(cancelled.pointerId)) stage.releasePointerCapture(cancelled.pointerId);
    cancelled?.node.remove();
  };
  const point = (event: PointerEvent, frame: SampleFrame) => {
    const rect = stage.getBoundingClientRect();
    return { x: Math.max(0, Math.min(frame.width, (event.clientX - rect.left) / rect.width * frame.width)), y: Math.max(0, Math.min(frame.height, (event.clientY - rect.top) / rect.height * frame.height)) };
  };
  const boxAt = (event: PointerEvent): Box | undefined => {
    if (!drag) return;
    const end = point(event, drag.frame);
    return { x: Math.min(drag.x, end.x), y: Math.min(drag.y, end.y), width: Math.abs(end.x - drag.x), height: Math.abs(end.y - drag.y) };
  };
  stage.addEventListener("pointerdown", event => {
    const frame = current?.capture?.frames[frameIndex];
    if (!annotating || current?.status !== "complete" || !frame || event.button !== 0) return;
    event.preventDefault();
    const start = point(event, frame);
    const node = element("div", "draft-box");
    drag = { ...start, frame, audit: current, node, pointerId: event.pointerId };
    $("overlay").append(node);
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointermove", event => {
    const bbox = boxAt(event);
    if (drag && bbox && event.pointerId === drag.pointerId) placeBox(drag.node, bbox, drag.frame);
  });
  stage.addEventListener("pointercancel", cancelAnnotationDrag);
  stage.addEventListener("pointerup", event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const finished = drag;
    const bbox = boxAt(event)!;
    drag = undefined;
    finished.node.remove();
    if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
    if (bbox.width < 5 || bbox.height < 5) { toast("Drag a larger rectangle to mark a region."); return; }
    void (async () => {
      try {
        const annotation = await api<Annotation>(`/api/audits/${encodeURIComponent(finished.audit.id)}/annotations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ frameId: finished.frame.id, bbox, note: `Human mark ${finished.audit.annotations.length + 1}` }) });
        finished.audit.annotations.push(annotation);
        if (current?.id === finished.audit.id) selectFrame(frameIndex);
        toast("Human reference mark saved.");
      } catch (error) { toast(error instanceof Error ? error.message : "Could not save annotation."); }
    })();
  });
}

function playNext(): void {
  const frames = current?.capture?.frames;
  if (!frames || frameIndex >= frames.length - 1) { stopPlayback(); return; }
  const delay = Math.max(100, Math.min(2000, frames[frameIndex + 1].timestampMs - frames[frameIndex].timestampMs));
  playTimer = setTimeout(() => { selectFrame(frameIndex + 1); playNext(); }, delay);
}

$("audit-form").addEventListener("submit", event => {
  event.preventDefault();
  if (busy) return;
  $("form-error").hidden = true;
  if (field("analyzer").value === "jev" && !jevConfigured) { showError("Jev is not configured. Add JEV_API_KEY to your .env file or select Heuristic in Settings."); return; }
  setBusy(true);
  stopWatching();
  stopPlayback();
  toggleAnnotation(false);
  const version = ++selectionVersion;
  void (async () => {
    try {
      const audit = await api<Audit>("/api/audits", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(readConfig()) });
      if (version !== selectionVersion) return;
      history.replaceState(null, "", `?audit=${encodeURIComponent(audit.id)}`);
      $("advanced").hidden = true;
      $("advanced-toggle").setAttribute("aria-expanded", "false");
      receiveAudit(audit);
      if (busy) watchAudit(audit.id);
    } catch (error) {
      if (version !== selectionVersion) return;
      setBusy(false);
      showError(error instanceof Error ? error.message : "Could not start analysis.");
    }
  })();
});

$("advanced-toggle").addEventListener("click", () => {
  const expanded = $("advanced").hidden;
  $("advanced").hidden = !expanded;
  $("advanced-toggle").setAttribute("aria-expanded", String(expanded));
});
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-capture-device]")) button.addEventListener("click", () => {
  if (!busy) setCaptureDevice(button.dataset.captureDevice as Device);
});
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-overlay-mode]")) button.addEventListener("click", () => {
  overlayMode = button.dataset.overlayMode as "focus" | "changes";
  toggleAnnotation(false);
  for (const mode of document.querySelectorAll<HTMLButtonElement>("[data-overlay-mode]")) mode.setAttribute("aria-pressed", String(mode.dataset.overlayMode === overlayMode));
  const frame = current?.capture?.frames[frameIndex];
  if (frame) { renderFrameDetails(frame); renderOverlay(frame); }
});
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-example]")) button.addEventListener("click", () => { field("url").value = button.dataset.example!; field("url").focus(); });
field("ready-type").addEventListener("change", updateReadyField);
field("analyzer").addEventListener("change", updateMethodNote);
$("timeline").addEventListener("input", () => { stopPlayback(); selectFrame(Number(field("timeline").value)); });
$("previous").addEventListener("click", () => { stopPlayback(); selectFrame(frameIndex - 1); });
$("next").addEventListener("click", () => { stopPlayback(); selectFrame(frameIndex + 1); });
$("play").addEventListener("click", () => {
  if (playTimer) { stopPlayback(); return; }
  if (!current?.capture?.frames.length) return;
  toggleAnnotation(false);
  if (frameIndex === current.capture.frames.length - 1) selectFrame(0);
  $("play").textContent = "Ⅱ";
  $("play").setAttribute("aria-label", "Pause frames");
  playNext();
});
for (const id of ["show-labels", "show-human"]) $(id).addEventListener("change", () => { if (current?.capture?.frames[frameIndex]) renderOverlay(current.capture.frames[frameIndex]); });
$("annotate").addEventListener("click", () => { toggleAnnotation(!annotating); });
document.addEventListener("keydown", event => {
  if (event.key === "Escape") toggleAnnotation(false);
  if (event.target instanceof HTMLElement && (event.target.matches("input, select, textarea, button, a") || event.target.isContentEditable)) return;
  if (!current?.capture || $("report").hidden) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault(); stopPlayback(); selectFrame(frameIndex + (event.key === "ArrowRight" ? 1 : -1));
  }
});
window.addEventListener("beforeunload", () => { stopWatching(); stopPlayback(); });
setupAnnotation();

async function initialize(): Promise<void> {
  setBusy(true);
  try {
    const config = await api<{ jevConfigured: boolean; defaults: AuditConfig }>("/api/config");
    jevConfigured = config.jevConfigured;
    fillConfig(config.defaults);
    const jevOption = [...$<HTMLSelectElement>("analyzer").options].find(option => option.value === "jev");
    if (jevOption && !jevConfigured) jevOption.textContent = "Jev · API key needed";
    setBusy(false);
    const auditId = new URLSearchParams(location.search).get("audit");
    if (auditId) await openAudit(auditId, false);
  } catch (error) {
    setBusy(false);
    showError(error instanceof Error ? error.message : "Could not connect to the local server.");
  }
}
void initialize();
