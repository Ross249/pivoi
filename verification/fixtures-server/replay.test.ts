import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, mock, spyOn, test } from "bun:test";
import { candidateFocusSchema, viewportSchema, type ArbiterInput } from "@pivoi/contracts";
import { createArbiter, createLocalArbiter, defaultArbiterTemperature, jevModel } from "@pivoi/arbiter-jev";
import { runCli } from "./verify.ts";

afterEach(() => {
  mock.restore();
});

test("F11 repeated Jev states report the same calibrated choice that can be replayed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-repeated-state-"));
  try {
    let probability = 0.95;
    const http = spyOn(globalThis, "fetch").mockImplementation((async () => {
      const choice = probability;
      probability = 0.75;
      return Response.json({
        model: jevModel,
        answers: {
          focus: { type: "choice", choice: "c0", probabilities: { c0: choice, none: 1 - choice } },
          hijack: { type: "noul", noul: 0 },
        },
      });
    }) as unknown as typeof fetch);
    const input: ArbiterInput = {
      mode: "on", transition: "initial", viewport: viewportSchema.parse({ width: 412, height: 839 }),
      candidates: [candidateFocusSchema.parse({
        frameId: 2, selector: "#headline", label: "Top story", role: "heading",
        rect: { x: 0, y: 0, width: 412, height: 100 }, point: { x: 206, y: 50 },
        saliency: 0.9, motion: 0, interactive: false, pendingHydration: false,
      })],
    };
    const arbiter = createArbiter({ directory, apiKey: "fixture-no-secret", record: true, temperature: defaultArbiterTemperature });
    const signal = new AbortController().signal;
    const live = await Promise.all([arbiter.choose(input, signal), arbiter.choose(input, signal)]);
    assert.equal(http.mock.calls.length, 1, "Duplicate live states within an audit must share one provider call.");
    const replay = await arbiter.choose({ ...input, mode: "replay" }, signal);
    assert.ok(replay.ok);
    assert.equal(replay.value.source, "replay");
    for (const result of live) {
      assert.ok(result.ok);
      assert.equal(result.value.source, "live");
      assert.deepEqual(result.value.choice, replay.value.choice);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("F11 --jev-mode replay --recapture fetches live capture while keeping strict Jev cassette replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-recapture-"));
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end('<!doctype html><html><body style="margin:0;background:#fff"><main style="padding:48px"><h1 id="title">Static Baseline</h1><button id="cta">Continue</button></main></body></html>');
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { server.off("error", fail); ok(); });
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/`;
    const env: NodeJS.ProcessEnv = { ...process.env, JEV_API_KEY: "", PIVOI_JEV_MOCK_ENDPOINT: "" };
    const cassettes = join(directory, "empty-cassettes");
    const base = [
      url, "--viewport", "640x480", "--saliency", "heuristic",
      "--jev-mode", "replay", "--cassettes", cassettes, "--no-open",
    ];
    const withoutRecapture = await runCli([resolve("dist/pivoi.mjs")], [...base, "--out", join(directory, "no-recapture")], env, 10_000);
    assert.equal(withoutRecapture.code, 1);
    assert.match(withoutRecapture.stderr, /CAPTURE_CASSETTE_MISS/u);
    assert.equal(hits, 0, "Replay without --recapture must not launch Chromium or fetch the URL.");

    const withRecapture = await runCli([resolve("dist/pivoi.mjs")], [...base, "--recapture", "--out", join(directory, "with-recapture")], env, 15_000);
    assert.equal(withRecapture.code, 1);
    assert.ok(hits >= 1, "Replay with --recapture must perform live capture against the target URL.");
    assert.match(withRecapture.stderr, /JEV_CASSETTE_MISS/u, "Replay with --recapture must still require recorded Jev cassettes.");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(ok => server.close(() => ok()));
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);


test("F11 unavailable remote arbitration uses the calibrated local engine for every candidate state", async () => {
  const signal = new AbortController().signal;
  const local = createLocalArbiter();
  const unavailable = createArbiter({ directory: "unused-no-recording", temperature: 0.65 });
  const candidate = candidateFocusSchema.parse({
    frameId: 1, selector: "#hero", label: "Primary image", role: "image",
    rect: { x: 0, y: 0, width: 300, height: 200 }, point: { x: 150, y: 100 },
    saliency: 0.9, motion: 0, interactive: false, pendingHydration: false,
  });
  for (const candidates of [[candidate], []]) {
    const input: ArbiterInput = {
      mode: "on", transition: "initial", viewport: viewportSchema.parse({ width: 412, height: 839 }), candidates,
    };
    const expected = await local.choose(input, signal);
    const actual = await unavailable.choose(input, signal);
    assert.ok(expected.ok && actual.ok);
    assert.equal(actual.value.source, "local");
    assert.deepEqual(actual.value.choice, expected.value.choice);
    assert.deepEqual(actual.value.degradations.map(error => error.code),
      candidates.length ? ["JEV_UNAVAILABLE_LOCAL_FALLBACK"] : []);
  }
});
