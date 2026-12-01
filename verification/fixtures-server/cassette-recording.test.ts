import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import sharp from "sharp";
import { arbiterSchemaVersion, deviceReportSchema, cassetteSchema, success, type ArbiterInput } from "@pivoi/contracts";
import { cassetteKey, jevModel, stateFor, writeCassette } from "@pivoi/arbiter-jev";
import { writeAuditReports } from "../../packages/06-reporter/src/index.ts";
import { fixtures } from "./scenes.ts";

test("record:cassettes consumes the current artifact layout for all eight fixtures without network access", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pivoi-cassette-recording-"));
  const reports = join(workspace, "reports");
  const cassettes = join(workspace, "cassettes");
  const fixtureNames = Object.keys(fixtures).slice(0, 8);
  const expected: { fixture: string; key: string }[] = [];
  try {
    const screenshot = (await sharp({ create: { width: 320, height: 200, channels: 3, background: "#ffffff" } })
      .png().toBuffer()).toString("base64");
    for (const fixture of fixtureNames) {
      const candidate = {
        frameId: 1, selector: "#title", label: fixture, role: "heading",
        rect: { x: 20, y: 20, width: 280, height: 80 }, point: { x: 160, y: 60 },
        saliency: 1, motion: 0, interactive: false, pendingHydration: false,
      };
      const report = deviceReportSchema.parse({
        url: `https://fixtures.test/${fixture}`,
        viewport: { width: 320, height: 200 }, device: "desktop", durationMs: 200, ttiMs: 100,
        captureEnd: "QUIET", mode: "off", saliencyModel: "heuristic", modelId: "fixture",
        frames: [{
          frameId: 1, timestampMs: 100, focus: candidate, candidates: [candidate], confidence: 1,
          source: "local", attribution: "NORMAL", screenshot,
          map: { columns: 1, rows: 1, values: [1] }, pixelChange: 0, motionPeak: 0,
          staticPeak: 1, entropy: 0, staleDom: true,
          observation: { beforeBlank: true, change: 0, peak: 0 }, staticReferenceFrame: null, dom: null, qualityFlags: [],
        }],
        captureEvents: [], shifts: [], hijacks: [], anomalies: [], findings: [], degradations: [],
        metrics: {
          pCLS: 0, rawCLS: 0, TTFA: 100, AHI: 0, churn: 0, closedLoopDistance: 0,
          hijackCount: 0, focalDeadGazeMs: 0, focalDeadGazeSelector: null,
          entropy: [{ frameId: 1, timestampMs: 100, bits: 0 }],
        },
      });
      const saved = await writeAuditReports(join(reports, fixture), { desktop: { report: success(report), trace: [] } }, { artifacts: true });
      assert.ok(saved.ok, JSON.stringify(saved));
      const input: ArbiterInput = {
        viewport: report.viewport, candidates: report.frames[0]!.candidates, mode: "replay", transition: "initial",
        observation: report.frames[0]!.observation,
      };
      const state = stateFor(input);
      const cached = await writeCassette(cassettes, cassetteSchema.parse({
        schemaVersion: arbiterSchemaVersion, modelId: jevModel, state, origin: "fixture-mock",
        choice: { index: 0, probabilities: [1, 0], confidence: 1, attribution: "NORMAL", tokens: 1 },
      }));
      assert.ok(cached.ok, JSON.stringify(cached));
      expected.push({ fixture, key: cassetteKey(state, jevModel) });
    }
    const preload = join(workspace, "deny-network.ts");
    await writeFile(preload, 'globalThis.fetch = () => { throw new Error("Cassette recording regression attempted network access."); };\n');
    const recorded = spawnSync(process.execPath, ["--preload", preload, resolve("verification/cassettes/record.ts"), reports, cassettes], {
      cwd: resolve("."), env: { ...process.env, JEV_API_KEY: "cached-fixture-only" }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
    const inputs = JSON.parse(await readFile(join(cassettes, "inputs.json"), "utf8")) as { fixture: string; key: string }[];
    assert.deepEqual(inputs.map(({ fixture, key }) => ({ fixture, key })), expected);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}, 25_000);
