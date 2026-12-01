import {
  auditSummarySchema, type AuditSummary, type DeviceReport, type Result,
} from "@pivoi/contracts";
import { auditArtifactPaths } from "@pivoi/reporter";
import type { RunOptions } from "./args.ts";

export function summarizeRun(
  options: RunOptions,
  reportPath: string,
  reports: Partial<Record<DeviceReport["device"], Result<DeviceReport>>>,
): AuditSummary {
  const devices: AuditSummary["devices"] = {};
  const budgetFailures = [];
  const degradations = [];
  const findings = [];
  for (const device of ["desktop", "mobile"] as const) {
    const result = reports[device];
    if (!result) continue;
    if (!result.ok) {
      devices[device] = { status: "error", error: { code: result.error.code, message: result.error.message.slice(0, 220) } };
      continue;
    }
    const report = result.value;
    const { pCLS, rawCLS, TTFA, AHI, churn, hijackCount, focalDeadGazeMs } = report.metrics;
    const metrics = { pCLS, rawCLS, TTFA, AHI, churn, hijackCount, focalDeadGazeMs };
    devices[device] = { status: "ok", metrics };
    for (const metric of ["pCLS", "TTFA", "hijackCount", "churn"] as const) {
      const limit = options.budgets[metric], value = metrics[metric];
      if (limit !== undefined && (value === null || value > limit)) budgetFailures.push({ device, metric, value, limit });
    }
    const counts = new Map<DeviceReport["degradations"][number]["code"], number>();
    for (const { code } of report.degradations) counts.set(code, (counts.get(code) ?? 0) + 1);
    for (const [code, count] of counts) degradations.push({ device, code, count });
    for (const finding of report.findings) findings.push({ device, ...finding });
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.timestampMs - b.timestampMs);
  const hasReport = Object.values(devices).some(entry => entry?.status === "ok");
  return auditSummarySchema.parse({
    schemaVersion: "pivoi-summary/1", url: options.capture.url, reportPath, devices, budgetFailures, degradations,
    ...(hasReport && options.artifacts ? auditArtifactPaths(reportPath) : {}),
    findingCount: findings.length,
    findings: findings.slice(0, 5).map(({ device, code, severity, frameId, culpritSelector, victimSelector, remediation }) =>
      ({ device, code, severity, frameId, culpritSelector: excerpt(culpritSelector), victimSelector: excerpt(victimSelector), remediation })),
  });
}

function excerpt(value: string | null) {
  return value && value.length > 160 ? value.slice(0, 159) + "…" : value;
}

export function markdown(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_{}[\]()|#!~]/gu, "\\$&").replace(/\s+/gu, " ");
}

export function formatSummaryMarkdown(summary: AuditSummary): string {
  const lines = [
    `## Audit of ${markdown(summary.url)}`, "",
    "| Device | Result | pCLS | TTFA (ms) | Hijacks | Churn |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const device of ["desktop", "mobile"] as const) {
    const entry = summary.devices[device];
    if (!entry) continue;
    if (entry.status === "error") {
      lines.push(`| ${device} | Error · ${markdown(entry.error.code + " " + entry.error.message)} | — | — | — | — |`);
    } else {
      const { pCLS, TTFA, hijackCount, churn } = entry.metrics;
      const status = summary.budgetFailures.some(failure => failure.device === device) ? "Budget exceeded" : "Pass";
      lines.push(`| ${device} | ${status} | ${pCLS.toFixed(3)} | ${TTFA === null ? "unobserved" : Math.round(TTFA)} | ${hijackCount} | ${churn.toFixed(2)} |`);
    }
  }
  if (summary.budgetFailures.length) lines.push("", "### Budget failures", "");
  for (const { device, metric, limit, value } of summary.budgetFailures) lines.push(`- ${device} · ${metric} ${value ?? "unobserved"} (budget ${limit})`);
  if (summary.findings.length) lines.push("", "### Findings", "");
  for (const finding of summary.findings) {
    lines.push(`- ${finding.device} · ${finding.severity} · ${finding.code} · ${markdown(finding.culpritSelector ?? "viewport")} → ${markdown(finding.victimSelector ?? "viewport")}. ${markdown(finding.remediation)}`);
  }
  lines.push("", `Report · ${markdown(summary.reportPath)}`);
  if (summary.filmstripPath) lines.push("", `Filmstrip · ${markdown(summary.filmstripPath)}`);
  return lines.join("\n") + "\n";
}
