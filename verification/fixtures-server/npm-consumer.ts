import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Browser } from "playwright-core";
import type sharpNamespace from "sharp";
import { userModelPath } from "../../tooling/check.ts";

interface ConsumerReport {
  mode: string;
  saliencyModel: string;
  modelId: string;
  degradations: { code: string }[];
  frames: { timestampMs: number; source: string; focus?: { label: string } | null }[];
  viewport: { width: number; height: number };
  metrics: { pCLS: number; churn: number };
}

interface ExpectedArtifacts {
  mode: "off" | "on";
  saliencyModel: string;
  verifyHtml: boolean;
}

const exec = promisify(execFile);
const [consumer, output] = process.argv.slice(2);
assert.ok(consumer && output, "Supply an installed npm consumer directory and an audit evidence directory.");

const nodeBin = process.env.PIVOI_NODE_BIN ?? "node";
const nodeVersion = (await exec(nodeBin, ["-v"])).stdout.trim();
const consumerDir = resolve(consumer);
const root = resolve(consumerDir, "node_modules/@jimluo/pivoi");
const bin = resolve(consumerDir, "node_modules/.bin/pivoi");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name: string; version: string };
assert.equal(manifest.name, "@jimluo/pivoi");

const consumerRequire = createRequire(join(consumerDir, "package.json"));
const { chromium } = consumerRequire("playwright-core") as typeof import("playwright-core");
const sharp = consumerRequire("sharp") as typeof sharpNamespace;

const hasLiveKey = Boolean(process.env.JEV_API_KEY?.trim());
const hasMockEndpoint = Boolean(process.env.PIVOI_JEV_MOCK_ENDPOINT?.trim());
assert.ok(
  hasLiveKey || hasMockEndpoint,
  "Set JEV_API_KEY (or PIVOI_JEV_MOCK_ENDPOINT for offline local testing) to run the --jev-mode=ON E2E check.",
);

const noJevEnv: NodeJS.ProcessEnv = {
  ...process.env,
  JEV_API_KEY: "",
  PIVOI_JEV_MOCK_ENDPOINT: "",
  PIVOI_SUM_ONNX: "",
};
const browserPath = chromium.executablePath();
const marker = "ms-playwright";
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || browserPath.slice(0, browserPath.lastIndexOf(marker) + marker.length);
const cacheEnv: NodeJS.ProcessEnv = {
  ...noJevEnv, XDG_CACHE_HOME: resolve(output, "user-cache"), LOCALAPPDATA: resolve(output, "user-cache"),
  PLAYWRIGHT_BROWSERS_PATH: browserCache,
};
const cachedModel = userModelPath(cacheEnv);
await mkdir(dirname(cachedModel), { recursive: true });
await copyFile(fileURLToPath(new URL("saliency-probe.onnx", import.meta.url)), cachedModel);
const jevEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PIVOI_SUM_ONNX: "",
};
const cli = (args: string[], env: NodeJS.ProcessEnv = noJevEnv) =>
  exec(nodeBin, [bin, ...args], { env, cwd: consumerDir, timeout: 60_000 });

assert.equal((await cli(["--version"])).stdout.trim(), manifest.version);
assert.match((await cli(["--help"])).stdout, /--jev-mode=OFF\|ON/u);
const offlineCheck = (await cli(["check", "--plain"], noJevEnv)).stdout.trim();
const cachedCheck = (await cli(["check", "--plain"], cacheEnv)).stdout;
assert.match(cachedCheck, /sum \(onnx · cached\)/u);
assert.ok(cachedCheck.includes(cachedModel));
console.log(offlineCheck);
assert.match(offlineCheck, /chromium/u);
if (hasLiveKey) {
  const liveCheck = (await cli(["check", "--plain"], jevEnv)).stdout.trim();
  assert.match(liveCheck, /JEV_API_KEY.*exported/u);
}

