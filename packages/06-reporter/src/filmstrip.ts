import type { OverlayOptions } from "sharp";
import { pixelCoord, type AuditReport, type Point } from "@pivoi/contracts";
import { buildFilmstripMark } from "./gaze-sketch.ts";
import { heatPixels } from "./heat.ts";
import { escapeHtml } from "./escape.ts";

function isWideCodePoint(code: number): boolean {
  return (code >= 0x1100 && code <= 0x11ff)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || code >= 0x1f000;
}

function fitLabel(label: string, maxCols: number): string {
  let cols = 0;
  let out = "";
  let truncated = false;
  for (const char of label) {
    const width = isWideCodePoint(char.codePointAt(0) ?? 0) ? 2 : 1;
    if (cols + width > maxCols) {
      truncated = true;
      break;
    }
    out += char;
    cols += width;
  }
  return truncated ? out.trimEnd() + "…" : out;
}

async function renderSingleFilmstrip(report: AuditReport): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const tileWidth = 260;
  const tileHeight = Math.round(Math.min(224, tileWidth * report.viewport.height / report.viewport.width));
  const scale = Math.min(tileWidth / report.viewport.width, tileHeight / report.viewport.height);
  const imageWidth = Math.round(report.viewport.width * scale);
  const imageHeight = Math.round(report.viewport.height * scale);
  const gutter = 12;
  const labelHeight = 55;
  const width = report.frames.length * (tileWidth + gutter) + gutter;
  const height = tileHeight + labelHeight + 2 * gutter;
  const rawTiles = await Promise.all(
    report.frames.map(async frame => {
      const buffer = await sharp(Buffer.from(frame.screenshot, "base64"))
        .resize(imageWidth, imageHeight, { fit: "fill" }).toColourspace("srgb").removeAlpha().raw().toBuffer();
      const map = frame.map;
      const heat = heatPixels(map);
      for (let py = 0; py < imageHeight; py++) {
        const row = Math.floor(py * map.rows / imageHeight);
        for (let px = 0; px < imageWidth; px++) {
          const col = Math.floor(px * map.columns / imageWidth);
          const cell = 4 * (row * map.columns + col);
          const alpha = (heat[cell + 3] ?? 0) / 255;
          if (!alpha) continue;
          const offset = (py * imageWidth + px) * 3;
          for (let c = 0; c < 3; c++) {
            buffer[offset + c] = Math.round((buffer[offset + c] ?? 0) * (1 - alpha) + (heat[cell + c] ?? 0) * alpha);
          }
        }
      }
      return buffer;
    }),
  );
  const tiles: OverlayOptions[] = [];
  const defs: string[] = [];
  const arcs: string[] = [];
  const badges: string[] = [];
  const captions: string[] = [];
  let previous: Point | undefined;
  let focusNumber = 0;
  for (const [index, frame] of report.frames.entries()) {
    const tileLeft = gutter + index * (tileWidth + gutter);
    const left = tileLeft + Math.floor((tileWidth - imageWidth) / 2);
    const top = gutter + Math.floor((tileHeight - imageHeight) / 2);
    const rawTile = rawTiles[index];
    if (!rawTile) continue;
    tiles.push({ input: rawTile, raw: { width: imageWidth, height: imageHeight, channels: 3 }, top, left });
    const point = frame.focus?.point;
    if (point) {
      focusNumber++;
      const x = left + point.x * imageWidth / report.viewport.width;
      const y = top + point.y * imageHeight / report.viewport.height;
      const current: Point = { x: pixelCoord(x), y: pixelCoord(y) };
      const isHijack = report.hijacks.some(hijack => hijack.frameId === frame.frameId);
      const mark = buildFilmstripMark({ ...(previous ? { previous } : {}), current, hijack: isHijack });
      if (mark.ribbon) {
        arcs.push(`<path d="${mark.ribbon}" fill="#ff5468" stroke="#14282b" stroke-opacity="0.72" stroke-width="1.2" paint-order="stroke"/>`);
      }
      if (mark.arrow) {
        arcs.push(`<path d="${mark.arrow}" fill="none" stroke="#14282b" stroke-opacity="0.72" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>` +
          `<path d="${mark.arrow}" fill="none" stroke="#ff5468" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
      if (isHijack) {
        if (mark.halo) {
          badges.push(`<path d="${mark.halo}" fill="none" stroke="#14282b" stroke-opacity="0.75" stroke-width="3.2" stroke-linecap="round"/>` +
            `<path d="${mark.halo}" fill="none" stroke="#fffdf7" stroke-opacity="0.9" stroke-width="2.1" stroke-linecap="round"/>` +
            `<path d="${mark.halo}" fill="none" stroke="#ff5468" stroke-width="1.45" stroke-linecap="round"/>`);
        }
        badges.push(`<path d="${mark.badge}" fill="#ff5468" stroke="#14282b" stroke-width="3" stroke-linejoin="round" paint-order="stroke"/>` +
          `<path d="${mark.badge}" fill="#ff5468" stroke="#fffdf7" stroke-width="1.2" stroke-linejoin="round"/>` +
          `<text x="${x}" y="${y + 3.5}" text-anchor="middle" font-weight="bold" font-size="10" fill="#fffdf7">${focusNumber}</text>`);
      } else {
        badges.push(`<path d="${mark.badge}" fill="#ffb938" stroke="#14282b" stroke-width="1.7" stroke-linejoin="round"/>` +
          `<text x="${x}" y="${y + 3.5}" text-anchor="middle" font-weight="bold" font-size="10" fill="#121d25">${focusNumber}</text>`);
      }
      previous = current;
    }
    const label = frame.focus?.label ?? "No focus";
    const short = fitLabel(label, 32);
    const y = tileHeight + gutter + 20;
    defs.push(`<clipPath id="cap-${index}"><rect x="${tileLeft}" y="${tileHeight + gutter}" width="${tileWidth}" height="${labelHeight}"/></clipPath>`);
    captions.push(`<g clip-path="url(#cap-${index})"><text x="${tileLeft}" y="${y}" fill="#d8ebe8" font-size="13" font-weight="bold">${Math.round(frame.timestampMs)} ms${frame.phase ? ` · ${frame.phase}` : ""} · H(t) ${frame.entropy.toFixed(2)} bits</text>
      <text x="${tileLeft}" y="${y + 18}" fill="#a7bec2" font-size="12">${escapeHtml(short)}</text></g>`);
  }
  tiles.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="sans-serif"><defs>${defs.join("")}</defs>${arcs.join("")}${badges.join("")}${captions.join("")}</svg>`), top: 0, left: 0 });
  return sharp({ create: { width, height, channels: 3, background: "#14272e" } }).composite(tiles).png({ compressionLevel: 4 }).toBuffer();
}

