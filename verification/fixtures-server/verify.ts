import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { auditReportSchema, type DeviceReport } from "@pivoi/contracts";
import { CaptureProtocol } from "@pivoi/orchestrator";
import { autoPruneRunDir, formatBytes } from "../../tooling/clean-artifacts.ts";
import { fixtures } from "./scenes.ts";
import { startFixtures } from "./server.ts";

interface Options {
  cli: string[];
  cassettes: string;
  fast?: boolean;
}

interface FixtureCheck {
  name: string;
  exitCode: number;
  durationMs: number;
  error?: string;
}

const checks: Record<string, (report: DeviceReport, directory: string) => void | Promise<void>> = {
  "01-clean-baseline"(report) {
    const { metrics } = report;
    assert.equal(metrics.pCLS, 0);
    assert.equal(metrics.hijackCount, 0);
    assert.ok(metrics.churn <= 1.15);
    assert.ok(metrics.TTFA !== null && metrics.TTFA <= 400, `TTFA = ${metrics.TTFA}`);
    assert.equal(report.captureEnd, "QUIET");
    assert.ok(["#hero-cta", "#hero-title"].includes(report.frames.at(-1)?.focus?.selector ?? ""), "Expected a grounded hero focus.");
  },
  "02-focal-cls-hijack"(report) {
    assert.ok(report.metrics.pCLS >= 0.08, `pCLS = ${report.metrics.pCLS}, raw = ${report.metrics.rawCLS}`);
    assert.ok(report.metrics.hijackCount >= 1);
    assert.equal(report.hijacks[0]?.selector, "#promo-banner");
    assert.equal(report.hijacks[0]?.category, "CLS_HIJACK");
  },
  "03-below-fold-cls-noise"(report) {
    assert.ok(report.metrics.rawCLS > 0);
    assert.ok(report.metrics.pCLS <= 0.01);
    assert.equal(report.metrics.hijackCount, 0);
  },
  "04-fout-font-flash"(report) {
    assert.ok(report.captureEvents.some(event => event.kind === "FONT_SWAP"), "Font loading did not produce a swap event.");
    const event = report.anomalies.find(event => event.code === "FONT_SWAP" && event.selector === "#font-title");
    assert.ok(event, "Expected a font swap and text reflow anomaly on #font-title.");
    assert.ok((report.frames.find(frame => frame.frameId === event.frameId)?.pixelChange ?? 0) >= 0.008);
  },
  "05-skeleton-morph-mismatch"(report) {
    const event = report.anomalies.find(event => event.code === "SKELETON_TOPOLOGY_MISMATCH");
    assert.ok(event, "Expected an entropy jump and a skeleton topology anomaly.");
    assert.ok(event.timestampMs >= 650 && event.timestampMs <= 1150);
    assert.ok(event.magnitude >= 0.35);
  },
  "06-corner-motion-magnet"(report) {
    assert.ok(report.hijacks.some(event => event.category === "PERIPHERAL_MOTION_DISTRACTION" && event.selector === "#help-bubble"),
      "Expected a grounded peripheral motion hijack.");
    assert.ok(report.frames.some(frame => frame.motionPeak >= 0.22 && frame.focus?.selector === "#help-bubble"));
    assert.ok(report.findings.some(f => f.code === "PERIPHERAL_ANIMATION_DISTRACTION" && f.culpritSelector === "#help-bubble"));
  },
  "07-dead-gaze-unhydrated"(report) {
    assert.ok(report.metrics.focalDeadGazeMs >= 750, `Hydration window = ${report.metrics.focalDeadGazeMs}`);
    assert.equal(report.metrics.focalDeadGazeSelector, "#buy-now");
    assert.ok(report.captureEvents.some(event => event.kind === "HYDRATED" && event.evidence === "listener" && event.selector === "#buy-now"));
    const task = report.captureEvents.find(event => event.kind === "LONG_TASK" && event.durationMs >= 850);
    assert.ok(task?.kind === "LONG_TASK");
    assert.ok(report.readyAtMs !== undefined && report.readyAtMs >= task.timestampMs + task.durationMs + 1130);
    assert.deepEqual(report.findings.map(f => f.code), ["HYDRATION_DEAD_GAZE"]);
  },
  "09-rapid-first-paint"(report) {
    assert.ok(report.frames.length >= 2);
    assert.ok(report.frames.every((frame, index) => !index || frame.timestampMs > (report.frames[index - 1]?.timestampMs ?? 0)));
  },
  "08-chaos-resilience"(report) {
    assert.ok(report.degradations.some(error => error.code === "JEV_UNAVAILABLE_LOCAL_FALLBACK"));
    assert.ok(report.degradations.some(error => error.code === "CAPTURE_RESOURCE_ERROR"));
  },
  "10-section-discontinuity"(report) {
    assert.ok(report.anomalies.some(event => event.code === "SECTION_COLOR_DISCONTINUITY" && event.magnitude >= 18),
      "Expected a Lab color discontinuity >= 18.");
    assert.ok(report.anomalies.some(event => event.code === "SECTION_SPACING_DISCONTINUITY" && event.magnitude >= 35),
      "Expected a section spacing discontinuity >= 35px.");
    assert.equal(report.findings.some(f => f.code === "PERIPHERAL_ANIMATION_DISTRACTION"), false);
  },
  async "12-portrait-filmstrip"(report, directory) {
    assert.equal(report.viewport.width, 412);
    assert.equal(report.viewport.height, 839);
    const { data, info } = await sharp(join(directory, "data", "scanpath-filmstrip.png")).removeAlpha().raw()
      .toBuffer({ resolveWithObject: true });
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let y = 0; y < 236; y++) {
      for (let x = info.width - 272; x < info.width - 12; x++) {
        const offset = (y * info.width + x) * info.channels;
        if (data[offset]! >= 130 || data[offset + 1]! >= 90 || data[offset + 2]! <= 130) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
    const width = right - left + 1, height = bottom - top + 1;
    assert.ok(height >= 35 && Math.abs(width - height) <= 2, `A rendered square cannot be stretched: ${width}×${height}`);
  },
  async "13-loading-overlay"(report) {
    assert.equal(report.captureEnd, "READY_WINDOW");
    assert.ok(report.readyAtMs !== undefined && report.readyAtMs >= 8500);
    assert.ok(report.ttiMs >= report.readyAtMs + 2990 && report.ttiMs < report.readyAtMs + 3400);
    assert.ok(report.frames.filter(frame => frame.phase === "loading").length <= 4);
    assert.ok(report.frames.filter(frame => frame.phase === "ready").length >= 10);
    const lastLoading = report.frames.filter(frame => frame.phase === "loading").at(-1)!;
    const corner = await sharp(Buffer.from(lastLoading.screenshot, "base64"))
      .extract({ left: 5, top: 5, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.deepEqual([...corner], [17, 43, 66], "The last loading milestone must still show the overlay.");
    assert.ok(report.frames.some(frame => frame.timestampMs > report.readyAtMs! && frame.dom?.nodes.some(node => node.selector === "#hud")));
    assert.equal(report.findings.some(f => f.code === "PERIPHERAL_ANIMATION_DISTRACTION"), false);
  },
  async "14-device-cold-starts"(desktop, directory) {
    assert.deepEqual((await readdir(directory)).sort(), ["data", "report.html"]);
    const bundle = auditReportSchema.parse(JSON.parse(await readFile(join(directory, "data", "report.json"), "utf8")));
    assert.ok(bundle.devices.desktop?.status === "ok");
    assert.ok(bundle.devices.mobile?.status === "ok");
    const mobile = bundle.devices.mobile.report;
    for (const [report, expected, width, height] of [
      [desktop, "Cold desktop HUD", 1440, 900], [mobile, "Cold touch HUD", 412, 839],
    ] as const) {
      assert.deepEqual(report.viewport, { width, height });
      assert.equal(report.device, report === desktop ? "desktop" : "mobile");
      assert.ok(report.frames.some(frame => frame.dom?.nodes.some(node => node.label === expected)));
      assert.equal(report.captureEnd, "QUIET");
      const image = await sharp(Buffer.from(report.frames.at(-1)!.screenshot, "base64")).metadata();
      assert.deepEqual([image.width, image.height], [width, height]);
    }
    const html = await readFile(join(directory, "report.html"), "utf8");
    assert.ok(html.includes("Cold desktop HUD") && html.includes("Cold touch HUD"));
    assert.equal(bundle.summary.desktop?.status, "ok");
    assert.equal(bundle.summary.mobile?.status, "ok");
    const combinedFilmstrip = await sharp(join(directory, "data", "scanpath-filmstrip.png")).metadata();
    assert.equal(combinedFilmstrip.format, "png");
    assert.ok((combinedFilmstrip.height ?? 0) > 400, "Combined desktop + mobile filmstrip must stack both devices.");
    const mobileTrace = (await readFile(join(directory, "data", "mobile-state-trace.jsonl"), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as unknown);
    assert.deepEqual(CaptureProtocol.validate(mobileTrace), { ok: true, value: "DONE" });
  },
  "15-always-animating"(report) {
    assert.equal(report.captureEnd, "READY_WINDOW");
    assert.ok(report.readyAtMs !== undefined && report.ttiMs === report.readyAtMs + 3000);
    assert.ok(report.frames.filter(frame => frame.phase === "loading").length <= 6);
    assert.ok(report.frames.filter(frame => frame.phase === "ready").length >= 9);
    assert.equal(report.findings.some(f => f.code === "PERIPHERAL_ANIMATION_DISTRACTION"), false);
  },
  "16-stalled-image"(report) {
    assert.equal(report.captureEnd, "QUIET");
    assert.ok(report.readyAtMs !== undefined && report.readyAtMs >= 3000 && report.ttiMs < 6000);
    assert.ok(report.frames.some(frame => frame.dom?.nodes.some(node => node.selector === "#stalled-image-hero")));
  },
  "17-delayed-stylesheet"(report) {
    assert.equal(report.captureEnd, "QUIET");
    const fcp = report.captureEvents.find(event => event.kind === "FIRST_PAINT");
    assert.ok(fcp && fcp.timestampMs >= 8300 && report.readyAtMs !== undefined && report.readyAtMs >= fcp.timestampMs);
    assert.ok(report.frames.some(frame => frame.dom?.nodes.some(node => node.selector === "#slow-hero")));
  },
  "18-unsized-hero-image"(report) {
    assert.deepEqual(report.findings.map(f => [f.code, f.culpritSelector, f.victimSelector]), [
      ["UNSIZED_MEDIA_SHIFT", "#hero-image", "#primary-cta"],
    ]);
  },
  "19-injected-top-banner"(report) {
    assert.deepEqual(report.findings.map(f => [f.code, f.culpritSelector, f.victimSelector]), [
      ["INJECTED_CONTENT_HIJACK", "#promo-banner", "#primary-cta"],
    ]);
  },
  "20-long-task-dead-gaze"(report) {
    assert.deepEqual(report.findings.map(f => [f.code, f.culpritSelector, f.victimSelector]), [
      ["HYDRATION_DEAD_GAZE", null, "#primary-cta"],
    ]);
    assert.ok(report.captureEvents.some(e => e.kind === "LONG_TASK" && e.durationMs >= 340));
    assert.match(report.findings[0]!.explanation, /task/u);
  },
};
const offlineReplay = "11-offline-audit-replay";

export function runCli(cli: readonly string[], args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const deadline = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", value => { stdout += String(value); });
    child.stderr.on("data", value => { stderr += String(value); });
    child.on("error", error => { clearTimeout(deadline); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(deadline);
      if (signal) reject(new Error(`Pivoi exceeded the fixture deadline or was terminated by ${signal}. ${stderr}`));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function verifyOfflineReplay(destination: string, cli: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const server = await startFixtures();
  const cassettes = join(destination, "cassettes");
  const liveDir = join(destination, "live");
  const replayDir = join(destination, "replay");
  const args = [`${server.origin}/fixtures/${offlineReplay}`, "--saliency", "heuristic",
    "--cassettes", cassettes, "--artifacts", "--no-open"];
  try {
    const live = await runCli(cli, [...args, "--viewport", "412x839", "--jev-mode", "on", "--record", "--out", liveDir],
      { ...env, PIVOI_JEV_MOCK_ENDPOINT: `${server.origin}/jev?ok=1` }, 10_000);
    assert.equal(live.code, 0, live.stderr);
  } finally {
    await server.close();
  }
  const read = async (directory: string) => {
    const audit = auditReportSchema.parse(JSON.parse(await readFile(join(directory, "data", "report.json"), "utf8")));
    const entry = audit.devices.desktop;
    assert.ok(entry?.status === "ok");
    return entry.report;
  };
  const recorded = await read(liveDir);
  assert.ok(recorded.frames.some(frame => frame.source === "live" && frame.focus && frame.confidence > 0.75),
    "Expected live, calibrated fixture focus.");
  assert.ok(recorded.frames.some(frame => frame.dom?.nodes.some(node => node.label === "The evening edition")),
    "Expected the dynamic update to be recorded.");
  const offline = { ...env, PLAYWRIGHT_BROWSERS_PATH: join(destination, "no-browsers") };
  const replay = await runCli(cli, [...args, "--viewport", "412x839", "--jev-mode", "replay", "--out", replayDir], offline, 10_000);
  assert.equal(replay.code, 0, replay.stderr);
  assert.deepEqual(await read(replayDir), {
    ...recorded, mode: "replay",
    frames: recorded.frames.map(frame => ({ ...frame, source: frame.source === "live" ? "replay" : frame.source })),
  });
  assert.ok(recorded.favicon, "Record the website icon so it can be rendered during offline replay.");
  const icon = Buffer.from(recorded.favicon.slice("data:image/png;base64,".length), "base64");
  const center = await sharp(icon).extract({ left: 32, top: 32, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.deepEqual([...center], [237, 240, 247], "Use the icon pixels served by the audited site.");
  const html = await readFile(join(replayDir, "report.html"), "utf8");
  assert.ok(html.includes(`src="${recorded.favicon}"`), "Embed the captured icon in the offline report header.");
  const trace = (await readFile(join(replayDir, "data", "desktop-state-trace.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(CaptureProtocol.validate(trace), { ok: true, value: "DONE" });
  const missing = await runCli(cli,
    [...args, "--viewport", "413x839", "--jev-mode", "replay", "--out", join(destination, "missing")], offline, 10_000);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /CAPTURE_CASSETTE_MISS/u);
  const differentDeadline = await runCli(cli,
    [...args, "--viewport", "412x839", "--max-wait-for-fcp", "13000", "--jev-mode", "replay",
      "--out", join(destination, "different-deadline")], offline, 10_000);
  assert.equal(differentDeadline.code, 1);
  assert.match(differentDeadline.stderr, /CAPTURE_CASSETTE_MISS/u);
  const captures = join(cassettes, "captures");
  const [file, ...extras] = await readdir(captures);
  assert.ok(file && extras.length === 0);
  const invalidCassettes = join(destination, "invalid-cassettes");
  await mkdir(join(invalidCassettes, "captures"), { recursive: true });
  await writeFile(join(invalidCassettes, "captures", file), JSON.stringify({ key: file.slice(0, -5), bundle: null }));
  const invalid = await runCli(cli, [
    `${server.origin}/fixtures/${offlineReplay}`, "--viewport", "412x839", "--saliency", "heuristic",
    "--cassettes", invalidCassettes, "--jev-mode", "replay", "--artifacts", "--no-open", "--out", join(destination, "invalid"),
  ], offline, 10_000);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /CAPTURE_CASSETTE_INVALID/u);
}

async function verifyFixtures(destination: string, options: Options): Promise<boolean> {
  await mkdir(destination, { recursive: true });
  const server = await startFixtures();
  const run: FixtureCheck[] = [];
  const selected = Object.keys(fixtures).filter(name => name !== offlineReplay).slice(0, options.fast ? 3 : undefined);
  selected.push("01-cassette-replay");
  if (!options.fast) selected.push("08-chaos-timeout", offlineReplay);
  const env: NodeJS.ProcessEnv = { ...process.env, JEV_API_KEY: "", PIVOI_JEV_MOCK_ENDPOINT: "" };
  try {
    for (const name of selected) {
      const start = performance.now();
      const timeout = name === "08-chaos-timeout";
      const replay = name === "01-cassette-replay";
      const fixture = timeout ? "08-chaos-resilience" : replay ? "01-clean-baseline" : name;
      const mock = fixture === "08-chaos-resilience";
      const directory = join(destination, name);
      let code = 1;
      try {
        if (name === offlineReplay) {
          await verifyOfflineReplay(directory, options.cli, env);
          run.push({ name, exitCode: 0, durationMs: Math.round(performance.now() - start) });
          process.stdout.write(`PASS ${name} · capture and calibrated Jev replay without Chromium or fixture server\n`);
          continue;
        }
        const child = await runCli(options.cli, [
          `${replay ? "https://pivoi-fixtures.test" : server.origin}/fixtures/${fixture}`,
          ...(fixture === "14-device-cold-starts" ? [] : ["--viewport", fixture === "12-portrait-filmstrip" ? "412x839" : "1440x900"]),
          "--saliency", "heuristic",
          "--jev-mode", mock ? "ON" : replay ? "replay" : "OFF", "--artifacts", "--out", directory,
          ...(replay ? ["--cassettes", options.cassettes, "--timeout", "8000"] : []),
        ], replay ? { ...env, PLAYWRIGHT_BROWSERS_PATH: join(destination, "no-browsers") }
          : mock ? { ...env, PIVOI_JEV_MOCK_ENDPOINT: `${server.origin}/jev?hang=${Number(timeout)}` } : env,
           ["13-loading-overlay", "17-delayed-stylesheet"].includes(fixture) ? 20_000 : 10_000);
        code = child.code;
        assert.equal(code, 0, child.stderr || "CLI failed");
        if (fixture === "13-loading-overlay") {
          assert.match(child.stderr, /Loading · .*overlay/u);
          assert.match(child.stderr, /Loading · .*\/ 60s/u);
          assert.doesNotMatch(child.stderr, /extended to/u);
          assert.match(child.stderr, /Ready · observing/u);
          assert.match(child.stderr, /Scoring \d+ frames · READY_WINDOW/u);
        }
        const parsedFile = auditReportSchema.parse(JSON.parse(await readFile(join(directory, "data", "report.json"), "utf8")));
        const device = parsedFile.devices.desktop ? "desktop" : "mobile";
        const entry = parsedFile.devices[device];
        assert.ok(entry?.status === "ok");
        const report = entry.report;
        const traceName = `${device}-state-trace.jsonl`;
        const trace = (await readFile(join(directory, "data", traceName), "utf8")).trim().split("\n").map(line => JSON.parse(line) as unknown);
        assert.deepEqual(CaptureProtocol.validate(trace), { ok: true, value: "DONE" });
        assert.ok(report.frames.some(frame => frame.candidates.length && !frame.staleDom), "Expected aligned DOM evidence.");
        const check = checks[fixture];
        assert.ok(check, `Missing assertions for ${fixture}`);
        await check(report, directory);
        if (replay) assert.ok(report.frames.some(frame => frame.source === "replay"));
        if (timeout) assert.ok(report.degradations.some(error => error.code === "JEV_TIMEOUT_FALLBACK_USED"));
        run.push({ name, exitCode: 0, durationMs: Math.round(performance.now() - start) });
        process.stdout.write(`PASS ${name} · ${child.stdout.split("\n")[1] ?? ""}\n`);
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        run.push({ name, exitCode: code || 1, durationMs: Math.round(performance.now() - start), error: diagnostic });
        process.stderr.write(`FAIL ${name} · ${diagnostic}\n`);
      }
    }
    const reference = join(destination, "02-focal-cls-hijack");
    if (run.find(item => item.name === "02-focal-cls-hijack" && item.exitCode === 0)) {
      await Promise.all([
        copyFile(join(reference, "report.html"), join(destination, "report.html")),
        ...["scanpath-filmstrip.png", "statechart.mmd", "state-trace.jsonl"]
          .map(file => copyFile(join(reference, "data", file === "scanpath-filmstrip.png" ? file : `desktop-${file}`), join(destination, file))),
      ]);
    }
    if (!options.fast) {
      const budgetStart = performance.now();
      try {
        const budgetDir = join(destination, "02-budget-exit-code");
        const budget = await runCli(options.cli, [
          `${server.origin}/fixtures/02-focal-cls-hijack`, "--viewport", "1440x900", "--saliency", "heuristic",
          "--jev-mode=OFF", "--max-pcls", "0.01", "--artifacts", "--no-open", "--out", budgetDir,
        ], env, 10_000);
        assert.equal(budget.code, 2, `Expected budget exit code 2, got ${budget.code}. ${budget.stderr}`);
        assert.match(budget.stderr, /Budget exceeded/u);
        auditReportSchema.parse(JSON.parse(await readFile(join(budgetDir, "data", "report.json"), "utf8")));
        run.push({ name: "02-budget-exit-code", exitCode: 0, durationMs: Math.round(performance.now() - budgetStart) });
        process.stdout.write("PASS 02-budget-exit-code · exit 2 with written report\n");
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        run.push({ name: "02-budget-exit-code", exitCode: 1, durationMs: Math.round(performance.now() - budgetStart), error: diagnostic });
        process.stderr.write(`FAIL 02-budget-exit-code · ${diagnostic}\n`);
      }

      const diffStart = performance.now();
      try {
        const diffed = await runCli(options.cli, [
          "diff", join(destination, "01-clean-baseline", "report.html"), join(reference, "report.html"),
        ], env, 5_000);
        assert.equal(diffed.code, 0, diffed.stderr || "CLI diff failed");
        const delta = JSON.parse(diffed.stdout);
        assert.ok(delta.desktop.pCLS.delta >= 0.08, `Expected pCLS regression delta >= 0.08, got ${delta.desktop.pCLS.delta}`);
        assert.ok(delta.desktop.hijackCount.delta >= 1, `Expected hijack delta >= 1, got ${delta.desktop.hijackCount.delta}`);
        run.push({ name: "01-02-cli-diff", exitCode: 0, durationMs: Math.round(performance.now() - diffStart) });
        process.stdout.write("PASS 01-02-cli-diff · regression delta verified\n");
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        run.push({ name: "01-02-cli-diff", exitCode: 1, durationMs: Math.round(performance.now() - diffStart), error: diagnostic });
        process.stderr.write(`FAIL 01-02-cli-diff · ${diagnostic}\n`);
      }
    }
  } finally {
    await server.close();
    await writeFile(join(destination, "fixtures.json"), JSON.stringify(run, null, 2) + "\n");
  }
  return run.every(item => item.exitCode === 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const destination = resolve(process.argv[2] ?? join("artifacts", "verify", `fixtures-${Date.now()}-${process.pid}`));
  const ok = await verifyFixtures(destination, {
    cli: [resolve("dist/pivoi.mjs")], cassettes: resolve("verification/cassettes"), fast: process.argv[3] === "fast",
  });
  process.exitCode = ok ? 0 : 1;
  if (!process.env.PIVOI_VERIFY_DIR) {
    const pruned = await autoPruneRunDir({
      categoryDir: resolve("artifacts", "verify"),
      categoryName: "verify",
      artifactsRoot: resolve("artifacts"),
      currentRunDir: destination,
    });
    if (pruned.removed.length > 0) {
      process.stdout.write(
        `Pruned ${pruned.removed.length} old verify artifact(s) (${formatBytes(pruned.bytesReclaimed)} reclaimed).\n`,
      );
    }
  }
}