async function assertReportHtmlUsable(browser: Browser, reportDir: string, report: ConsumerReport): Promise<void> {
  const context = await browser.newContext({
    offline: true,
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const errors: string[] = [];
  const external: string[] = [];
  const fileUrl = pathToFileURL(join(reportDir, "report.html")).href;
  try {
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url === fileUrl && route.request().isNavigationRequest()) return route.continue();
      external.push(url);
      return route.abort();
    });
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(fileUrl);

    async function assertVisibleState(): Promise<void> {
      await page.locator("#shot").evaluate(img => {
        if (!(img instanceof HTMLImageElement)) throw new Error("Expected captured #shot image.");
        return img.decode();
      });
      const state = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>("#stage");
        const shot = document.querySelector<HTMLImageElement>("#shot");
        const overlay = document.querySelector<SVGSVGElement>("#overlay");
        const timeline = document.querySelector<HTMLInputElement>("#timeline");
        const box = overlay?.viewBox?.baseVal;
        if (!stage || !shot || !overlay || !timeline || !box) throw new Error("Report viewer DOM missing.");
        const circles = [...overlay.querySelectorAll("circle")];
        const validCoordinates = circles.every(circle => {
          const cx = Number(circle.getAttribute("cx"));
          const cy = Number(circle.getAttribute("cy"));
          return Number.isFinite(cx) && Number.isFinite(cy) && cx >= 0 && cx <= box.width && cy >= 0 && cy <= box.height;
        });
        const chart = document.querySelector("#plot");
        const finite = [...overlay.querySelectorAll("*"), ...(chart?.querySelectorAll("*") ?? [])].every(node =>
          [...node.attributes].every(attribute => !/NaN|Infinity/u.test(attribute.value)),
        );
        return {
          mounted: shot.naturalWidth > 0 && stage.clientWidth > 0 && stage.clientHeight > 0,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          validCoordinates,
          finite,
          naturalWidth: shot.naturalWidth,
          naturalHeight: shot.naturalHeight,
          value: Number(timeline.value),
          label: document.getElementById("focus")?.textContent,
          time: document.getElementById("time")?.textContent,
        };
      });
      assert.equal(state.mounted, true, "Report screenshot and stage must mount.");
      assert.equal(state.overflow, false, "Report page must not overflow horizontally.");
      assert.equal(state.validCoordinates && state.finite, true, "Report SVG overlays must be finite.");
      assert.equal(state.naturalWidth, report.viewport.width);
      assert.equal(state.naturalHeight, report.viewport.height);
      const frame = report.frames[state.value];
      assert.ok(frame, "Timeline slider must point to a captured frame.");
      assert.equal(state.label, frame.focus?.label ?? "No focus observed");
      assert.equal(state.time, Math.round(frame.timestampMs).toLocaleString("en-US"));
      assert.deepEqual(errors, [], `Report viewer emitted errors: ${errors.join("; ")}`);
      assert.deepEqual(external, [], `Report viewer attempted external requests: ${external.join(", ")}`);
    }

    await assertVisibleState();
    if (report.frames.length > 1) {
      await page.locator("#timeline").fill(String(report.frames.length - 1));
      await page.locator("#timeline").dispatchEvent("input");
      await assertVisibleState();
    }
    for (const selector of ["#heat-switch", "#dom-switch", "#gaze-switch"]) {
      await page.locator(selector).click();
      await assertVisibleState();
    }
    const play = page.locator("#play");
    await play.click();
    if ((await play.textContent()) === "Pause") await play.click();
    await assertVisibleState();
  } finally {
    await context.close();
  }
}

