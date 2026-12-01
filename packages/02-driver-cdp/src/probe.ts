export const probeWorld = "pivoi-observer";
export const probeBinding = "pivoiCaptureRecord";
export const probeSource = `
(() => {
  if (window.top !== window) return;
  const send = (kind, start, detail = {}) => pivoiCaptureRecord(JSON.stringify({
    kind, epochMs: performance.timeOrigin + start, ...detail
  }));
  const escape = CSS.escape.bind(CSS);
  const selector = node => {
    if (!(node instanceof Element)) return null;
    const steps = [];
    for (let el = node; el && steps.length < 24; el = el.parentElement) {
      if (el.id) { steps.unshift("#" + escape(el.id)); break; }
      let index = 1;
      for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.localName === el.localName) index++;
      }
      steps.unshift(escape(el.localName) + ":nth-of-type(" + index + ")");
    }
    const path = steps.join(" > ");
    return path.length <= 1024 ? path : null;
  };
  const recordMedia = media => {
    if (!(media instanceof HTMLImageElement || media instanceof HTMLVideoElement) || !media.currentSrc || media.currentSrc.length > 2048) return;
    const width = media.naturalWidth || media.videoWidth, height = media.naturalHeight || media.videoHeight;
    const target = selector(media);
    if (target && width > 0 && height > 0) send("MEDIA_SIZE", performance.now(), {selector:target, src:media.currentSrc, width, height});
  };
  document.addEventListener("load", event => recordMedia(event.target), true);
  document.addEventListener("loadedmetadata", event => recordMedia(event.target), true);
  document.addEventListener("DOMContentLoaded", () => {
    for (const media of document.querySelectorAll("img, video")) recordMedia(media);
  }, {once:true});
   const box = rect => {
     const scale = window.visualViewport?.scale ?? 1;
     return {x:rect.x*scale, y:rect.y*scale, width:rect.width*scale, height:rect.height*scale};
   };
  function observe(type, accept) {
    if (PerformanceObserver.supportedEntryTypes.includes(type)) {
      const observer = new PerformanceObserver(list => list.getEntries().forEach(accept));
      observer.observe({type, buffered:true});
      return observer;
    }
  }
  observe("paint", entry => {
    if (entry.name === "first-contentful-paint") send("FIRST_PAINT", entry.startTime);
  });
  observe("layout-shift", entry => {
    send("LAYOUT_SHIFT", entry.startTime, {score:entry.value,hadRecentInput:entry.hadRecentInput,
      sources:entry.sources.slice(0,8).map(s => ({selector:selector(s.node),previous:box(s.previousRect),current:box(s.currentRect)}))});
  });
  let lastLongTaskEnd = 0;
  const recordTask = entry => {
    if (entry.duration > 50) lastLongTaskEnd = Math.max(lastLongTaskEnd, entry.startTime + entry.duration);
    send("LONG_TASK", entry.startTime, {durationMs:entry.duration});
  };
  const taskObserver = observe("longtask", recordTask);
  const readLastTask = () => {
    taskObserver?.takeRecords().forEach(recordTask);
    return lastLongTaskEnd;
  };
  globalThis.pivoiCpuQuietFor = () => {
    const end = readLastTask(), gap = performance.now() - end;
    return new Promise(resolve => setTimeout(() => resolve(readLastTask() === end ? gap : 0), 150));
  };
  observe("mark", entry => {
    const prefix = "pivoi:hydrated:";
    if (entry.name.startsWith(prefix)) {
      const target = entry.name.slice(prefix.length, prefix.length + 1024);
      if (target) send("HYDRATED", entry.startTime, {selector:target,evidence:"mark"});
    }
  });
  document.addEventListener("pivoi-direct-listener", event => {
    const target = selector(event.target);
    if (target) send("HYDRATED", performance.now(), {selector:target,evidence:"listener"});
  }, true);
  document.fonts.addEventListener("loadingdone", event => {
    const families = event.fontfaces.filter(font => font.status === "loaded").map(font => font.family.slice(0,120));
    if (families.length) send("FONT_SWAP", performance.now(), {families:families.slice(0,20)});
  });
  new MutationObserver(records => {
    for (const record of records) {
      if (record.oldValue !== null && !record.target.hasAttribute("data-pivoi-unhydrated")) {
        const target = selector(record.target);
        if (target) send("HYDRATED", performance.now(), {selector:target,evidence:"mark"});
      }
    }
  }).observe(document, {subtree:true,attributes:true,attributeOldValue:true,attributeFilter:["data-pivoi-unhydrated"]});
})();
`;

export function nonWhiteFrameSource(png: string): string {
  return `(async () => {
    const bytes = Uint8Array.fromBase64(${JSON.stringify(png)});
    const bitmap = await createImageBitmap(new Blob([bytes], {type:"image/png"}));
    const canvas = new OffscreenCanvas(32,32);
    const ctx = canvas.getContext("2d", {alpha:false, willReadFrequently:true});
    ctx.fillStyle = "white";
    ctx.fillRect(0,0,32,32);
    ctx.drawImage(bitmap,0,0,32,32);
    bitmap.close();
    return ctx.getImageData(0,0,32,32).data.some((value, index) => index % 4 !== 3 && value < 245);
  })()`;
}

export const interactionSource = `
(() => {
  if (window.top !== window) return;
  const descriptor = Object.getOwnPropertyDescriptor(EventTarget.prototype, "addEventListener");
  if (!descriptor || typeof descriptor.value !== "function") return;
  const original = descriptor.value;
  const send = EventTarget.prototype.dispatchEvent;
  const seen = new WeakSet();
  const types = new Set(["click","pointerup","keydown","submit"]);
  Object.defineProperty(EventTarget.prototype, "addEventListener", {
    ...descriptor, value: function addEventListener(type, listener, ...rest) {
      const result = Reflect.apply(original, this, [type, listener, ...rest]);
      if (listener && types.has(type) && this instanceof Element && this.isConnected && !seen.has(this)
          && this.matches("button,input[type=button],input[type=submit],[role=button]")) {
        seen.add(this);
        Reflect.apply(send, this, [new Event("pivoi-direct-listener", {bubbles:true,composed:true})]);
      }
      return result;
    }
  });
})();
`;
