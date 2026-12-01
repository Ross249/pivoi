import type { AuditReport, DeviceReport, DeviceReportEntry, DiagnosticFinding, FrameId } from "@pivoi/contracts";
import { readReport } from "@pivoi/reporter";
import { markdown } from "./summary.ts";

function findingChanges(before: readonly DiagnosticFinding[], after: readonly DiagnosticFinding[]) {
  const key = (finding: DiagnosticFinding) => JSON.stringify([finding.code, finding.culpritSelector, finding.victimSelector]);
  const beforeKeys = new Set(before.map(key));
  const added = after.filter(finding => {
    const id = key(finding);
    if (beforeKeys.has(id)) return false;
    beforeKeys.add(id);
    return true;
  });
  return { total: added.length, findings: added.slice(0, 5).map(({ code, culpritSelector, victimSelector, remediation }) =>
    ({ code, culpritSelector, victimSelector, remediation })) };
}

type Metrics = DeviceReport["metrics"];

function metricDelta(baseline: Metrics, current: Metrics, metric: "pCLS" | "TTFA" | "hijackCount" | "churn") {
  const a = baseline[metric], b = current[metric];
  return { baseline: a, current: b, delta: a === null || b === null ? null : b - a };
}

function compareDevices(baseline: DeviceReport, current: DeviceReport) {
  const delta = (metric: Parameters<typeof metricDelta>[2]) => metricDelta(baseline.metrics, current.metrics, metric);
  const resolved = findingChanges(current.findings, baseline.findings);
  const introduced = findingChanges(baseline.findings, current.findings);
  return {
    pCLS: delta("pCLS"), TTFA: delta("TTFA"), hijackCount: delta("hijackCount"), churn: delta("churn"),
    resolvedFindingCount: resolved.total, resolvedFindings: resolved.findings,
    newRegressionCount: introduced.total, newRegressions: introduced.findings,
  };
}

function diffDeviceEntry(baseline: DeviceReportEntry | undefined, current: DeviceReportEntry | undefined) {
  if (baseline?.status === "ok" && current?.status === "ok") {
    return compareDevices(baseline.report, current.report);
  }
  return {
    baseline: baseline?.status === "error" ? baseline.error : baseline?.status ?? "missing",
    current: current?.status === "error" ? current.error : current?.status ?? "missing",
  };
}

export async function compareReports(baselinePath: string, currentPath: string) {
  const [baseline, current] = await Promise.all([readReport(baselinePath), readReport(currentPath)]);
  if (!baseline.ok) throw new Error(baseline.error.message);
  if (!current.ok) throw new Error(current.error.message);
  const diff: Partial<Record<keyof AuditReport["devices"], ReturnType<typeof diffDeviceEntry>>> = {};
  for (const device of ["desktop", "mobile"] as const) {
    const before = baseline.value.devices[device], after = current.value.devices[device];
    if (before || after) diff[device] = diffDeviceEntry(before, after);
  }
  return diff;
}

export async function inspectReportFrame(
  reportPath: string,
  device: DeviceReport["device"],
  frameId: FrameId,
) {
  const audit = await readReport(reportPath);
  if (!audit.ok) throw new Error(audit.error.message);
  const entry = audit.value.devices[device];
  if (!entry) throw new Error(`Device was not captured: ${device}`);
  if (entry.status === "error") throw new Error(`${entry.error.code}: ${entry.error.message.slice(0, 220)}`);
  const frame = entry.report.frames.find(f => f.frameId === frameId);
  if (!frame) throw new Error(`Frame ${frameId} was not captured on ${device}.`);
  return { frame, anomalies: entry.report.anomalies.filter(a => a.frameId === frameId) };
}

export function formatDiffMarkdown(diff: Awaited<ReturnType<typeof compareReports>>) {
  const lines = ["| Device | Metric | Baseline | Current | Δ |", "| --- | --- | ---: | ---: | ---: |"];
  const changes: string[] = [];
  for (const [device, entry] of Object.entries(diff)) {
    if ("baseline" in entry) {
      const display = (v: typeof entry.baseline) => typeof v === "string" ? v : markdown(v.code + " " + v.message);
      lines.push(`| ${device} | Capture | ${display(entry.baseline)} | ${display(entry.current)} | — |`);
      continue;
    }
    for (const metric of ["pCLS", "TTFA", "hijackCount", "churn"] as const) {
      const { baseline, current, delta } = entry[metric];
      const display = (n: number | null) => n === null ? "unobserved" : Number(n.toFixed(4));
      lines.push(`| ${device} | ${metric} | ${display(baseline)} | ${display(current)} | ${display(delta)} |`);
    }
    for (const [label, findings] of [["Resolved", entry.resolvedFindings], ["New", entry.newRegressions]] as const) {
      for (const finding of findings) changes.push(`- ${label} · ${device} · ${finding.code} · ${markdown(finding.culpritSelector ?? finding.victimSelector ?? "viewport")}. ${markdown(finding.remediation)}`);
    }
  }
  return [...lines, ...(changes.length ? ["", ...changes] : [])].join("\n") + "\n";
}
