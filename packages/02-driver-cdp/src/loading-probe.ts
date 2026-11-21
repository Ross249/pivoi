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
  let overlays = [], targets = [], dirty = true, scheduled = false, last = -Infinity, previous = "";
  const read = el => {
    if (!el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return;
    const box = el.getBoundingClientRect();
    if (box.width && box.height) return box;
  };
  function check(now) {
    scheduled = false;
    if (now - last < 80) { schedule(); return; }
    last = now;
    if (dirty) {
      dirty = false;
      overlays = Array.from(document.querySelectorAll(overlaySelector));
      targets = selector ? Array.from(document.querySelectorAll(selector)) : [];
    }
    const overlay = overlays.some(el => {
      const r = read(el);
      return r && Math.min(innerWidth,r.right) - Math.max(0,r.left) >= innerWidth * .9
        && Math.min(innerHeight,r.bottom) - Math.max(0,r.top) >= innerHeight * .9;
    });
    const match = targets.some(read);
    const state = JSON.stringify({kind:"LOADING_STATE",overlay,match});
    if (state !== previous) { previous = state; ${probeBinding}(state); }
    if (overlays.length || targets.length) schedule();
  }
  function schedule() {
    if (!scheduled) { scheduled = true; requestAnimationFrame(check); }
  }
  new MutationObserver(() => { dirty = true; schedule(); }).observe(document, {
    subtree:true, childList:true, attributes:true,
    ...(!selector ? {attributeFilter:["id","class","aria-label","aria-busy","role"]} : {})
  });
  schedule();
})();`;
}
