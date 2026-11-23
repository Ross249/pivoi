import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import {
  arbiterChoiceSchema, captureBundleSchema, captureFcpLimitMs, captureLimitMs, count, failure, frameSchema, saliencyFrameSchema, score,
  success, timestampMs, type ArbiterPort, type CapturePort, type Clock, type MathPort, type SaliencyPort,
} from "@peek/contracts";
import { parseArguments } from "./src/args.ts";
import { main } from "./src/index.ts";
import { progressPrinter } from "./src/progress.ts";

test("CLI-1 parseArguments handles valid commands and rejects conflicting or malformed flags", () => {
  assert.deepEqual(parseArguments([]), { kind: "help" });
  assert.deepEqual(parseArguments(["--help"]), { kind: "help" });
  assert.deepEqual(parseArguments(["--version"]), { kind: "version" });
  assert.deepEqual(parseArguments(["diff", "a.json", "b.json"]), { kind: "diff", baseline: "a.json", current: "b.json" });
  assert.deepEqual(parseArguments(["self-verify", "--suite", "full", "--out", "./out"]), {
    kind: "self-verify", suite: "full", directory: "./out",
  });
  const replay = parseArguments(["run", "https://example.test/", "--jev-mode", "replay", "--recapture"]);
  assert.ok(replay.kind === "run" && replay.options.recapture);
  assert.equal(replay.options.filterTailNoise, false);
  assert.equal(replay.options.attentionDecay, false);
  assert.equal(captureLimitMs(replay.options.capture), 60_000);
  assert.equal(captureFcpLimitMs(replay.options.capture), 15_000);
  assert.equal(replay.options.bothDevices, true);

  const optedIn = parseArguments(["run", "https://example.test/", "--filter-tail-noise", "--attention-decay"]);
  assert.ok(optedIn.kind === "run" && optedIn.options.filterTailNoise && optedIn.options.attentionDecay);

  const shorthand = parseArguments(["https://example.test/", "--viewport=1280x720", "--throttle", "4g",
    "--offline-jev", "--saliency", "heuristic", "--no-open", "--max-pcls", "0.08", "--max-hijacks", "0"]);
  assert.equal(shorthand.kind, "run");
  if (shorthand.kind === "run") {
    assert.equal(shorthand.options.capture.viewport.width, 1280);
    assert.equal(shorthand.options.bothDevices, false);
    assert.equal(shorthand.options.capture.throttle, "4g");
    assert.equal(captureLimitMs(shorthand.options.capture), 60_000);
    assert.equal(captureFcpLimitMs(shorthand.options.capture), 20_000);
    assert.equal(shorthand.options.mode, "offline");
    assert.equal(shorthand.options.open, false);
    assert.equal(shorthand.options.budgets.pCLS, 0.08);
    assert.equal(shorthand.options.budgets.hijackCount, 0);
  }
  const explicitTimeout = parseArguments(["run", "https://example.test/", "--throttle", "4g", "--timeout", "5000"]);
  assert.ok(explicitTimeout.kind === "run" && explicitTimeout.options.capture.timeoutMs === 5000);
  assert.equal(captureFcpLimitMs(explicitTimeout.options.capture), 5000);
  const configured = parseArguments(["run", "https://example.test/", "--max-wait-for-load", "45000", "--max-wait-for-fcp=12000"]);
  assert.equal(configured.kind, "run");
  assert.equal(captureLimitMs(configured.options.capture), 45_000);
  assert.equal(captureFcpLimitMs(configured.options.capture), 12_000);
  const override = parseArguments(["run", "https://example.test/", "--max-wait-for-load", "45000", "--max-wait-for-fcp", "11000", "--timeout", "8000"]);
  assert.equal(override.kind, "run");
  assert.equal(captureLimitMs(override.options.capture), 8000);
  assert.equal(captureFcpLimitMs(override.options.capture), 8000);
  const manual = parseArguments(["run", "https://example.test/", "--wait-hidden", ".spinner"]);
  assert.ok(manual.kind === "run");
  assert.deepEqual(manual.options.capture.wait, { state: "hidden", selector: ".spinner" });
  for (const ms of [500, 120_000]) {
    const run = parseArguments(["run", "https://example.test/", "--timeout", String(ms)]);
    assert.ok(run.kind === "run" && run.options.capture.timeoutMs === ms);
  }

  for (const invalid of [
    ["unknown"],
    ["run"],
    ["run", "https://example.test/", "--viewport", "bad"],
    ["run", "https://example.test/", "--wait-hidden", ".spinner", "--wait-for", "#hud"],
    ["run", "https://example.test/", "--offline-jev", "--jev-mode", "live"],
    ["run", "https://example.test/", "--open", "--no-open"],
    ["run", "https://example.test/", "--record"],
    ["run", "https://example.test/", "--recapture"],
    ["run", "https://example.test/", "--saliency", "heuristic", "--model", "sum.onnx"],
    ["run", "https://example.test/", "--max-hijacks", "1.5"],
    ["run", "https://example.test/", "--out", "a", "--out", "b"],
    ["run", "https://example.test/", "--max-wait-for-load", "499"],
    ["run", "https://example.test/", "--max-wait-for-fcp", "120001"],
    ["diff", "only-one.json"],
    ["diff", "a.json", "b.json", "--attention-decay"],
    ["self-verify", "--suite", "invalid"],
    ["self-verify", "--filter-tail-noise"],
    ["review", "--port", "99999"],
    ["review", "--attention-decay"],
  ]) {
    assert.throws(() => parseArguments(invalid), invalid.join(" "));
  }
});

