import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "bun:test";
import { chromium } from "playwright-core";

const execFileAsync = promisify(execFile);
const fixedDateImport = `data:text/javascript,${encodeURIComponent(`
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : ["2026-11-27T01:05:03.000Z"]));
    }
  };
`)}`;

for (const artifacts of [false, true]) {
  test(`CLI-13 concurrent default ${artifacts ? "artifact folders" : "HTML files"} keep both audits`, async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pivoi-output-race-"));
    const home = join(workspace, "home");
    const cwd = join(workspace, "project");
    await mkdir(home);
    await mkdir(cwd);
    const pending: ServerResponse[] = [];
    const server = createServer((request, response) => {
      if (request.url !== "/") {
        response.writeHead(204).end();
        return;
      }
      pending.push(response);
      if (pending.length === 2) {
        for (const page of pending) {
          page.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
            .end('<!doctype html><link rel="icon" href="data:,"><main><h1>Concurrent audit</h1><button>Start</button></main>');
        }
      }
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      const executable = chromium.executablePath();
      const marker = "ms-playwright";
      const markerIndex = executable.indexOf(marker);
      const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
        ?? (markerIndex >= 0 ? executable.slice(0, markerIndex + marker.length) : undefined);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ...(browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath } : {}),
        JEV_API_KEY: "",
        PIVOI_SUM_ONNX: "",
      };
      const run = () => execFileAsync("node", [
        "--import", fixedDateImport, resolve("dist/pivoi.mjs"), `:${address.port}`,
        "--viewport", "320x200", "--saliency", "heuristic", "--plain", "--no-open",
        ...(artifacts ? ["--artifacts"] : []),
      ], { cwd, env, encoding: "utf8", timeout: 20_000 });
      const results = await Promise.allSettled([run(), run()]);
      assert.equal(pending.length, 2, "Both audits must begin capture before either can finish.");
      for (const result of results) {
        assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : "");
      }
      const downloads = join(home, "Downloads", "pivoi");
      const entries = await readdir(downloads);
      assert.equal(entries.length, 2, "Concurrent audits must have distinct default outputs.");
      for (const entry of entries) {
        const output = join(downloads, entry);
        const html = artifacts ? join(output, "report.html") : output;
        assert.ok((await stat(html)).isFile());
        assert.ok((await stat(html)).size > 0);
        if (artifacts) assert.ok((await stat(join(output, "data", "report.json"))).size > 0);
      }
      assert.deepEqual(await readdir(cwd), []);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await rm(workspace, { recursive: true, force: true });
    }
  }, 25_000);
}
