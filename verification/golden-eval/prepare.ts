import sharp from "sharp";
import { qualityFlags } from "@pivoi/core-math";
import type { AuditReport, DomNode } from "@pivoi/contracts";

export async function blankImage(bytes: Buffer): Promise<boolean> {
  const { data } = await sharp(bytes)
    .removeAlpha()
    .toColourspace("srgb")
    .resize(128, 96, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = data.length / 3;
  const histogram = new Map<number, number>();
  for (let i = 0; i < data.length; i += 3) {
    const key = (data[i]! >> 3) * 1024 + (data[i + 1]! >> 3) * 32 + (data[i + 2]! >> 3);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  return Math.max(...histogram.values()) / pixels >= 0.999;
}
export function transitionQuality(frame: AuditReport["frames"][number]) {
  const flags = qualityFlags(
    [
      ...frame.candidates.map((c) => c.fullLabel ?? c.label),
      ...(frame.dom?.nodes.map((n) => n.fullLabel ?? n.label) ?? []),
    ],
    frame.staleDom,
    frame.domSkewMs,
    frame.candidates,
  );
  return [...new Set([...(frame.qualityFlags ?? []), ...flags])];
}

export const visualDifferencePolicy = { size: 256, minDelta: 15, minChangedRatio: 0.0025 };
export async function imageDifference(before: Buffer, after: Buffer) {
  const decode = (image: Buffer) =>
    sharp(image).removeAlpha().toColourspace("srgb").resize(256, 256, { fit: "fill" }).raw().toBuffer();
  const [a, b] = await Promise.all([decode(before), decode(after)]);
  let changed = 0,
    maxDelta = 0,
    sum = 0;
  for (let i = 0; i < a.length; i += 3) {
    const delta = Math.max(...[0, 1, 2].map((k) => Math.abs(a[i + k]! - b[i + k]!)));
    if (delta >= visualDifferencePolicy.minDelta) changed++;
    maxDelta = Math.max(maxDelta, delta);
    sum += delta;
  }
  const changedRatio = changed / (a.length / 3);
  return {
    changedRatio,
    maxDelta,
    meanDelta: sum / (a.length / 3),
    nearIdentical: changedRatio < visualDifferencePolicy.minChangedRatio,
  };
}
export function contentQuality(frame: AuditReport["frames"][number], viewport: AuditReport["viewport"]) {
  const flags: string[] = [];
  const nodes = frame.dom?.nodes ?? [];
  if (
    nodes.some(
      (n) =>
        /^(?:image (?:unavailable|not found)|failed to load image)$/iu.test(n.label.trim()) &&
        n.rect.width * n.rect.height >= viewport.width * viewport.height * 0.05,
    )
  )
    flags.push("broken-content");
  const body = nodes.filter(
    (n) =>
      ["heading", "text", "image", "button", "banner"].includes(n.role) &&
      n.label.trim() &&
      n.rect.y + n.rect.height > viewport.height * 0.2 &&
      n.rect.height > 20 &&
      n.rect.width > 30,
  );
  if (nodes.length && frame.candidates.length <= 1 && !body.length && !nodes.some((n) => n.isOpaqueOverlay))
    flags.push("under-rendered-page");
  return flags;
}

export function pageQuality(url: string): string[] {
  const address = new URL(url);
  return /(?:^|[./_-])(?:verify|captcha|challenge|access-denied)(?:[./_-]|$)/iu.test(
    address.hostname + address.pathname,
  )
    ? ["challenge-redirect"]
    : [];
}
export async function renderedContentQuality(
  image: Buffer,
  nodes: readonly DomNode[],
  viewport: { width: number; height: number },
) {
  const size = 512;
  const data = await sharp(image)
    .removeAlpha()
    .toColourspace("srgb")
    .resize(size, size, { fit: "fill" })
    .raw()
    .toBuffer();
  function uniformity(x: number, y: number, width: number, height: number) {
    const left = Math.max(0, Math.floor((x * size) / viewport.width)),
      top = Math.max(0, Math.floor((y * size) / viewport.height));
    const right = Math.min(size, Math.ceil(((x + width) * size) / viewport.width)),
      bottom = Math.min(size, Math.ceil(((y + height) * size) / viewport.height));
    const histogram = new Map<number, number>();
    let count = 0;
    for (let row = top; row < bottom; row++)
      for (let col = left; col < right; col++) {
        const i = (row * size + col) * 3,
          key = (data[i]! >> 4) * 256 + (data[i + 1]! >> 4) * 16 + (data[i + 2]! >> 4);
        histogram.set(key, 1 + (histogram.get(key) ?? 0));
        count++;
      }
    return count ? Math.max(...histogram.values()) / count : 1;
  }
  const flags: string[] = [];
  if (
    uniformity(viewport.width * 0.08, viewport.height * 0.18, viewport.width * 0.84, viewport.height * 0.67) >
    0.992
  )
    flags.push("empty-rendered-body");
  const text = nodes.filter(
    (n) =>
      ["heading", "text", "button", "link"].includes(n.role) &&
      n.label.trim().length > 3 &&
      n.rect.y > viewport.height * 0.15 &&
      n.rect.width > 35 &&
      n.rect.height > 14,
  );
  if (
    text.length >= 5 &&
    text.filter((n) => uniformity(n.rect.x, n.rect.y, n.rect.width, n.rect.height) < 0.98).length /
      text.length <
      0.2
  )
    flags.push("unrendered-text");
  return flags;
}