function sectionBanner(report: AuditReport, fallbackDevice: "desktop" | "mobile"): string {
  const device = (report.device ?? fallbackDevice).toUpperCase();
  const ttfa = report.metrics.TTFA === null ? "unobserved" : `${Math.round(report.metrics.TTFA)} ms`;
  return `${device} · ${report.viewport.width}×${report.viewport.height} · TTFA ${ttfa} · pCLS ${report.metrics.pCLS.toFixed(3)} · ${report.metrics.hijackCount} hijacks`;
}

/** Render a scanpath filmstrip PNG, stacking desktop and mobile vertically when both are provided. */
export async function renderFilmstrip(report: AuditReport, secondary?: AuditReport): Promise<Buffer> {
  if (!secondary) return renderSingleFilmstrip(report);
  const { default: sharp } = await import("sharp");
  const [first, second] = await Promise.all([renderSingleFilmstrip(report), renderSingleFilmstrip(secondary)]);
  const [firstMeta, secondMeta] = await Promise.all([sharp(first).metadata(), sharp(second).metadata()]);
  if (!firstMeta.width || !firstMeta.height || !secondMeta.width || !secondMeta.height) {
    throw new Error("Could not measure rendered filmstrip dimensions.");
  }
  const headerHeight = 34;
  const divider = 12;
  const width = Math.max(firstMeta.width, secondMeta.width);
  const secondHeaderTop = headerHeight + firstMeta.height + divider;
  const height = secondHeaderTop + headerHeight + secondMeta.height;
  const headers = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="sans-serif">` +
      `<rect x="0" y="0" width="${width}" height="${headerHeight}" fill="#0e1d23"/>` +
      `<line x1="0" y1="${headerHeight - 0.5}" x2="${width}" y2="${headerHeight - 0.5}" stroke="#264550" stroke-width="1"/>` +
      `<text x="12" y="22" fill="#d8ebe8" font-size="13" font-weight="bold">${escapeHtml(sectionBanner(report, "desktop"))}</text>` +
      `<rect x="0" y="${secondHeaderTop}" width="${width}" height="${headerHeight}" fill="#0e1d23"/>` +
      `<line x1="0" y1="${secondHeaderTop + headerHeight - 0.5}" x2="${width}" y2="${secondHeaderTop + headerHeight - 0.5}" stroke="#264550" stroke-width="1"/>` +
      `<text x="12" y="${secondHeaderTop + 22}" fill="#d8ebe8" font-size="13" font-weight="bold">${escapeHtml(sectionBanner(secondary, "mobile"))}</text>` +
      `</svg>`,
  );
  return sharp({ create: { width, height, channels: 3, background: "#14272e" } })
    .composite([
      { input: headers, top: 0, left: 0 },
      { input: first, top: headerHeight, left: 0 },
      { input: second, top: secondHeaderTop + headerHeight, left: 0 },
    ])
    .png({ compressionLevel: 4 })
    .toBuffer();
}
