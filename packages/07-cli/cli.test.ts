import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { auditSummarySchema } from "@pivoi/contracts";
import sharp from "sharp";
import {
  arbiterChoiceSchema, auditReportSchema, captureBundleSchema, captureFcpLimitMs, captureLimitMs, count, failure, frameSchema, saliencyFrameSchema, score,
  success, timestampMs, type ArbiterPort, type CapturePort, type Clock, type MathPort, type SaliencyPort,
} from "@pivoi/contracts";
import { normalizeTargetUrl, parseArguments } from "./src/args.ts";
import { formatRunFolderName, main } from "./src/index.ts";
import { progressPrinter } from "./src/progress.ts";
import { createProcessUi, renderCheckReport, type TerminalPort } from "./src/ui.ts";

test("CLI-1 parseArguments handles valid commands and rejects conflicting or malformed flags", () => {
  assert.deepEqual(parseArguments([]), { kind: "help" });
  assert.deepEqual(parseArguments(["--help"]), { kind: "help" });
  assert.deepEqual(parseArguments(["--version"]), { kind: "version" });
  assert.deepEqual(parseArguments(["diff", "a.json", "b.json"]), { kind: "diff", baseline: "a.json", current: "b.json", format: "human" });
  assert.deepEqual(parseArguments(["self-verify", "--suite", "full", "--out", "./out"]), {
    kind: "self-verify", suite: "full", directory: "./out",
  });
  const replay = parseArguments(["https://example.test/", "--jev-mode", "replay", "--recapture"]);
  assert.ok(replay.kind === "run" && replay.options.recapture);
  assert.equal(replay.options.filterTailNoise, true);
  assert.equal(replay.options.attentionDecay, false);
  assert.equal(captureLimitMs(replay.options.capture), 60_000);
  assert.equal(captureFcpLimitMs(replay.options.capture), 15_000);
  assert.equal(replay.options.bothDevices, true);
  assert.equal(replay.options.artifacts, false);

  const optedIn = parseArguments(["https://example.test/", "--filter-tail-noise", "--attention-decay", "--artifacts"]);
  assert.ok(optedIn.kind === "run" && optedIn.options.filterTailNoise && optedIn.options.attentionDecay && optedIn.options.artifacts);

  const optedOut = parseArguments(["https://example.test/", "--no-filter-tail-noise"]);
  assert.ok(optedOut.kind === "run" && optedOut.options.filterTailNoise === false);

  const shorthand = parseArguments(["https://example.test/", "--viewport=1280x720", "--throttle", "4g",
    "--jev-mode", "off", "--saliency", "heuristic", "--no-open", "--max-pcls", "0.08", "--max-hijacks", "0"]);
  assert.equal(shorthand.kind, "run");
  if (shorthand.kind === "run") {
    assert.equal(shorthand.options.capture.viewport.width, 1280);
    assert.equal(shorthand.options.bothDevices, false);
    assert.equal(shorthand.options.capture.throttle, "4g");
    assert.equal(captureLimitMs(shorthand.options.capture), 60_000);
    assert.equal(captureFcpLimitMs(shorthand.options.capture), 20_000);
    assert.equal(shorthand.options.mode, "off");
    assert.equal(shorthand.options.open, false);
    assert.equal(shorthand.options.budgets.pCLS, 0.08);
    assert.equal(shorthand.options.budgets.hijackCount, 0);
  }
  const explicitTimeout = parseArguments(["https://example.test/", "--throttle", "4g", "--timeout", "5000"]);
  assert.ok(explicitTimeout.kind === "run" && explicitTimeout.options.capture.timeoutMs === 5000);
  assert.equal(captureFcpLimitMs(explicitTimeout.options.capture), 5000);
  const configured = parseArguments(["https://example.test/", "--timeout", "45000", "--max-wait-for-fcp=12000"]);
  assert.equal(configured.kind, "run");
  assert.equal(captureLimitMs(configured.options.capture), 45_000);
  assert.equal(captureFcpLimitMs(configured.options.capture), 12_000);
  const override = parseArguments(["https://example.test/", "--max-wait-for-fcp", "11000", "--timeout", "8000"]);
  assert.equal(override.kind, "run");
  assert.equal(captureLimitMs(override.options.capture), 8000);
  assert.equal(captureFcpLimitMs(override.options.capture), 8000);
  const manual = parseArguments(["https://example.test/", "--wait-hidden", ".spinner"]);
  assert.ok(manual.kind === "run");
  assert.deepEqual(manual.options.capture.wait, { state: "hidden", selector: ".spinner" });
  for (const ms of [500, 120_000]) {
    const run = parseArguments(["https://example.test/", "--timeout", String(ms)]);
    assert.ok(run.kind === "run" && run.options.capture.timeoutMs === ms);
  }

  for (const invalid of [
    ["unknown"],
    ["run"],
    ["https://example.test/", "--viewport", "bad"],
    ["https://example.test/", "--wait-hidden", ".spinner", "--wait-for", "#hud"],
    ["https://example.test/", "--offline-jev", "--jev-mode", "on"],
    ["https://example.test/", "--open", "--no-open"],
    ["https://example.test/", "--filter-tail-noise", "--no-filter-tail-noise"],
    ["https://example.test/", "--record"],
    ["https://example.test/", "--recapture"],
    ["https://example.test/", "--saliency", "heuristic", "--model", "sum.onnx"],
    ["https://example.test/", "--max-hijacks", "1.5"],
    ["https://example.test/", "--out", "a", "--out", "b"],
    ["https://example.test/", "--artifacts", "--out", "report.html"],
    ["https://example.test/", "--timeout", "499"],
    ["https://example.test/", "--max-wait-for-fcp", "120001"],
    ["diff", "only-one.json"],
    ["diff", "a.json", "b.json", "--attention-decay"],
    ["self-verify", "--suite", "invalid"],
    ["self-verify", "--filter-tail-noise"],
    ["self-verify", "--no-filter-tail-noise"],
    ["review", "--port", "99999"],
    ["review", "--attention-decay"],
  ]) {
    assert.throws(() => parseArguments(invalid), invalid.join(" "));
  }
});

