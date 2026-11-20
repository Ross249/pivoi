import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { auditReportSchema, errorMessage, failure, success, type AuditError, type AuditReport, type Result, type TraceEntry } from "@peek/contracts";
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
    staging = await mkdtemp(join(dirname(target), ".peek-"));
    for (const [name, value] of Object.entries(entries)) await writeFile(join(staging, name), value);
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

export async function writeReport(directory: string, report: AuditReport, trace: readonly TraceEntry[]): Promise<Result<string>> {
  try {
    const parsed = auditReportSchema.parse(report);
    return await atomicDirectory(directory, {
      "report.json": JSON.stringify(parsed, null, 2) + "\n",
      "report.html": renderHtml(parsed),
      "scanpath-filmstrip.png": await renderFilmstrip(parsed),
      ...stateEvidence(trace),
    });
  } catch (error) {
    return failure("REPORT_WRITE_FAILED", errorMessage(error));
  }
}

export async function writeFailure(directory: string, error: AuditError, trace: readonly TraceEntry[]): Promise<Result<string>> {
  return atomicDirectory(directory, { "error.json": JSON.stringify(error, null, 2) + "\n", ...stateEvidence(trace) });
}

export async function readReport(path: string): Promise<Result<AuditReport>> {
  try {
    return success(auditReportSchema.parse(JSON.parse(await readFile(path, "utf8"))));
  } catch (error) {
    return failure("CONTRACT_INVALID", `${path}: ${errorMessage(error).slice(0, 400)}`);
  }
}
