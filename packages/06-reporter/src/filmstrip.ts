import sharp from "sharp";
import type { AuditReport } from "@peek/contracts";
import { escapeHtml } from "./html.ts";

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
  const tiles: { input: Buffer; top: number; left: number }[] = [];
  const overlays: string[] = [
    '<defs><marker id="arrow" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7Z" fill="#ff5468"/></marker></defs>',
  ];
  const resized = await Promise.all(
    report.frames.map(frame =>
      sharp(Buffer.from(frame.screenshot, "base64")).resize(imageWidth, imageHeight, { fit: "fill" }).png().toBuffer(),
    ),
  );
  let previous: { x: number; y: number } | undefined;
  let focusNumber = 0;
  for (const [index, frame] of report.frames.entries()) {
    const tileLeft = gutter + index * (tileWidth + gutter);
    const left = tileLeft + Math.floor((tileWidth - imageWidth) / 2);
    const top = gutter + Math.floor((tileHeight - imageHeight) / 2);
    tiles.push({ input: resized[index]!, top, left });
    const map = frame.map;
    const peak = Math.max(...map.values);
    const w = imageWidth / map.columns, h = imageHeight / map.rows;
    for (const [index, value] of map.values.entries()) {
      const ratio = peak ? value / peak : 0;
      if (ratio < 0.22) continue;
      overlays.push(`<rect x="${left + index % map.columns * w}" y="${top + Math.floor(index / map.columns) * h}"
        width="${w + .1}" height="${h + .1}" fill="#f8a523" opacity="${(ratio * .47).toFixed(3)}"/>`);
    }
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
    const short = label.length > 32 ? label.slice(0, 30) + "…" : label;
    const y = tileHeight + gutter + 20;
    overlays.push(`<text x="${tileLeft}" y="${y}" fill="#d8ebe8" font-size="13" font-weight="bold">${Math.round(frame.timestampMs)} ms · H(t) ${frame.entropy.toFixed(2)} bits</text>
      <text x="${tileLeft}" y="${y + 18}" fill="#a7bec2" font-size="12">${escapeHtml(short)}</text>`);
  }
  tiles.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="sans-serif">${overlays.join("")}</svg>`), top: 0, left: 0 });
  return sharp({ create: { width, height, channels: 3, background: "#14272e" } }).composite(tiles).png().toBuffer();
}
