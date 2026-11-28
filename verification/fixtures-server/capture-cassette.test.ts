import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { captureBundleSchema, captureOptionsSchema, success, type CapturePort } from "@pivoi/contracts";
import { recordCapture, replayCapture } from "../../tooling/capture-cassette.ts";

const options = captureOptionsSchema.parse({
  url: "https://pivoi-fixtures.test/fixtures/01-clean-baseline", viewport: { width: 1440, height: 900 },
  throttle: "none", quietMs: 1150, timeoutMs: 8000,
});
const bundle = captureBundleSchema.parse({
  url: options.url, viewport: options.viewport,
  frames: [{ id: 1, timestampMs: 100, png: "AA==", dom: null, staleDom: true }],
  events: [], ttiMs: 100, durationMs: 100, endedBy: "QUIET", degradations: [],
});

test("CAPTURE-KEY-1 replay refuses retired capture keys instead of silently substituting evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-capture-key-"));
  try {
    const key = createHash("sha256").update(JSON.stringify([
      "pivoi-capture/1", options.url, 1440, 900, "none", 1150, 8000,
    ])).digest("hex");
    await mkdir(join(directory, "captures"));
    await writeFile(join(directory, "captures", `${key}.json`), JSON.stringify({ key, bundle }));
    const replay = await replayCapture(directory).capture(options, new AbortController().signal, () => {});
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.error.code, "CAPTURE_CASSETTE_MISS");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("CAPTURE-KEY-2 recorded evidence replays only with identical deadline and tail-noise settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-capture-roundtrip-"));
  try {
    const driver: CapturePort = { capture: async () => success(bundle) };
    assert.ok((await recordCapture(directory, driver).capture(options, new AbortController().signal, () => {})).ok);
    const key = createHash("sha256").update(JSON.stringify([
      "pivoi-capture/2", options.url, 1440, 900, "none", 1150, 8000, 8000,
    ])).digest("hex");
    assert.deepEqual(await readdir(join(directory, "captures")), [`${key}.json`]);
    const events: string[] = [];
    const replay = await replayCapture(directory).capture(options, new AbortController().signal, event => events.push(event.action));
    assert.ok(replay.ok);
    assert.deepEqual(replay.value, bundle);
    assert.deepEqual(events, ["frame", "drain"]);
    for (const [capture, request] of [
      [replayCapture(directory), captureOptionsSchema.parse({ ...options, timeoutMs: 9000 })],
      [replayCapture(directory, false), options],
    ] as const) {
      const missing = await capture.capture(request, new AbortController().signal, () => {});
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.error.code, "CAPTURE_CASSETTE_MISS");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
