import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AuditStore } from "../src/store";
import type { Audit, AuditPair } from "../src/types";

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


const pair = (): AuditPair => {
  const desktop=audit(),mobile=audit(),id=crypto.randomUUID();
  mobile.config.device="mobile";
  desktop.pairId=id; desktop.pairedAuditId=mobile.id;
  mobile.pairId=id; mobile.pairedAuditId=desktop.id;
  return {id,createdAt:desktop.createdAt,audits:{desktop,mobile}};
};

test("paired snapshots commit together and reload with interrupted states", async () => {
  const store=await setup(), created=pair();
  await store.savePair(created);
  expect(store.list()).toHaveLength(2);
  expect(store.getPair(created.id)?.audits.mobile.pairedAuditId).toBe(created.audits.desktop.id);
  const reloaded=new AuditStore(store.directory); await reloaded.init();
  const restored=reloaded.getPair(created.id)!;
  expect(restored.audits.desktop.status).toBe("failed");
  expect(restored.audits.mobile.status).toBe("failed");
  expect(restored.audits.desktop.pairId).toBe(created.id);
  const updated={...created.audits.desktop,status:"failed" as const,progress:"updated"};
  await store.save(updated);
  expect(store.getPair(created.id)?.audits.desktop.progress).toBe("updated");
});

test("a failed pair manifest commit rolls back private snapshots without exposing either audit", async () => {
  const store=await setup(), created=pair();
  const manifest=join(store.directory,".pairs",`${created.id}.json`);
  await mkdir(manifest); // A directory cannot be replaced by the manifest file.
  await expect(store.savePair(created)).rejects.toThrow();
  expect(store.list()).toHaveLength(0);
  expect(store.getPair(created.id)).toBeUndefined();
  const directories=await readdir(store.directory);
  expect(directories).not.toContain(created.audits.desktop.id);
  expect(directories).not.toContain(created.audits.mobile.id);
  expect(await readdir(join(store.directory,".pairs"))).toEqual([`${created.id}.json`]);
  await rm(manifest,{recursive:true});
  await store.savePair(created); // A failed admission must not reserve its ID forever.
  expect(store.getPair(created.id)).toBeDefined();
});

test("uncommitted pair snapshots left by a crash stay hidden on restart", async () => {
  const store=await setup(), created=pair();
  for(const item of Object.values(created.audits)) {
    await mkdir(store.path(item.id));
    await Bun.write(join(store.path(item.id),"audit.json"),JSON.stringify(item));
  }
  const reloaded=new AuditStore(store.directory); await reloaded.init();
  expect(reloaded.list()).toHaveLength(0);
  expect(reloaded.getPair(created.id)).toBeUndefined();
});

test("concurrent duplicate pair creation cannot overwrite a committed pair", async () => {
  const store=await setup(), created=pair();
  const attempts=await Promise.allSettled([store.savePair(created),store.savePair(created)]);
  expect(attempts.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  expect(store.list()).toHaveLength(2);
  expect(store.getPair(created.id)?.audits.desktop.id).toBe(created.audits.desktop.id);
});
