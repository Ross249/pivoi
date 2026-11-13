import type { Annotation, Audit, AuditConfig, Box, SampleFrame } from "../src/types";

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
    ? "Jev analyzes a bounded selection of captured frames. Screenshots and candidate regions are sent to Jev; prominence ratings are experimental."
    : "Heuristic mode uses local geometry only. It does not call Jev and is not an AI prediction of human attention.";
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

function fillConfig(config: AuditConfig): void {
  for (const [id, value] of Object.entries({ device: config.device, duration: config.durationMs, interval: config.intervalMs, "top-n": config.topN, analyzer: config.analyzer, "ready-type": config.ready.type })) setSelect(id, String(value));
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
    ready: readyType === "selector" ? { type: "selector", selector: value } : readyType === "window-flag" ? { type: "window-flag", name: value } : { type: "timeout" },
  };
}

function setBusy(value: boolean): void {
  busy = value;
  $<HTMLButtonElement>("analyze").disabled = value;
  $("analyze").textContent = value ? "Analyzing…" : "Analyze page ↗";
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
  current = audit;
  if (changedAudit) { frameIndex = 0; selectedRegion = undefined; stopPlayback(); toggleAnnotation(false); }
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
  $("how-it-works").hidden = showReport;
  if (showReport) renderReport(audit);
  if (!running) void loadRecent();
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

function metric(label: string, value: string, foot: string): HTMLElement {
  const node = element("div", "metric");
  node.append(element("p", "metric-label", label), element("p", "metric-value", value), element("p", "metric-foot", foot));
  return node;
}

function renderReport(audit: Audit): void {
  const capture = audit.capture!;
  const report = audit.report;
  $("report-domain").textContent = domain(capture.finalUrl || audit.config.url);
  $("report-meta").textContent = `${audit.config.device === "mobile" ? "Mobile" : "Desktop"} · ${capture.viewport.width} × ${capture.viewport.height} · ${audit.config.analyzer === "jev" ? "Jev visual model" : "Local heuristic"} · ${new Date(audit.createdAt).toLocaleString()}`;
  $<HTMLAnchorElement>("export").href = `/api/audits/${encodeURIComponent(audit.id)}/report`;
  const warnings = [...capture.warnings];
  if (audit.config.analyzer === "heuristic") warnings.unshift("Heuristic analysis: these labels are generated locally without Jev.");
  if (audit.status === "failed") warnings.unshift("Partial capture. Analysis did not complete.");
  $("report-warning").textContent = warnings.join(" ");
  $("report-warning").hidden = !warnings.length;
  $("metrics").replaceChildren(
    metric("Observation window", seconds(capture.durationMs), `${capture.frames.length} CAPTURED FRAMES`),
    metric("Analyzed frames", String(report?.analyzedFrames ?? 0), `${audit.config.analyzer === "jev" ? "JEV" : "HEURISTIC"} · TOP ${audit.config.topN} REGIONS`),
    metric("Cumulative layout shift", report ? report.cls.toFixed(3) : "—", "MEASURED · SESSION WINDOW CLS"),
    metric("First contentful paint", seconds(report?.fcpMs), report?.lcpMs === undefined ? "BROWSER PERFORMANCE TIMING" : `LCP ${seconds(report.lcpMs)}`),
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
  $("capture-end").textContent = capture.readyReached ? "Ready condition reached" : `Observation ended · ${seconds(capture.durationMs)}`;
  renderTimelines(audit);
  renderDiagnostics(audit);
  $("report-notes").replaceChildren(...(report?.notes ?? []).map(note => element("li", "", note)));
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
  $("frame-position").textContent = `FRAME ${String(frameIndex + 1).padStart(2, "0")} / ${String(frames.length).padStart(2, "0")}`;
  $("frame-time").textContent = seconds(frame.timestampMs);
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
  }
  $<HTMLButtonElement>("previous").disabled = frameIndex === 0;
  $<HTMLButtonElement>("next").disabled = frameIndex === frames.length - 1;
  renderFrameDetails(frame);
  renderOverlay(frame);
}

function renderFrameDetails(frame: SampleFrame): void {
  if (!current?.capture) return;
  $("label-count").textContent = String(frame.labels.length);
  const labels = $("frame-labels");
  labels.replaceChildren();
  for (const [index, label] of frame.labels.entries()) {
    const button = element("button", "label-item");
    button.type = "button";
    button.classList.toggle("selected", selectedRegion === label.regionId);
    button.style.setProperty("--label-color", color(label.regionId));
    const name = element("span", "label-name", label.name);
    name.append(element("small", "label-reason", `${label.reason} · ${label.source}`));
    button.append(element("span", "rank-dot", String(index + 1)), name, element("span", "score", `${Number(label.score.toFixed(1))}/4`));
    const region = frame.regions.find(candidate => candidate.id === label.regionId);
    if (region?.selector) button.append(element("span", "label-selector", region.selector));
    button.addEventListener("click", () => { selectedRegion = label.regionId; renderFrameDetails(frame); renderOverlay(frame); });
    labels.append(button);
  }
  if (!frame.labels.length) {
    const skipped = (frame as SampleFrame & { analysis?: string }).analysis === "skipped";
    labels.append(element("p", "empty-copy", skipped ? "Captured for context. This frame was not selected for analysis." : "No prominent regions labeled in this frame."));
  }
  const events = current.capture.events.filter(event => frame.eventIds.includes(event.id));
  $("event-count").textContent = String(events.length);
  $("frame-events").replaceChildren(...events.map(event => {
    const node = element("div", "event-item");
    node.append(element("strong", "", `${event.type.replaceAll("-", " ")} · ${seconds(event.timestampMs)}`));
    if (event.detail) node.append(element("span", "", event.detail));
    else if (event.value !== undefined) node.append(element("span", "", `Value ${event.value.toFixed(4)}`));
    return node;
  }));
  if (!events.length) $("frame-events").append(element("p", "empty-copy", "No recorded events associated with this frame."));
  if (frame.visualChange !== undefined) $("frame-events").append(element("div", "event-item", `Pixel change · ${(frame.visualChange * 100).toFixed(1)}% from the previous captured frame`));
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
  if ($<HTMLInputElement>("show-labels").checked) {
    frame.labels.forEach((label, index) => {
      const box = element("button", "focus-box");
      box.type = "button";
      box.style.setProperty("--label-color", color(label.regionId));
      box.classList.toggle("selected", selectedRegion === label.regionId);
      box.title = `${label.name} · ${label.score}/4 · ${label.reason}`;
      box.setAttribute("aria-label", box.title);
      box.append(element("span", "label-badge", String(index + 1)));
      placeBox(box, label.bbox, frame);
      box.addEventListener("click", () => { selectedRegion = label.regionId; renderFrameDetails(frame); renderOverlay(frame); });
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
  holder.append(element("h4", "human-title", "Human reference marks"));
  for (const annotation of annotations) {
    const row = element("div", "human-item");
    const remove = element("button", "", "Remove");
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
  if (!timelines.length) { holder.append(element("p", "empty-copy", "No analyzed label timelines are available.")); return; }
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
  if (!diagnostics.length) { holder.append(element("p", "empty-copy", "No diagnostic changes detected in the analyzed samples.")); return; }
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

async function loadRecent(): Promise<void> {
  try {
    const audits = await api<Audit[]>("/api/audits");
    $("recent-section").hidden = !audits.length;
    $("recent-list").replaceChildren(...audits.slice(0, 6).map(audit => {
      const button = element("button", "recent-row");
      button.type = "button";
      const text = element("div");
      text.append(element("div", "recent-name", domain(audit.config.url)), element("div", "recent-meta", `${audit.config.device} · ${audit.config.analyzer} · ${new Date(audit.createdAt).toLocaleString()}`));
      button.append(text, element("span", `recent-state ${audit.status}`, `${audit.status} ↗`));
      button.addEventListener("click", () => { void openAudit(audit.id); });
      return button;
    }));
  } catch { /* Recent history is supplemental; the main form remains available. */ }
}

function toggleAnnotation(value: boolean): void {
  value = value && current?.status === "complete";
  annotating = value;
  if (!value) cancelAnnotationDrag();
  if (value) stopPlayback();
  $("annotate").setAttribute("aria-pressed", String(value));
  $("annotate").textContent = value ? "✓ Done marking" : "＋ Mark a region";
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
      $("advanced-toggle").textContent = "Settings ＋";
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
  $("advanced-toggle").textContent = expanded ? "Settings −" : "Settings ＋";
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
    await loadRecent();
    const auditId = new URLSearchParams(location.search).get("audit");
    if (auditId) await openAudit(auditId, false);
  } catch (error) {
    setBusy(false);
    showError(error instanceof Error ? error.message : "Could not connect to the local server.");
  }
}
void initialize();
