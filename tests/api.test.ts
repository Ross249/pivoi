import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createApi } from "../src/api";
import { AuditStore } from "../src/store";
import type { Audit, CaptureResult } from "../src/types";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
const capture: CaptureResult = { frames: [{ id: "f0", timestampMs: 0, screenshot: "f0.png", width: 100, height: 100, regions: [], labels: [], eventIds: [] }], events: [], finalUrl: "https://8.8.8.8/", durationMs: 1000, viewport: {width:100,height:100}, readyReached: false, warnings: [] };
async function setup(fail = false, gate?: Promise<void>, blockedLoopbackPorts: number[] = []) {
  const parent = join(homedir(), "Downloads/lighthouse-vai/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "api-"));
  directories.push(directory);
  const store = new AuditStore(directory);
  await store.init();
  const api = createApi(store, {
    async capture() { await gate; if (fail) throw new Error("Capture failed"); return structuredClone(capture); },
    async analyze() { return { cls: 0, timelines: [], diagnostics: [], analyzedFrames: 1, model: "test", notes: [] }; },
  }, { blockedLoopbackPorts });
  return {api, store};
}
function post(path: string, value: unknown, origin = "http://localhost") {
  return new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(value) });
}
async function terminal(store: AuditStore, id: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const audit = store.get(id)!;
    if (["complete", "failed"].includes(audit.status)) { await store.save(audit); return audit; }
    await Bun.sleep(10);
  }
  throw new Error("Job did not finish");
}

test("creates durable audit, streams terminal state, annotates and exports", async () => {
  const {api, store} = await setup();
  const response = await api(post("/api/audits", {url:"https://8.8.8.8", analyzer:"heuristic"}));
  expect(response.status).toBe(202);
  const created = await response.json() as Audit;
  expect((await terminal(store, created.id)).status).toBe("complete");
  const stream = await api(new Request(`http://localhost/api/audits/${created.id}/events`));
  expect(await stream.text()).toContain('"status":"complete"');
  const annotation = {frameId:"f0", bbox:{x:1,y:1,width:10,height:10}, note:"my focal point"};
  const saved = await api(post(`/api/audits/${created.id}/annotations`, annotation));
  expect(saved.status).toBe(201);
  const invalid = await api(post(`/api/audits/${created.id}/annotations`, {...annotation, bbox:{x:90,y:0,width:20,height:20}}));
  expect(invalid.status).toBe(400);
  const reloaded = new AuditStore(store.directory); await reloaded.init();
  expect(reloaded.get(created.id)?.annotations).toHaveLength(1);
  const exported = await api(new Request(`http://localhost/api/audits/${created.id}/report`));
  expect(exported.headers.get("content-disposition")).toContain("attachment");
  expect((await exported.json() as Audit).annotations).toHaveLength(1);
});

test("failed capture reaches a durable failed state", async () => {
  const {api, store} = await setup(true);
  const created = await (await api(post("/api/audits", {url:"https://8.8.8.8", analyzer:"heuristic"}))).json() as Audit;
  expect((await terminal(store, created.id)).error).toBe("Capture failed");
});

test("rejects cross-origin actions and invalid requests", async () => {
  const {api} = await setup();
  expect((await api(post("/api/audits", {}, "https://evil.example"))).status).toBe(403);
  expect((await api(post("/api/audits", {url:"http://127.0.0.1"}))).status).toBe(400);
  expect((await api(new Request("http://localhost/api/audits/missing/frames/%2e%2e%2f.env"))).status).toBe(404);
});

test("public API rejects local mode and retains harmless public compatibility", async () => {
  const blockedPorts: number[] = [];
  const {api, store} = await setup(false, undefined, blockedPorts);
  // The actual port can be assigned by Bun.serve after creating the handler.
  blockedPorts.push(3123);
  expect((await api(post("/api/audits", {url:"http://127.0.0.1:3123", network:"local"}))).status).toBe(400);
  expect((await api(post("/api/audits", {url:"http://localhost:3123", network:"local"}))).status).toBe(400);
  expect((await api(post("/api/audits", {url:"http://127.0.0.1:3000", analyzer:"heuristic"}))).status).toBe(400);
  expect((await api(post("/api/audits", {url:"https://8.8.8.8", network:"local", analyzer:"heuristic"}))).status).toBe(400);
  const accepted = await api(post("/api/audits", {url:"https://8.8.8.8/#app", network:"public", analyzer:"heuristic"}));
  expect(accepted.status).toBe(202);
  const audit = await accepted.json() as Audit;
  expect(audit.config.network).toBe("public");
  expect((await terminal(store, audit.id)).status).toBe("complete");
});


test("concurrent submissions reserve bounded queue capacity and validation failures release slots", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const {api, store} = await setup(false, gate);
  try {
    const invalid = await Promise.all(Array.from({length:4}, () => api(post("/api/audits", {}))));
    expect(invalid.every(response => response.status === 400)).toBe(true);
    const responses = await Promise.all(Array.from({length:12}, () => api(post("/api/audits", {url:"https://8.8.8.8", analyzer:"heuristic"}))));
    expect(responses.filter(response => response.status === 202)).toHaveLength(4);
    expect(responses.filter(response => response.status === 429)).toHaveLength(8);
    expect(store.list()).toHaveLength(4);
  } finally { release(); }
  for (const audit of store.list()) await terminal(store, audit.id);
});

test("parallel annotation writes enforce the limit without losing accepted edits", async () => {
  const {api, store} = await setup();
  const created = await (await api(post("/api/audits", {url:"https://8.8.8.8", analyzer:"heuristic"}))).json() as Audit;
  const audit = await terminal(store, created.id);
  const annotation = {frameId:"f0", bbox:{x:1,y:1,width:10,height:10}, note:"focal point"};
  audit.annotations = Array.from({length:199}, (_, i) => ({...annotation, id:String(i)}));
  await store.save(audit);
  const responses = await Promise.all(Array.from({length:3}, () => api(post(`/api/audits/${audit.id}/annotations`, annotation))));
  expect(responses.filter(response => response.status === 201)).toHaveLength(1);
  expect(responses.filter(response => response.status === 400)).toHaveLength(2);
  expect(store.get(audit.id)?.annotations).toHaveLength(200);
  const reloaded = new AuditStore(store.directory); await reloaded.init();
  expect(reloaded.get(audit.id)?.annotations).toHaveLength(200);
});

test("failed annotation persistence leaves the previous in-memory report unchanged", async () => {
  const {api, store} = await setup();
  const created = await (await api(post("/api/audits", {url:"https://8.8.8.8", analyzer:"heuristic"}))).json() as Audit;
  await terminal(store, created.id);
  store.save = async () => { throw new Error("Disk unavailable"); };
  const response = await api(post(`/api/audits/${created.id}/annotations`, {frameId:"f0", bbox:{x:1,y:1,width:10,height:10}, note:"unsaved"}));
  expect(response.status).toBe(400);
  expect(store.get(created.id)?.annotations).toHaveLength(0);
});
