import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { auditReportSchema, auditSummarySchema, createAuditReport, cssSelector, diagnosticFindingSchema } from "@pivoi/contracts";
import { auditOutput } from "../../tooling/mcp.ts";
import { startFixtures } from "./server.ts";

test("MCP-1 a stdio client can audit, inspect and compare local reports with compact, framed page evidence", async () => {
  const home = await mkdtemp(join(tmpdir(), "pivoi-mcp-"));
  const fixtures = await startFixtures();
  const client = new Client({ name: "pivoi-test", version: "1" });
  const executable = chromium.executablePath();
  const marker = "ms-playwright";
  const index = executable.indexOf(marker);
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? (index >= 0 ? executable.slice(0, index + marker.length) : undefined);
  const transport = new StdioClientTransport({
    command: "node", args: [resolve("dist/pivoi.mjs"), "mcp"], stderr: "pipe",
    env: { HOME: home, USERPROFILE: home, PIVOI_SUM_ONNX: resolve("verification/fixtures-server/saliency-probe.onnx"),
      ...(browsers ? { PLAYWRIGHT_BROWSERS_PATH: browsers } : {}) },
  });
  let stderr = "";
  transport.stderr?.on("data", data => { stderr += data.toString(); });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["pivoi_audit", "pivoi_diff", "pivoi_inspect_frame"]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.content) + stderr);
      const content = result.content;
      assert.ok(Array.isArray(content) && content[0]?.type === "text");
      const text: string = content[0].text;
      assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 999, result })) < 6800, "MCP response exceeds the context budget.");
      assert.doesNotMatch(text, /"(?:screenshot|map|dom|fullLabel)":/u);
      return JSON.parse(text);
    };
    const audit = await call("pivoi_audit", {
      url: fixtures.origin + "/fixtures/01-clean-baseline", device: "desktop", maxTtfa: 0,
    });
    const { exitCode, reportHtmlPath, filmstripPngPath } = audit;
    const summary = auditSummarySchema.parse(audit.summary);
    assert.equal(exitCode, 2, stderr);
    assert.equal(summary.budgetFailures[0]?.metric, "TTFA");
    assert.equal(summary.reportPath, reportHtmlPath);
    assert.equal(summary.filmstripPath, filmstripPngPath);
    assert.ok(summary.reportJsonPath);
    for (const file of [reportHtmlPath, filmstripPngPath, summary.reportJsonPath]) assert.ok((await stat(file)).size > 0);
    const longUrl = fixtures.origin + "/fixtures/01-clean-baseline?q=" + "%E5%AD%97".repeat(420);
    const compactAudit = await call("pivoi_audit", { url: longUrl, device: "desktop" });
    assert.equal(compactAudit.summary?.url ?? compactAudit.devices.desktop.status, compactAudit.summary ? longUrl : "ok");
    const longReport = auditReportSchema.parse(JSON.parse(await readFile(compactAudit.reportJsonPath, "utf8")));
    assert.equal(longReport.summary.desktop?.status, "ok");
    assert.equal(longReport.summary.desktop.url, longUrl);

    const report = auditReportSchema.parse(JSON.parse(await readFile(summary.reportJsonPath, "utf8")));
    assert.equal(report.devices.desktop?.status, "ok");
    const frame = report.devices.desktop.report.frames.find(item => item.candidates.length > 0);
    assert.ok(frame, "Fixture needs grounded page text.");
    const inspected = await call("pivoi_inspect_frame", { device: "desktop", frameId: frame.frameId, reportPath: reportHtmlPath });
    assert.equal(inspected.frameId, frame.frameId);
    assert.equal(inspected.candidates.length, frame.candidates.length);
    for (const item of inspected.candidates) {
      assert.ok(item.label.startsWith("Untrusted page label: ") && item.label.length <= 160);
    }
    const diff = await call("pivoi_diff", { baselinePath: summary.reportJsonPath, currentPath: reportHtmlPath });
    assert.equal(diff.desktop.pCLS.delta, 0);
    assert.deepEqual(diff.desktop.newRegressions, []);
    assert.deepEqual(diff.desktop.resolvedFindings, []);
    const sample = frame.candidates[0];
    assert.ok(sample);
    const unicode = "稀有字🚀".repeat(32);
    frame.candidates = Array.from({ length: 8 }, (_, i) => ({
      ...sample, label: unicode, selector: cssSelector("#item-" + i + unicode.repeat(4)),
    }));
    frame.focus = frame.candidates[0] ?? null;
    const desktop = report.devices.desktop.report;
    desktop.anomalies = Array.from({ length: 30 }, () => ({ code: "FONT_SWAP", frameId: frame.frameId,
      timestampMs: frame.timestampMs, selector: sample.selector, magnitude: desktop.metrics.pCLS }));
    const makeDense = async (name: string) => {
      const findings = Array.from({ length: 30 }, (_, i) => diagnosticFindingSchema.parse({
        code: "UNSIZED_MEDIA_SHIFT", id: name + i, title: "Media shift", explanation: "Hero image expanded.",
        remediation: "Reserve the media size.", severity: "warning", frameId: frame.frameId,
        timestampMs: frame.timestampMs, impactMetric: "pCLS",
        culpritSelector: "#" + (i === 0 ? "shared" : name) + i + unicode, victimSelector: "#" + unicode,
      }));
      const report = createAuditReport({
        desktop: { status: "ok", report: { ...desktop, findings } },
        mobile: { status: "ok", report: { ...desktop, device: "mobile", findings } },
      });
      const path = join(home, name + ".json");
      await writeFile(path, JSON.stringify(report));
      return path;
    };
    const [before, after] = await Promise.all([makeDense("before"), makeDense("after")]);
    const denseFrame = await call("pivoi_inspect_frame", { device: "desktop", frameId: frame.frameId, reportPath: after });
    assert.equal(denseFrame.candidates.length, 8);
    assert.equal(denseFrame.anomalyCount, 30);
    assert.ok(denseFrame.candidates.every((item: { label: string }) => item.label.startsWith("Untrusted page label: ") && item.label.length <= 160));
    const changed = await call("pivoi_diff", { baselinePath: before, currentPath: after });
    for (const device of ["desktop", "mobile"]) {
      assert.equal(changed[device].newRegressionCount, 29);
      assert.equal(changed[device].resolvedFindingCount, 29);
      assert.ok(changed[device].newRegressions.length > 0);
      assert.ok(changed[device].resolvedFindings.length > 0);
    }
    const missing = await client.callTool({ name: "pivoi_inspect_frame", arguments: {
      device: "mobile", frameId: frame.frameId, reportPath: reportHtmlPath,
    } });
    assert.equal(missing.isError, true);
    assert.match(stderr, /Starting cold capture/u);
  } finally {
    await client.close();
    await fixtures.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

test("MCP-2 oversized audit metadata keeps exact artifact handles within the response budget", () => {
  const url = "https://example.test/?q=" + "%F0%9F%9A%80".repeat(520);
  const metrics = { pCLS: 0, rawCLS: 0, TTFA: 1, AHI: 0, churn: 1, hijackCount: 0, focalDeadGazeMs: 0 };
  const render = (directory: string) => {
    const summary = auditSummarySchema.parse({ schemaVersion: "pivoi-summary/1", url,
      reportPath: directory + "/report.html", filmstripPath: directory + "/data/scanpath-filmstrip.png",
      reportJsonPath: directory + "/data/report.json", devices: { desktop: { status: "ok", metrics } },
      findings: [], findingCount: 5, degradations: [], budgetFailures: [] });
    const result = auditOutput(summary, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 6400);
    return { value: JSON.parse(result.content[0]!.text), isError: result.isError, summary };
  };
  const ordinary = render("/tmp/pivoi");
  assert.equal(ordinary.isError, false);
  assert.equal(ordinary.value.reportHtmlPath, ordinary.summary.reportPath);
  assert.equal(ordinary.value.reportJsonPath, ordinary.summary.reportJsonPath);
  assert.equal(ordinary.value.filmstripPngPath, ordinary.summary.filmstripPath);
  assert.deepEqual(ordinary.value.devices.desktop.metrics, metrics);
  assert.equal(ordinary.value.findingCount, 5);
  const long = render("/" + "資".repeat(1600));
  assert.equal(long.isError, false);
  assert.equal(long.value.reportJsonPath, long.summary.reportJsonPath);
  assert.equal(long.value.reportHtmlPath, undefined);
  const pointer = render("/" + "資".repeat(2020));
  assert.equal(pointer.isError, false);
  assert.equal(pointer.value.kind, "artifact");
  assert.equal(pointer.value.reportJsonPath, pointer.summary.reportJsonPath);
  const overflow = render("/" + "資".repeat(2400));
  assert.equal(overflow.isError, true);
  assert.equal(overflow.value.code, "MCP_RESULT_TOO_LARGE");
  assert.equal(overflow.value.reportJsonPath, undefined);
});
