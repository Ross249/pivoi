import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { count } from "@peek/contracts";
import { createProcessUi } from "../../packages/07-cli/src/ui.ts";
import { parseArguments } from "../../packages/07-cli/src/args.ts";

test("CLI-8 bare hosts acquire a canonical root path and retain paths and queries", () => {
  for (const [input, expected] of [
    ["example.com", "https://example.com/"], ["example.com/pricing?a=1", "https://example.com/pricing?a=1"],
    ["localhost:3000", "http://localhost:3000/"], ["127.0.0.1:8080", "http://127.0.0.1:8080/"],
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
  const env: NodeJS.ProcessEnv = { ...process.env, PEEK_SUM_ONNX: join(cwd, "model.onnx") };
  delete env.JEV_API_KEY;
  delete env.PEEK_JEV_MOCK_ENDPOINT;
  const run = (...args: string[]) => spawnSync("node", [join(pkg, "pivoi.mjs"), ...args], {
    cwd, env, encoding: "utf8", timeout: 10000,
  });
  try {
    await mkdir(join(pkg, "dist"), { recursive: true });
    for (const file of ["pivoi.mjs", "dist/pivoi.mjs", "package.json"]) {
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
    url: "https://example.com/", mode: "offline", plain: false, dark: false,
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
