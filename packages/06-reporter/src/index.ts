import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  auditReportSchema,
  createAuditReport,
  errorMessage,
  failure,
  success,
  type AuditReport,
  type DeviceReport,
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
  report: Result<DeviceReport>;
  trace: readonly TraceEntry[];
}

function isHtmlTarget(target: string): boolean {
  return /\.html?$/iu.test(target);
}

/** Write device audit evidence and return the absolute HTML or error JSON path. */
export async function writeAuditReports(
  target: string,
  audits: Partial<Record<DeviceReport["device"], Evidence>>,
  options?: WriteAuditOptions,
): Promise<Result<string>> {
  try {
    const includeArtifacts = options?.artifacts === true;
    const htmlFileTarget = isHtmlTarget(target);
    if (includeArtifacts && htmlFileTarget) {
      return failure("INVALID_INPUT", "--artifacts requires a directory path, not an .html file.");
    }
    const devices: AuditReport["devices"] = {};
    const evidence: Record<string, string | Buffer> = {};
    const reports: DeviceReport[] = [];
    for (const device of ["desktop", "mobile"] as const) {
      const audit = audits[device];
      if (!audit) continue;
      devices[device] = audit.report.ok
        ? { status: "ok", report: audit.report.value }
        : { status: "error", error: audit.report.error };
      if (audit.report.ok) reports.push(audit.report.value);
      if (includeArtifacts) Object.assign(evidence, stateEvidence(audit.trace, `${device}-`));
    }
    const report = createAuditReport(devices);
    const json = JSON.stringify(report, null, 2) + "\n";
    const first = reports[0];
    if (!first) {
      return htmlFileTarget
        ? await atomicFile(target.replace(/\.html?$/iu, ".error.json"), json)
        : await atomicDirectory(target, "error.json", { ...evidence, "error.json": json });
    }
    const html = renderHtml(report);
    if (htmlFileTarget) return await atomicFile(target, html);
    if (includeArtifacts) {
      evidence["data/report.json"] = json;
      evidence["data/scanpath-filmstrip.png"] = await renderFilmstrip(first, reports[1]);
    }
    return await atomicDirectory(target, "report.html", { ...evidence, "report.html": html });
  } catch (error) {
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

export async function readReport(path: string): Promise<Result<AuditReport>> {
  try {
    const file = (await stat(path)).isDirectory() ? join(path, "report.html") : path;
    const raw = await readFile(file, "utf8");
    const payload = isHtmlTarget(file)
      ? /<script type="application\/json" id="data">([\s\S]*?)<\/script>/u.exec(raw)?.[1]
      : raw;
    if (!payload) throw new Error("Missing embedded report payload in HTML.");
    return success(auditReportSchema.parse(JSON.parse(payload)));
  } catch (error) {
    return failure("CONTRACT_INVALID", `${path}: ${errorMessage(error).slice(0, 400)}`);
  }
}

export function auditArtifactPaths(reportPath: string) {
  const directory = join(dirname(reportPath), "data");
  return { reportJsonPath: join(directory, "report.json"), filmstripPath: join(directory, "scanpath-filmstrip.png") };
}
