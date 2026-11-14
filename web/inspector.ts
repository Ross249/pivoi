import type { Annotation, AttentionLabel, Audit, Box, Device, SampleFrame, VisualChangeRegion } from "../src/types";
import { api, color, domain, element, screenshot, seconds } from "./ui";
import { createCarousel } from "./carousel";
import { renderDiagnosticSources } from "./diagnostic-source";

const focusScore = (label: AttentionLabel) => label.attention?.score ?? label.score;
function focusSummary(label: AttentionLabel): string {
  const prominence = label.localization === "jev-box" || label.localization === "jev-tile" ? "candidate prominence" : "prominence";
  const measured = label.tracking ? ` · held from ${seconds(label.tracking.sourceTimestampMs)}` : "";
  const basis = label.tracking?.domEvidence === "unavailable" ? " · Pixels only · DOM unavailable" : "";
  if (!label.attention) return `${label.score.toFixed(1)}/4 ${prominence}${measured}${basis}`;
  const evidence = label.attention.evidence.map(value => ({
    appeared: "newly observed", pixels: "pixel change", "dom-change": "DOM change",
    displacement: "moved", "layout-shift": "layout shift", animation: "visible animation",
  })[value]).join(", ");
  const coverage = label.attention.selection === "feature-coverage" ? " · included for color-feature coverage" : "";
  const verification = label.boundaryVerification;
  const alternative = (verification?.choiceRank ?? 1) > 1;
  const selection = alternative ? `Jev-ranked alternative ${verification!.choiceRank}${verification?.choiceProbability !== undefined ? ` · tile probability ${Math.round(verification.choiceProbability * 100)}%` : ""}`
    : `Jev-selected tile${label.localizationConfidence !== undefined ? ` · tile-choice confidence ${Math.round(label.localizationConfidence * 100)}%` : ""}`;
  const localized = label.localization === "jev-tile" ? ` · ${selection}${verification ? ` · boundary presence ${Math.round(verification.presence * 100)}%` : ""}` : label.localization === "jev-box" ? " · Jev Box" : "";
  const locationSource = label.boundaryVerification?.sourceTimestampMs;
  const preserved = locationSource !== undefined ? ` · boundary localized at ${seconds(locationSource)}; ${label.tracking ? "position tracked" : "prominence rescored in this sample"}` : "";
  return `Active ${label.attention.score.toFixed(1)}/4 · ${prominence} ${label.score.toFixed(1)}/4${measured}${basis}${coverage}${localized}${preserved} · ${evidence || (label.tracking ? "not rescored" : `unchanged ${seconds(label.attention.unchangedMs)}`)}`;
}
export function createInspector(root: HTMLElement, device: Device, toast: (message: string) => void) {
  const $ = <T extends HTMLElement>(role: string): T => {
    const node = root.querySelector<T>(`[data-role="${role}"]`);
    if (!node) throw new Error(`Missing inspector element: ${role}`);
    return node;
  };
  let current: Audit | undefined;
  let frameIndex = 0;
  let presentedFrame: SampleFrame | undefined;
  let imageGeneration = 0;
  let pendingImage: { url: string; image: HTMLImageElement; ready: Promise<void> } | undefined;
  let selectedRegion: string | undefined;
  let selectedChange: string | undefined;
  let overlayMode: "focus" | "changes" = "focus";
  let playTimer: ReturnType<typeof setTimeout> | undefined;
  let annotating = false;
  let active = true;
  let followLive = true;
  let cancelAnnotationDrag = () => {};
  const carousel = createCarousel($("filmstrip"), $<HTMLButtonElement>("filmstrip-back"), $<HTMLButtonElement>("filmstrip-forward"));
  root.dataset.device = device;

  function setActive(value: boolean): void {
    if (active === value) return;
    active = value;
    if (!value) {
      cancelImage();
      carousel.cancel();
      stopPlayback();
      toggleAnnotation(false);
      $<HTMLDetailsElement>("tip").open = false;
    }
    root.hidden = !value;
    if (value && current) renderCurrent();
    carousel.refresh();
  }

  function stopPlayback(): void {
    clearTimeout(playTimer);
    playTimer = undefined;
    $("play").textContent = "▶";
    $("play").setAttribute("aria-label", "Play frames");
    $("play").title = "Play frames";
  }

  function showState(message: string, loading = false): void {
    cancelImage();
    carousel.cancel();
    stopPlayback();
    toggleAnnotation(false);
    $("report-content").hidden = true;
    $("panel-state").hidden = false;
    const firstLine = message.trim().split("\n")[0];
    $("state-message").textContent = firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
    $("state-message").title = message;
    $("panel-state").classList.toggle("loading", loading);
    root.setAttribute("aria-busy", String(loading));
  }

  function cancelImage(): void {
    imageGeneration++;
    if (pendingImage) { pendingImage.image.src = ""; pendingImage = undefined; }
    delete root.dataset.pendingFrame;
  }

  function reset(message = "Not captured", loading = false): void {
    current = undefined;
    presentedFrame = undefined;
    followLive = true;
    frameIndex = 0;
    delete root.dataset.frameIndex;
    selectedRegion = undefined;
    selectedChange = undefined;
    $("report-notes").replaceChildren();
    for (const disclosure of root.querySelectorAll("details")) disclosure.open = false;
    $("export").removeAttribute("href");
    $("export").setAttribute("aria-disabled", "true");
    showState(message, loading);
  }

  function update(audit: Audit): void {
    // Polling the unfinished peer must not interrupt this panel's playback or
    // an annotation drag after its own report has completed.
    if (current?.id === audit.id && current.status === "complete" && audit.status === "complete") return;
    const changed = current?.id !== audit.id;
    const completed = current?.status !== "complete" && audit.status === "complete";
    if (changed) { cancelImage(); presentedFrame = undefined; delete root.dataset.frameIndex; stopPlayback(); toggleAnnotation(false); selectedRegion = undefined; selectedChange = undefined; followLive = true; }
    current = audit;
    const running = !["complete", "failed"].includes(audit.status);
    if (audit.capture?.frames.length) {
      if (changed || (followLive && (running || completed))) frameIndex = latestReadyIndex();
      frameIndex = Math.min(frameIndex, audit.capture.frames.length - 1);
    }
    // Hidden peers retain every newest audit, but defer their DOM work until
    // activation. Visible image/overlay commits are never throttled.
    if (active) renderCurrent();
  }

  function renderCurrent(): void {
    if (!current) return;
    const audit = current;
    $("export").setAttribute("aria-disabled", String(!audit.report));
    if (audit.report) $<HTMLAnchorElement>("export").href = `/api/audits/${encodeURIComponent(audit.id)}/report`;
    else $("export").removeAttribute("href");
    const running = !["complete", "failed"].includes(audit.status);
    $<HTMLButtonElement>("annotate").disabled = audit.status !== "complete";
    $<HTMLButtonElement>("play").disabled = running;
    if (running && !audit.capture?.frames.length) { showState(audit.progress || audit.status, true); return; }
    if (audit.status === "failed") { showState(audit.error || "Analysis failed"); return; }
    const access = audit.capture?.pageAccess;
    if (access === "challenge" || access === "http-error") {
      showState(access === "challenge" ? "Access challenge" : `HTTP ${audit.capture?.httpStatus ?? "error"}`);
      return;
    }
    if (!audit.capture?.frames.length) { showState("No captured frames"); return; }
    root.setAttribute("aria-busy", String(running));
    $("panel-state").hidden = !!presentedFrame;
    $("report-content").hidden = !presentedFrame;
    $("live-status").hidden = !running;
    $("live-message").textContent = `${audit.status === "recording" ? "Live · recording and analyzing" : "Capture complete · finishing latest sample"} · ${audit.report?.analyzedFrames ?? 0} analyzed samples`;
    $<HTMLButtonElement>("follow-live").disabled = followLive;
    $("follow-live").textContent = followLive ? "Following latest" : "Follow latest";
    renderReport(audit);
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
    // Reserve from the whole report so changing frames never moves the controls.
    const maxChanges = capture.frames.reduce((maximum, frame) => Math.max(maximum, frame.changes?.length ?? 0), 0);
    root.style.setProperty("--change-count-digits", String(Math.max(3, String(maxChanges).length)));
    $("metrics").replaceChildren(
      metric("Duration", seconds(capture.durationMs), "Observation window"),
      metric("Frames", `${report?.analyzedFrames ?? 0}/${capture.frames.length}`, `Analyzed / captured; top ${audit.config.topN} focus regions`),
      metric("CLS", report ? report.cls.toFixed(3) : "—", "Cumulative layout shift, measured within the capture"),
      metric("FCP", seconds(report?.fcpMs), `First contentful paint; LCP ${seconds(report?.lcpMs)}`),
    );
    const filmstrip = $("filmstrip");
    if (filmstrip.dataset.auditId !== audit.id || filmstrip.childElementCount > capture.frames.length) {
      carousel.cancel(); filmstrip.replaceChildren(); filmstrip.dataset.auditId = audit.id;
    }
    const firstNewFrame = filmstrip.childElementCount;
    capture.frames.slice(firstNewFrame).forEach((frame, offset) => {
      const index = firstNewFrame + offset;
      const button = element("button", "film-frame");
      button.type = "button";
      button.setAttribute("aria-label", `Frame ${index + 1}, ${seconds(frame.timestampMs)}`);
      button.dataset.index = String(index);
      const img = element("img");
      img.src = screenshot(audit, frame);
      img.alt = "";
      img.loading = "lazy";
      img.draggable = false;
      button.append(img, element("span", "", seconds(frame.timestampMs)));
      button.addEventListener("click", () => { inspectFrame(index); });
      filmstrip.append(button);
    });
    $("timeline-count").textContent = String(report?.timelines.length ?? 0);
    $("diagnostic-count").textContent = String(report?.diagnostics.length ?? 0);
    if ($<HTMLDetailsElement>("timeline-disclosure").open) renderTimelines(audit);
    if ($<HTMLDetailsElement>("diagnostics-disclosure").open) renderDiagnostics(audit);
    if ($<HTMLDetailsElement>("tip").open && $("report-notes").closest("details")?.open) renderNotes(audit);
    selectFrame(frameIndex);
  }

  function renderNotes(audit: Audit): void {
    const capture = audit.capture!, report = audit.report, created = new Date(audit.createdAt);
    const notes = new Set([
      ...capture.warnings,
      ...(report?.notes ?? []),
      "CLS is the maximum session-window layout shift during this capture. FCP and LCP are browser-observed paint timings.",
      `Device: ${audit.config.device}, ${capture.viewport.width} × ${capture.viewport.height}. Interval: ${audit.config.intervalMs} ms. Network: ${audit.config.network ?? "public"}.`,
      "Focus keeps a visible Top N window until new candidates replace it. Held labels track an earlier measurement; open one to see when it was scored. Changes show image differences from the previous captured frame.",
      `Analyzer: ${audit.config.analyzer}. Recorded: ${created.toLocaleString()}. URL: ${audit.config.url}.`,
    ]);
    if (audit.config.analyzer === "heuristic") notes.add("Heuristic labels use local contrast and changes, without Jev.");
    $("report-notes").replaceChildren(...[...notes].map(note => element("li", "", note)));
    if (report?.model) $("report-notes").append(element("li", "", `Analysis model: ${report.model}`));
  }

  function latestReadyIndex(): number {
    const frames = current?.capture?.frames ?? [];
    if (current?.status === "complete") return Math.max(0, frames.length - 1);
    // A saved screenshot arrives before its local visibility check. Keep the
    // previous pixels and labels together until the new pair is ready.
    for (let index = frames.length - 1; index >= 0; index--) if (frames[index].diffResolution) return index;
    return 0;
  }

  function inspectFrame(index: number): void {
    stopPlayback();
    followLive = false;
    $<HTMLButtonElement>("follow-live").disabled = followLive;
    $("follow-live").textContent = followLive ? "Following latest" : "Follow latest";
    selectFrame(index);
  }

  function selectFrame(index: number): void {
    const frames = current?.capture?.frames;
    if (!current || !frames?.length) return;
    cancelAnnotationDrag();
    frameIndex = Math.max(0, Math.min(index, frames.length - 1));
    if (!active) return;
    const frame = frames[frameIndex], auditId = current.id, url = screenshot(current, frame), selectedIndex = frameIndex;
    const generation = ++imageGeneration;
    const displayedImage = $<HTMLImageElement>("frame-image");
    if (displayedImage.getAttribute("src") === url && displayedImage.complete && displayedImage.naturalWidth > 0) {
      if (pendingImage) { pendingImage.image.src = ""; pendingImage = undefined; }
      delete root.dataset.pendingFrame;
      commitFrame(frame, selectedIndex, displayedImage);
      return;
    }
    // Decode a detached image first. Commit that very node with its matching
    // labels in one task; assigning a new src to the displayed node would show
    // new boxes while its old or incomplete pixels were still visible.
    if (pendingImage?.url !== url) {
      if (pendingImage) pendingImage.image.src = "";
      const image = element("img"); image.dataset.role = "frame-image"; image.draggable = false; image.src = url;
      pendingImage = { url, image, ready: image.decode() };
    }
    root.dataset.pendingFrame = frame.id;
    if (presentedFrame) {
      $("sample-status").hidden = false;
      $("sample-status").textContent = "Loading captured frame · current image and labels retained";
    } else {
      $("state-message").textContent = "Loading captured frame";
      $("state-message").title = "";
      $("panel-state").classList.add("loading");
    }
    const pending = pendingImage;
    void pending.ready.then(() => {
      if (generation !== imageGeneration || !active || current?.id !== auditId) return;
      pendingImage = undefined; delete root.dataset.pendingFrame;
      commitFrame(frame, selectedIndex, pending.image);
    }).catch(() => {
      if (generation !== imageGeneration || !active || current?.id !== auditId) return;
      pendingImage = undefined; delete root.dataset.pendingFrame;
      if (!presentedFrame) showState("Could not load the captured frame.");
      else $("sample-status").textContent = "Could not load captured frame · current image and labels retained";
      toast("Could not load the captured frame. Select it again to retry.");
    });
  }

  function commitFrame(frame: SampleFrame, index: number, image: HTMLImageElement): void {
    if (!current) return;
    cancelAnnotationDrag();
    frameIndex = index;
    presentedFrame = frame;
    $("panel-state").hidden = true;
    $("report-content").hidden = false;
    root.dataset.frameIndex = String(frameIndex);
    const frames = current.capture!.frames;
    $("frame-position").textContent = `${frameIndex + 1} / ${frames.length}`;
    $("frame-position").setAttribute("aria-label", `Frame ${frameIndex + 1} of ${frames.length} at ${seconds(frame.timestampMs)}`);
    $("frame-time").textContent = seconds(frame.timestampMs);
    const live = frame.liveAnalysis, epoch = current.capture?.startedAtEpochMs;
    $("sample-status").hidden = !live;
    if (live) {
      const request = live.requestStartedAtEpochMs !== undefined && epoch !== undefined ? `Jev sent at +${seconds(live.requestStartedAtEpochMs - epoch)}` : "";
      const completed = live.completedAtEpochMs !== undefined && epoch !== undefined ? `result at +${seconds(live.completedAtEpochMs - epoch)}` : "complete";
      const scored = live.scoresPublishedAtEpochMs !== undefined && epoch !== undefined ? `Scores visible at +${seconds(live.scoresPublishedAtEpochMs - epoch)}` : "";
      $("sample-status").textContent = !frame.diffResolution ? "Preparing this sample · checking visible focus"
        : live.state === "complete" ? [request || "Local analysis", completed].join(" · ")
        : live.state === "coalesced" ? "Not model-scored · a newer sample was selected"
        : live.state === "superseded" ? [request, scored, `Superseded by scene ${live.supersededByFrameId ?? "change"}`].filter(Boolean).join(" · ")
        : live.state === "failed" ? "This sample's analysis failed"
        : live.state === "analyzing" ? [request, scored, scored ? "Refining scored candidates" : frame.labels.length ? "Analyzing · visible earlier focus retained" : "Analyzing new sample"].filter(Boolean).join(" · ")
        : frame.labels.length ? "Waiting for analysis · visible earlier focus retained" : "Waiting for analysis";
      $("sample-status").title = "Request, validated score publication, and full localization completion are separate elapsed wall-clock times since recording began, independent of the screenshot timestamp.";
    }
    $("frame-pixel-change").textContent = frame.visualChange === undefined ? "" : `Δ ${(frame.visualChange * 100).toFixed(frame.visualChange > 0 && frame.visualChange < 0.001 ? 3 : 1)}%`;
    $("frame-pixel-change").title = "Pixel change from the previous captured frame";
    $("change-count").textContent = String(frame.changes?.length ?? 0);
    image.alt = `Captured frame of ${domain(current.config.url)} at ${seconds(frame.timestampMs)}`;
    image.width = frame.width;
    image.height = frame.height;
    const displayedImage = $<HTMLImageElement>("frame-image");
    if (displayedImage !== image) displayedImage.replaceWith(image);
    $("frame-stage").style.aspectRatio = `${frame.width} / ${frame.height}`;
    $("frame-stage").style.setProperty("--frame-ratio", String(frame.width / frame.height));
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
    carousel.refresh();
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
    $("regions-heading").title = overlayMode === "focus"
      ? frame.analysis === "tracked" ? "Visible labels held from an earlier measurement and tracked into this frame. Not newly scored or measured gaze." : "Active Top N window. Visible labels stay until replacement. Experimental prominence, scored 0–4; not measured gaze."
      : "Local differences from the previous captured frame";
    $("label-count").textContent = String(overlayMode === "focus" ? frame.labels.length : changes.length);
    $("frame-labels").hidden = overlayMode !== "focus";
    $("frame-changes").hidden = overlayMode !== "changes";
    if (overlayMode === "focus") renderLabels(frame);
    else renderChanges(frame);
    const events = current.capture.events.filter(event => frame.eventIds.includes(event.id));
    $("event-count").textContent = String(events.length);
    if ($<HTMLDetailsElement>("events-disclosure").open) renderFrameEvents(frame);
    renderHumanMarks(frame);
  }

  function renderLabels(frame: SampleFrame): void {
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
      const selector = label.tracking?.domEvidence === "unavailable" ? undefined : region?.selector;
      button.title = `${label.name} · ${focusSummary(label)} · ${label.reason} · ${label.source}${selector ? ` · ${selector}` : ""}`;
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-expanded", String(selected));
      const score = element("span", "score", String(Number(focusScore(label).toFixed(1))));
      score.title = label.tracking ? `Prominence measured at ${seconds(label.tracking.sourceTimestampMs)}; held in this frame` : "Experimental prominence";
      button.append(element("span", "rank-dot", String(index + 1)), name, score);
      const trackingBadge = label.tracking?.domEvidence === "unavailable" ? "Pixels only · DOM unavailable" : label.tracking ? "Held" : "";
      if (label.tracking || label.attention?.selection) button.append(element("span", "label-tracking", [trackingBadge, label.attention?.selection === "feature-coverage" ? "Color feature" : ""].filter(Boolean).join(" · ")));
      if (label.localization === "jev-tile") button.append(element("span", "label-tracking", "Jev-verified boundary"));
      if (selected) {
        button.append(element("span", "label-reason", `${focusSummary(label)} · ${label.reason}`));
        if (selector) button.append(element("span", "label-selector", selector));
      }
      button.addEventListener("click", () => { selectRegion(label.regionId, frame); });
      labels.append(button);
    }
    if (!frame.labels.length) {
      const assessment = frame.assessment;
      const awaiting = frame.liveAnalysis?.state === "pending" || frame.liveAnalysis?.state === "analyzing";
      const message = assessment ? `${assessment.state === "blank" ? "Jev assessed a blank screen" : assessment.state === "content" ? "Jev sees content; no localized focus target" : "Jev is uncertain whether this screen is blank"} · ${Math.round(assessment.blankConfidence * 100)}% blank confidence`
        : awaiting ? "Waiting for this sample's analysis · visible earlier labels are retained when available"
        : frame.analysis === "skipped" ? "No earlier visible focus target to track" : "No focus regions";
      const empty = emptyState(message);
      if (awaiting) empty.textContent = message;
      if (assessment) { empty.textContent = message; empty.dataset.assessment = assessment.state; empty.title = `${assessment.model} · screenshot assessed at ${seconds(frame.timestampMs)}`; }
      labels.append(empty);
    }
  }

  function renderChanges(frame: SampleFrame): void {
    const changes = frame.changes ?? [];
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
  }

  function renderFrameEvents(frame: SampleFrame): void {
    if (!current?.capture) return;
    const names: Record<string, string> = { "dom-content-loaded": "DOM ready", "layout-shift": "Shift", "visual-change": "Visual change", "mutation": "DOM change", "timeout": "End", "fcp": "FCP", "lcp": "LCP", "load": "Load", "ready": "Ready" };
    const events = current.capture.events.filter(event => frame.eventIds.includes(event.id));
    $("frame-events").tabIndex = events.length > 8 ? 0 : -1;
    $("frame-events").replaceChildren(...events.map(event => {
      const node = element("div", "event-item");
      node.title = `${event.type}${event.detail ? ` · ${event.detail}` : ""}${event.value !== undefined ? ` · ${event.value}` : ""}`;
      node.append(element("strong", "", names[event.type] ?? event.type), element("span", "", seconds(event.timestampMs)));
      return node;
    }));
    if (!events.length) $("frame-events").append(emptyState("No events"));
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
        box.classList.toggle("candidate-box", label.localization !== "jev-box" && label.localization !== "jev-tile");
        // Keep the numbered badge from covering an entire tiny visual target.
        box.classList.toggle("small-focus-box", label.type === "visual-region" && Math.min(label.bbox.width, label.bbox.height) <= 32);
        box.classList.toggle("badge-before", label.bbox.x + label.bbox.width > frame.width - 80);
        box.title = `${label.name} · ${focusSummary(label)} · ${label.reason} · ${label.source}${label.localization === "jev-box" ? " · Box localized" : label.localization === "jev-tile" ? " · model-ranked, verified tile" : " · candidate region"}`;
        if (label.attention) box.style.setProperty("--focus-opacity", String(0.35 + 0.65 * label.attention.decay));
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
    inspectFrame(nearest);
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
        point.style.height = `${Math.max(8, (sample.attentionScore ?? sample.score) / 4 * 100)}%`;
        point.style.backgroundColor = color(timeline.regionId);
        point.title = `${timeline.name} · ${seconds(sample.timestampMs)} · ${sample.attentionScore === undefined ? "" : `active ${sample.attentionScore.toFixed(1)}/4 · `}prominence ${sample.score.toFixed(1)}/4 · rank ${sample.rank}${sample.tracking ? ` · held from ${seconds(sample.tracking.sourceTimestampMs)}` : ""}`;
        point.setAttribute("aria-label", point.title);
        point.addEventListener("click", () => { selectedRegion = timeline.regionId; jumpToTime(sample.timestampMs); });
        track.append(point);
      }
      const persistence = element("span", "timeline-percent", `${Math.round(timeline.persistence * 100)}%`);
      persistence.title = "Persistence across report frames; see report notes for sampling";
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
      const content = element("div", "diagnostic-content");
      const title = element("strong", "", diagnostic.type.replaceAll("-", " "));
      title.title = diagnostic.detail;
      content.append(title);
      renderDiagnosticSources(content, audit.capture?.frames ?? [], diagnostic);
      row.append(jump, content);
      holder.append(row);
    }
  }


  function toggleAnnotation(value: boolean): void {
    value = value && active && current?.status === "complete";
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
      const frame = presentedFrame;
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
    if (!active) { stopPlayback(); return; }
    const frames = current?.capture?.frames;
    if (!frames || frameIndex >= frames.length - 1) { stopPlayback(); return; }
    const delay = Math.max(100, Math.min(2000, frames[frameIndex + 1].timestampMs - frames[frameIndex].timestampMs));
    playTimer = setTimeout(() => { selectFrame(frameIndex + 1); playNext(); }, delay);
  }

  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-overlay-mode]")) button.addEventListener("click", () => {
    overlayMode = button.dataset.overlayMode as "focus" | "changes";
    toggleAnnotation(false);
    for (const mode of root.querySelectorAll<HTMLButtonElement>("[data-overlay-mode]")) mode.setAttribute("aria-pressed", String(mode.dataset.overlayMode === overlayMode));
    const frame = presentedFrame;
    if (frame) { renderFrameDetails(frame); renderOverlay(frame); }
  });
  $("play").addEventListener("click", () => {
    if (playTimer) { stopPlayback(); return; }
    if (!current?.capture?.frames.length) return;
    toggleAnnotation(false);
    if (frameIndex === current.capture.frames.length - 1) selectFrame(0);
    $("play").textContent = "Ⅱ";
    $("play").setAttribute("aria-label", "Pause frames");
    $("play").title = "Pause frames";
    playNext();
  });
  $("follow-live").addEventListener("click", () => {
    stopPlayback(); followLive = true;
    $<HTMLButtonElement>("follow-live").disabled = true;
    $("follow-live").textContent = "Following latest";
    selectFrame(latestReadyIndex());
  });
  for (const id of ["show-labels", "show-human"]) $(id).addEventListener("change", () => { if (presentedFrame) renderOverlay(presentedFrame); });
  $("annotate").addEventListener("click", () => { toggleAnnotation(!annotating); });
  root.addEventListener("keydown", event => {
    if (!active) return;
    if (event.key === "Escape") { toggleAnnotation(false); $<HTMLDetailsElement>("tip").open = false; }
    if (event.target instanceof HTMLElement && (event.target.closest("input, select, textarea, button, a, summary") || event.target.isContentEditable)) return;
    if (!current?.capture || $("report-content").hidden) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault(); inspectFrame(frameIndex + (event.key === "ArrowRight" ? 1 : -1));
    }
  });

  for (const [role, render] of [["timeline-disclosure", renderTimelines], ["diagnostics-disclosure", renderDiagnostics]] as const) {
    const disclosure = $<HTMLDetailsElement>(role);
    disclosure.addEventListener("toggle", () => { if (active && disclosure.open && current?.capture) render(current); });
  }
  $("events-disclosure").addEventListener("toggle", () => {
    if (active && $<HTMLDetailsElement>("events-disclosure").open && presentedFrame) renderFrameEvents(presentedFrame);
  });
  const notesDisclosure = $("report-notes").closest("details")!;
  for (const disclosure of [$<HTMLDetailsElement>("tip"), notesDisclosure]) disclosure.addEventListener("toggle", () => {
    if (active && current?.capture && $<HTMLDetailsElement>("tip").open && notesDisclosure.open) renderNotes(current);
  });

  setupAnnotation();
  reset();
  return { update, reset, setActive, destroy() { cancelImage(); stopPlayback(); cancelAnnotationDrag(); carousel.destroy(); } };
}
export type Inspector = ReturnType<typeof createInspector>;
