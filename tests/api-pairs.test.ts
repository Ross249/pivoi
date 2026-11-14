import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createApi } from "../src/api";
import { AuditStore } from "../src/store";
import type { Audit, AuditConfig, AuditPair, CaptureResult, Device } from "../src/types";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory,{recursive:true,force:true}); });
const captured = (): CaptureResult => ({frames:[{id:"f0",timestampMs:0,screenshot:"f0.png",width:100,height:100,regions:[],labels:[],eventIds:[]}],events:[],finalUrl:"https://8.8.8.8",durationMs:1000,viewport:{width:100,height:100},readyReached:false,warnings:[],pageAccess:"ok"});
const report = () => ({cls:0,timelines:[],diagnostics:[],analyzedFrames:1,model:"test",notes:[]});
async function setup(capture: (config: AuditConfig) => Promise<CaptureResult> = async () => captured(), analyzed: Device[] = []) {
  const root=join(homedir(),"Downloads/lighthouse-vai-v3/test-temp"); await mkdir(root,{recursive:true});
  const directory=await mkdtemp(join(root,"pair-api-")); directories.push(directory);
  const store=new AuditStore(directory); await store.init();
  const api=createApi(store,{capture:async config=>capture(config),analyze:async(_capture,config)=>{analyzed.push(config.device);return report();}});
  return {api,store};
}
const post = (path: string, value: unknown) => new Request(`http://localhost${path}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(value)});
const input={url:"https://8.8.8.8",analyzer:"heuristic"};
async function waitFor(predicate: () => boolean) {
  for(let i=0;i<200;i++){if(predicate()) return; await Bun.sleep(5);}
  throw new Error("Expected asynchronous state did not arrive");
}
async function terminal(store: AuditStore,id: string) {
  await waitFor(()=>["complete","failed"].includes(store.get(id)?.status??""));
  const audit=store.get(id)!; await store.save(audit); return audit;
}
async function drain(store: AuditStore){for(const audit of store.list())await terminal(store,audit.id);}

test("bare input is canonicalized for both devices while retaining only derived transport intent", async () => {
  const {api,store}=await setup();
  const response=await api(post("/api/audit-pairs",{...input,url:"8.8.8.8:443/app?q=1#route",httpFallbackUrl:"http://127.0.0.1"}));
  expect(response.status).toBe(202);
  const pair=await response.json() as AuditPair;
  for(const child of Object.values(pair.audits)) {
    expect(child.config.url).toBe("https://8.8.8.8/app?q=1#route");
    expect(child.config.httpFallbackUrl).toBe("http://8.8.8.8:443/app?q=1#route");
  }
  await drain(store);
});

test("one request creates linked fresh devices and overlaps both captures", async () => {
  let release!:()=>void; const gate=new Promise<void>(resolve=>{release=resolve;});
  const devices:Device[]=[];let active=0,maximum=0;
  const {api,store}=await setup(async config=>{devices.push(config.device);active++;maximum=Math.max(maximum,active);await gate;active--;return captured();});
  try {
    const response=await api(post("/api/audit-pairs",{...input,device:"ignored",network:"public"}));
    expect(response.status).toBe(202);
    const pair=await response.json() as AuditPair;
    expect(pair.audits.desktop.config.device).toBe("desktop");
    expect(pair.audits.mobile.config.device).toBe("mobile");
    expect(pair.audits.desktop.pairId).toBe(pair.id);
    expect(pair.audits.desktop.pairedAuditId).toBe(pair.audits.mobile.id);
    expect(pair.audits.mobile.pairedAuditId).toBe(pair.audits.desktop.id);
    await waitFor(()=>devices.length===2);
    expect(new Set(devices)).toEqual(new Set(["desktop","mobile"]));
    expect(maximum).toBe(2);
    const read=await api(new Request(`http://localhost/api/audit-pairs/${pair.id}`));
    expect((await read.json() as AuditPair).audits.desktop.status).toBe("recording");
  } finally {release();await drain(store);}
});

