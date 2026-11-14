import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { acquireOwnership } from "../src/ownership";
import { AuditStore } from "../src/store";
import type { Audit, AuditPair } from "../src/types";

interface Site { id: string; url: string; status: "planned" | "complete"; [key: string]: unknown }
interface Index { schemaVersion: number; sites: Site[]; [key: string]: unknown }
interface PairRecord { id: string; createdAt: string; desktopId: string; mobileId: string }
interface Options { source: string; pairId: string; siteId: string; captureRevision: string; output?: string }
const defaultOutput = resolve(import.meta.dir, "../examples");
const uuid = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value);
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const exists = async (path: string) => { try { await stat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } };

async function canonicalPath(path: string): Promise<string> {
  const missing: string[] = [];
  let ancestor = path;
  for (;;) {
    try { return join(await realpath(ancestor), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // realpath also returns ENOENT for dangling symlinks. Reject those
      // instead of treating the symlink itself as a safe missing directory.
      const entry = await lstat(ancestor).catch(cause => { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw cause; });
      if (entry?.isSymbolicLink()) throw new Error("Output cannot contain a dangling symlink.");
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor)); ancestor = parent;
    }
  }
}
const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
};

function checkAudit(audit: Audit, record: PairRecord, device: "desktop" | "mobile"): void {
  const own = device === "desktop" ? record.desktopId : record.mobileId, sibling = device === "desktop" ? record.mobileId : record.desktopId;
  if (audit.id !== own || audit.pairId !== record.id || audit.pairedAuditId !== sibling || audit.config?.device !== device
    || audit.status !== "complete" || audit.config.analyzer !== "jev" || !audit.capture?.frames?.length || !audit.report)
    throw new Error(`The ${device} report must be a complete, linked Jev audit.`);
  if (audit.config.durationMs !== 20_000 || audit.config.intervalMs !== 500 || audit.config.topN !== 5)
    throw new Error("Homepage examples require 20 seconds / 500ms / Top5 capture settings.");
  if (audit.capture.pageAccess && audit.capture.pageAccess !== "ok") throw new Error("A challenge or HTTP error cannot represent a successful homepage example.");
  const zero = audit.capture.frames[0];
  if (zero.timestampMs !== 0 || zero.assessment?.source !== "jev" || !Number.isFinite(zero.liveAnalysis?.requestStartedAtEpochMs)
    || !Number.isFinite(zero.liveAnalysis?.completedAtEpochMs)) throw new Error("The zero frame must have actual Jev assessment lifecycle evidence.");
  const ids = new Set<string>(); let previous = -1;
  for (const frame of audit.capture.frames) {
    if (ids.has(frame.id) || !Number.isFinite(frame.timestampMs) || frame.timestampMs < previous || basename(frame.screenshot) !== frame.screenshot
      || !/^frame-\d+\.png$/.test(frame.screenshot)) throw new Error("Invalid, duplicate or unordered source frame.");
    ids.add(frame.id); previous = frame.timestampMs;
    if ([...frame.labels, ...(frame.scoreMeasurements ?? [])].some(label => label.source !== "jev")) throw new Error("Heuristic labels cannot be exported as Jev evidence.");
  }
}

async function exportAudit(audit: Audit, originalJson: Uint8Array, source: string, destination: string) {
  await mkdir(destination);
  const originalFrames = structuredClone(audit.capture!.frames);
  const assets = new Map<string, { screenshot: string; sha256: string; bytes: number }>();
  const frameAssets = [];
  let originalBytes = 0;
  for (const [index, frame] of audit.capture!.frames.entries()) {
    const original = await readFile(join(source, frame.screenshot));
    const { data, info } = await sharp(original).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.width !== frame.width || info.height !== frame.height || info.channels !== 4) throw new Error(`Original PNG geometry differs from ${frame.id}.`);
    const pixels = hash(Buffer.concat([Buffer.from(`${info.width}x${info.height}:rgba:`), data]));
    let asset = assets.get(pixels);
    if (!asset) {
      const bytes = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).webp({ lossless: true, effort: 4 }).toBuffer();
      const decoded = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (decoded.info.width !== info.width || decoded.info.height !== info.height || !decoded.data.equals(data))
        throw new Error(`Lossless WebP pixel round trip failed for ${frame.id}.`);
      asset = { screenshot: `asset-${pixels}.webp`, sha256: hash(bytes), bytes: bytes.length };
      await writeFile(join(destination, asset.screenshot), bytes);
      assets.set(pixels, asset);
    }
    frameAssets.push({ frameId: frame.id, timestampMs: frame.timestampMs, originalScreenshot: originalFrames[index].screenshot,
      originalPngSha256: hash(original), originalBytes: original.length, screenshot: asset.screenshot, exportedWebpSha256: asset.sha256,
      exportedBytes: asset.bytes, decodedRgbaSha256: pixels, width: frame.width, height: frame.height });
    originalBytes += original.length;
    frame.screenshot = asset.screenshot;
  }
  const json = JSON.stringify(audit);
  await writeFile(join(destination, "audit.json"), json);
  const metadata = { schemaVersion: 1, auditId: audit.id, originalAuditSha256: hash(originalJson), exportedAuditSha256: hash(json),
    imageFormat: "webp", lossless: true, resized: false, frameCount: frameAssets.length, uniqueImages: assets.size,
    originalPngBytes: originalBytes, exportedUniqueImageBytes: [...assets.values()].reduce((total, asset) => total + asset.bytes, 0), frames: frameAssets };
  await writeFile(join(destination, "assets.json"), JSON.stringify(metadata, null, 2));
  return { auditId: audit.id, frames: frameAssets.length, analyzedFrames: audit.report!.analyzedFrames, model: audit.report!.model,
    uniqueImages: assets.size, imageBytes: metadata.exportedUniqueImageBytes, reportBytes: Buffer.byteLength(json),
    originalAuditSha256: metadata.originalAuditSha256, assets: `reports/${audit.id}/assets.json` };
}

