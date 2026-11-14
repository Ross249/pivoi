import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createApi } from "../src/api";
import { AuditStore } from "../src/store";
import type { Audit, AttentionReport, CaptureResult } from "../src/types";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const summary = (count: number): AttentionReport => ({ cls: 0, timelines: [], diagnostics: [], analyzedFrames: count, model: "test", notes: [] });
async function until(predicate: () => boolean) { for (let i = 0; i < 300; i++) { if (predicate()) return; await Bun.sleep(5); } throw new Error("Expected live state did not arrive"); }
async function setup() {
  const parent = join(homedir(), "Downloads/lighthouse-vai-live-samples/test-temp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "api-")); directories.push(directory);
  const store = new AuditStore(directory); await store.init();
  const captureGate = deferred(), modelGate = deferred();
  let update!: (report: AttentionReport) => void, started = false, finishedCapture = false, offlineCalls = 0;
  const api = createApi(store, {
    capture: async (_config, output, _progress, onFrame) => {
      const capture: CaptureResult = { frames: [], events: [], finalUrl: "about:blank", durationMs: 0, viewport: {width:100,height:100}, readyReached: false, warnings: [], startedAtEpochMs: Date.now() };
      const frame = { id:"frame-0000", timestampMs:0, screenshot:"frame-0000.png", width:100,height:100, regions:[],labels:[],eventIds:[] };
      await Bun.write(join(output, frame.screenshot), "saved zero-frame pixels");
      capture.frames.push(frame); onFrame?.(frame, capture);
      await captureGate.promise;
      finishedCapture = true; capture.completedAtEpochMs = Date.now(); capture.durationMs = 1000;
      return capture;
    },
    analyze: async () => { offlineCalls++; return summary(99); },
    beginLive: (_config, _directory, callback) => {
      update = callback;
      return {
        push: () => { started = true; void modelGate.promise.then(() => callback(summary(1))); },
        finish: async () => { await modelGate.promise; return summary(1); },
        cancel: async () => {},
      };
    },
  });
  const response = await api(new Request("http://localhost/api/audits", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url:"https://8.8.8.8",analyzer:"heuristic"})}));
  const audit = await response.json() as Audit;
  await until(() => started);
  return {api,store,audit,captureGate,modelGate,update:(count:number)=>update(summary(count)), finishedCapture:()=>finishedCapture, offlineCalls:()=>offlineCalls};
}

test("live model results and saved screenshots are readable while capture is still running", async () => {
  const state = await setup();
  try {
    expect(state.finishedCapture()).toBe(false);
    const read = async () => await (await state.api(new Request(`http://localhost/api/audits/${state.audit.id}`))).json() as Audit;
    expect((await read()).status).toBe("recording");
    expect((await read()).capture?.frames[0].timestampMs).toBe(0);
    const image = await state.api(new Request(`http://localhost/api/audits/${state.audit.id}/frames/frame-0000.png`));
    expect(image.status).toBe(200); expect(await image.text()).toBe("saved zero-frame pixels");
    state.modelGate.resolve(); await until(() => !!state.store.get(state.audit.id)?.report);
    const partial = await read();
    expect(partial.status).toBe("recording"); expect(partial.report?.analyzedFrames).toBe(1);
    expect(state.finishedCapture()).toBe(false);
  } finally { state.modelGate.resolve(); state.captureGate.resolve(); }
  await until(() => state.store.get(state.audit.id)?.status === "complete");
  expect(state.offlineCalls()).toBe(0);
  const reloaded = new AuditStore(state.store.directory); await reloaded.init();
  expect(reloaded.get(state.audit.id)?.status).toBe("complete");
});

test("a slow live SSE reader coalesces intermediate snapshots and receives the durable terminal report", async () => {
  const state = await setup();
  const response = await state.api(new Request(`http://localhost/api/audits/${state.audit.id}/events`));
  try {
    for (let i = 2; i <= 100; i++) state.update(i);
  } finally { state.modelGate.resolve(); state.captureGate.resolve(); }
  await until(() => state.store.get(state.audit.id)?.status === "complete");
  const messages = (await response.text()).split("\n\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)) as Audit);
  expect(messages.length).toBeLessThanOrEqual(3);
  expect(messages.at(-1)?.status).toBe("complete");
  expect(messages.at(-1)?.report?.analyzedFrames).toBe(1);
  expect(state.offlineCalls()).toBe(0);
});
