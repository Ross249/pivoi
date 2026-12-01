import type { CDPSession } from "playwright-core";

type Snapshot = Extract<Awaited<ReturnType<CDPSession["send"]>>, { documents: unknown[]; strings: string[] }>;
import { cssSelector, domTagSchema, pageScale, pixelCoord, pixelSize, type DomNode, type PageScale, type Rect, type Viewport } from "@pivoi/contracts";

export const computedStyles = ["display", "visibility", "opacity", "font-size", "color", "background-color", "aspect-ratio", "position"];
export type MediaSizes = Map<string, { src: string; size: NonNullable<DomNode["intrinsicSize"]> }>;
const visualMedia = new Set(["canvas", "svg", "video", "img"]);
const Exclusion = { Visible: 0, AriaHidden: 1, NotRendered: 2 } as const;

function escapeCss(value: string): string {
  return Array.from(value, (char, index) =>
    /[a-zA-Z_-]/u.test(char) || (index > 0 && /[0-9]/u.test(char))
      ? char
      : `\\${char.codePointAt(0)?.toString(16)} `,
  ).join("");
}

function classify(tag: string, attributes: Map<string, string>): DomNode["role"] {
  const role = attributes.get("role") ?? "";
  if (
    attributes.has("data-skeleton") ||
    /(?:^|\s)[\w-]*skeleton[\w-]*(?:\s|$)/iu.test(attributes.get("class") ?? "")
  )
    return "skeleton";
  if (/^h[1-6]$/u.test(tag) || role === "heading") return "heading";
  if (tag === "button" || role === "button" || tag === "input" || tag === "select" || tag === "textarea")
    return "button";
  if ((tag === "a" && attributes.has("href")) || role === "link") return "link";
  if (["img", "picture", "canvas", "video", "svg"].includes(tag) || role === "img") return "image";
  if (role === "banner" || role === "alert" || role === "dialog") return "banner";
  if (["section", "article", "aside", "main", "nav", "header", "footer"].includes(tag)) return "section";
  if (["p", "label", "span", "strong", "em", "li", "blockquote", "small"].includes(tag)) return "text";
  return "other";
}