/** Read-only source export. No capture, model request or report recomputation. */
export async function exportExample(options: Options) {
  if (!uuid(options.pairId) || !/^[a-z0-9-]+$/.test(options.siteId) || !/^[\da-f]{40}$/.test(options.captureRevision)) throw new Error("A valid pair UUID, site ID and full capture revision are required.");
  const source = await realpath(resolve(options.source)), output = await canonicalPath(resolve(options.output ?? defaultOutput)), reports = join(output, "reports");
  if (contains(source, output) || contains(output, source)) throw new Error("Source and output directories must not overlap, including symlink aliases.");
  for (const path of [reports, join(reports, ".pairs")]) {
    const entry = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; });
    if (entry?.isSymbolicLink()) throw new Error("Examples must not use symlinked report directories.");
  }
  await mkdir(output, { recursive: true });
  const ownership = await acquireOwnership(reports);
  const staging = join(reports, `.export-${crypto.randomUUID()}`), created: string[] = [];
  let pairCommitted = false, stagingCreated = false;
  const destinationPair = join(reports, ".pairs", `${options.pairId}.json`);
  try {
    const indexPath = join(output, "manifest.json");
    const hasIndex = await exists(indexPath);
    const index = JSON.parse(await readFile(hasIndex ? indexPath : join(defaultOutput, "manifest.json"), "utf8")) as Index;
    if (!hasIndex) index.sites = index.sites.map(({ id, name, url, rank, style }) => ({ id, name, url, rank, style, status: "planned" }));
    const site = index.sites.find(item => item.id === options.siteId);
    if (index.schemaVersion !== 1 || !site || site.status !== "planned") throw new Error("Select a planned site entry; completed examples are never overwritten.");
    const record = JSON.parse(await readFile(join(source, ".pairs", `${options.pairId}.json`), "utf8")) as PairRecord;
    if (record.id !== options.pairId || !uuid(record.desktopId) || !uuid(record.mobileId) || record.desktopId === record.mobileId || !Number.isFinite(Date.parse(record.createdAt))) throw new Error("Invalid source pair manifest.");
    if (await exists(destinationPair) || await exists(join(reports, record.desktopId)) || await exists(join(reports, record.mobileId))) throw new Error("An exported pair or audit already exists.");
    const raw = await Promise.all([record.desktopId, record.mobileId].map(id => readFile(join(source, id, "audit.json"))));
    const audits = raw.map(bytes => JSON.parse(bytes.toString()) as Audit);
    const [desktop, mobile] = audits;
    checkAudit(desktop, record, "desktop"); checkAudit(mobile, record, "mobile");
    if (desktop.config.url !== site.url || mobile.config.url !== site.url) throw new Error("Both capture URLs must match the selected site entry.");
    await mkdir(staging); stagingCreated = true;
    await mkdir(join(staging, ".pairs"));
    const devices = { desktop: await exportAudit(desktop, raw[0], join(source, desktop.id), join(staging, desktop.id)),
      mobile: await exportAudit(mobile, raw[1], join(source, mobile.id), join(staging, mobile.id)) };
    await writeFile(join(staging, ".pairs", `${record.id}.json`), JSON.stringify(record));
    const check = new AuditStore(staging); await check.init();
    const pair: AuditPair | undefined = check.getPair(record.id);
    if (!pair || pair.audits.desktop.capture!.frames.length !== desktop.capture!.frames.length || pair.audits.mobile.capture!.frames.length !== mobile.capture!.frames.length)
      throw new Error("Exported reports did not round trip through the native AuditStore.");
    Object.assign(site, { status: "complete", pairId: record.id, capturedAt: record.createdAt, captureRevision: options.captureRevision,
      exportedAt: new Date().toISOString(), reportUrl: `/?pair=${record.id}`, devices });
    await writeFile(join(staging, "manifest.json"), JSON.stringify(index, null, 2));
    for (const audit of audits) { const path = join(reports, audit.id); await rename(join(staging, audit.id), path); created.push(path); }
    await mkdir(join(reports, ".pairs"), { recursive: true });
    await rename(join(staging, ".pairs", `${record.id}.json`), destinationPair); pairCommitted = true;
    await rename(join(staging, "manifest.json"), indexPath);
    return { site: site.id, pairId: record.id, output, devices };
  } catch (error) {
    if (pairCommitted) await rm(destinationPair, { force: true });
    for (const path of created) await rm(path, { recursive: true, force: true });
    throw error;
  } finally {
    try { if (stagingCreated) await rm(staging, { recursive: true, force: true }); }
    finally { await ownership.release(); }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { source: { type: "string" }, pair: { type: "string" }, site: { type: "string" },
    "capture-revision": { type: "string" }, output: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) console.log("Usage: bun scripts/export-examples.ts --source <original-audit-directory> --pair <UUID> --site <manifest-site-id> --capture-revision <40-char-commit> [--output <example-directory>]\nExports complete paired Jev reports with lossless, pixel-verified WebP images; no browser or model calls.");
  else if (!values.source || !values.pair || !values.site || !values["capture-revision"]) throw new Error("Required: --source, --pair, --site, --capture-revision. See --help.");
  else console.log(JSON.stringify(await exportExample({ source: values.source, pairId: values.pair, siteId: values.site, captureRevision: values["capture-revision"], output: values.output }), null, 2));
}
