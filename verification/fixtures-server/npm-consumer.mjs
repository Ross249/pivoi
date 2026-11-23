import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const [consumer, output] = process.argv.slice(2);
assert.ok(consumer && output, "Supply an installed npm consumer directory and an audit evidence directory.");
const root = resolve(consumer, "node_modules/@jimluo/pivoi");
const bin = resolve(consumer, "node_modules/.bin/pivoi");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.equal(manifest.name, "@jimluo/pivoi");
const env = { ...process.env, JEV_API_KEY: "", PIVOI_SUM_ONNX: "", PIVOI_UMSI_ONNX: "" };
const cli = args => exec(process.execPath, [bin, ...args], { env, cwd: consumer, timeout: 45000 });

assert.equal((await cli(["--version"])).stdout.trim(), manifest.version);
assert.match((await cli(["--help"])).stdout, /--jev-mode=OFF\|ON/u);
console.log((await cli(["check", "--plain"])).stdout.trim());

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
try {
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  for (const [kind, file] of [["heuristic"], ["sum", "saliency-probe.onnx"], ["umsi", "saliency-image-probe.onnx"]]) {
    const out = resolve(output, kind);
    const model = file ? ["--saliency", kind, "--model", fileURLToPath(new URL(file, import.meta.url))] : [];
    await cli([`127.0.0.1:${server.address().port}`, "--jev-mode=OFF", "--viewport", "640x480",
      "--plain", "--no-open", "--out", out, ...model]);
    const report = JSON.parse(await readFile(join(out, "report.json"), "utf8"));
    assert.equal(report.modelId, "local-saliency");
    assert.equal(report.mode, "offline");
    assert.equal(report.saliencyModel, kind, JSON.stringify(report.degradations));
    assert.deepEqual(report.degradations.filter(error => error.code.startsWith("SALIENCY_")), []);
    console.log(`${process.versions.bun ? "Bun " + process.versions.bun : "Node " + process.versions.node} · ${kind} · ${out}`);
  }
} finally {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