test("CLI-4 a mobile-only budget miss or runtime error is attributed to mobile and preserves desktop evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-device-budgets-"));
  try {
    const desktop = await makeMockPorts();
    const over = await makeMockPorts({ pCLS: 0.2 });
    for (const fail of [false, true]) {
      const out = join(root, fail ? "partial" : "budget");
      let stderr = "", opened = 0;
      const code = await main(["https://example.test", "--out", out, "--artifacts", "--open", "--max-pcls", "0.1"], {
        version: "test", directory: () => out, stdout: () => {}, stderr: text => { stderr += text; },
        ports: () => ({ ...desktop,
          capture: { capture: (options, ...rest) => fail && options.device === "mobile"
            ? Promise.resolve(failure("TARGET_GONE", "Mobile crashed")) : desktop.capture.capture(options, ...rest) },
          math: { ...desktop.math, measure: (bundle, ...rest) =>
            (bundle.viewport.width === 412 ? over : desktop).math.measure(bundle, ...rest) },
        }),
        open: async () => { opened++; return success(true); }, review: async () => 0, verify: async () => 0,
      });
      assert.equal(code, fail ? 1 : 2);
      assert.equal(opened, 1);
      assert.match(stderr, fail ? /\[mobile\] TARGET_GONE/u : /\[mobile\] Budget exceeded/u);
      assert.deepEqual((await readdir(out)).sort(), ["data", "report.html"]);
      const bundle = auditReportSchema.parse(JSON.parse(await readFile(join(out, "data", "report.json"), "utf8")));
      assert.equal(bundle.devices.desktop?.status, "ok");
      assert.equal(bundle.devices.mobile?.status, fail ? "error" : "ok");
      assert.ok((await stat(join(out, "data", "scanpath-filmstrip.png"))).size > 0);
      assert.ok((await stat(join(out, "data", "mobile-state-trace.jsonl"))).size > 0);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function makeMockPorts(metricsOverrides: Partial<{
  pCLS: number;
  TTFA: number | null;
  hijackCount: number;
  churn: number;
  failCapture: boolean;
}> = {}) {
  const png = (await sharp({ create: { width: 320, height: 200, channels: 3, background: "#ffffff" } }).png().toBuffer()).toString("base64");
  const frame = frameSchema.parse({ id: 1, timestampMs: 100, png, dom: null, staleDom: true });
  const clock: Clock = { now: () => timestampMs(100), after: () => () => {} };
  const capture: CapturePort = {
    async capture(options, _signal, notify) {
      if (metricsOverrides.failCapture) return failure("TARGET_GONE", "Renderer crashed");
      notify({ action: "frame", frame });
      notify({ action: "drain" });
      return success(captureBundleSchema.parse({
        url: options.url, viewport: options.viewport, frames: [frame], events: [],
        ttiMs: 100, durationMs: 100, endedBy: "QUIET", degradations: [],
      }));
    },
  };
  const saliency: SaliencyPort = {
    async analyze(bundle) {
      return success({
        model: "heuristic", degradations: [],
        frames: bundle.frames.map(item => saliencyFrameSchema.parse({
          frameId: item.id, map: { columns: 1, rows: 1, values: [1] },
          motionPeak: 0, staticPeak: 0, change: 0, motionPoint: null, entropy: 0, anomalies: [],
        })),
      });
    },
  };
  const arbiter: ArbiterPort = {
    modelId: "jev-test",
    async choose() {
      return success({
        source: "local", degradations: [],
        choice: arbiterChoiceSchema.parse({
          index: null, confidence: 1, probabilities: [1], attribution: "NORMAL", tokens: null,
        }),
      });
    },
  };
  const hijackCount = metricsOverrides.hijackCount ?? 0;
  const pCLS = metricsOverrides.pCLS ?? 0;
  const TTFA = metricsOverrides.TTFA === undefined ? 100 : metricsOverrides.TTFA;
  const churn = metricsOverrides.churn ?? 1;
  const math: MathPort = {
    qualityFlags: () => [],
    ground: () => [],
    measure: bundle => ({
      metrics: {
        pCLS: score(pCLS), rawCLS: score(pCLS), TTFA: TTFA === null ? null : timestampMs(TTFA),
        AHI: 0 as never, churn: score(churn), closedLoopDistance: 0 as never,
        hijackCount: count(hijackCount), focalDeadGazeMs: timestampMs(0), focalDeadGazeSelector: null,
        entropy: bundle.frames.map(item => ({ frameId: item.id, timestampMs: item.timestampMs, bits: score(0) })),
      },
      shifts: [], findings: [],
      hijacks: Array.from({ length: hijackCount }, () => ({
        timestampMs: timestampMs(100), frameId: frame.id, selector: null, category: "CLS_HIJACK" as const, distance: 100 as never,
      })),
      anomalies: [],
      degradations: [],
    }),
  };
  return { clock, capture, saliency, arbiter, math };
}

test("CLI-2 main enforces metric budgets with exit code 2 while still writing full report artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-cli-"));
  try {
    const run = async (args: string[], overrides?: Parameters<typeof makeMockPorts>[0]) => {
      let stdout = "", stderr = "";
      const ports = await makeMockPorts(overrides);
      const code = await main(args, {
        version: "0.2.0",
        directory: () => join(root, "default"),
        ports: () => ports,
        stdout: v => { stdout += v; },
        stderr: v => { stderr += v; },
        open: async () => success(true),
        review: async () => 0,
        verify: async () => 0,
      });
      return { code, stdout, stderr };
    };

    const okHtml = join(root, "ok.html");
    const passed = await run(["https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-pcls", "0.08", "--max-ttfa", "400", "--max-hijacks", "0", "--max-churn", "1.15", "--out", okHtml]);
    assert.equal(passed.code, 0, passed.stderr);
    assert.ok((await stat(okHtml)).size > 0);

    const overPclsHtml = join(root, "over-pcls.html");
    const overPcls = await run(["https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-pcls", "0.05", "--out", overPclsHtml], { pCLS: 0.12 });
    assert.equal(overPcls.code, 2);
    assert.match(overPcls.stderr, /Budget exceeded/u);
    assert.ok((await stat(overPclsHtml)).size > 0);

    const artifactsDir = join(root, "with-artifacts");
    const withArtifacts = await run(["https://example.test/", "--saliency", "heuristic", "--no-open",
      "--artifacts", "--max-pcls", "0.05", "--out", artifactsDir], { pCLS: 0.12 });
    assert.equal(withArtifacts.code, 2);
    assert.deepEqual((await readdir(artifactsDir)).sort(), ["data", "report.html"]);
    assert.ok((await stat(join(artifactsDir, "data", "scanpath-filmstrip.png"))).size > 0);

    const nullTtfaDir = join(root, "null-ttfa");
    const nullTtfa = await run(["https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-ttfa", "400", "--out", nullTtfaDir], { TTFA: null });
    assert.equal(nullTtfa.code, 2, "Unobserved TTFA must fail --max-ttfa with exit code 2.");
    assert.match(nullTtfa.stderr, /TTFA unobserved/u);
    assert.deepEqual(await readdir(nullTtfaDir), ["report.html"]);

    const formatted = await run(["https://example.test/", "--device", "desktop", "--format", "json",
      "--out", join(root, "formatted"), "--max-ttfa", "1"]);
    assert.equal(formatted.code, 2);
    assert.equal(formatted.stdout.trim().split("\n").length, 1);
    const compact = auditSummarySchema.parse(JSON.parse(formatted.stdout));
    assert.equal(compact.devices.desktop?.status, "ok");
    assert.deepEqual(compact.budgetFailures, [{ device: "desktop", metric: "TTFA", value: 100, limit: 1 }]);
    assert.equal(compact.filmstripPath, undefined);
    assert.match(formatted.stderr, /Starting cold capture/u);
    const markdown = await run(["https://example.test/", "--format=md", "--out", join(root, "markdown")]);
    assert.equal(markdown.code, 0, markdown.stderr);
    assert.match(markdown.stdout, /\| desktop \| Pass \|/u);
    const markdownDiff = await run(["diff", okHtml, overPclsHtml, "--format=md"]);
    assert.equal(markdownDiff.code, 0, markdownDiff.stderr);
    assert.match(markdownDiff.stdout, /\| desktop \| pCLS \| 0 \| 0.12 \| 0.12 \|/u);

    const diffedFromHtml = await run(["diff", okHtml, overPclsHtml]);
    assert.equal(diffedFromHtml.code, 0, diffedFromHtml.stderr);
    const delta = JSON.parse(diffedFromHtml.stdout);
    assert.ok(Math.abs(delta.desktop.pCLS.delta - 0.12) < 1e-9);
    assert.equal(delta.desktop.TTFA.delta, 0);
    assert.ok(Math.abs(delta.mobile.pCLS.delta - 0.12) < 1e-9);

    const nullDiff = await run(["diff", okHtml, nullTtfaDir]);
    assert.equal(nullDiff.code, 0, nullDiff.stderr);
    assert.equal(JSON.parse(nullDiff.stdout).desktop.TTFA.delta, null);
    assert.equal(JSON.parse(nullDiff.stdout).mobile.TTFA.delta, null);

    const singleFile = join(root, "single-desktop.html");
    const singleRun = await run(["https://example.test/", "--device", "desktop", "--saliency", "heuristic", "--no-open", "--out", singleFile], { pCLS: 0.05 });
    assert.equal(singleRun.code, 0, singleRun.stderr);
    const mixedDiff = await run(["diff", singleFile, artifactsDir]);
    assert.equal(mixedDiff.code, 0, mixedDiff.stderr);
    assert.ok(Math.abs(JSON.parse(mixedDiff.stdout).desktop.pCLS.delta - 0.07) < 1e-9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI-3 main returns exit code 1 and writes failure diagnostics when runAudit aborts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pivoi-cli-fail-"));
  try {
    const out = join(root, "failed");
    let stdout = "", stderr = "";
    const ports = await makeMockPorts({ failCapture: true });
    const code = await main(["https://example.test/", "--saliency", "heuristic", "--no-open", "--artifacts", "--format=json", "--out", out], {
      version: "0.2.0",
      directory: () => out,
      ports: () => ports,
      stdout: v => { stdout += v; },
      stderr: v => { stderr += v; },
      open: async () => success(true),
      review: async () => 0,
      verify: async () => 0,
    });
    assert.equal(code, 1);
    const summary = auditSummarySchema.parse(JSON.parse(stdout));
    assert.equal(summary.reportPath, join(out, "error.json"));
    assert.equal(summary.devices.desktop?.status, "error");
    assert.equal(summary.devices.mobile?.status, "error");
    assert.equal(summary.filmstripPath, undefined);
    assert.equal(summary.reportJsonPath, undefined);
    assert.match(stderr, /TARGET_GONE/u);
    assert.deepEqual((await readdir(out)).sort(), ["data", "error.json"]);
    const errorFile = auditReportSchema.parse(JSON.parse(await readFile(join(out, "error.json"), "utf8")));
    assert.equal(errorFile.devices.desktop?.status, "error");
    assert.equal(errorFile.devices.mobile?.status, "error");
    if (errorFile.devices.desktop?.status === "error") assert.equal(errorFile.devices.desktop.error.code, "TARGET_GONE");
    if (errorFile.devices.mobile?.status === "error") assert.equal(errorFile.devices.mobile.error.code, "TARGET_GONE");
    assert.ok((await stat(join(out, "data", "desktop-statechart.mmd"))).size > 0);
    assert.ok((await stat(join(out, "data", "desktop-state-trace.jsonl"))).size > 0);
    assert.ok((await stat(join(out, "data", "mobile-statechart.mmd"))).size > 0);
    assert.ok((await stat(join(out, "data", "mobile-state-trace.jsonl"))).size > 0);

    const defaultOut = join(root, "failed-default.html");
    const defaultCode = await main(["https://example.test/", "--saliency", "heuristic", "--no-open", "--out", defaultOut], {
      version: "0.2.0",
      directory: () => defaultOut,
      ports: () => ports,
      stdout: () => {},
      stderr: () => {},
      open: async () => success(true),
      review: async () => 0,
      verify: async () => 0,
    });
    assert.equal(defaultCode, 1);
    const defaultErr = auditReportSchema.parse(JSON.parse(await readFile(join(root, "failed-default.error.json"), "utf8")));
    assert.equal(defaultErr.devices.desktop?.status, "error");
    if (defaultErr.devices.desktop?.status === "error") assert.equal(defaultErr.devices.desktop.error.code, "TARGET_GONE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI-12 formatRunFolderName produces readable time-first local folder names", () => {
  const sampleDate = new Date(2026, 10, 27, 9, 5, 3);
  assert.equal(formatRunFolderName("https://www.google.com/", "both", sampleDate), "2026-11-27_09-05-03_google.com");
  assert.equal(formatRunFolderName("https://example.com/pricing/pro?plan=a", "both", sampleDate), "2026-11-27_09-05-03_example.com-pricing-pro");
  assert.equal(formatRunFolderName("http://localhost:3000/", "desktop", sampleDate), "2026-11-27_09-05-03_localhost-3000_desktop");
  assert.equal(formatRunFolderName("http://[::1]:5173/dashboard", "mobile", sampleDate), "2026-11-27_09-05-03_localhost-5173-dashboard_mobile");
  assert.equal(formatRunFolderName("https://www.com/", "both", sampleDate), "2026-11-27_09-05-03_www.com");
});

test("CLI-5 progressPrinter reports the fixed total limit and omits empty loading reasons", () => {
  const capture = parseArguments(["https://example.test/"]);
  assert.equal(capture.kind, "run");
  const lines: string[] = [];
  const print = progressPrinter(capture.options.capture, line => lines.push(line));
  print({ phase: "loading", elapsedMs: timestampMs(4000), limitMs: timestampMs(60_000), overlay: false, assets: count(0) });
  print({ phase: "loading", elapsedMs: timestampMs(8000), limitMs: timestampMs(60_000), overlay: true, assets: count(2) });
  print({ phase: "scoring", frames: count(15), endedBy: "READY_WINDOW" });
  assert.equal(lines[0], "Loading · 4s / 60s");
  assert.equal(lines[1], "Loading · full-screen overlay + 2 scene downloads · 8s / 60s");
  assert.equal(lines[2], "Scoring 15 frames · READY_WINDOW");
});

test("CLI-6 bare domains, --jev-mode=ON/OFF, -h, and check command parse cleanly", () => {
  assert.deepEqual(parseArguments(["-h"]), { kind: "help" });
  assert.deepEqual(parseArguments(["check"]), { kind: "check", setup: false, withModel: false, plain: false });
  assert.deepEqual(parseArguments(["check", "--setup", "--plain"]), {
    kind: "check", setup: true, withModel: false, plain: true,
  });
  assert.equal(normalizeTargetUrl("example.com"), "https://example.com/");
  assert.equal(normalizeTargetUrl("example.com/pricing?a=1"), "https://example.com/pricing?a=1");
  assert.equal(normalizeTargetUrl("localhost:3000"), "http://localhost:3000/");
  assert.equal(normalizeTargetUrl("app.localhost:3000/home"), "http://app.localhost:3000/home");
  assert.equal(normalizeTargetUrl("127.0.0.1:8080/test"), "http://127.0.0.1:8080/test");
  assert.equal(normalizeTargetUrl("0.0.0.0:3000"), "http://0.0.0.0:3000/");
  assert.equal(normalizeTargetUrl("[::1]:3000/app"), "http://[::1]:3000/app");
  assert.equal(normalizeTargetUrl(":5173"), "http://localhost:5173/");
  assert.equal(normalizeTargetUrl(":5173/dashboard?tab=1"), "http://localhost:5173/dashboard?tab=1");
  assert.equal(normalizeTargetUrl("https://localhost:3000/"), "https://localhost:3000/");
  assert.equal(normalizeTargetUrl("unknown"), undefined);
  assert.equal(normalizeTargetUrl("0"), undefined);
  assert.equal(normalizeTargetUrl("localhost:99999"), undefined);
  assert.equal(normalizeTargetUrl(":99999"), undefined);
  assert.equal(normalizeTargetUrl("127.0.0.999"), undefined);

  const bare = parseArguments(["example.com"]);
  assert.equal(bare.kind, "run");
  if (bare.kind === "run") {
    assert.equal(bare.options.capture.url, "https://example.com/");
    assert.equal(bare.options.mode, "off");
    assert.equal(bare.options.saliency, "auto");
    assert.equal(bare.options.plain, false);
  }
  const jevOn = parseArguments(["example.com", "--jev-mode=ON"]);
  assert.equal(jevOn.kind, "run");
  if (jevOn.kind === "run") {
    assert.equal(jevOn.options.mode, "on");
  }
  const jevOff = parseArguments(["example.com", "--jev-mode=off", "--plain"]);
  assert.equal(jevOff.kind, "run");
  if (jevOff.kind === "run") {
    assert.equal(jevOff.options.mode, "off");
    assert.equal(jevOff.options.plain, true);
  }
  assert.throws(() => parseArguments(["example.com", "--jev-mode=maybe"]), /Use ON, OFF or replay/u);
  assert.throws(() => parseArguments(["example.com", "--dark"]), /Unknown option --dark/u);
  assert.throws(() => parseArguments(["example.com", "--setup"]), /pivoi check/u);
  assert.throws(() => parseArguments(["check", "extra"]), /Usage: pivoi check/u);
});

test("CLI-7 check command and left-aligned native-styled process UI render without custom colors and clean up safely", async () => {
  const customColorEscape = /\x1b\[(?:3\d|4\d|9\d|10\d)(?:;\d+)*m/u;
  let checkOut = "";
  const okCode = await main(["check", "--plain"], {
    version: "0.1.0",
    directory: () => ".",
    ports: () => { throw new Error("unused"); },
    stdout: (v) => { checkOut += v; },
    stderr: () => {},
    open: async () => success(true),
    check: async (setup) => ({
      ready: !setup,
      items: [
        { label: "runtime", detail: "node v24.0.0", status: "ok", required: true },
        { label: "chromium", detail: setup ? "not installed" : "installed", status: setup ? "missing" : "ok", required: true },
        { label: "JEV_API_KEY", detail: "not set", status: "optional", required: false },
      ],
    }),
    review: async () => 0,
    verify: async () => 0,
  });
  assert.equal(okCode, 0);
  assert.match(checkOut, /READY/u);
  assert.match(checkOut, /^runtime \./mu);

  const missing = {
    ready: false,
    items: [{ label: "chromium", detail: "not installed", status: "missing" as const, required: true }],
  };
  const styled = renderCheckReport(missing, { plain: false, tty: true });
  assert.match(styled, /SETUP NEEDED/u);
  assert.ok(styled.includes("npx @jimluo/pivoi check --setup"));
  assert.equal(customColorEscape.test(styled), false, "Check report must not emit custom ANSI colors.");
  assert.match(styled, /\n\x1b\[2mchromium \./u, "Check report rows must be left-aligned.");
  assert.ok(!renderCheckReport(missing, { plain: true, tty: true }).includes("\x1b"));

  let screen = "";
  const terminal: TerminalPort = {
    isTTY: true,
    columns: () => count(100),
    rows: () => count(30),
    write: (chunk) => { screen += chunk; },
    interval: (_ms, fn) => { fn(); return () => {}; },
    onInterrupt: () => () => {},
  };
  const config = {
    url: "https://example.com/",
    mode: "off" as const,
    bothDevices: true,
    viewportLabel: "1440x900",
    primaryDevice: "desktop",
    plain: false,
    terminal,
  };
  const ui = createProcessUi(config);
  assert.ok(ui.interactive);
  for (const narrow of [{ isTTY: false }, { columns: () => count(79) }, { rows: () => count(23) }]) {
    assert.equal(createProcessUi({ ...config, terminal: { ...terminal, ...narrow } }).interactive, false);
  }
  const parsed = parseArguments(["example.com"]);
  assert.equal(parsed.kind, "run");
  ui.start();
  ui.beginDevice(parsed.options.capture);
  ui.update(parsed.options.capture, { phase: "loading", elapsedMs: timestampMs(2000), limitMs: timestampMs(60_000), overlay: false, assets: count(0) });
  ui.update(parsed.options.capture, { phase: "scoring", frames: count(6), endedBy: "QUIET" });
  ui.finishDevice("desktop", "done (6 frames)", true);
  ui.writing();
  ui.stop();
  assert.ok(screen.includes("\x1b[?1049h"), "Interactive UI must enter alternate screen.");
  assert.ok(screen.includes("\x1b[?1049l"), "Interactive UI must restore normal screen.");
  assert.ok(screen.includes("\x1b[?25h"), "Interactive UI must restore cursor visibility.");
  assert.ok(screen.includes("\x1b[1;1H"), "Interactive UI must be anchored top-left at row 1, col 1.");
  assert.ok(screen.includes("chromium browser"));
  assert.ok(screen.includes("01/04"));
  assert.ok(screen.includes("JEV OFF"), "Interactive UI must display JEV OFF badge.");
  assert.equal(screen.includes("Pivoi · visual attention audit"), false, "Interactive UI must omit decorative header copy.");
  assert.equal(screen.includes("cold-start capture"), false, "Interactive UI must omit subtitle copy.");
  assert.equal(screen.includes("###"), false, "Interactive UI must omit wave animation.");
  assert.equal(customColorEscape.test(screen), false, "Interactive UI must not emit custom ANSI colors.");

  const signoff = ui.signOff("https://example.com/", "off", "/tmp/out/report.html", [{ device: "desktop", ok: true, text: "TTFA 100 ms" }]);
  assert.match(signoff, /no-jev/u);
  assert.equal(signoff.includes("cold-start audit"), false);
  assert.match(signoff, /report\.html/u);
  assert.match(signoff, /\n\x1b\[2mtarget\x1b\[0m/u, "Sign-off must be left-aligned.");
  assert.equal(customColorEscape.test(signoff), false, "Sign-off must not emit custom ANSI colors.");

  const plainUi = createProcessUi({
    url: "https://example.com/",
    mode: "on",
    bothDevices: false,
    viewportLabel: "1440x900",
    primaryDevice: "desktop",
    plain: true,
    terminal,
  });
  assert.equal(plainUi.interactive, false);
});
