import type { CaptureOptions } from "@pivoi/contracts";
import { probeBinding } from "./probe.ts";

const overlaySelector = [
  ...["loading", "preloader", "pre-loader", "splash"].flatMap(name => [`[class*="${name}" i]`, `[id*="${name}" i]`]),
  '[aria-busy="true" i]', '[role="progressbar" i]', '[aria-label*="loading" i]',
].join(",");

export function loadingProbeSource(wait: CaptureOptions["wait"]): string {
  return `
(() => {
  if (window.top !== window) return;
  const overlaySelector = ${JSON.stringify(overlaySelector)}, selector = ${JSON.stringify(wait?.selector ?? null)};
  const loadingHint = /(?:loading|initializing|please wait|載入中|加载中|正在載入|正在加载|読み込み中)/iu;
  const loadingCopy = /(?:\\bloading\\b|\\bpreloading\\b|\\binitializing\\b|\\bplease wait\\b|載入中|加载中|正在載入|正在加载|読み込み中)/iu;
  const skipTags = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/u;
  let overlays = [], textOverlays = [], targets = [], activeOverlay, visibleTarget, dirty = true, scheduled = false, last = -Infinity, previous = "";
  const read = el => {
    if (!el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return;
    const box = el.getBoundingClientRect();
    if (box.width && box.height) return box;
  };
  const covers = el => {
    const r = read(el);
    return r && Math.min(innerWidth,r.right) - Math.max(0,r.left) >= innerWidth * .9
      && Math.min(innerHeight,r.bottom) - Math.max(0,r.top) >= innerHeight * .9;
  };
  const textLoader = el => {
    if (!covers(el)) return false;
    const style = getComputedStyle(el);
    if (style.position !== "fixed" && !(style.position === "absolute" && Number(style.zIndex) > 0)) return false;
    const text = (el.innerText || "").replace(/\\s+/gu, " ").trim();
    return text.length > 0 && text.length <= 160 && loadingCopy.test(text);
  };
  function findTextOverlays() {
    const root = document.body;
    if (!root || !loadingHint.test(root.textContent || "")) return [];
    const found = new Set();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || skipTags.test(parent.tagName) || !loadingCopy.test(node.nodeValue || "")) continue;
      for (let el = parent; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if ((el.textContent || "").trim().length > 160) break;
        if (textLoader(el)) { found.add(el); break; }
      }
    }
    return Array.from(found);
  }
  function sample(now) {
    last = now;
    if (dirty) {
      dirty = false;
      overlays = Array.from(document.querySelectorAll(overlaySelector));
      textOverlays = findTextOverlays();
      targets = selector ? Array.from(document.querySelectorAll(selector)) : [];
    }
    activeOverlay = overlays.find(covers) || textOverlays.find(textLoader);
    visibleTarget = targets.find(read);
    const overlay = !!activeOverlay, match = !!visibleTarget;
    const state = overlay + ":" + match;
    if (state !== previous) {
      previous = state;
      ${probeBinding}(JSON.stringify({kind:"LOADING_STATE",overlay,match,epochMs:performance.timeOrigin+now}));
    }
  }
  function check(now) {
    scheduled = false;
    if (!activeOverlay && !selector && now - last < 80) { schedule(); return; }
    sample(now);
    if (overlays.length || textOverlays.length || targets.length) schedule();
  }
  function schedule() {
    if (!scheduled) { scheduled = true; requestAnimationFrame(check); }
  }
  new MutationObserver(records => {
    const membership = selector || records.some(r =>
      r.type === "childList" || r.type === "characterData" || !["hidden","style"].includes(r.attributeName));
    if (!membership && !overlays.length && !textOverlays.length) {
      if (!loadingHint.test(document.body?.textContent || "")) return;
      dirty = true;
    } else {
      dirty ||= membership;
    }
    if ([activeOverlay,visibleTarget].some(el => el && (!el.isConnected ||
        records.some(r => (r.type === "attributes" || r.type === "characterData")
          && (r.target === el || el.contains(r.target) || r.target.contains(el)))))) sample(performance.now());
    schedule();
  }).observe(document, {
    subtree:true, childList:true, attributes:true, characterData:true,
    ...(!selector ? {attributeFilter:["id","class","style","hidden","aria-label","aria-busy","role"]} : {})
  });
  schedule();
})();`;
}