export function decodeDom(snapshot: Snapshot, frame: string, viewport: Viewport, scale: PageScale = pageScale(1), mediaSizes?: MediaSizes): DomNode[] {
  const { strings } = snapshot;
  const text = (index: number | undefined): string => (index === undefined ? "" : strings[index] ?? "");
  const document = snapshot.documents.find((item) => text(item.frameId) === frame) ?? snapshot.documents[0];
  if (!document) return [];
  const { nodes, layout } = document;
  const parents = nodes.parentIndex ?? [];
  const names = nodes.nodeName ?? [];
  const at = (index: number): string => text(names[index]).toLowerCase();
  const attributes = (index: number): Map<string, string> => {
    const pairs = nodes.attributes?.[index] ?? [];
    const result = new Map<string, string>();
    for (let j = 0; j < pairs.length; j += 2) result.set(text(pairs[j]), text(pairs[j + 1]));
    return result;
  };

  const tags = names.map((_, index) => at(index));
  const attrs = names.map((_, index) => attributes(index));
  const roles = tags.map((tag, index) => classify(tag, attrs[index] ?? new Map()));
  const styleIndex = new Map(layout.nodeIndex.map((index, i) => [index, i]));
  const excluded = new Uint8Array(names.length);
  const order = new Uint32Array(names.length);
  const counters = new Map<string, number>();
  const labels = new Map<number, string>();
  const lastTextBox = new Map<number, number[]>();
  const svgTitles = new Map<number, string>();
  const semantic = /^(?:h[1-6]|p|a|button|li|label|blockquote)$/u;
  const inline = /^(?:span|strong|em|small|b|i|mark|code)$/u;
  const owner = new Int32Array(names.length).fill(-1);
  const interactiveOwner = new Int32Array(names.length).fill(-1);
  const selectorFor = (index: number): string => {
    const path = [];
    for (let j = index; j >= 0 && path.length < 64; j = parents[j] ?? -1) {
      if (nodes.nodeType?.[j] !== 1) break;
      const id = attrs[j]?.get("id");
      path.unshift(id ? "#" + escapeCss(id) : escapeCss(at(j)) + ":nth-of-type(" + (order[j] ?? 1) + ")");
      if (id) break;
    }
    return path.join(" > ");
  };
  for (let i = 0; i < names.length; i++) {
    const parent = parents[i] ?? -1,
      tag = tags[i] ?? "";
    const element = nodes.nodeType?.[i] === 1;
    if (element) {
      const key = parent + ":" + tag;
      order[i] = (counters.get(key) ?? 0) + 1;
      counters.set(key, order[i] ?? 1);
    }
    const pos = styleIndex.get(i);
    const style = pos === undefined ? [] : layout.styles[pos] ?? [];
    if (excluded[parent] === Exclusion.NotRendered ||
      ["style", "script", "noscript", "template", "head"].includes(tag) ||
      attrs[i]?.has("hidden") || text(style[0]) === "none" ||
      ["hidden", "collapse"].includes(text(style[1])) || Number.parseFloat(text(style[2])) === 0) {
      excluded[i] = Exclusion.NotRendered;
      continue;
    }
    if (excluded[parent] === Exclusion.AriaHidden || attrs[i]?.get("aria-hidden")?.toLowerCase() === "true")
      excluded[i] = Exclusion.AriaHidden;
    if (parent >= 0) {
      owner[i] = !excluded[parent] && semantic.test(tags[parent] ?? "") ? parent : owner[parent] ?? -1;
      interactiveOwner[i] = !excluded[parent] && ["button", "link"].includes(roles[parent] ?? "")
        ? parent
        : interactiveOwner[parent] ?? -1;
    }
    if (excluded[i] || nodes.nodeType?.[i] !== 3) continue;
    const grandparent = parents[parent] ?? -1;
    if (tags[parent] === "title" && tags[grandparent] === "svg")
      svgTitles.set(grandparent, (svgTitles.get(grandparent) ?? "") + text(nodes.nodeValue?.[i]));
    if (pos === undefined) continue;
    const value = text(nodes.nodeValue?.[i]);
    if (!value) continue;
    for (let j = parent; j >= 0; j = parents[j] ?? -1) {
      const old = labels.get(j) ?? "";
      const limit = semantic.test(tags[j] ?? "") ? 2048 : 320;
      if (old.length >= limit) continue;
      const box = layout.bounds[pos],
        prior = lastTextBox.get(j);
      let separated = false;
      if (box && prior && old && !/[-\s]$/u.test(old) && !/^\s/u.test(value)) {
        const [left = 0, top = 0] = box,
          [x = 0, y = 0, width = 0, height = 0] = prior;
        separated = top >= y + height * 0.7 || left - x - width > Math.max(2, height * 0.18);
      }
      labels.set(j, (old + (separated ? " " : "") + value).slice(0, limit));
      if (box) lastTextBox.set(j, box);
    }
  }
  const clean = (value: string | undefined): string => {
    const normalized = (value ?? "").replace(/\s+/gu, " ").trim();
    return /\{\s*[\w-]+\s*:|(?:^|[\s;{(])--[\w-]+/u.test(normalized) ? "" : normalized;
  };
  const ids = new Map(
    attrs.flatMap((a, i) => {
      const id = a.get("id");
      return id ? [[id, i] as const] : [];
    }),
  );
  const mediaNames = new Map<number, string>();
  for (const index of layout.nodeIndex) {
    const parent = interactiveOwner[index] ?? -1;
    if (
      parent < 0 ||
      excluded[index] ||
      mediaNames.has(parent) ||
      !visualMedia.has(tags[index] ?? "")
    )
      continue;
    const a = attrs[index];
    const name = [a?.get("aria-label"), a?.get("alt"), a?.get("title"), svgTitles.get(index)]
      .map(clean)
      .find(Boolean);
    if (name) mediaNames.set(parent, name);
  }
  const visible: DomNode[] = [];
  const pageUrl = text(document.documentURL);
  const baseUrl = text(document.baseURL) || pageUrl;
  const imageSources = new Map(nodes.currentSourceURL?.index.map((index, i) => [index, text(nodes.currentSourceURL?.value[i])]));
  const contentDoc = nodes.contentDocumentIndex;
  const childDocuments = new Map(
    contentDoc
      ? contentDoc.index.flatMap((node, i) => {
          const docIndex = contentDoc.value[i];
          return docIndex !== undefined ? [[node, snapshot.documents[docIndex]] as const] : [];
        })
      : [],
  );
  for (const [i, index] of layout.nodeIndex.entries()) {
    const tag = tags[index] ?? "";
    if (nodes.nodeType?.[index] !== 1 || excluded[index] === Exclusion.NotRendered ||
      (excluded[index] === Exclusion.AriaHidden && !visualMedia.has(tag))) continue;
    const bounds = layout.bounds[i];
    if (!bounds) continue;
    const [x0 = 0, y0 = 0, w = 0, h = 0] = bounds;
    const x = (x0 - (document.scrollOffsetX ?? 0)) * scale, y = (y0 - (document.scrollOffsetY ?? 0)) * scale;
    const width = w * scale, height = h * scale;
    if (
      width < 1 ||
      height < 1 ||
      x >= viewport.width ||
      y >= viewport.height ||
      x + width <= 0 ||
      y + height <= 0
    )
      continue;
    const visibleShare = (Math.min(viewport.width, x + width) - Math.max(0, x)) *
      (Math.min(viewport.height, y + height) - Math.max(0, y)) / (viewport.width * viewport.height);
    if (excluded[index] === Exclusion.AriaHidden && (visibleShare < 0.03 || visibleShare >= 0.8)) continue;
    const style = layout.styles[i] ?? [];
    const attr = attrs[index] ?? new Map<string, string>();
    if (inline.test(tag) && (owner[index] ?? -1) >= 0 && roles[index] === "text") continue;
    let opaque = false;
    let embeddedMedia = false;
    if (tag === "iframe") {
      const child = childDocuments.get(index);
      const source = (child && text(child.documentURL)) || attr.get("src")?.trim() || "";
      const hasContent = attr.has("srcdoc") || (Boolean(source) && !/^about:(?:blank|srcdoc)$/iu.test(source));
      if (!attr.has("srcdoc") && URL.canParse(pageUrl) && source && URL.canParse(source, baseUrl)) {
        const origin = new URL(source, baseUrl).origin;
        opaque =
          origin !== "null" &&
          origin !== new URL(pageUrl).origin &&
          visibleShare >= 0.8;
      }
      embeddedMedia = !opaque && hasContent && visibleShare >= 0.03 && visibleShare < 0.8;
    }
    const role = opaque ? "banner" : embeddedMedia ? "image" : roles[index] ?? "other";
    const namedBy = (attr.get("aria-labelledby") ?? "")
      .split(/\s+/u)
      .flatMap((id) => {
        const reference = ids.get(id);
        return reference === undefined || excluded[reference] ? [] : [labels.get(reference) ?? ""];
      })
      .join(" ");
    const src = attr.get("src")?.trimStart() ?? "";
    const imagePath =
      (role === "image" && tag !== "iframe" && !/^data:/iu.test(src) ? src : "")
        .split(/[?#]/u)[0]
        ?.split("/")
        .at(-1)
        ?.replace(/\.[a-z0-9]+$/iu, "")
        .replace(/[_-]+/gu, " ") ?? "";
    const opaqueHash =
      imagePath.length >= 20 && /^[a-f0-9 .]+$/iu.test(imagePath) ||
      imagePath.length >= 16 && /^[a-z0-9]+$/iu.test(imagePath) && /[a-z]/u.test(imagePath)
        && /[A-Z]/u.test(imagePath) && /\d/u.test(imagePath)
        && (imagePath.match(/[a-z][A-Z]|[A-Z]\d|\d[A-Za-z]/gu)?.length ?? 0) >= 4;
    const opaqueTransform = /(?:^|,)\s*[a-z0-9_]+\s*=/iu.test(imagePath);
    const imageName = imagePath && !opaqueHash && !opaqueTransform ? imagePath : "";
    const rawId = attr.get("id")?.trim() ?? "";
    const readableId =
      rawId && !/^(?:base-ui-|radix-|headlessui-|react-aria-|mui-|:r[\da-z]+:|_r_[\da-z]+_)/iu.test(rawId)
        ? rawId
        : "";
    const fullLabel =
      [
        namedBy,
        attr.get("aria-label"),
        attr.get("alt"),
        attr.get("title"),
        tag === "input" && ["submit", "button", "reset"].includes(attr.get("type") ?? "")
          ? attr.get("value")
          : "",
        labels.get(index),
        svgTitles.get(index),
        mediaNames.get(index),
        imageName,
        embeddedMedia ? "Embedded frame" : "",
        role === "image" && URL.canParse(pageUrl) ? "Image on " + new URL(pageUrl).hostname : "",
        opaque
          ? "Embedded frame"
          : ["image", "skeleton", "button"].includes(role)
            ? readableId || (["svg", "video", "canvas"].includes(tag) ? tag + " region" : role)
            : "",
      ]
        .map(clean)
        .find(
          (value) => Boolean(value) && !(role === "image" && /^(?:image|photo|picture|img)$/iu.test(value)),
        )
        ?.slice(0, 2048) ?? "";
    const label = fullLabel.slice(0, 160);
    if ((role === "other" && !attr.has("id")) || (role === "text" && !label)) continue;
    const selector = selectorFor(index);
    if (!selector || selector.length > 1024) continue;
    let depth = 0;
    for (let j = index; j >= 0; j = parents[j] ?? -1) depth++;
    const interactiveParent = interactiveOwner[index] ?? -1;
    const parentUnit = interactiveParent >= 0 ? interactiveParent : owner[index] ?? -1;
    const unitSelector = parentUnit >= 0 ? selectorFor(parentUnit) : "";
    const rect: Rect = {
      x: pixelCoord(x),
      y: pixelCoord(y),
      width: pixelSize(width),
      height: pixelSize(height),
    };
    const interactive = role === "button" || role === "link" || attr.has("contenteditable");
    const media = ["img", "video", "iframe", "svg"].includes(tag);
    const size = media && mediaSizes?.get(selector);
    const source = size && (imageSources.get(index) || (src && URL.canParse(src, baseUrl) ? new URL(src, baseUrl).href : ""));
    const ratio = text(style[6]);
    const sizedAttribute = (name: string) => /^\s*\d+(?:\.\d+)?\s*$/u.test(attr.get(name) ?? "") && Number(attr.get(name)) > 0;
    visible.push({
      ...(domTagSchema.safeParse(tag).success ? { tag } : {}),
      ...(["absolute", "fixed"].includes(text(style[7])) ? { outOfFlow: true as const } : {}),
      ...(media ? { hasExplicitAspectRatio: (sizedAttribute("width") && sizedAttribute("height")) || Boolean(ratio && ratio !== "auto") } : {}),
      ...(media && size && source === size.src ? { intrinsicSize: size.size } : {}),
      selector: cssSelector(selector),
      label,
      role,
      rect,
      depth,
      interactive,
      ...(fullLabel !== label ? { fullLabel } : {}),
      ...(unitSelector && unitSelector.length <= 1024 ? { semanticOwner: cssSelector(unitSelector) } : {}),
      ...(opaque ? { isOpaqueOverlay: true } : {}),
      pendingHydration: interactive && attr.has("data-pivoi-unhydrated"),
      fontSize: pixelSize((Number.parseFloat(text(style[3])) || 0) * scale),
      color: text(style[4]),
      background: text(style[5]),
    });
  }
  visible.sort(
    (a, b) =>
      Number(a.role === "section" || a.role === "other") - Number(b.role === "section" || b.role === "other"),
  );
  return visible.slice(0, 900);
}
