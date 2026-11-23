import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { auditReportSchema, errorMessage, failure, success, type AuditError, type AuditReport, type Result, type TraceEntry } from "@pivoi/contracts";
import { renderFilmstrip } from "./filmstrip.ts";
import { renderHtml } from "./html.ts";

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

async function atomicDirectory(directory: string, entries: Readonly<Record<string, string | Buffer>>): Promise<Result<string>> {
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
    return success(target);
  } catch (error) {
    if (staging) {
      try { await rm(staging, { recursive: true, force: true }); }
      catch (cleanup) { return failure("REPORT_WRITE_FAILED", `${errorMessage(error)}. Could not clear staging: ${errorMessage(cleanup)}`); }
    }
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

function stateEvidence(trace: readonly TraceEntry[]): Record<string, string> {
  return {
    "statechart.mmd": renderStatechart(trace),
    "state-trace.jsonl": trace.map(entry => JSON.stringify(entry)).join("\n") + "\n",
  };
}

interface Evidence {
  report: Result<AuditReport>;
  trace: readonly TraceEntry[];
}

async function entries({ report, trace }: Evidence): Promise<Record<string, string | Buffer>> {
  if (!report.ok) return { ...stateEvidence(trace), "error.json": JSON.stringify(report.error, null, 2) + "\n" };
  const parsed = auditReportSchema.parse(report.value);
  return { ...stateEvidence(trace), "report.json": JSON.stringify(parsed, null, 2) + "\n",
    "scanpath-filmstrip.png": await renderFilmstrip(parsed) };
}

export async function writeAuditReports(directory: string, primary: Evidence, mobile?: Evidence): Promise<Result<string>> {
  try {
    const files = await entries(primary);
    const first = primary.report, second = mobile?.report;
    if (mobile && second) {
      for (const [name, contents] of Object.entries(await entries(mobile))) files[`mobile/${name}`] = contents;
      if (second.ok) files["mobile/report.html"] = renderHtml(second.value);
      files["devices.json"] = JSON.stringify({
        desktop: first.ok ? "report.json" : "error.json", mobile: second.ok ? "mobile/report.json" : "mobile/error.json",
      }, null, 2) + "\n";
    }
    if (first.ok) files["report.html"] = renderHtml(first.value, second?.ok ? second.value : undefined,
      second && !second.ok ? `Mobile capture failed: ${second.error.message}` : undefined);
    else if (second?.ok) files["report.html"] = renderHtml(second.value, undefined, `Desktop capture failed: ${first.error.message}`);
    return await atomicDirectory(directory, files);
  } catch (error) {
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

export function writeReport(directory: string, report: AuditReport, trace: readonly TraceEntry[]): Promise<Result<string>> {
  return writeAuditReports(directory, { report: success(report), trace });
}

export async function writeFailure(directory: string, error: AuditError, trace: readonly TraceEntry[]): Promise<Result<string>> {
  return writeAuditReports(directory, { report: { ok: false, error }, trace });
}

export async function readReport(path: string): Promise<Result<AuditReport>> {
  try {
    return success(auditReportSchema.parse(JSON.parse(await readFile(path, "utf8"))));
  } catch (error) {
    return failure("CONTRACT_INVALID", `${path}: ${errorMessage(error).slice(0, 400)}`);
  }
}