test("individual SSE, annotations and exports keep working and pair reads resolve current children", async () => {
  const {api,store}=await setup();
  const pair=await(await api(post("/api/audit-pairs",input))).json() as AuditPair;
  await drain(store);
  for(const child of Object.values(pair.audits)) {
    const stream=await api(new Request(`http://localhost/api/audits/${child.id}/events`));
    expect(await stream.text()).toContain('"status":"complete"');
  }
  const saved=await api(post(`/api/audits/${pair.audits.desktop.id}/annotations`,{frameId:"f0",bbox:{x:1,y:1,width:10,height:10},note:"desktop only"}));
  expect(saved.status).toBe(201);
  const updated=await(await api(new Request(`http://localhost/api/audit-pairs/${pair.id}`))).json() as AuditPair;
  expect(updated.audits.desktop.annotations).toHaveLength(1);expect(updated.audits.mobile.annotations).toHaveLength(0);
  const exported=await api(new Request(`http://localhost/api/audits/${pair.audits.mobile.id}/report`));
  expect((await exported.json() as Audit).pairId).toBe(pair.id);
  const reloaded=new AuditStore(store.directory);await reloaded.init();
  expect(reloaded.getPair(pair.id)?.audits.desktop.annotations).toHaveLength(1);
  expect(reloaded.getPair(pair.id)?.audits.mobile.status).toBe("complete");
  const fresh=await(await api(post("/api/audit-pairs",input))).json() as AuditPair;
  expect(fresh.id).not.toBe(pair.id);expect(fresh.audits.desktop.id).not.toBe(pair.audits.desktop.id);
  await drain(store);
});

test("one failed or unsupported device never discards its completed sibling or incurs analysis", async () => {
  for(const failure of ["throw","challenge","http-error"] as const){
    const analyzed:Device[]=[];
    const {api,store}=await setup(async config=>{
      if(config.device==="desktop") return captured();
      if(failure==="throw") throw new Error("Mobile navigation failed");
      return {...captured(),pageAccess:failure,httpStatus:failure==="http-error"?503:200};
    },analyzed);
    const pair=await(await api(post("/api/audit-pairs",input))).json() as AuditPair;
    await drain(store);
    const current=store.getPair(pair.id)!;
    expect(current.audits.desktop.status).toBe("complete");expect(current.audits.mobile.status).toBe("failed");
    expect(current.audits.mobile.report).toBeUndefined();expect(analyzed).toEqual(["desktop"]);
    if(failure!=="throw") expect(current.audits.mobile.capture).toBeDefined();
    const reloaded=new AuditStore(store.directory);await reloaded.init();
    expect(reloaded.getPair(pair.id)?.audits.mobile.status).toBe("failed");
    expect(reloaded.getPair(pair.id)?.audits.desktop.status).toBe("complete");
  }
});

test("pair admission reserves two slots and never runs more than two workers", async () => {
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  let active=0,maximum=0,starts=0;
  const {api,store}=await setup(async()=>{starts++;active++;maximum=Math.max(maximum,active);await gate;active--;return captured();});
  try {
    const responses=await Promise.all(Array.from({length:8},()=>api(post("/api/audit-pairs",input))));
    expect(responses.filter(response=>response.status===202)).toHaveLength(2);
    expect(responses.filter(response=>response.status===429)).toHaveLength(6);
    expect(store.list()).toHaveLength(4);
    await waitFor(()=>starts===2);expect(maximum).toBe(2);
  }finally{release();await drain(store);}
  expect(maximum).toBe(2);expect(starts).toBe(4);
});

test("a pair waits for both workers rather than launching one device behind a legacy job", async () => {
  let releaseSingle!:()=>void,releasePair!:()=>void;
  const singleGate=new Promise<void>(resolve=>{releaseSingle=resolve;});const pairGate=new Promise<void>(resolve=>{releasePair=resolve;});
  let starts=0;
  const {api,store}=await setup(async()=>{const index=starts++;await(index===0?singleGate:pairGate);return captured();});
  try {
    expect((await api(post("/api/audits",input))).status).toBe(202);await waitFor(()=>starts===1);
    expect((await api(post("/api/audit-pairs",input))).status).toBe(202);
    await Bun.sleep(20);expect(starts).toBe(1);
    releaseSingle();await waitFor(()=>starts===3);
  }finally{releaseSingle();releasePair();await drain(store);}
});

test("public-only validation and failed pair persistence release all reserved capacity", async () => {
  const {api,store}=await setup();
  for(const path of ["/api/audit-pairs","/api/audits"]){
    expect((await api(post(path,{...input,network:"local"}))).status).toBe(400);
    expect((await api(post(path,{...input,url:"http://127.0.0.1"}))).status).toBe(400);
  }
  const persist=store.savePair.bind(store);store.savePair=async()=>{throw new Error("Disk unavailable");};
  expect((await api(post("/api/audit-pairs",input))).status).toBe(400);expect(store.list()).toHaveLength(0);
  store.savePair=persist;
  expect((await api(post("/api/audit-pairs",input))).status).toBe(202);await drain(store);
  expect(store.list()).toHaveLength(2);
  expect((await api(new Request("http://localhost/api/audit-pairs/missing"))).status).toBe(404);
});
