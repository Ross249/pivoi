import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { auditReportSchema, timestampMs, type ArbiterInput } from "@pivoi/contracts";
import { cassetteKey, createArbiter, jevModel, readCassette, stateFor } from "@pivoi/arbiter-jev";
import { transitionFor } from "@pivoi/orchestrator";
import { fixtures } from "../fixtures-server/scenes.ts";

const root = process.argv[2];
if (!root) throw new Error("Pass the directory containing the verified F01–F08 report directories.");
const directory = resolve(process.argv[3] ?? "verification/cassettes");
const apiKey = process.env.JEV_API_KEY;
if (!apiKey) throw new Error("JEV_API_KEY is required to record real Jev answers.");
const arbiter = createArbiter({ directory, apiKey, record: true, timeoutMs: timestampMs(12_000) });
const cases: { fixture: string; input: ArbiterInput; key: string }[] = [];
const seen = new Set<string>();
await mkdir(directory, { recursive: true });

for (const fixture of Object.keys(fixtures).slice(0, 8)) {
  const audit = auditReportSchema.parse(
    JSON.parse(await readFile(join(root, fixture, "data", "report.json"), "utf8")),
  );
  const entry = audit.devices.desktop;
  if (!entry || entry.status !== "ok") throw new Error(`${fixture}: missing successful desktop report`);
  const report = entry.report;
  for (const [index, frame] of report.frames.entries()) {
    if (!frame.candidates.length) continue;
    const input: ArbiterInput = {
      mode: "replay",
      viewport: report.viewport,
      candidates: frame.candidates,
      ...(report.frames[index - 1]?.candidates[0] ? {previousFocus: report.frames[index - 1]!.candidates[0]} : {}),
      observation: frame.observation,
      transition: transitionFor(
        report.captureEvents,
        report.frames[index - 1]?.timestampMs,
        frame.timestampMs,
        report.anomalies.filter((anomaly) => anomaly.frameId === frame.frameId),
      ),
    };
    const state = stateFor(input);
    const key = cassetteKey(state, jevModel);
    if (seen.has(fixture + key)) continue;
    seen.add(fixture + key);
    const cached = await readCassette(directory, state, jevModel);
    if (!cached.ok) {
      if (cached.error.code !== "JEV_CASSETTE_MISS") throw new Error(cached.error.message);
      const recording = await arbiter.choose({ ...input, mode: "on" }, new AbortController().signal);
      if (!recording.ok) throw new Error(recording.error.message);
      if (recording.value.source !== "live")
        throw new Error(
          `${fixture} recording failed: ${recording.value.degradations.map((error) => error.message).join(", ")}`,
        );
    }
    cases.push({ fixture, input, key });
    process.stdout.write(`${fixture} ${key.slice(0, 12)}\n`);
  }
}
if (new Set(cases.map((item) => item.fixture)).size !== 8)
  throw new Error("Expected at least one recorded state per fixture.");
await writeFile(join(directory, "inputs.json"), JSON.stringify(cases, null, 2) + "\n");
