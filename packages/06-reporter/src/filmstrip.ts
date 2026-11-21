import sharp from "sharp";
import type { AuditReport } from "@peek/contracts";
import { escapeHtml } from "./html.ts";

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

export async function renderFilmstrip(report: AuditReport): Promise<Buffer> {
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
      const peak = Math.max(...map.values);
      if (peak > 0) {
        const heatR = 0xf8, heatG = 0xa5, heatB = 0x23;
        for (let py = 0; py < imageHeight; py++) {
          const row = Math.min(map.rows - 1, Math.floor(py * map.rows / imageHeight));
          for (let px = 0; px < imageWidth; px++) {
            const col = Math.min(map.columns - 1, Math.floor(px * map.columns / imageWidth));
            const ratio = (map.values[row * map.columns + col] ?? 0) / peak;
            if (ratio < 0.22) continue;
            const alpha = ratio * 0.47;
            const inverse = 1 - alpha;
            const offset = (py * imageWidth + px) * 3;
            buffer[offset] = Math.round((buffer[offset] ?? 0) * inverse + heatR * alpha);
            buffer[offset + 1] = Math.round((buffer[offset + 1] ?? 0) * inverse + heatG * alpha);
            buffer[offset + 2] = Math.round((buffer[offset + 2] ?? 0) * inverse + heatB * alpha);
          }
        }
      }
      return buffer;
    }),
  );
  const tiles: sharp.OverlayOptions[] = [];
  const defs: string[] = [
    '<marker id="arrow" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7Z" fill="#ff5468"/></marker>',
  ];
  const overlays: string[] = [];
  let previous: { x: number; y: number } | undefined;
  let focusNumber = 0;
  for (const [index, frame] of report.frames.entries()) {
    const tileLeft = gutter + index * (tileWidth + gutter);
    const left = tileLeft + Math.floor((tileWidth - imageWidth) / 2);
    const top = gutter + Math.floor((tileHeight - imageHeight) / 2);
    tiles.push({ input: rawTiles[index]!, raw: { width: imageWidth, height: imageHeight, channels: 3 }, top, left });
    const point = frame.focus?.point;
    if (point) {
      focusNumber++;
      const x = left + point.x * imageWidth / report.viewport.width;
      const y = top + point.y * imageHeight / report.viewport.height;
      if (previous && report.hijacks.some(hijack => hijack.frameId === frame.frameId)) {
        overlays.push(`<path d="M${previous.x} ${previous.y} Q${(previous.x + x)/2} ${Math.max(9, Math.min(previous.y,y)-24)} ${x-10} ${y}" fill="none" stroke="#ff5468" stroke-width="3" marker-end="url(#arrow)"/>`);
      }
      overlays.push(`<circle cx="${x}" cy="${y}" r="10" fill="#ffd65c" stroke="#14282b" stroke-width="1.5"/>
        <text x="${x}" y="${y + 3.5}" text-anchor="middle" font-weight="bold" font-size="10" fill="#121d25">${focusNumber}</text>`);
      previous = { x, y };
    }
    const label = frame.focus?.label ?? "No focus";
    const short = fitLabel(label, 32);
    const y = tileHeight + gutter + 20;
    defs.push(`<clipPath id="cap-${index}"><rect x="${tileLeft}" y="${tileHeight + gutter}" width="${tileWidth}" height="${labelHeight}"/></clipPath>`);
    overlays.push(`<g clip-path="url(#cap-${index})"><text x="${tileLeft}" y="${y}" fill="#d8ebe8" font-size="13" font-weight="bold">${Math.round(frame.timestampMs)} ms · H(t) ${frame.entropy.toFixed(2)} bits</text>
      <text x="${tileLeft}" y="${y + 18}" fill="#a7bec2" font-size="12">${escapeHtml(short)}</text></g>`);
  }
  tiles.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="sans-serif"><defs>${defs.join("")}</defs>${overlays.join("")}</svg>`), top: 0, left: 0 });
  return sharp({ create: { width, height, channels: 3, background: "#14272e" } }).composite(tiles).png({ compressionLevel: 4 }).toBuffer();
}
