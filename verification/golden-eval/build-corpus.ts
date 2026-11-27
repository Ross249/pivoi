import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { auditReportFileSchema, type AuditReport, type AuditReportFile } from "@pivoi/contracts";
import { stateFor } from "@pivoi/arbiter-jev";
import { transitionFor } from "@pivoi/orchestrator";
import {
  blankImage,
  transitionQuality,
  imageDifference,
  contentQuality,
  renderedContentQuality,
  pageQuality,
} from "./prepare.ts";
import type { Sample } from "./corpus.ts";
import { writeDom } from "./dom-evidence.ts";

interface Request {
  id: string;
  report: string;
  beforeId: number;
  afterId: number;
  pageGroup: string;
  context: string;
  device?: "desktop" | "mobile";
  category?: string;
  language?: string;
  homepage?: boolean;
}
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Frame = AuditReport["frames"][number];

async function snapshot(frame: Frame, directory: string, cache: Map<string, string>) {
  const source = Buffer.from(frame.screenshot, "base64");
  const sourceSha256 = digest(source);
  const cached = cache.get(sourceSha256);
  if (cached) return { id: String(frame.frameId), ms: frame.timestampMs, image: cached, sourceSha256 };
  const webp = await sharp(source)
    .resize({ width: 720, height: 760, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 86 })
    .toBuffer();
  const image = "images/" + digest(webp) + ".webp";
  await writeFile(join(directory, image), webp);
  cache.set(sourceSha256, image);
  return { id: String(frame.frameId), ms: frame.timestampMs, image, sourceSha256 };
}

