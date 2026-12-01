import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { captureLimitMs, captureOptionsSchema, count } from "@pivoi/contracts";
import { createProcessUi } from "../../packages/07-cli/src/ui.ts";
import { parseArguments } from "../../packages/07-cli/src/args.ts";

const execFileAsync = promisify(execFile);

test("CLI-8 bare hosts acquire a canonical root path and retain paths and queries", () => {
  for (const [input, expected] of [
    ["example.com", "https://example.com/"], ["example.com/pricing?a=1", "https://example.com/pricing?a=1"],
    ["localhost:3000", "http://localhost:3000/"], ["127.0.0.1:8080", "http://127.0.0.1:8080/"],
    ["0.0.0.0:3000", "http://0.0.0.0:3000/"], ["app.localhost:5173/dev", "http://app.localhost:5173/dev"],
    [":3000", "http://localhost:3000/"], [":5173/app?a=1", "http://localhost:5173/app?a=1"],
  ] as const) {
    const command = parseArguments([input]);
    assert.ok(command.kind === "run");
    assert.equal(command.options.capture.url, expected);
  }
});

test("CLI-9 a consumer without working native dependencies gets a checklist and can set up hoisted Chromium", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pivoi-check-"));
  const modules = join(cwd, "node_modules");
  const pkg = join(modules, "@jimluo", "pivoi");
  const env: NodeJS.ProcessEnv = { ...process.env, PIVOI_SUM_ONNX: join(cwd, "model.onnx") };
  delete env.JEV_API_KEY;
  delete env.PIVOI_JEV_MOCK_ENDPOINT;
  const run = (...args: string[]) => spawnSync("node", [join(pkg, "dist/pivoi.mjs"), ...args], {
    cwd, env, encoding: "utf8", timeout: 10000,
  });
  try {
    await mkdir(join(pkg, "dist"), { recursive: true });
    for (const file of ["dist/pivoi.mjs", "package.json"]) {
      await copyFile(resolve(file), join(pkg, file));
    }
    await writeFile(join(cwd, ".env"), "JEV_API_KEY=dotenv-test-key\n");
    const missing = run("check", "--plain");
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /sharp[^\n]*missing/u);
    assert.match(missing.stdout, /playwright-core[^\n]*missing/u);
    assert.match(missing.stdout, /SETUP NEEDED/u);
    assert.match(missing.stdout, /JEV_API_KEY[^\n]*not set/u);
    assert.equal(run("--help").status, 0);

    const browser = join(cwd, "test-chromium");
    const writePackage = async (name: string, source: string) => {
      const dir = join(modules, name);
      await mkdir(dir);
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, type: "module",
        exports: { ".": "./index.js", "./package.json": "./package.json" }, bin: { [name]: "./cli.js" } }));
      await writeFile(join(dir, "index.js"), source);
    };
    await writePackage("sharp", 'export default { versions: { sharp: "fixture" } };');
    await writePackage("playwright-core", `export const chromium = { executablePath: () => ${JSON.stringify(browser)} };`);
    await writePackage("onnxruntime-node", 'throw Error("native library unavailable");');
    await writeFile(join(cwd, "model.onnx"), "");
    await writeFile(join(modules, "playwright-core/cli.js"), `
      import { writeFileSync } from "node:fs";
      import assert from "node:assert/strict";
      assert.deepEqual(process.argv.slice(2), ["install", "chromium"]);
      writeFileSync(${JSON.stringify(browser)}, "", { mode: 0o755 });
    `);
    const needsBrowser = run("check", "--plain");
    assert.equal(needsBrowser.status, 1);
    assert.ok(needsBrowser.stdout.includes("npx @jimluo/pivoi check --setup"));
    const setup = run("check", "--setup", "--plain");
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    assert.match(setup.stdout, /chromium[^\n]*installed/u);
    assert.match(setup.stdout, /saliency[^\n]*heuristic/u);
    assert.match(setup.stdout, /READY/u);
    assert.ok(setup.stdout.includes("npx @jimluo/pivoi example.com"));
    assert.doesNotMatch(run("check", "--setup").stderr, /Installing Chromium/u);
    const missingOrt = run("check", "--setup", "--with-model", "--plain");
    assert.equal(missingOrt.status, 1);
    assert.match(missingOrt.stdout, /onnxruntime-node[^\n]*missing/u);
    assert.doesNotMatch(missingOrt.stderr, /213 MB download/u);
    const missingModel = run("localhost:1234", "--model", join(cwd, "absent.onnx"), "--plain");
    assert.equal(missingModel.status, 1);
    assert.match(missingModel.stderr, /--model must point to a local ONNX file/u);
    assert.doesNotMatch(missingModel.stderr, /Starting cold capture/u);
    const live = run("localhost:1234", "--jev-mode=ON");
    assert.equal(live.status, 1);
    assert.match(live.stderr, /JEV_API_KEY is not set\.[\s\S]*export JEV_API_KEY="your-api-key"/u);
    assert.doesNotMatch(live.stderr, /Starting cold capture|dotenv-test-key/u);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("CLI-10 shrinking a running audit below 80x24 restores the terminal and switches progress to plain text", () => {
  let cols = 80, screen = "";
  let tick = () => {};
  const ui = createProcessUi({
    url: "https://example.com/", mode: "off", plain: false,
    bothDevices: true, primaryDevice: "desktop", viewportLabel: "1440x900",
    terminal: {
      isTTY: true, columns: () => count(cols), rows: () => count(24),
      write: value => { screen += value; },
      interval: (_ms, callback) => { tick = callback; return () => {}; },
      onInterrupt: () => () => {},
    },
  });
  ui.start();
  assert.ok(ui.interactive);
  cols = 79;
  tick();
  assert.equal(ui.interactive, false);
  ui.stop();
  assert.equal(screen.split("\x1b[?1049l").length, 2);
  assert.ok(screen.includes("\x1b[?25h"));
});

