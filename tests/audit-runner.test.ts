import { expect, test } from 'bun:test';
import { runAudit, type AuditPipeline, type FrameCallback } from '../src/audit-runner';
import { defaultConfig } from '../src/config';
import type { Audit, AttentionReport, CaptureResult, ProgressCallback } from '../src/types';
import type { AuditStore } from '../src/store';

const capture: CaptureResult = { frames: [{ id:'f0', timestampMs:0, screenshot:'f0.png', width:100, height:100, regions:[], labels:[], eventIds:[] }], events:[], finalUrl:'https://typesafe.ai/', durationMs:1000, viewport:{ width:100,height:100 }, readyReached:false, warnings:[] };
const report: AttentionReport = { cls:0, timelines:[], diagnostics:[], analyzedFrames:1, model:'test', notes:[] };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve=r; }); return { promise, resolve }; };
function fixture(onSave?: (audit: Audit) => Promise<void>) {
  const audit: Audit = { id:'a', createdAt:new Date().toISOString(), config:{...defaultConfig(), url:'https://typesafe.ai/'}, status:'queued', progress:'Waiting', annotations:[] };
  const audits = new Map([[audit.id,audit]]);
  const store = { path: () => '/unused', get: (id:string) => audits.get(id), async save(value:Audit) { await onSave?.(value); audits.set(value.id,value); } } as unknown as AuditStore;
  return {audit,store};
}

test('terminal state is not exposed through the shared store before its durable save completes', async () => {
  const finalEntered=deferred(), finalRelease=deferred();
  const {audit,store}=fixture(async value => { if (value.status==='complete') { finalEntered.resolve(); await finalRelease.promise; } });
  const running=runAudit(audit,store,{ capture:async()=>structuredClone(capture), analyze:async()=>report });
  await finalEntered.promise;
  try { expect(store.get(audit.id)?.status).toBe('analyzing'); }
  finally { finalRelease.resolve(); await running; }
  expect(store.get(audit.id)?.status).toBe('complete');
});

test('callbacks retained by a canceled capture cannot mutate the failed result or push model work', async () => {
  const {audit,store}=fixture();
  let savedProgress!:ProgressCallback, savedFrame!:FrameCallback, pushed=0;
  const pipeline:AuditPipeline={
    async capture(_config,_directory,progress,onFrame) { savedProgress=progress; savedFrame=onFrame!; throw new Error('capture broke'); },
    analyze:async()=>report,
    beginLive:()=>({push:()=>{pushed++},finish:async()=>report,cancel:async()=>{}}),
  };
  await runAudit(audit,store,pipeline);
  const before=JSON.stringify(store.get(audit.id));
  savedProgress('late capture callback');
  savedFrame(capture.frames[0],capture);
  expect(JSON.stringify(store.get(audit.id))).toBe(before);
  expect(pushed).toBe(0);
});

test('cleanup failure cannot prevent the original capture failure becoming terminal', async () => {
  const {audit,store}=fixture();
  const pipeline:AuditPipeline={
    capture:async()=>{throw new Error('capture broke')},analyze:async()=>report,
    beginLive:()=>({push:()=>{},finish:async()=>report,cancel:async()=>{throw new Error('cleanup broke')}}),
  };
  await expect(runAudit(audit,store,pipeline)).resolves.toBeUndefined();
  expect(store.get(audit.id)?.status).toBe('failed');
  expect(store.get(audit.id)?.error).toContain('capture broke');
});
