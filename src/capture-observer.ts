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
  const mutationIds = new Set<string>();
  const mutationObserver = new MutationObserver(records => {
    // Retain only identities, never changed attribute values or form contents.
    const remember = (node: Node) => {
      const element = node.nodeType === 1 ? node as Element : node.parentElement;
      if (element && mutationIds.size < 20) mutationIds.add(regionId(element));
    };
    for (const record of records) {
      if (mutationIds.size >= 20) break;
      remember(record.target);
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (let index = 0; index < Math.min(nodes.length, 20) && mutationIds.size < 20; index++) remember(nodes[index]);
      }
    }
    if (mutationPending) return;
    mutationPending = true;
    setTimeout(() => {
      mutationPending = false;
      emit({ type: "mutation", detail: "DOM changed (batched)", regionIds: [...mutationIds] });
      mutationIds.clear();
    }, 125);
  });
  const observedRoots = new WeakSet<Node>();
  const observeMutations = (root: Document | ShadowRoot) => {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    mutationObserver.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  };
  observeMutations(document);

  type Scope = { root: Document | ShadowRoot; view: Window; x: number; y: number; sx: number; sy: number; clip: Region["bbox"]; selectorPrefix: string; depth: number };
  const controlSelector = "button,a[href],input:not([type='hidden']),select,textarea,[role='button'],[role='link'],[role='checkbox'],[role='switch']";
  const intersect = (a: Region["bbox"], b: Region["bbox"]) => {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
  };
  const mapRect = (rect: DOMRect, scope: Scope) => ({ x: scope.x + rect.x * scope.sx, y: scope.y + rect.y * scope.sy, width: rect.width * scope.sx, height: rect.height * scope.sy });
  const styleOf = (element: Element) => element.ownerDocument.defaultView!.getComputedStyle(element);
  const captureState = (element: Element, region: Region): NonNullable<Region["capture"]> => {
    const style = styleOf(element);
    // A compact equality hint, not a pixel checksum. Layout remains in bbox and
    // canvas/video pixels are independently compared from the screenshots.
    const fields = [region.text ?? "", ...[
      "color", "background-color", "background-image", "background-position", "background-size",
      "opacity", "transform", "filter", "clip-path", "border-color", "border-width", "border-radius",
      "box-shadow", "text-shadow", "font", "letter-spacing", "fill", "stroke", "stroke-width",
    ].map(property => style.getPropertyValue(property).slice(0, 512))];
    let hash = 2166136261;
    const signature = fields.join("\u0000");
    for (let index = 0; index < signature.length; index++) hash = Math.imul(hash ^ signature.charCodeAt(index), 16777619);
    const state: NonNullable<Region["capture"]> = { visualSignature: (hash >>> 0).toString(16).padStart(8, "0") };
    const animations = new Set<Animation>();
    // Descendants matter for an SVG/media candidate; ancestors may move or
    // fade a text run. Paused/delayed animations are not reported as active.
    for (const animation of element.getAnimations({ subtree: region.kind === "media" }).slice(0, 64)) animations.add(animation);
    const parent = (node: Element): Element | null => {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode();
      return root.nodeType === 11 ? (root as ShadowRoot).host : node.ownerDocument.defaultView?.frameElement ?? null;
    };
    let ancestor = parent(element);
    for (let depth = 0; ancestor && depth < 20; depth++, ancestor = parent(ancestor)) {
      for (const animation of ancestor.getAnimations().slice(0, 64)) animations.add(animation);
      if (animations.size >= 64) break;
    }
    const running = [...animations].filter(animation => {
      const timing = animation.effect?.getComputedTiming();
      return animation.playState === "running" && animation.playbackRate !== 0 && timing?.progress !== null &&
        typeof timing?.localTime === "number" && timing.localTime >= (timing.delay ?? 0) &&
        typeof timing.activeDuration === "number" && timing.localTime < (timing.delay ?? 0) + timing.activeDuration;
    }).length;
    if (animations.size) state.animation = { running: running > 0, count: Math.min(64, running) };
    if (element.localName === "video") {
      const time = (element as HTMLVideoElement).currentTime;
      if (Number.isFinite(time) && time >= 0) state.mediaTime = time;
    }
    return state;
  };
  const geometry = (element: Element, rect: DOMRect, scope: Scope) => {
    const style = styleOf(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return;
    if (style.display !== "contents" && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return;
    let bbox = intersect(mapRect(rect, scope), scope.clip);
    let parent = element.parentElement;
    for (let depth = 0; parent && depth < 20; depth++, parent = parent.parentElement) {
      const parentStyle = styleOf(parent);
      // display:contents generates no box, so its zero-sized client rect is
      // not an overflow clipping boundary for its rendered descendants.
      if (parentStyle.display === "contents") continue;
      const clipX = /hidden|clip|scroll|auto/.test(parentStyle.overflowX), clipY = /hidden|clip|scroll|auto/.test(parentStyle.overflowY);
      if (clipX || clipY) {
        const box = mapRect(parent.getBoundingClientRect(), scope);
        bbox = intersect(bbox, { x: clipX ? box.x : bbox.x, y: clipY ? box.y : bbox.y, width: clipX ? box.width : bbox.width, height: clipY ? box.height : bbox.height });
      }
    }
    if (bbox.width < 2 || bbox.height < 2) return;
    return bbox;
  };
  const selector = (element: Element) => {
    if (element.id) return `#${CSS.escape(element.id)}`;
    const parts: string[] = [];
    let node: Element | null = element;
    while (node && node !== node.ownerDocument.documentElement && parts.length < 5) {
      const siblings = node.parentElement ? [...node.parentElement.children].filter(sibling => sibling.tagName === node!.tagName) : [];
      parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };
  const topScope = (): Scope => ({ root: document, view: window, x: 0, y: 0, sx: viewport.width / innerWidth, sy: viewport.height / innerHeight, clip: { x: 0, y: 0, ...viewport }, selectorPrefix: "", depth: 0 });
  const visibleBox = (element: Element) => geometry(element, element.getBoundingClientRect(), topScope());
  const domSnippet = (element: Element) => {
    let truncated = false, visited = 0;
    const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    const attributes = new Set(["id", "class", "style", "role", "title", "alt", "type", "name", "href", "src", "width", "height", "rel", "target", "loading", "tabindex", "disabled", "contenteditable", "data-testid", "data-test", "aria-label", "aria-labelledby", "aria-describedby", "aria-controls", "aria-expanded", "aria-hidden", "viewbox", "fill", "stroke", "stroke-width", "d", "cx", "cy", "r", "x", "y", "transform"]);
    const omitted = new Set(["script", "style", "noscript", "template", "object", "embed"]);
    const empty = new Set(["area", "base", "br", "col", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
    const serialize = (node: Node, budget: number, depth: number): string => {
      if (++visited > 48 || budget < 1) { truncated = true; return ""; }
      if (node.nodeType === 3) {
        const text = node.textContent ?? "";
        const encoded = escape(text.slice(0, budget));
        if (text.length > budget || encoded.length > budget) truncated = true;
        return encoded.slice(0, budget).replace(/&[^;]*$/, "").replace(/[\uD800-\uDBFF]$/, "");
      }
      if (node.nodeType !== 1) return "";
      const current = node as Element;
      const tag = current.localName;
      if (omitted.has(tag.toLowerCase()) || (tag === "input" && current.getAttribute("type")?.toLowerCase() === "hidden")) return "";
      const closing = empty.has(tag) ? "" : `</${tag}>`;
      let opening = `<${tag}`;
      if (opening.length + 1 + closing.length > budget) { truncated = true; return ""; }
      let count = 0, examined = 0;
      for (const attribute of current.attributes) {
        if (++examined > 48) { truncated = true; break; }
        const name = attribute.name.toLowerCase();
        if (!attributes.has(name) || name.startsWith("on")) continue;
        if (++count > 24) { truncated = true; break; }
        const raw = attribute.value;
        const value = raw.slice(0, 512);
        if (value.length < raw.length) truncated = true;
        // HTML is retained only as inert text, but omit executable URL and CSS
        // payloads as well as form values and event-handler attributes.
        if (["href", "src"].includes(name) && /^(?:javascript|vbscript|data):/i.test([...value].filter(char => char.charCodeAt(0) > 32).join(""))) continue;
        if (name === "style" && /(?:expression\s*\(|javascript\s*:|vbscript\s*:)/i.test(value)) continue;
        const part = ` ${attribute.name}="${escape(value)}"`;
        if (opening.length + part.length + 1 + closing.length > budget) { truncated = true; break; }
        opening += part;
      }
      opening += ">";
      // Read DOM nodes directly. Cloning custom elements can invoke their
      // constructors; neither cloning nor insertion is needed for a code block.
      let children = "";
      const omitValues = ["textarea", "select", "option"].includes(tag) || (current as HTMLElement).isContentEditable;
      if (!empty.has(tag) && !omitValues) {
        if (depth >= 4 && current.childNodes.length) truncated = true;
        else for (const child of current.childNodes) {
          const remaining = budget - opening.length - children.length - closing.length;
          if (remaining <= 0 || visited >= 48) { truncated = true; break; }
          children += serialize(child, remaining, depth + 1);
        }
      }
      return opening + children + closing;
    };
    const snippet = serialize(element, 1500, 0);
    return { snippet, snippetTruncated: truncated };
  };
  window.__vaiSnapshot = ready => {
    const candidates: { region: Region; priority: number; element: Element }[] = [];
    const controls = new Set<Element>();
    const seen = new Set<string>();
    let scanned = 0;
    const nonPainting = (element: Element) => {
      // Pointer hit testing includes opacity:0 elements. They cannot hide
      // visible text, even when they intentionally intercept every pointer.
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return true;
      const style = styleOf(element);
      const transparent = (color: string) => color === "transparent" || /^rgba\([^)]*,\s*0\)$/.test(color);
      // Also skip provably empty transparent boxes. Do not guess about images,
      // canvas pixels, children, pseudo-elements, borders or translucent paint.
      if (element.children.length || element.shadowRoot || element.textContent?.trim() || /^(IMG|SVG|VIDEO|CANVAS|IFRAME|INPUT|BUTTON|SELECT|TEXTAREA|OBJECT|EMBED)$/.test(element.tagName) ||
          !transparent(style.backgroundColor) || style.backgroundImage !== "none" || style.boxShadow !== "none" || style.filter !== "none" || style.backdropFilter !== "none") return false;
      if ([style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].some(width => Number.parseFloat(width) > 0)) return false;
      return ["::before", "::after"].every(pseudo => ["none", "normal"].includes(element.ownerDocument.defaultView!.getComputedStyle(element, pseudo).content));
    };
    const hitStack = (root: Document | ShadowRoot, x: number, y: number, depth = 0): Element[] => root.elementsFromPoint(x, y).flatMap(hit => {
      if (!hit.shadowRoot || depth >= 5 || hit.getRootNode() !== root) return [hit];
      return [...hitStack(hit.shadowRoot, x, y, depth + 1).filter(inner => inner !== hit), hit];
    });
    const isExposed = (element: Element, box: Region["bbox"], scope: Scope) => {
      // Three probes avoid labeling content completely covered by a dialog.
      return [0.2, 0.5, 0.8].some(fraction => {
        const x = (box.x + box.width * fraction - scope.x) / scope.sx;
        const y = (box.y + box.height / 2 - scope.y) / scope.sy;
        for (const hit of new Set(hitStack(element.ownerDocument, x, y))) {
          if (element === hit || element.contains(hit) || hit.contains(element)) return true;
          if (!nonPainting(hit)) return false;
        }
        return false;
      });
    };
    const add = (region: Region, priority: number, element: Element, scope: Scope) => {
      if (candidates.length >= 1500 || !isExposed(element, region.bbox, scope)) return;
      const key = `${region.kind}:${Math.round(region.bbox.x)}:${Math.round(region.bbox.y)}:${Math.round(region.bbox.width)}:${Math.round(region.bbox.height)}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ region, priority, element });
    };
    const textRuns = (element: Element, scope: Scope, fontSize: number) => {
      const action = element.closest(controlSelector);
      if (action && controls.has(action)) return;
      const textNodes = [...element.childNodes].filter(node => node.nodeType === 3);
      for (let nodeIndex = 0; nodeIndex < textNodes.length; nodeIndex++) {
        const node = textNodes[nodeIndex];
        const content = (node.textContent ?? "").slice(0, 2000);
        const words = [...content.matchAll(/\S+/g)].slice(0, 100).map(match => ({ start: match.index!, end: match.index! + match[0].length }));
        const range = element.ownerDocument.createRange();
        let runIndex = 0;
        const emitRun = (start: number, end: number) => {
          range.setStart(node, start); range.setEnd(node, end);
          for (const rect of [...range.getClientRects()].slice(0, 12)) {
            const bbox = geometry(element, rect, scope);
            const index = runIndex++;
            if (!bbox) continue;
            const text = content.slice(start, end).trim().slice(0, 100);
            add({ id: `${regionId(element)}-text-${nodeIndex}-${index}`, parentId: regionId(element), kind: "text", type: "dom", name: text,
              selector: scope.selectorPrefix + selector(element), bbox, tag: element.tagName.toLowerCase(), text },
              35 + Math.min(85, fontSize) + (/^H[1-6]$/.test(element.tagName) ? 20 : 0), element, scope);
          }
        };
        for (let index = 0; index < words.length; index++) {
          const first = words[index];
          range.setStart(node, first.start); range.setEnd(node, first.end);
          const firstWidth = [...range.getClientRects()].reduce((sum, rect) => sum + rect.width * scope.sx, 0);
          if (firstWidth > 320) {
            // Large typography is split at real character boundaries; each box
            // comes from a Range, never an invented crop inside the element.
            const units = Array.from(content.slice(first.start, first.end));
            const chunkSize = Math.max(1, Math.floor(units.length * 240 / firstWidth));
            let cursor = first.start;
            for (let offset = 0; offset < units.length; offset += chunkSize) {
              const length = units.slice(offset, offset + chunkSize).join("").length;
              emitRun(cursor, cursor + length); cursor += length;
            }
            continue;
          }
          let last = index;
          while (last + 1 < words.length && last - index < 2) {
            range.setEnd(node, words[last + 1].end);
            const rects = range.getClientRects();
            if (rects.length !== 1 || rects[0].width * scope.sx > 280) break;
            last++;
          }
          emitRun(first.start, words[last].end);
          index = last;
        }
      }
    };
    const collect = (scope: Scope) => {
      if (scope.depth > 4 || scanned >= 6000) return;
      observeMutations(scope.root);
      for (const element of scope.root.querySelectorAll("*")) {
        if (++scanned > 6000) break;
        const tag = element.tagName.toLowerCase();
        if (["script", "style", "noscript", "template", "head", "meta", "link"].includes(tag)) continue;
        if (element.shadowRoot) collect({ ...scope, root: element.shadowRoot, selectorPrefix: scope.selectorPrefix + selector(element) + " >>> ", depth: scope.depth + 1 });
        const rect = element.getBoundingClientRect();
        const bbox = geometry(element, rect, scope);
        if (!bbox && styleOf(element).display !== "contents") continue;
        const style = styleOf(element);
        const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
        const name = (element.getAttribute("aria-label") || element.getAttribute("alt") || text || `${tag} region`).slice(0, 100);
        const base = { id: regionId(element), type: "dom" as const, name, selector: scope.selectorPrefix + selector(element), tag, text };
        const area = bbox ? bbox.width * bbox.height : 0;
        if (bbox && element.matches(controlSelector) && area < viewport.width * viewport.height * 0.15) {
          controls.add(element);
          add({ ...base, bbox, kind: "control" }, 85 + Math.min(25, Number.parseFloat(style.fontSize) || 0), element, scope);
        }
        const media = ["img", "svg", "video", "canvas", "iframe"].includes(tag) || style.backgroundImage !== "none";
        if (bbox && media && !element.parentElement?.closest("svg")) add({ ...base, bbox, kind: "media" }, 65 + Math.min(20, Math.log2(Math.max(1, area))), element, scope);
        if (bbox && tag === "iframe" && scope.depth < 4) {
          const frame = element as HTMLIFrameElement;
          try {
            const doc = frame.contentDocument, view = frame.contentWindow;
            if (doc && view && frame.clientWidth && frame.clientHeight && isExposed(element, bbox, scope)) {
              const sx = scope.sx * rect.width / (frame.offsetWidth || frame.clientWidth), sy = scope.sy * rect.height / (frame.offsetHeight || frame.clientHeight);
              collect({ root: doc, view, x: scope.x + rect.x * scope.sx + frame.clientLeft * sx, y: scope.y + rect.y * scope.sy + frame.clientTop * sy,
                sx, sy, clip: bbox, selectorPrefix: base.selector + " ::frame ", depth: scope.depth + 1 });
            }
          } catch { /* Cross-origin frame pixels remain available to the visual analyzer. */ }
        }
        if (!element.closest("svg") && !["input", "textarea", "select", "option", "script", "style"].includes(tag)) textRuns(element, scope, Number.parseFloat(style.fontSize) || 16);
        if (bbox && !media && !text && !element.children.length && !controls.has(element) && area <= viewport.width * viewport.height * 0.1 &&
            !["rgba(0, 0, 0, 0)", "transparent"].includes(style.backgroundColor)) add({ ...base, bbox, kind: "surface" }, 25, element, scope);
      }
    };
    collect(topScope());
    // Spatial coverage prevents a long navigation list from consuming the
    // whole candidate budget before a later hero, modal or status indicator.
    const buckets = new Map<number, typeof candidates>();
    for (const candidate of candidates.sort((a, b) => b.priority - a.priority)) {
      const box = candidate.region.bbox;
      const cell = Math.min(2, Math.floor((box.y + box.height / 2) / viewport.height * 3)) * 4 + Math.min(3, Math.floor((box.x + box.width / 2) / viewport.width * 4));
      if (!buckets.has(cell)) buckets.set(cell, []);
      buckets.get(cell)!.push(candidate);
    }
    const groups = [...buckets.values()].sort((a, b) => b[0].priority - a[0].priority);
    const regions: Region[] = [];
    const snippets = new WeakMap<Element, ReturnType<typeof domSnippet>>();
    for (let round = 0; regions.length < 80 && groups.some(group => group.length > round); round++) {
      for (const group of groups) if (group[round] && regions.length < 80) {
        const candidate = group[round];
        let snippet = snippets.get(candidate.element);
        if (!snippet) { snippet = domSnippet(candidate.element); snippets.set(candidate.element, snippet); }
        regions.push({ ...candidate.region, ...snippet, capture: captureState(candidate.element, candidate.region) });
      }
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