test("CLI-4 a mobile-only budget miss or runtime error is attributed to mobile and preserves desktop evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "peek-device-budgets-"));
  try {
    const desktop = await makeMockPorts();
    const over = await makeMockPorts({ pCLS: 0.2 });
    for (const fail of [false, true]) {
      const out = join(root, fail ? "partial" : "budget");
      let stderr = "", opened = 0;
      const code = await main(["run", "https://example.test", "--out", out, "--open", "--max-pcls", "0.1"], {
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
      assert.ok((await stat(join(out, "report.json"))).size);
      assert.ok((await stat(join(out, fail ? "mobile/error.json" : "mobile/scanpath-filmstrip.png"))).size);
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
        source: "rule", degradations: [],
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
      shifts: [],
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
  const root = await mkdtemp(join(tmpdir(), "peek-cli-"));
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

    const okDir = join(root, "ok");
    const passed = await run(["run", "https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-pcls", "0.08", "--max-ttfa", "400", "--max-hijacks", "0", "--max-churn", "1.15", "--out", okDir]);
    assert.equal(passed.code, 0, passed.stderr);
    assert.ok((await stat(join(okDir, "report.json"))).size > 0);

    const overPclsDir = join(root, "over-pcls");
    const overPcls = await run(["run", "https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-pcls", "0.05", "--out", overPclsDir], { pCLS: 0.12 });
    assert.equal(overPcls.code, 2);
    assert.match(overPcls.stderr, /Budget exceeded/u);
    assert.ok((await stat(join(overPclsDir, "report.html"))).size > 0);
    assert.ok((await stat(join(overPclsDir, "scanpath-filmstrip.png"))).size > 0);

    const nullTtfaDir = join(root, "null-ttfa");
    const nullTtfa = await run(["run", "https://example.test/", "--saliency", "heuristic", "--no-open",
      "--max-ttfa", "400", "--out", nullTtfaDir], { TTFA: null });
    assert.equal(nullTtfa.code, 2, "Unobserved TTFA must fail --max-ttfa with exit code 2.");
    assert.match(nullTtfa.stderr, /TTFA unobserved/u);

    const diffed = await run(["diff", join(okDir, "report.json"), join(overPclsDir, "report.json")]);
    assert.equal(diffed.code, 0, diffed.stderr);
    const delta = JSON.parse(diffed.stdout);
    assert.ok(Math.abs(delta.pCLS.delta - 0.12) < 1e-9);
    assert.equal(delta.TTFA.delta, 0);

    const nullDiff = await run(["diff", join(okDir, "report.json"), join(nullTtfaDir, "report.json")]);
    assert.equal(nullDiff.code, 0);
    assert.equal(JSON.parse(nullDiff.stdout).TTFA.delta, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI-3 main returns exit code 1 and writes failure diagnostics when runAudit aborts", async () => {
  const root = await mkdtemp(join(tmpdir(), "peek-cli-fail-"));
  try {
    const out = join(root, "failed");
    let stderr = "";
    const ports = await makeMockPorts({ failCapture: true });
    const code = await main(["run", "https://example.test/", "--saliency", "heuristic", "--no-open", "--out", out], {
      version: "0.2.0",
      directory: () => out,
      ports: () => ports,
      stdout: () => {},
      stderr: v => { stderr += v; },
      open: async () => success(true),
      review: async () => 0,
      verify: async () => 0,
    });
    assert.equal(code, 1);
    assert.match(stderr, /TARGET_GONE/u);
    const errorFile = JSON.parse(await readFile(join(out, "error.json"), "utf8"));
    assert.equal(errorFile.code, "TARGET_GONE");
    assert.ok((await stat(join(out, "statechart.mmd"))).size > 0);
    assert.ok((await stat(join(out, "state-trace.jsonl"))).size > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI-5 progressPrinter reports the fixed total limit and omits empty loading reasons", () => {
  const capture = parseArguments(["run", "https://example.test/"]);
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