async function assertUsableArtifacts(browser: Browser, reportDir: string, expected: ExpectedArtifacts): Promise<void> {
  assert.deepEqual((await readdir(reportDir)).sort(), ["data", "report.html"]);
  const audit = JSON.parse(await readFile(join(reportDir, "data", "report.json"), "utf8")) as {
    schemaVersion: string; devices: { desktop: { status: "ok"; report: ConsumerReport } };
  };
  assert.equal(audit.schemaVersion, "pivoi-report/3");
  assert.equal(audit.devices.desktop.status, "ok");
  const report = audit.devices.desktop.report;
  assert.equal(report.mode, expected.mode);
  assert.equal(report.saliencyModel, expected.saliencyModel, JSON.stringify(report.degradations));
  assert.deepEqual(report.degradations.filter(error => error.code.startsWith("SALIENCY_")), []);
  assert.ok(report.frames.length >= 2, `Expected >= 2 captured frames, got ${report.frames.length}.`);
  assert.equal(report.viewport.width, 640);
  assert.equal(report.viewport.height, 480);
  assert.ok(Number.isFinite(report.metrics.pCLS), "Expected finite pCLS metric.");
  assert.ok(Number.isFinite(report.metrics.churn), "Expected finite churn metric.");
  if (expected.mode === "off") {
    assert.equal(report.modelId, "local-saliency");
  } else {
    assert.match(report.modelId, /^jev-/u, `Expected Jev modelId, got ${report.modelId}`);
    assert.deepEqual(
      report.degradations.filter(error => error.code.startsWith("JEV_")),
      [],
      `Live Jev mode degraded instead of completing cleanly: ${JSON.stringify(report.degradations)}`,
    );
    assert.ok(
      report.frames.some(frame => frame.source === "live"),
      "Expected at least one frame arbitrated by live Jev.",
    );
  }

  const filmstrip = await sharp(join(reportDir, "data", "scanpath-filmstrip.png")).metadata();
  assert.equal(filmstrip.format, "png");
  assert.ok((filmstrip.width ?? 0) > 0 && (filmstrip.height ?? 0) > 0, "Expected valid filmstrip dimensions.");

  const statechart = await readFile(join(reportDir, "data", "desktop-statechart.mmd"), "utf8");
  assert.match(statechart, /stateDiagram/u);
  assert.match(statechart, /DONE/u);

  const trace = (await readFile(join(reportDir, "data", "desktop-state-trace.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(line => JSON.parse(line) as { phase: string; action: string });
  assert.ok(trace.length >= 4, "Expected non-trivial capture state trace.");
  assert.equal(trace.at(-1)?.phase, "DONE");
  assert.equal(trace.at(-1)?.action, "complete");

  if (expected.verifyHtml) {
    await assertReportHtmlUsable(browser, reportDir, report);
  }
}

const server = createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
  res.end(`<!doctype html><main style="padding:48px"><h1>Sample page</h1><button>Start</button></main>
    <script>setTimeout(() => {
      const banner = document.createElement("aside");
      banner.style = "position:fixed;inset:0 0 auto;height:140px;background:#b50020;color:white;font:32px sans-serif";
      banner.textContent = "New offer";
      document.body.append(banner);
    }, 450)</script>`);
});

const browser = await chromium.launch({ headless: true });
try {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const target = `127.0.0.1:${address.port}`;
  const runs: readonly {
    name: string;
    jevMode: "OFF" | "ON";
    mode: "off" | "on";
    saliency: string;
    file?: string;
    env: NodeJS.ProcessEnv;
    verifyHtml: boolean;
  }[] = [
    { name: "no-jev-heuristic", jevMode: "OFF", mode: "off", saliency: "heuristic", env: noJevEnv, verifyHtml: true },
    { name: "no-jev-sum-onnx", jevMode: "OFF", mode: "off", saliency: "sum", file: "saliency-probe.onnx", env: noJevEnv, verifyHtml: false },
    { name: "user-cache-sum-onnx", jevMode: "OFF", mode: "off", saliency: "sum", env: cacheEnv, verifyHtml: false },
    { name: "live-jev-heuristic", jevMode: "ON", mode: "on", saliency: "heuristic", env: jevEnv, verifyHtml: true },
  ];
  for (const spec of runs) {
    const out = resolve(output, spec.name);
    const model = spec.file ? ["--saliency", spec.saliency, "--model", fileURLToPath(new URL(spec.file, import.meta.url))] : [];
    await cli(
      [target, `--jev-mode=${spec.jevMode}`, "--viewport", "640x480", "--artifacts", "--plain", "--no-open", "--out", out, ...model],
      spec.env,
    );
    await assertUsableArtifacts(browser, out, {
      mode: spec.mode,
      saliencyModel: spec.saliency,
      verifyHtml: spec.verifyHtml,
    });
    console.log(`Node ${nodeVersion} · ${spec.name} · PASS · ${out}`);
  }
  const standaloneHtml = resolve(output, "standalone.html");
  await cli([target, "--jev-mode=OFF", "--viewport", "640x480", "--plain", "--no-open", "--out", standaloneHtml], noJevEnv);
  const htmlText = await readFile(standaloneHtml, "utf8");
  assert.ok(htmlText.includes("<title>Pivoi"), "Default output must be a standalone HTML report.");
  console.log(`Node ${nodeVersion} · standalone-html · PASS · ${standaloneHtml}`);
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
}