test("CLI-11 auditing a localhost dev server without --out writes a single standalone HTML report into ~/Downloads/pivoi", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pivoi-downloads-default-"));
  const home = join(workspace, "home");
  const cwd = join(workspace, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
      .end('<!doctype html><link rel="icon" href="data:,"><main><h1>Dev App</h1><button>Start</button></main>');
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const executable = chromium.executablePath();
    const marker = "ms-playwright";
    const markerIndex = executable.indexOf(marker);
    const browsersPath =
      process.env.PLAYWRIGHT_BROWSERS_PATH ??
      (markerIndex >= 0 ? executable.slice(0, markerIndex + marker.length) : undefined);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ...(browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath } : {}),
      JEV_API_KEY: "",
      PIVOI_SUM_ONNX: "",
    };
    const result = await execFileAsync(
      process.execPath,
      [resolve("dist/pivoi.mjs"), `:${address.port}`, "--viewport", "640x480", "--saliency", "heuristic", "--plain", "--no-open"],
      { cwd, env, encoding: "utf8", timeout: 20_000 },
    );
    assert.match(result.stdout, /Downloads[\\/]pivoi/u);
    const downloadsRoot = join(home, "Downloads", "pivoi");
    const entries = await readdir(downloadsRoot);
    assert.equal(entries.length, 1, `Expected one standalone HTML report under ${downloadsRoot}`);
    assert.match(entries[0]!, new RegExp(`^\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}_localhost-${address.port}_desktop-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.html$`, "u"));
    const reportPath = join(downloadsRoot, entries[0]!);
    assert.ok((await stat(reportPath)).isFile(), `Expected ${reportPath} to be a single file`);
    assert.ok((await stat(reportPath)).size > 0, `Expected non-empty HTML report at ${reportPath}`);
    assert.deepEqual(await readdir(cwd), [], "Auditing without --out must not pollute the project working directory.");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await rm(workspace, { recursive: true, force: true });
  }
}, 25_000);


test("CLI-13 retired commands, mode aliases and overlapping capture limits fail fast", () => {
  for (const args of [
    ["run", "https://example.com"],
    ["https://example.com", "--offline-jev"],
    ["https://example.com", "--jev-mode", "offline"],
    ["https://example.com", "--jev-mode", "live"],
    ["https://example.com", "--max-wait-for-load", "45000"],
  ]) assert.throws(() => parseArguments(args), args.join(" "));
  const command = parseArguments(["example.com", "--timeout", "45000"]);
  assert.ok(command.kind === "run");
  assert.equal(captureLimitMs(command.options.capture), 45_000);
  assert.equal(command.options.mode, "off");
  assert.equal(captureOptionsSchema.safeParse({ ...command.options.capture, maxWaitForLoadMs: 60000 }).success, false);
});