export async function buildCorpus(manifest: string, destination: string) {
  const target = resolve(destination);
  const requests: Request[] = JSON.parse(await readFile(manifest, "utf8"));
  assert.ok(Array.isArray(requests) && requests.length > 0, "Expected a nonempty array of transitions.");
  assert.equal(new Set(requests.map((r) => r.id)).size, requests.length, "Duplicate sample ID");
  const exists = await access(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
  assert.ok(!exists, "Choose a new corpus directory.");
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(target + ".building-");
  try {
    const active: Sample[] = [],
      quarantine: Sample[] = [],
      seen = new Set<string>();
    await mkdir(join(stage, "images"));
    const imageCache = new Map<string, string>();
    let cached: { path: string; file: AuditReportFile; hash: string } | undefined;
    for (const request of requests) {
      assert.ok(
        [request.id, request.report, request.context, request.pageGroup].every(
          (v) => typeof v === "string" && v.trim(),
        ),
        "Missing manifest field.",
      );
      assert.ok(
        request.device === undefined || request.device === "desktop" || request.device === "mobile",
        "Invalid device: expected desktop or mobile.",
      );
      const path = resolve(dirname(manifest), request.report);
      if (cached?.path !== path) {
        const bytes = await readFile(path);
        cached = {
          path,
          file: auditReportFileSchema.parse(JSON.parse(bytes.toString("utf8"))),
          hash: digest(bytes),
        };
      }
      let report: AuditReport;
      if (cached.file.schemaVersion === "pivoi-report-bundle/1") {
        assert.ok(request.device, "Bundle report requires device: desktop or mobile.");
        const entry = cached.file.devices[request.device];
        if (entry.status === "error") {
          throw new Error(`${request.device} report failed: ${entry.error.code}: ${entry.error.message}`);
        }
        report = entry.report;
      } else {
        report = cached.file;
      }
      assert.ok(
        request.device === undefined || report.device === undefined || request.device === report.device,
        `Requested ${request.device} does not match report device ${report.device}.`,
      );
      const device = request.device ?? report.device;
      const i = report.frames.findIndex((frame) => frame.frameId === request.beforeId);
      const before = report.frames[i],
        after = report.frames[i + 1];
      assert.ok(
        before && after && after.frameId === request.afterId,
        "Expected consecutive beforeId and afterId for " + request.id,
      );
      const prior = new Map(
        before.candidates.filter((c) => c.selector !== null).map((c) => [c.selector, c.rect]),
      );
      const candidates = after.candidates.map((c) => {
        const prevRect = c.prevRect ?? (c.selector && prior.get(c.selector));
        return {
          selector: c.selector,
          label: c.fullLabel ?? c.label,
          rect: c.rect,
          point: c.point,
          ...(prevRect ? { prevRect } : {}),
          ...(c.isOpaqueOverlay ? { isOpaqueOverlay: true } : {}),
        };
      });
      const qualityFlags: string[] = [
        ...transitionQuality(after),
        ...contentQuality(after, report.viewport),
        ...pageQuality(report.url),
      ];
      if (transitionQuality(before).includes("bot-challenge") && !qualityFlags.includes("bot-challenge"))
        qualityFlags.push("bot-challenge");
      if (!qualityFlags.length && !candidates.length && !after.dom?.nodes.length)
        qualityFlags.push("no-visual-evidence");
      const first = await snapshot(before, stage, imageCache),
        last = await snapshot(after, stage, imageCache);
      qualityFlags.push(
        ...(await renderedContentQuality(
          await readFile(join(stage, last.image)),
          after.dom?.nodes ?? [],
          report.viewport,
        )),
      );
      const pair = first.image + last.image;
      if (first.image === last.image) qualityFlags.push("identical-images");
      else if (
        (
          await imageDifference(
            await readFile(join(stage, first.image)),
            await readFile(join(stage, last.image)),
          )
        ).nearIdentical
      )
        qualityFlags.push("near-identical-images");
      if (!qualityFlags.length && seen.has(pair)) qualityFlags.push("duplicate-pair");
      const beforeIsBlank = await blankImage(Buffer.from(before.screenshot, "base64"));
      const row: Sample = {
        id: request.id,
        url: report.url,
        pageGroup: request.pageGroup,
        context: request.context,
        viewport: report.viewport,
        beforeIsBlank,
        before: first,
        after: last,
        qualityFlags,
        candidates,
        dom: {
          before: before.dom
            ? await writeDom(stage, {
                schemaVersion: "pivoi-dom/1",
                imageSha256: first.sourceSha256,
                source: "capture-snapshot",
                timestampMs: before.dom.timestampMs,
                skewMs: before.domSkewMs ?? before.dom.skewMs,
                nodes: before.dom.nodes,
              })
            : null,
          after: after.dom
            ? await writeDom(stage, {
                schemaVersion: "pivoi-dom/1",
                imageSha256: last.sourceSha256,
                source: "capture-snapshot",
                timestampMs: after.dom.timestampMs,
                skewMs: after.domSkewMs ?? after.dom.skewMs,
                nodes: after.dom.nodes,
              })
            : null,
        },
        state: stateFor({
          candidates: after.candidates,
          ...(before.candidates[0] ? {previousFocus: before.candidates[0]} : {}),
          viewport: report.viewport,
          mode: report.mode,
          transition: transitionFor(
            report.captureEvents,
            before.timestampMs,
            after.timestampMs,
            report.anomalies.filter((event) => event.frameId === after.frameId),
          ),
          ...(after.observation ? { observation: { ...after.observation, beforeBlank: beforeIsBlank } } : {}),
        }),
        provenance: {
          capture: cached.hash,
          ...(device ? { device } : {}),
          ...(request.category ? { category: request.category } : {}),
          ...(request.language ? { language: request.language } : {}),
          ...(request.homepage !== undefined ? { homepage: request.homepage } : {}),
          ...(after.domSkewMs !== undefined ? { domSkewMs: after.domSkewMs } : {}),
        },
        review: null,
      };
      if (qualityFlags.length) quarantine.push(row);
      else {
        active.push(row);
        seen.add(pair);
      }
    }
    for (const [name, rows] of [
      ["dataset", active],
      ["quarantine", quarantine],
    ] as const)
      await writeFile(join(stage, name + ".jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
    await rename(stage, target);
    return { eligible: active.length, quarantined: quarantine.length };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [manifest, output] = process.argv.slice(2);
  if (!manifest || !output) throw new Error("Usage: bun run corpus:build MANIFEST.json OUTPUT_DIRECTORY");
  console.log(await buildCorpus(resolve(manifest), resolve(output)));
}
