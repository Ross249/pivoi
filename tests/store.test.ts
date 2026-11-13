import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AuditStore } from "../src/store";
import type { Audit } from "../src/types";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function setup() {
  const parent = join(homedir(), "Downloads/lighthouse-vai/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "store-")); directories.push(directory);
  const store = new AuditStore(directory); await store.init();
  return store;
}
const audit = (): Audit => ({ id:crypto.randomUUID(), createdAt:new Date().toISOString(), status:"queued", progress:"Waiting", annotations:[],
  config:{url:"https://example.com",device:"desktop",durationMs:1000,intervalMs:250,topN:3,analyzer:"heuristic",ready:{type:"timeout"}} });

test("restart durably marks every unfinished audit interrupted", async () => {
  const store = await setup();
  for (const status of ["queued", "recording", "analyzing"] as const) await store.save({...audit(), status});
  const reloaded = new AuditStore(store.directory); await reloaded.init();
  expect(reloaded.list()).toHaveLength(3);
  for (const item of reloaded.list()) {
    expect(item.status).toBe("failed");
    expect(item.error).toContain("app stopped");
    expect((await Bun.file(join(store.path(item.id), "audit.json")).json()).status).toBe("failed");
  }
});

test("serialized saves persist the latest snapshot and failed writes do not publish replacements", async () => {
  const store = await setup();
  const first = audit(), second = {...first, progress:"new snapshot"};
  await Promise.all([store.save(first), store.save(second)]);
  expect(store.get(first.id)?.progress).toBe("new snapshot");
  const path = join(store.path(first.id), "audit.json");
  expect((await Bun.file(path).json()).progress).toBe("new snapshot");
  await rename(path, `${path}.previous`); await mkdir(path);
  await expect(store.save({...second, progress:"must not appear"})).rejects.toThrow();
  expect(store.get(first.id)?.progress).toBe("new snapshot");
});

test("malformed persisted shapes cannot break otherwise valid history", async () => {
  const store = await setup();
  const good = {...audit(),status:"failed" as const}; await store.save(good);
  for (const invalid of [ {...audit(), createdAt:42}, {...audit(), annotations:null}, {...audit(),status:"complete"}, {...audit(),report:{timelines:"wrong"}} ]) {
    await mkdir(store.path(invalid.id));
    await Bun.write(join(store.path(invalid.id),"audit.json"),JSON.stringify(invalid));
  }
  const reloaded = new AuditStore(store.directory); await reloaded.init();
  expect(reloaded.list().map(item=>item.id)).toEqual([good.id]);
});
