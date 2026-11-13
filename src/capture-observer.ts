import type { CaptureEvent, ReadyCondition, Region } from "./types";

export interface BrowserCaptureEvent extends Omit<CaptureEvent, "id" | "timestampMs"> {
  epochMs: number;
}
export interface BrowserSnapshot { regions: Region[]; ready: boolean; epochMs: number }

declare global {
  interface Window {
    __vaiEvent: (event: BrowserCaptureEvent) => Promise<void>;
    __vaiSnapshot: (ready: ReadyCondition) => BrowserSnapshot;
  }
}

/** Runs in the target document before its scripts. Keep runtime dependencies local. */
export function installCaptureObserver(viewport: { width: number; height: number }) {
  if (window !== window.top || location.href === "about:blank") return;
  const ids = new WeakMap<Element, string>();
  let nextId = 0;
  const prefix = `dom-${Math.round(performance.timeOrigin)}-`;
  const regionId = (element: Element) => {
    let id = ids.get(element);
    if (!id) { id = `${prefix}${++nextId}`; ids.set(element, id); }
    return id;
  };
  const emit = (event: Omit<BrowserCaptureEvent, "epochMs">, time = performance.now()) => {
    void window.__vaiEvent({ ...event, epochMs: performance.timeOrigin + time }).catch(() => {});
  };
  const observe = (type: string, callback: (entry: PerformanceEntry) => void) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
    new PerformanceObserver(list => list.getEntries().forEach(callback)).observe({ type, buffered: true });
  };
  observe("paint", entry => {
    if (entry.name === "first-contentful-paint") emit({ type: "fcp" }, entry.startTime);
  });
  observe("largest-contentful-paint", entry => emit({ type: "lcp" }, entry.startTime));
  observe("layout-shift", entry => {
    const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Element }[] };
    emit({ type: "layout-shift", value: shift.value, hadRecentInput: shift.hadRecentInput,
      regionIds: (shift.sources ?? []).flatMap(source => source.node instanceof Element ? [regionId(source.node)] : []) }, entry.startTime);
  });
  document.addEventListener("DOMContentLoaded", () => emit({ type: "dom-content-loaded" }), { once: true });
  window.addEventListener("load", () => emit({ type: "load" }), { once: true });
  let mutationPending = false;
  new MutationObserver(() => {
    if (mutationPending) return;
    mutationPending = true;
    setTimeout(() => { mutationPending = false; emit({ type: "mutation", detail: "DOM changed (batched)" }); }, 125);
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  const visibleBox = (element: Element) => {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return;
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    const width = Math.min(innerWidth, rect.right) - x, height = Math.min(innerHeight, rect.bottom) - y;
    if (width < 8 || height < 8) return;
    // Mobile documents without a viewport meta tag can use a 980px layout
    // viewport while Chromium produces a 390px screenshot.
    const scaleX = viewport.width / innerWidth, scaleY = viewport.height / innerHeight;
    return { x: x * scaleX, y: y * scaleY, width: width * scaleX, height: height * scaleY };
  };
  const selector = (element: Element) => {
    if (element.id) return `#${CSS.escape(element.id)}`;
    const parts: string[] = [];
    let node: Element | null = element;
    while (node && node !== document.documentElement && parts.length < 5) {
      const siblings = node.parentElement ? [...node.parentElement.children].filter(sibling => sibling.tagName === node!.tagName) : [];
      parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };
  window.__vaiSnapshot = ready => {
    const regions: Region[] = [];
    const elements = document.querySelectorAll("h1,h2,h3,p,img,svg,video,canvas,button,a,input,section,header,[role='button']");
    for (const element of [...elements].slice(0, 1200)) {
      const bbox = visibleBox(element);
      if (!bbox) continue;
      const tag = element.tagName.toLowerCase();
      if (["section", "header"].includes(tag)) {
        const style = getComputedStyle(element);
        if (style.backgroundImage === "none" && ["rgba(0, 0, 0, 0)", "transparent"].includes(style.backgroundColor)) continue;
      }
      const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      const name = (element.getAttribute("aria-label") || element.getAttribute("alt") || text || `${tag} region`).slice(0, 100);
      regions.push({ id: regionId(element), type: "dom", name, selector: selector(element), bbox, tag, text });
      if (regions.length >= 40) break;
    }
    let isReady = false;
    if (ready.type === "window-flag") isReady = (window as unknown as Record<string, unknown>)[ready.name] === true;
    if (ready.type === "selector") {
      const element = document.querySelector(ready.selector);
      isReady = !!element && !!visibleBox(element) && !element.matches(":disabled,[aria-disabled='true']") && getComputedStyle(element).pointerEvents !== "none";
    }
    return { regions, ready: isReady, epochMs: performance.timeOrigin + performance.now() };
  };
}
