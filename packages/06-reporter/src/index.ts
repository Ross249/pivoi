import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  auditErrorSchema,
  auditReportBundleSchema,
  auditReportFileSchema,
  auditReportSchema,
  bundleSchemaVersion,
  errorMessage,
  failure,
  success,
  type AuditError,
  type AuditReport,
  type AuditReportBundle,
  type AuditReportFile,
  type DeviceReportEntry,
  type DeviceSummary,
  type Result,
  type TraceEntry,
} from "@pivoi/contracts";
import { renderFilmstrip } from "./filmstrip.ts";
import { renderHtml } from "./html.ts";

export interface WriteAuditOptions {
  artifacts?: boolean;
}

export function renderStatechart(trace: readonly TraceEntry[]): string {
  const changes: string[] = ["stateDiagram-v2", "    [*] --> INIT"];
  let previous = "INIT";
  for (const entry of trace) {
    if (entry.phase === previous) continue;
    changes.push(`    ${previous} --> ${entry.phase}: ${entry.action} @ ${entry.timestampMs.toFixed(1)} ms`);
    previous = entry.phase;
  }
  if (previous === "DONE" || previous === "ABORTED") changes.push(`    ${previous} --> [*]`);
  return changes.join("\n") + "\n";
}

async function atomicDirectory(
  directory: string,
  document: "report.html" | "error.json",
  entries: Readonly<Record<string, string | Buffer>>,
): Promise<Result<string>> {
  const target = resolve(directory);
  let staging: string | undefined;
  try {
    await mkdir(dirname(target), { recursive: true });
    staging = await mkdtemp(join(dirname(target), ".pivoi-"));
    for (const [name, value] of Object.entries(entries)) {
      const path = join(staging, name);
      if (dirname(path) !== staging) await mkdir(dirname(path), { recursive: true });
      await writeFile(path, value);
    }
    await rename(staging, target);
    return success(join(target, document));
  } catch (error) {
    if (staging) {
      try { await rm(staging, { recursive: true, force: true }); }
      catch (cleanup) { return failure("REPORT_WRITE_FAILED", `${errorMessage(error)}. Could not clear staging: ${errorMessage(cleanup)}`); }
    }
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

async function atomicFile(filePath: string, contents: string | Buffer): Promise<Result<string>> {
  const target = resolve(filePath);
  let staging: string | undefined;
  try {
    await mkdir(dirname(target), { recursive: true });
    staging = await mkdtemp(join(dirname(target), ".pivoi-"));
    const stagedFile = join(staging, basename(target));
    await writeFile(stagedFile, contents);
    try {
      await link(stagedFile, target);
    } catch (linkError) {
      const code = linkError instanceof Error && "code" in linkError ? linkError.code : undefined;
      if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
        await writeFile(target, contents, { flag: "wx" });
      } else {
        throw linkError;
      }
    }
    await rm(staging, { recursive: true, force: true });
    staging = undefined;
    return success(target);
  } catch (error) {
    if (staging) {
      try { await rm(staging, { recursive: true, force: true }); }
      catch (cleanup) { return failure("REPORT_WRITE_FAILED", `${errorMessage(error)}. Could not clear staging: ${errorMessage(cleanup)}`); }
    }
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

function stateEvidence(trace: readonly TraceEntry[], prefix = ""): Record<string, string> {
  return {
    [`data/${prefix}statechart.mmd`]: renderStatechart(trace),
    [`data/${prefix}state-trace.jsonl`]: trace.map(entry => JSON.stringify(entry)).join("\n") + "\n",
  };
}

interface Evidence {
  report: Result<AuditReport>;
  trace: readonly TraceEntry[];
}

function toSummary(entry: DeviceReportEntry): DeviceSummary {
  if (entry.status === "error") return { status: "error", error: entry.error };
  const { entropy: _entropy, ...metrics } = entry.report.metrics;
  return {
    status: "ok",
    url: entry.report.url,
    viewport: entry.report.viewport,
    durationMs: entry.report.durationMs,
    ttiMs: entry.report.ttiMs,
    captureEnd: entry.report.captureEnd,
    metrics,
  };
}

function toEntry(result: Result<AuditReport>): DeviceReportEntry {
  return result.ok
    ? { status: "ok", report: auditReportSchema.parse(result.value) }
    : { status: "error", error: result.error };
}

function isHtmlTarget(target: string): boolean {
  return /\.html?$/iu.test(target);
}

function errorPathForHtml(target: string): string {
  return target.replace(/\.html?$/iu, ".error.json");
}

/** Write an audit and return the absolute path to its HTML report or error JSON. */
export async function writeAuditReports(
  target: string,
  primary: Evidence,
  mobile?: Evidence,
  options?: WriteAuditOptions,
): Promise<Result<string>> {
  try {
    const includeArtifacts = options?.artifacts === true;
    const htmlFileTarget = isHtmlTarget(target);
    if (includeArtifacts && htmlFileTarget) {
      return failure("INVALID_INPUT", "--artifacts requires a directory path, not an .html file.");
    }

    if (!mobile) {
      if (!primary.report.ok) {
        const errorPayload = JSON.stringify(primary.report.error, null, 2) + "\n";
        if (!includeArtifacts && htmlFileTarget) return await atomicFile(errorPathForHtml(target), errorPayload);
        return await atomicDirectory(target, "error.json", {
          ...(includeArtifacts ? stateEvidence(primary.trace) : {}),
          "error.json": errorPayload,
        });
      }
      const parsed = auditReportSchema.parse(primary.report.value);
      const html = renderHtml(parsed);
      if (!includeArtifacts) {
        return htmlFileTarget
          ? await atomicFile(target, html)
          : await atomicDirectory(target, "report.html", { "report.html": html });
      }
      return await atomicDirectory(target, "report.html", {
        "report.html": html,
        "data/report.json": JSON.stringify(parsed, null, 2) + "\n",
        "data/scanpath-filmstrip.png": await renderFilmstrip(parsed),
        ...stateEvidence(primary.trace),
      });
    }

    const desktopEntry = toEntry(primary.report);
    const mobileEntry = toEntry(mobile.report);
    if (desktopEntry.status === "error" && mobileEntry.status === "error") {
      const errorPayload = JSON.stringify({
        code: desktopEntry.error.code,
        message: desktopEntry.error.message,
        devices: { desktop: desktopEntry.error, mobile: mobileEntry.error },
      }, null, 2) + "\n";
      if (!includeArtifacts && htmlFileTarget) return await atomicFile(errorPathForHtml(target), errorPayload);
      return await atomicDirectory(target, "error.json", {
        ...(includeArtifacts ? { ...stateEvidence(primary.trace, "desktop-"), ...stateEvidence(mobile.trace, "mobile-") } : {}),
        "error.json": errorPayload,
      });
    }

    const html = desktopEntry.status === "ok" && mobileEntry.status === "ok"
      ? renderHtml(desktopEntry.report, mobileEntry.report)
      : desktopEntry.status === "ok" && mobileEntry.status === "error"
        ? renderHtml(desktopEntry.report, undefined, { device: "mobile", error: mobileEntry.error })
        : desktopEntry.status === "error" && mobileEntry.status === "ok"
          ? renderHtml(mobileEntry.report, undefined, { device: "desktop", error: desktopEntry.error })
          : undefined;
    if (!html) return failure("REPORT_WRITE_FAILED", "Missing report payload.");

    if (!includeArtifacts) {
      return htmlFileTarget
        ? await atomicFile(target, html)
        : await atomicDirectory(target, "report.html", { "report.html": html });
    }

    const anchor = desktopEntry.status === "ok" ? desktopEntry.report : mobileEntry.status === "ok" ? mobileEntry.report : undefined;
    if (!anchor) return failure("REPORT_WRITE_FAILED", "Missing report payload.");
    const bundle: AuditReportBundle = auditReportBundleSchema.parse({
      schemaVersion: bundleSchemaVersion,
      url: anchor.url,
      mode: anchor.mode,
      saliencyModel: anchor.saliencyModel,
      summary: {
        desktop: toSummary(desktopEntry),
        mobile: toSummary(mobileEntry),
      },
      devices: {
        desktop: desktopEntry,
        mobile: mobileEntry,
      },
    });
    const filmstrip = desktopEntry.status === "ok" && mobileEntry.status === "ok"
      ? await renderFilmstrip(desktopEntry.report, mobileEntry.report)
      : await renderFilmstrip(anchor);
    return await atomicDirectory(target, "report.html", {
      "report.html": html,
      "data/report.json": JSON.stringify(bundle, null, 2) + "\n",
      "data/scanpath-filmstrip.png": filmstrip,
      ...stateEvidence(primary.trace, "desktop-"),
      ...stateEvidence(mobile.trace, "mobile-"),
    });
  } catch (error) {
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

export function writeReport(
  target: string,
  report: AuditReport,
  trace: readonly TraceEntry[],
  options?: WriteAuditOptions,
): Promise<Result<string>> {
  return writeAuditReports(target, { report: success(report), trace }, undefined, options);
}

export async function writeFailure(
  target: string,
  error: AuditError,
  trace: readonly TraceEntry[],
  options?: WriteAuditOptions,
): Promise<Result<string>> {
  return writeAuditReports(target, { report: { ok: false, error }, trace }, undefined, options);
}

function extractScriptContent(html: string, id: string): string | undefined {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`<script\\b[^>]*\\bid="${escaped}"[^>]*>([\\s\\S]*?)</script>`, "u").exec(html);
  return match?.[1];
}

function extractEmbeddedReport(html: string, id: string): AuditReport | undefined {
  const raw = extractScriptContent(html, id);
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const rawFrames = Array.isArray(parsed.frames) ? parsed.frames : [];
  const frames = rawFrames.map((frame, index) => {
    const screenshot = extractScriptContent(html, `${id}-shot-${index}`) ?? "";
    return typeof frame === "object" && frame !== null ? { ...frame, screenshot } : frame;
  });
  return auditReportSchema.parse({ ...parsed, frames });
}

function parseHtmlReport(html: string): AuditReportFile {
  const primary = extractEmbeddedReport(html, "data");
  if (!primary) throw new Error("Missing embedded report payload in HTML.");
  const secondary = extractEmbeddedReport(html, "mobile-data");
  if (secondary) {
    const desktopEntry: DeviceReportEntry = { status: "ok", report: primary };
    const mobileEntry: DeviceReportEntry = { status: "ok", report: secondary };
    return auditReportBundleSchema.parse({
      schemaVersion: bundleSchemaVersion,
      url: primary.url,
      mode: primary.mode,
      saliencyModel: primary.saliencyModel,
      summary: { desktop: toSummary(desktopEntry), mobile: toSummary(mobileEntry) },
      devices: { desktop: desktopEntry, mobile: mobileEntry },
    });
  }
  const rawNotice = extractScriptContent(html, "notice-data");
  if (rawNotice) {
    const parsedNotice = JSON.parse(rawNotice) as { device?: unknown; error?: unknown };
    if (parsedNotice.device === "desktop" || parsedNotice.device === "mobile") {
      const err = auditErrorSchema.parse(parsedNotice.error);
      const desktopEntry: DeviceReportEntry = parsedNotice.device === "desktop"
        ? { status: "error", error: err }
        : { status: "ok", report: primary };
      const mobileEntry: DeviceReportEntry = parsedNotice.device === "mobile"
        ? { status: "error", error: err }
        : { status: "ok", report: primary };
      return auditReportBundleSchema.parse({
        schemaVersion: bundleSchemaVersion,
        url: primary.url,
        mode: primary.mode,
        saliencyModel: primary.saliencyModel,
        summary: { desktop: toSummary(desktopEntry), mobile: toSummary(mobileEntry) },
        devices: { desktop: desktopEntry, mobile: mobileEntry },
      });
    }
  }
  return primary;
}

export async function readReport(path: string): Promise<Result<AuditReportFile>> {
  try {
    const file = (await stat(path)).isDirectory() ? join(path, "report.html") : path;
    const raw = await readFile(file, "utf8");
    if (isHtmlTarget(file)) return success(parseHtmlReport(raw));
    return success(auditReportFileSchema.parse(JSON.parse(raw)));
  } catch (error) {
    return failure("CONTRACT_INVALID", `${path}: ${errorMessage(error).slice(0, 400)}`);
  }
}
