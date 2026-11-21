import type { CaptureOptions } from "@peek/contracts";
import { probeBinding } from "./probe.ts";

const overlaySelector = [
  ...["loading", "preloader", "splash"].flatMap(name => [`[class*="${name}" i]`, `[id*="${name}" i]`]),
  '[aria-busy="true" i]', '[role="progressbar" i]', '[aria-label="loading" i]',
].join(",");

export function loadingProbeSource(wait: CaptureOptions["wait"]): string {
  return `
(() => {
  if (window.top !== window) return;
  const overlaySelector = ${JSON.stringify(overlaySelector)}, selector = ${JSON.stringify(wait?.selector ?? null)};
  let overlays = [], targets = [], activeOverlay, visibleTarget, dirty = true, scheduled = false, last = -Infinity, previous = "";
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
  function sample(now) {
    last = now;
    if (dirty) {
      dirty = false;
      overlays = Array.from(document.querySelectorAll(overlaySelector));
      targets = selector ? Array.from(document.querySelectorAll(selector)) : [];
    }
    activeOverlay = overlays.find(covers);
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
    if (overlays.length || targets.length) schedule();
  }
  function schedule() {
    if (!scheduled) { scheduled = true; requestAnimationFrame(check); }
  }
  new MutationObserver(records => {
    const membership = selector || records.some(r => r.type==="childList" || !["hidden","style"].includes(r.attributeName));
    if (!membership && !overlays.length) return;
    dirty ||= membership;
    if ([activeOverlay,visibleTarget].some(el => el && (!el.isConnected ||
        records.some(r => r.type==="attributes" && r.target.contains(el))))) sample(performance.now());
    schedule();
  }).observe(document, {
    subtree:true, childList:true, attributes:true,
    ...(!selector ? {attributeFilter:["id","class","style","hidden","aria-label","aria-busy","role"]} : {})
  });
  schedule();
})();`;
}
