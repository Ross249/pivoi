import type { DeviceReport, Point } from "@pivoi/contracts";
import type { buildGazeSketch } from "./gaze-sketch.ts";
import type { heatPixels } from "./heat.ts";
import type { mountPanels } from "./studio-panels.ts";

/** Mount the offline capture player and release its timers and listeners when the report changes. */
export function mountPlayer(
  report: DeviceReport,
  panels: typeof mountPanels,
  colorHeat: typeof heatPixels,
  sketchGaze: typeof buildGazeSketch,
): () => void {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  function requireElement<T extends Element>(element: T | null, selector: string): T {
    if (!element) throw new Error(`Missing player element: ${selector}`);
    return element;
  }
  const byId = <T extends Element = HTMLElement>(id: string) => requireElement(document.getElementById(id), "#" + id) as unknown as T;
  const stage = byId("stage-card");
  const shot = byId<HTMLImageElement>("shot");
  const heat = byId<HTMLCanvasElement>("heat");
  const context = heat.getContext("2d");
  const overlay = byId<SVGSVGElement>("overlay");
  const timeline = byId<HTMLInputElement>("timeline");
  const surface = byId("scrub-surface");
  const preview = byId("scrub-preview");
  const hoverGuide = byId("hover-guide");
  const previewImage = requireElement(preview.querySelector("img"), "#scrub-preview img");
  const previewTime = byId("scrub-time");
  const previewBits = byId("scrub-bits");
  const previewFocus = requireElement(preview.querySelector<HTMLElement>(".scrub-focus-mark"), ".scrub-focus-mark");
  const previewEvent = byId("scrub-event");
  const play = byId<HTMLButtonElement>("play");
  const playLabel = requireElement(play.querySelector(".sr-only"), "#play .sr-only");
  const screenButton = byId<HTMLButtonElement>("stage-hit");
  const prev = byId<HTMLButtonElement>("previous");
  const next = byId<HTMLButtonElement>("next");
  const heatButton = byId<HTMLButtonElement>("heat-switch");
  const domButton = byId<HTMLButtonElement>("dom-switch");
  const gazeButton = byId<HTMLButtonElement>("gaze-switch");
  const plot = byId<SVGSVGElement>("plot");
  const markers = byId("seek-markers");
  const { frames, viewport } = report;
  const lastIndex = frames.length - 1;
  const duration = Math.max(1, report.durationMs);
  const timeFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  let index = -1;
  let paintedHeat = -1;
  let previewIndex = -1;
  let timer: number | undefined;

  function svg(name: string, attributes: Record<string, string | number>) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    return element;
  }

  const layersGroup = svg("g", {});
  const inspectionGroup = svg("g", {});
  overlay.replaceChildren(layersGroup, inspectionGroup);
  const onFrame = panels(report, candidate => {
    inspectionGroup.replaceChildren();
    if (!candidate) return;
    const { x, y, width, height } = candidate.rect;
    inspectionGroup.append(svg("rect", { id: "candidate-highlight", x, y, width, height,
      "stroke-dasharray": candidate.selector ? "none" : "5 3" }));
  });

  const hijacked = new Set(report.hijacks.map(event => event.frameId));
  const anomalous = new Set(report.anomalies.map(event => event.frameId));
  const gazeColor = "#ffb938";
  const labelScale = viewport.width / (report.device === "mobile" ? 245 : 740);
  const valid = (point: Point | undefined): point is Point => point !== undefined &&
    point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height;

  function drawTrail(layers: DocumentFragment) {
    const frame = frames[index];
    if (!frame) return;
    const scene = sketchGaze(report, frame.frameId);
    const pathsGroup = svg("g", { "stroke-linecap": "round", "stroke-linejoin": "round", fill: "none" });
    const nodesGroup = svg("g", { "stroke-linecap": "round", "stroke-linejoin": "round" });
    for (const group of scene.paths) {
      const container = svg("g", group.attrs);
      for (const item of group.elements) container.append(svg(item.tag, item.attrs));
      pathsGroup.append(container);
    }
    for (const group of scene.nodes) {
      const container = svg("g", group.attrs);
      for (const item of group.elements) container.append(svg(item.tag, item.attrs));
      nodesGroup.append(container);
    }
    layers.append(pathsGroup, nodesGroup);
  }

  function drawLayers() {
    const frame = frames[index];
    if (!frame) return;
    heat.hidden = heatButton.getAttribute("aria-pressed") !== "true";
    if (!heat.hidden && context && paintedHeat !== index) {
      const { columns, rows } = frame.map;
      if (heat.width !== columns || heat.height !== rows) {
        heat.width = columns;
        heat.height = rows;
      }
      const image = context.createImageData(columns, rows);
      image.data.set(colorHeat(frame.map));
      context.putImageData(image, 0, 0);
      paintedHeat = index;
    }

    const layers = document.createDocumentFragment();
    if (domButton.getAttribute("aria-pressed") === "true") {
      for (const [i, { rect }] of frame.candidates.entries()) {
        if (rect.x + rect.width <= 0 || rect.y + rect.height <= 0 || rect.x >= viewport.width || rect.y >= viewport.height ||
            !rect.width || !rect.height) continue;
        const badgeWidth = 16 * labelScale, badgeHeight = 15 * labelScale;
        const x = Math.max(0, Math.min(viewport.width - badgeWidth, rect.x + 2 * labelScale));
        const y = Math.max(0, Math.min(viewport.height - badgeHeight, rect.y + 2 * labelScale));
        const cyan = "#4feaf1";
        const rank = svg("text", { x: x + badgeWidth / 2, y: y + badgeHeight * 0.74, "text-anchor": "middle",
          "font-family": "monospace", "font-weight": 700, "font-size": 10 * labelScale, fill: cyan });
        rank.textContent = String(i + 1);
        layers.append(svg("rect", { x: rect.x, y: rect.y, width: rect.width, height: rect.height, rx: 3 * labelScale,
          fill: "none", stroke: cyan, "stroke-width": 1.25 * labelScale }),
          svg("rect", { x, y, width: badgeWidth, height: badgeHeight, rx: 3 * labelScale, fill: "#191a18", "fill-opacity": 0.88 }), rank);
      }
    }
    if (gazeButton.getAttribute("aria-pressed") === "true") drawTrail(layers);
    layersGroup.replaceChildren(layers);
  }

  const xFor = (time: number) => Math.min(1, Math.max(0, time / duration)) * 1000;
  const bits = frames.map(frame => frame.entropy);
  const floor = Math.max(0, Math.min(...bits) - 0.65);
  const span = Math.max(1, Math.max(...bits) + 0.4 - floor);
  const yFor = (entropy: number) => 48 - (entropy - floor) / span * 40;
  const points = frames.map(frame => ({ x: xFor(frame.timestampMs), y: yFor(frame.entropy) }));
  const curve = [...points];
  const firstPoint = curve[0];
  if (firstPoint && firstPoint.x > 0) curve.unshift({ x: 0, y: firstPoint.y });
  const lastPoint = curve.at(-1);
  if (lastPoint && lastPoint.x < 1000) curve.push({ x: 1000, y: lastPoint.y });

  const segments = curve.slice(1).map((point, i) => {
    const prev = curve[i] ?? point;
    const width = Math.max(0.001, point.x - prev.x);
    return { width, slope: (point.y - prev.y) / width };
  });
  const slopes = curve.map((_, i) => {
    const left = segments[i - 1], right = segments[i];
    if (!left || !right) return (left ?? right)?.slope ?? 0;
    if (left.slope * right.slope <= 0) return 0;
    const a = 2 * right.width + left.width, b = right.width + 2 * left.width;
    return (a + b) / (a / left.slope + b / right.slope);
  });
  const xy = (x: number, y: number) => x.toFixed(1) + "," + y.toFixed(1);
  const startPoint = curve[0] ?? { x: 0, y: 48 };
  let line = "M" + xy(startPoint.x, startPoint.y);
  for (const [i, segment] of segments.entries()) {
    const left = curve[i], right = curve[i + 1];
    if (!left || !right) continue;
    const offset = segment.width / 3;
    line += " C" + xy(left.x + offset, left.y + (slopes[i] ?? 0) * offset) + " " +
      xy(right.x - offset, right.y - (slopes[i + 1] ?? 0) * offset) + " " + xy(right.x, right.y);
  }
  const area = line + " L1000,50 L0,50 Z";
  const defs = svg("defs", {});
  const playedClip = svg("rect", { x: 0, y: 0, height: 50 });
  const restClip = svg("rect", { y: 0, height: 50 });
  function waveLayer(played: boolean, clipRect: Element) {
    const id = played ? "wf-played" : "wf-rest";
    const color = played ? "var(--focus)" : "var(--muted)";
    const clip = svg("clipPath", { id: id + "-clip" });
    clip.append(clipRect);
    const gradient = svg("linearGradient", { id: id + "-gradient", x1: 0, y1: 0, x2: 0, y2: 1 });
    gradient.append(svg("stop", { offset: "0%", "stop-color": color, "stop-opacity": played ? 0.32 : 0.18 }),
      svg("stop", { offset: "100%", "stop-color": color, "stop-opacity": played ? 0.04 : 0.02 }));
    defs.append(clip, gradient);
    const group = svg("g", { "clip-path": "url(#" + id + "-clip)" });
    group.append(svg("path", { d: area, fill: "url(#" + id + "-gradient)" }), svg("path", { d: line,
      fill: "none", stroke: color, "stroke-opacity": played ? 1 : 0.65, "stroke-width": played ? 1.8 : 1.3, "vector-effect": "non-scaling-stroke" }));
    return group;
  }
  const currentPoint = svg("circle", { r: 3.5, fill: gazeColor, stroke: "var(--fg-strong)", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke" });
  const playhead = svg("line", { y1: 0, y2: 50, stroke: gazeColor, "stroke-width": 1.5, "vector-effect": "non-scaling-stroke" });
  plot.setAttribute("viewBox", "0 0 1000 50");
  plot.setAttribute("preserveAspectRatio", "none");
  plot.replaceChildren(defs, waveLayer(false, restClip), waveLayer(true, playedClip), playhead, currentPoint);

  function addTick(className: string, time: number) {
    const tick = document.createElement("span");
    tick.className = className;
    tick.style.left = xFor(time) / 10 + "%";
    markers.append(tick);
  }
  markers.replaceChildren();
  for (const frame of frames) addTick("seek-kf", frame.timestampMs);
  for (const row of document.querySelectorAll<HTMLElement>("#studio-inspector [data-frame][data-time-ms]")) {
    addTick("seek-pip seek-pip--" + row.dataset.kind, Number(row.dataset.timeMs));
  }

  function display(value: number) {
    const target = Math.min(lastIndex, Math.max(0, value));
    if (index === target) return;
    const frame = frames[target];
    if (!frame) return;
    index = target;
    const time = timeFormat.format(frame.timestampMs);
    shot.src = "data:image/png;base64," + frame.screenshot;
    timeline.value = String(index);
    timeline.setAttribute("aria-valuetext", "Frame " + (index + 1) + " of " + frames.length + ", " + time + " ms");
    byId("time").textContent = time;
    byId("frame-number").textContent = (index + 1) + "/" + frames.length;
    byId("entropy-value").textContent = frame.entropy.toFixed(2) + " b";
    prev.disabled = index === 0;
    next.disabled = index === lastIndex;
    const x = xFor(frame.timestampMs);
    surface.style.setProperty("--progress", x / 10 + "%");
    const position = x.toFixed(1);
    playedClip.setAttribute("width", position);
    restClip.setAttribute("x", position);
    restClip.setAttribute("width", (1000 - x).toFixed(1));
    playhead.setAttribute("x1", position);
    playhead.setAttribute("x2", position);
    currentPoint.setAttribute("cx", position);
    currentPoint.setAttribute("cy", (points[index]?.y ?? yFor(frame.entropy)).toFixed(1));
    drawLayers();
    onFrame(index);
  }

  function setPlaying(playing: boolean) {
    const label = playing ? "Pause" : "Play";
    play.dataset.playing = String(playing);
    play.setAttribute("aria-label", label);
    playLabel.textContent = label;
    screenButton.setAttribute("aria-label", label + " capture playback");
    byId("stage").dataset.playing = String(playing);
  }

  function pause() {
    window.clearTimeout(timer);
    timer = undefined;
    setPlaying(false);
  }

  function seek(value: number) {
    pause();
    display(value);
  }

  function scheduleNext() {
    const currentFrame = frames[index];
    const following = frames[index + 1];
    if (!currentFrame || !following) {
      pause();
      return;
    }
    const gap = following.timestampMs - currentFrame.timestampMs;
    timer = window.setTimeout(() => { display(index + 1); scheduleNext(); }, Math.min(2000, Math.max(40, gap)));
  }

  function togglePlayback() {
    if (timer !== undefined) return pause();
    if (lastIndex === 0) return;
    if (index === lastIndex) display(0);
    setPlaying(true);
    scheduleNext();
  }

  stage.style.setProperty("--screen-ratio", String(viewport.width / viewport.height));
  stage.dataset.device = report.device;
  preview.classList.toggle("is-portrait", viewport.height > viewport.width);
  preview.style.setProperty("--screen-ratio", String(viewport.width / viewport.height));
  overlay.setAttribute("viewBox", "0 0 " + viewport.width + " " + viewport.height);
  timeline.max = String(lastIndex);
  byId("duration").textContent = timeFormat.format(report.durationMs) + " ms";
  play.disabled = screenButton.disabled = lastIndex === 0;
  play.addEventListener("click", togglePlayback, options);
  screenButton.addEventListener("click", togglePlayback, options);
  prev.addEventListener("click", () => seek(index - 1), options);
  next.addEventListener("click", () => seek(index + 1), options);
  timeline.addEventListener("input", () => seek(Number(timeline.value)), options);
  timeline.addEventListener("keydown", event => {
    switch (event.key) {
      case "ArrowRight": case "ArrowUp": seek(index + 1); break;
      case "ArrowLeft": case "ArrowDown": seek(index - 1); break;
      case "Home": seek(0); break;
      case "End": seek(lastIndex); break;
      default: return;
    }
    event.preventDefault();
  }, options);
  document.addEventListener("pivoi-seek", event => {
    const target = frames.findIndex(frame => frame.frameId === (event as CustomEvent).detail);
    if (target >= 0) seek(target);
  }, options);
  for (const button of [heatButton, domButton, gazeButton]) {
    button.addEventListener("click", () => {
      button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
      drawLayers();
    }, options);
  }

  function hidePreview() {
    hoverGuide.hidden = true;
    preview.hidden = true;
  }

  function previewAt(event: PointerEvent) {
    const rect = surface.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    const targetTime = fraction * duration;
    let closest = 0;
    let closestFrame = frames[0];
    if (!closestFrame) return 0;
    for (let i = 1; i < frames.length; i++) {
      const candidate = frames[i];
      if (candidate && Math.abs(candidate.timestampMs - targetTime) < Math.abs(closestFrame.timestampMs - targetTime)) {
        closest = i;
        closestFrame = candidate;
      }
    }
    const frame = closestFrame;
    if (previewIndex !== closest) {
      previewImage.src = "data:image/png;base64," + frame.screenshot;
      const point = frame.focus?.point;
      previewFocus.hidden = !valid(point);
      if (valid(point)) {
        previewFocus.style.left = (100 * point.x / viewport.width) + "%";
        previewFocus.style.top = (100 * point.y / viewport.height) + "%";
      }
      const eventType = hijacked.has(frame.frameId) ? "Hijack" : anomalous.has(frame.frameId) ? "Anomaly" : "";
      preview.dataset.event = eventType.toLowerCase();
      previewEvent.hidden = !eventType;
      previewEvent.textContent = eventType;
      previewTime.textContent = timeFormat.format(frame.timestampMs) + " ms";
      previewBits.textContent = frame.entropy.toFixed(2) + " b";
      previewIndex = closest;
    }
    preview.hidden = false;
    hoverGuide.hidden = false;
    hoverGuide.style.left = (fraction * 100) + "%";
    const deck = preview.offsetParent?.getBoundingClientRect();
    if (deck) {
      const margin = preview.offsetWidth / 2;
      const left = Math.round(Math.max(rect.left - deck.left + margin,
        Math.min(rect.right - deck.left - margin, event.clientX - deck.left)));
      preview.style.left = "min(" + left + "px, calc(100% - " + margin + "px))";
    }
    return closest;
  }

  window.addEventListener("resize", hidePreview, options);
  surface.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    event.preventDefault();
    timeline.focus({ preventScroll: true });
    surface.classList.add("is-scrubbing");
    surface.setPointerCapture(event.pointerId);
    seek(previewAt(event));
  }, options);
  surface.addEventListener("pointermove", event => {
    if (!event.isPrimary) return;
    if ((event.target as Element).closest("button") && !surface.hasPointerCapture(event.pointerId)) return hidePreview();
    const target = previewAt(event);
    if (surface.hasPointerCapture(event.pointerId)) display(target);
  }, options);
  surface.addEventListener("pointerleave", event => {
    if (!surface.hasPointerCapture(event.pointerId)) hidePreview();
  }, options);
  surface.addEventListener("pointerup", event => {
    const rect = surface.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) hidePreview();
  }, options);
  surface.addEventListener("lostpointercapture", () => surface.classList.remove("is-scrubbing"), options);
  surface.addEventListener("pointercancel", hidePreview, options);
  document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); }, options);
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
        !(event.target instanceof Element)) return;
    if (event.key === "Escape") hidePreview();
    if (event.target !== timeline && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
    switch (event.key.toLowerCase()) {
      case " ":
        if (event.target.closest("button,summary,a")) return;
        togglePlayback();
        break;
      case "arrowleft": seek(index - 1); break;
      case "arrowright": seek(index + 1); break;
      case "h": heatButton.click(); break;
      case "d": domButton.click(); break;
      case "g": gazeButton.click(); break;
      default: return;
    }
    event.preventDefault();
  }, options);

  setPlaying(false);
  display(Math.max(0, frames.findIndex(frame => frame.focus)));
  return () => {
    pause();
    controller.abort();
    surface.classList.remove("is-scrubbing");
    hidePreview();
    previewImage.removeAttribute("src");
  };
}
