import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "bun:test";
import { downloadSumModel, resolveSumModel, userModelPath } from "../../tooling/check.ts";
import { parseArguments } from "../../packages/07-cli/src/args.ts";

test("model acquisition requires explicit check setup; an explicit missing model fails before capture", async () => {
  assert.deepEqual(parseArguments(["check", "--setup", "--with-model"]), {
    kind: "check", setup: true, withModel: true, plain: false,
  });
  for (const argv of [["check", "--with-model"], ["example.com", "--with-model"], ["diff", "a", "b", "--with-model"]]) {
    assert.throws(() => parseArguments(argv), /--with-model/u);
  }
  const root = await mkdtemp(join(tmpdir(), "pivoi-model-resolution-"));
  try {
    const env = { XDG_CACHE_HOME: join(root, "user"), LOCALAPPDATA: join(root, "user") };
    const user = userModelPath(env);
    const repo = join(root, ".cache", "pivoi-models", "sum-ui.onnx");
    const override = join(root, "override.onnx");
    const explicit = join(root, "explicit.onnx");
    assert.equal(resolveSumModel(root, undefined, env), undefined);
    await mkdir(dirname(user), { recursive: true });
    await writeFile(user, "user");
    assert.deepEqual(resolveSumModel(root, undefined, env), { path: user, source: "cached" });
    await mkdir(dirname(repo), { recursive: true });
    await writeFile(repo, "repo");
    assert.deepEqual(resolveSumModel(root, undefined, env), { path: repo, source: "cached" });
    const withOverride = { ...env, PIVOI_SUM_ONNX: override };
    await writeFile(override, "override");
    assert.deepEqual(resolveSumModel(root, undefined, withOverride), { path: override, source: "PIVOI_SUM_ONNX" });
    assert.throws(() => resolveSumModel(root, explicit, withOverride), /--model/u);
    await writeFile(explicit, "explicit");
    assert.deepEqual(resolveSumModel(root, explicit, withOverride), { path: explicit, source: "--model" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("model setup streams and verifies the gzip and graph, tolerates concurrent installers and repairs corruption", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pivoi-model-setup-"));
  const path = join(folder, "sum.onnx");
  const graph = Buffer.from("deterministic model graph");
  const archive = gzipSync(graph);
  const digest = (data: Buffer) => ({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url === "/unavailable") { res.writeHead(503).end(); return; }
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(archive);
  });
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const pin = { url: `http://127.0.0.1:${address.port}/sum.gz`, archive: digest(archive), model: digest(graph) };
    await assert.rejects(downloadSumModel(path, { ...pin, url: new URL("/unavailable", pin.url).href }), /HTTP 503/u);
    assert.deepEqual(await readdir(folder), []);
    await Promise.all([downloadSumModel(path, pin), downloadSumModel(path, pin)]);
    assert.deepEqual(await readFile(path), graph);
    const count = requests;
    await downloadSumModel(path, pin);
    assert.equal(requests, count);
    await writeFile(path, Buffer.alloc(graph.length));
    for (const invalid of [
      { ...pin, archive: { ...pin.archive, sha256: "0".repeat(64) } },
      { ...pin, model: { ...pin.model, sha256: "0".repeat(64) } },
      { ...pin, archive: { ...pin.archive, bytes: archive.length - 1 } },
      { ...pin, model: { ...pin.model, bytes: graph.length - 1 } },
    ]) {
      await assert.rejects(downloadSumModel(path, invalid), /SHA-256|byte/u);
      assert.deepEqual(await readdir(folder), ["sum.onnx"]);
      assert.deepEqual(await readFile(path), Buffer.alloc(graph.length));
    }
    await downloadSumModel(path, pin);
    assert.deepEqual(await readFile(path), graph);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await rm(folder, { recursive: true, force: true });
  }
}, 25_000);
