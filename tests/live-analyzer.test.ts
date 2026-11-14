import { readJevRequest } from "./jev-request-helper";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createLiveAnalyzer } from "../src/live-analyzer";
import { selectRegions } from "../src/analyzer";
import { readRaster } from "../src/visual-diff";
import type { AttentionReport, AuditConfig, CaptureResult, Region, SampleFrame } from "../src/types";

const config: AuditConfig = { url: "https://example.com", device: "desktop", durationMs: 3000, intervalMs: 100, topN: 1, analyzer: "jev", ready: { type: "timeout" } };
const capture = (): CaptureResult => ({ frames: [], events: [], finalUrl: config.url, durationMs: 3000, viewport: { width: 160, height: 120 }, readyReached: false, warnings: [], startedAtEpochMs: Date.now() });
const frame = (index: number, target = false): SampleFrame => ({ id: `f${index}`, timestampMs: index * 100, screenshot: target ? "target.png" : "blank.png", width: 160, height: 120, labels: [], eventIds: [],
  regions: target ? [{ id: "target", name: `Target f${index}`, type: "dom", kind: "control", tag: "button", bbox: { x: 10, y: 10, width: 50, height: 30 } }] : [] });
let directory: string;
beforeAll(async () => {
  const parent = join(homedir(), "Downloads/lighthouse-vai-live-samples/test-temp");
  await mkdir(parent, { recursive: true }); directory = await mkdtemp(join(parent, "live-"));
  const pixels = new Uint8Array(160 * 120 * 3).fill(255);
  await sharp(pixels, { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, "blank.png"));
  for (let y = 10; y < 40; y++) for (let x = 10; x < 60; x++) pixels.fill(0, (y * 160 + x) * 3, (y * 160 + x) * 3 + 3);
  await sharp(pixels, { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, "target.png"));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

async function until(predicate: () => boolean, message = "condition"): Promise<void> {
  const end = Date.now() + 3000;
  while (!predicate()) { if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`); await Bun.sleep(5); }
}
function provider() {
  const calls: { body: { questions: Record<string, { type: string }>; assets: Record<string, { data_base64: string }>; state: { frameId?: string; candidates?: { name: string }[]; previousScreenshot?: string; elapsedMs?: number } }; resolve: (response: Response) => void; signal?: AbortSignal | null }[] = [];
  let inFlight = 0, peak = 0;
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    inFlight++; peak = Math.max(peak, inFlight);
    const body = await readJevRequest(init);
    return new Promise(resolve => calls.push({ body, signal: init.signal,
      resolve: response => { inFlight--; resolve(response); } }));
  };
  const answer = (index: number, score: number | ((name: string) => number) = 3) => {
    const call = calls[index];
    const answers = Object.fromEntries(Object.entries(call.body.questions).map(([key, question]) => [key,
      key === "frame_state" ? { type: "choice", choice: "blank" } : key === "blank_confidence" ? { type: "noul", noul: 0.98 }
        : question.type === "score" ? { type: "score", score: typeof score === "function" ? score(call.body.state.candidates?.[Number(key.split("_")[1])]?.name ?? "") : score } : { type: "choice", choice: "contrast" }]));
    call.resolve(Response.json({ model: "jev-1.14.0", answers }));
  };
  return { calls, fetch, answer, peak: () => peak };
}

async function sceneFrame(index: number, scene: "A" | "B" | "C" | "D", visible = true): Promise<SampleFrame> {
  const pixels = new Uint8Array(160 * 120 * 3).fill({A:30,B:90,C:150,D:210}[scene]);
  if (visible) for(let y=10;y<40;y++)for(let x=10;x<60;x++) pixels.fill(250,(y*160+x)*3,(y*160+x)*3+3);
  const screenshot=`scene-${index}-${scene}-${visible}.png`;
  await sharp(pixels,{raw:{width:160,height:120,channels:3}}).png().toFile(join(directory,screenshot));
  return {...frame(index),timestampMs:index*2000,screenshot,regions:visible?[{id:`scene-${scene}`,name:`Scene ${scene}`,type:"dom",kind:"control",tag:"button",bbox:{x:10,y:10,width:50,height:30}}]:[]};
}

test("a partially depleted scene interrupts obsolete work and keeps compatible measured reserves", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer({ ...config, topN: 3 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await sceneFrame(0, "A"), old = await sceneFrame(1, "A"), cut = await sceneFrame(2, "B");
  const shared: Region[] = [10, 45, 80, 115].map((x, index) => ({ id: `shared-${index}`, name: `Shared ${index}`, type: "dom", kind: "control", tag: "button", bbox: { x, y: 10, width: 25, height: 30 } }));
  source.regions = structuredClone(shared); old.regions = structuredClone(shared);
  cut.regions = [structuredClone(shared[0]), structuredClone(shared[3]), { id: "new-scene", name: "New scene", type: "dom", kind: "control", tag: "button", bbox: { x: 50, y: 65, width: 60, height: 30 } }];
  for (const current of [source, old, cut]) {
    const pixels = new Uint8Array(160 * 120 * 3).fill(current === cut ? 90 : 30);
    for (const { bbox: b } of current.regions) for (let y = b.y; y < b.y + b.height; y++) pixels.fill(250, (y * 160 + b.x) * 3, (y * 160 + b.x + b.width) * 3);
    await sharp(pixels, { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, current.screenshot));
  }
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => name.startsWith("Shared ") ? 4 - Number(name.at(-1)) : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  expect(source.labels.map(label => label.name)).not.toContain("Shared 3");
  expect(source.scoreMeasurements?.find(label => label.name === "Shared 3")?.score).toBe(1);
  session.push(old, result); await until(() => api.calls.length === 2);
  session.push(cut, result); await until(() => api.calls.length === 3);
  expect(cut.labels.map(label => label.name)).toEqual(["Shared 0", "Shared 3"]);
  expect(cut.labels.every(label => label.tracking?.sourceFrameId === source.id)).toBe(true);
  expect(cut.liveAnalysis?.priority).toBe("scene-change"); expect(old.liveAnalysis?.state).toBe("superseded");
  expect(cut.liveAnalysis?.scoreRequests).toBeUndefined(); // Compatible live survivors forbid a duplicate.
  expect(api.calls[1].signal?.aborted).toBe(true);
  const finished = session.finish(result);
  api.answer(2, name => name === "New scene" ? 3 : name.startsWith("Shared ") ? 4 - Number(name.at(-1)) : 0);
  await finished;
  expect(cut.labels).toHaveLength(3); expect(cut.labels.some(label => label.name === "New scene")).toBe(true);
});

test("an empty protected scene has one delayed score backup with causal winning-fetch telemetry", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await sceneFrame(0, "A"), cut = await sceneFrame(1, "B");
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => name === "Scene A" ? 3 : 0); await until(() => source.liveAnalysis?.state === "complete");
  expect(source.liveAnalysis?.scoreRequests).toBeUndefined();
  session.push(cut, result); await until(() => api.calls.length === 2);
  expect(cut.labels).toHaveLength(0); expect(cut.liveAnalysis?.priority).toBe("scene-change");
  await until(() => api.calls.length === 3, "750ms score backup");
  expect(api.calls[2].body).toEqual(api.calls[1].body);
  api.answer(2, name => name === "Scene B" ? 2.8 : 0);
  await session.finish(result);
  const attempts = cut.liveAnalysis!.scoreRequests!;
  expect(attempts).toHaveLength(2);
  expect(attempts.map(attempt => attempt.state)).toEqual(["cancelled", "won"]);
  expect(attempts[0].startedAtEpochMs).toBe(cut.liveAnalysis!.requestStartedAtEpochMs!);
  expect(attempts[1].startedAtEpochMs - attempts[0].startedAtEpochMs).toBeGreaterThanOrEqual(700);
  expect(cut.liveAnalysis!.winningScoreRequestId).toBe(attempts[1].id);
  expect(cut.liveAnalysis!.winningScoreRequestStartedAtEpochMs).toBe(attempts[1].startedAtEpochMs);
  expect(cut.liveAnalysis!.scoresPublishedAtEpochMs!).toBeGreaterThanOrEqual(attempts[1].settledAtEpochMs!);
  expect(api.calls[1].signal?.aborted).toBe(true);
  expect(cut.labels[0].score).toBe(2.8);
  const published = structuredClone(cut.labels), scoresAt = cut.liveAnalysis!.scoresPublishedAtEpochMs;
  api.answer(1, 4); await Bun.sleep(15);
  expect(cut.labels).toEqual(published); expect(cut.liveAnalysis!.scoresPublishedAtEpochMs).toBe(scoresAt);
  expect(api.calls).toHaveLength(3);
});

test("one device permits at most three duplicate score fetches across repeated empty scene cuts", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const first = await sceneFrame(0, "A"); session.push(first, result);
  await until(() => api.calls.length === 1); api.answer(0, name => name === "Scene A" ? 3 : 0);
  await until(() => first.liveAnalysis?.state === "complete");
  for (const [index, scene] of (["B", "C", "D"] as const).entries()) {
    const cut = await sceneFrame(index + 1, scene), start = api.calls.length;
    session.push(cut, result); await until(() => api.calls.length === start + 2);
    api.answer(start + 1, name => name === `Scene ${scene}` ? 3 : 0);
    await until(() => cut.liveAnalysis?.state === "complete");
    expect(cut.liveAnalysis!.scoreRequests).toHaveLength(2);
  }
  const final = await sceneFrame(4, "A"); session.push(final, result);
  await until(() => api.calls.length === 8); await Bun.sleep(800);
  expect(api.calls).toHaveLength(8); expect(final.liveAnalysis?.scoreRequests).toBeUndefined();
  api.answer(7, name => name === "Scene A" ? 3 : 0); await session.finish(result);
  expect(result.frames.flatMap(sample => sample.liveAnalysis?.scoreRequests ?? []).filter(attempt => attempt.ordinal === 2)).toHaveLength(3);
}, 10_000);

test("initial scores reconsider an already captured cut before obsolete Box work even when latest pixels are unchanged", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 1 });
  const zero = frame(0), source = await sceneFrame(1, "A"), cut = await sceneFrame(2, "B"), latest = await sceneFrame(3, "B");
  session.push(zero, result); await until(() => api.calls.length === 1); api.answer(0);
  session.push(source, result); await until(() => api.calls.length === 2);
  session.push(cut, result); session.push(latest, result); await until(() => !!latest.diffResolution);
  expect(latest.visualChange).toBe(0); expect(api.calls[1].signal?.aborted).toBe(false); expect(api.calls).toHaveLength(2);
  api.answer(1, name => name === "Scene A" ? 3 : 0); await until(() => api.calls.length === 3);
  expect(source.liveAnalysis?.scoresPublishedAtEpochMs).toBeDefined(); expect(source.liveAnalysis?.state).toBe("superseded");
  expect(source.liveAnalysis?.completedAtEpochMs).toBeUndefined(); expect(latest.liveAnalysis?.priority).toBe("scene-change");
  expect(cut.liveAnalysis?.state).toBe("coalesced"); expect(api.calls[2].body.questions.score_0).toBeDefined();
  expect(api.calls[2].body.questions.box_0).toBeUndefined(); expect(api.calls[2].body.state.candidates?.some(item => item.name === "Scene B")).toBe(true);
  const next = api.calls[2].body;
  expect(next.state.elapsedMs).toBe(latest.timestampMs - source.timestampMs);
  expect(next.state.previousScreenshot).toBeDefined();
  const previousPixels = await sharp(Buffer.from(next.assets[next.state.previousScreenshot!].data_base64, "base64"))
    .extract({ left: 0, top: 0, width: source.width, height: source.height }).raw().toBuffer();
  expect(previousPixels[0]).toBeLessThan(60); // the measured dark scene, not the white zero baseline
  expect(latest.labels).toEqual([]);
  await session.cancel();
});

for (const scenario of ["unmeasured", "unchanged", "white"] as const) test(`progressive score reevaluation does not prioritize ${scenario} evidence`, async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer({ ...config, topN: 3 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 1 });
  const source = await sceneFrame(0, "A"), latest = scenario === "white" ? frame(1) : await sceneFrame(1, scenario === "unchanged" ? "A" : "B");
  session.push(source, result); await until(() => api.calls.length === 1);
  session.push(latest, result); await until(() => !!latest.diffResolution);
  api.answer(0, name => scenario !== "unmeasured" && name === "Scene A" ? 3 : 0); await until(() => api.calls.length === 2);
  expect(source.liveAnalysis?.state).toBe("analyzing"); expect(source.liveAnalysis?.supersededAtEpochMs).toBeUndefined();
  expect(latest.liveAnalysis?.priority).toBeUndefined(); expect(api.calls[1].body.questions.box_0).toBeDefined();
  expect(api.calls[0].signal?.aborted).toBe(false);
  await session.cancel();
});

test("one emergency interrupts an obsolete protected score but repeated cuts cannot starve its replacement", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await sceneFrame(0, "A"), old = await sceneFrame(1, "A"), cut = await sceneFrame(2, "B"), middle = await sceneFrame(3, "C"), latest = await sceneFrame(4, "D");
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "Scene A" ? 3 : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  session.push(old, result); await until(() => api.calls.length === 2);
  session.push(cut, result); await until(() => api.calls.length === 3);
  expect(old.liveAnalysis?.state).toBe("superseded"); expect(api.calls[1].signal?.aborted).toBe(true);
  session.push(middle, result); await until(() => api.calls.length === 4, "empty new scene bypasses the obsolete protected score");
  expect(cut.liveAnalysis?.priority).toBe("scene-change"); expect(cut.liveAnalysis?.state).toBe("superseded");
  expect(cut.liveAnalysis?.scoresPublishedAtEpochMs).toBeUndefined(); expect(cut.liveAnalysis?.supersededByFrameId).toBe(middle.id);
  expect(api.calls[2].signal?.aborted).toBe(true); expect(middle.liveAnalysis?.priorityException).toBe("empty-window-emergency");
  expect(api.calls[3].body.state.candidates?.some(item => item.name === "Scene C")).toBe(true);
  session.push(latest, result); await until(() => !!latest.diffResolution);
  expect(api.calls[3].signal?.aborted).toBe(false); expect(latest.liveAnalysis?.priorityException).toBeUndefined();
  api.answer(1, 4); api.answer(2, 4); await Bun.sleep(15);
  expect(old.scoreMeasurements).toBeUndefined(); expect(cut.scoreMeasurements).toBeUndefined(); expect(latest.labels).toEqual([]);
  api.answer(3, name => name === "Scene C" ? 3 : 0); await until(() => api.calls.length === 5);
  expect(api.calls[4].body.state.candidates?.some(item => item.name === "Scene D")).toBe(true);
  const finished = session.finish(result); api.answer(4, name => name === "Scene D" ? 2.8 : 0); const report = await finished;
  expect(report.analyzedFrames).toBe(3); expect(latest.labels[0].name).toBe("Scene D");
  expect(result.frames.filter(frame => frame.liveAnalysis?.priorityException)).toHaveLength(1);
  expect(result.frames.filter(frame => frame.liveAnalysis?.priority)).toHaveLength(3);
  await Bun.sleep(800); // Superseding a pending priority also cancels its delayed score hedge.
  expect(api.calls).toHaveLength(5);
});

test("a genuine empty game cut bypasses a 795ms cooldown and cancels obsolete localization", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 1 });
  const source = await sceneFrame(0, "A"), loading = await sceneFrame(1, "B"), game = await sceneFrame(2, "C");
  loading.timestampMs = 14211; game.timestampMs = 15006;
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => name === "Scene A" ? 3 : 0); await until(() => api.calls.length === 2);
  api.calls[1].resolve(Response.json({ model: "jev-1.14.0", answers: {} }));
  await until(() => source.liveAnalysis?.state === "complete");
  session.push(loading, result); await until(() => api.calls.length === 3);
  api.answer(2, name => name === "Scene B" ? 3 : 0); await until(() => api.calls.length === 4);
  const publishedAt = loading.liveAnalysis?.scoresPublishedAtEpochMs;
  expect(publishedAt).toBeDefined(); expect(api.calls[3].body.questions.box_0).toBeDefined();
  session.push(game, result); await until(() => api.calls.length === 5, "game scores before the cooldown or old Box response");
  expect(game.visualChange!).toBeGreaterThan(.65); expect(game.labels).toEqual([]);
  expect(game.liveAnalysis?.priorityException).toBe("empty-window-emergency");
  expect(loading.liveAnalysis?.state).toBe("superseded"); expect(loading.liveAnalysis?.supersededByFrameId).toBe(game.id);
  expect(loading.liveAnalysis?.scoresPublishedAtEpochMs).toBe(publishedAt); expect(loading.liveAnalysis?.completedAtEpochMs).toBeUndefined();
  expect(api.calls[3].signal?.aborted).toBe(true); expect(api.calls[4].body.questions.score_0).toBeDefined();
  api.answer(4, name => name === "Scene C" ? 2.8 : 0); await until(() => api.calls.length === 6);
  api.calls[5].resolve(Response.json({ model: "jev-1.14.0", answers: {} }));
  const report = await session.finish(result), current = structuredClone(game.labels), sourceScores = structuredClone(loading.scoreMeasurements);
  api.calls[3].resolve(Response.json({ model: "jev-1.14.0", answers: {
    box_0: { type: "box", box: { left: .1, top: .1, right: .5, bottom: .5 }, confidence: .99 }, visible_0: { type: "noul", noul: .99 },
  } }));
  await Bun.sleep(15);
  expect(game.labels).toEqual(current); expect(loading.scoreMeasurements).toEqual(sourceScores);
  expect(loading.liveAnalysis?.completedAtEpochMs).toBeUndefined(); expect(report.analyzedFrames).toBe(3);
  expect(game.labels[0].name).toBe("Scene C"); expect(api.calls).toHaveLength(6);
});

test("a surviving measured target keeps protected first scores and the cooldown intact", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer({ ...config, topN: 2 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await sceneFrame(0, "A"), loading = await sceneFrame(1, "B"), game = await sceneFrame(2, "C");
  loading.timestampMs = 14211; game.timestampMs = 15006;
  for (const sample of [source, loading, game]) sample.regions[0] = { ...sample.regions[0], id: "shared", name: "Shared target" };
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "Shared target" ? 3 : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  session.push(loading, result); await until(() => api.calls.length === 2);
  expect(loading.liveAnalysis?.priority).toBe("scene-change");
  session.push(game, result); await until(() => !!game.diffResolution);
  expect(game.labels.map(label => label.name)).toEqual(["Shared target"]);
  expect(game.visualChange!).toBeGreaterThan(.65); expect(game.liveAnalysis?.priorityException).toBeUndefined();
  expect(api.calls[1].signal?.aborted).toBe(false); expect(api.calls).toHaveLength(2);
  await session.cancel();
});

test("scene cancellation detaches an already accepted body and rejects its late score publication", async () => {
  const api=provider(),result=capture();
  const session=createLiveAnalyzer(config,directory,undefined,{apiKey:"test",fetch:api.fetch,refineLimit:0});
  const source=await sceneFrame(0,"A"),old=await sceneFrame(1,"A"),cut=await sceneFrame(2,"B");
  session.push(source,result);await until(()=>api.calls.length===1);api.answer(0,name=>name==="Scene A"?3:0);
  await until(()=>source.liveAnalysis?.state==="complete");
  session.push(old,result);await until(()=>api.calls.length===2);
  let body!: ReadableStreamDefaultController<Uint8Array>;
  api.calls[1].resolve(new Response(new ReadableStream<Uint8Array>({start(controller){body=controller;}}),{headers:{"content-type":"application/json"}}));
  session.push(cut,result);await until(()=>api.calls.length===3);
  const answers=Object.fromEntries(Object.entries(api.calls[1].body.questions).map(([key,q])=>[key,q.type==="score"?{type:"score",score:4}:{type:"choice",choice:"contrast"}]));
  body.enqueue(new TextEncoder().encode(JSON.stringify({model:"jev-1.14.0",answers})));body.close();await Bun.sleep(15);
  expect(old.scoreMeasurements).toBeUndefined();expect(old.liveAnalysis?.state).toBe("superseded");expect(cut.labels).toEqual([]);
  const finished=session.finish(result);api.answer(2,name=>name==="Scene B"?2.8:0);await finished;
  expect(cut.labels[0].name).toBe("Scene B");expect(api.calls).toHaveLength(3);
});

test("a gradual transition prioritizes a stale active scene after attention is already empty", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await sceneFrame(0, "A"), old = await sceneFrame(1, "A"), partial = await sceneFrame(2, "A", false), cut = await sceneFrame(3, "B");
  const pixels = new Uint8Array(160 * 120 * 3).fill(30);
  for (let y = 0; y < 120; y++) pixels.fill(90, y * 160 * 3, (y * 160 + 80) * 3);
  partial.screenshot = "partial-transition.png";
  await sharp(pixels, { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, partial.screenshot));
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "Scene A" ? 3 : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  session.push(old, result); await until(() => api.calls.length === 2);
  session.push(partial, result); await until(() => !!partial.diffResolution);
  expect(partial.labels).toEqual([]); expect(partial.visualChange!).toBeLessThan(.65); expect(api.calls[1].signal?.aborted).toBe(false);
  session.push(cut, result); await until(() => api.calls.length === 3);
  expect(cut.visualChange!).toBeLessThan(.65); expect(cut.liveAnalysis?.priority).toBe("scene-change");
  expect(api.calls[1].signal?.aborted).toBe(true); expect(old.liveAnalysis?.state).toBe("superseded");
  await session.cancel();
});

test("a dispatched first-content refinement can be superseded without losing its published scores", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 1 });
  const source = await sceneFrame(0, "A"), cut = await sceneFrame(1, "B");
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "Scene A" ? 3 : 0);
  await until(() => api.calls.length === 2);
  const publishedAt = source.liveAnalysis?.scoresPublishedAtEpochMs;
  expect(source.labels[0].localization).toBe("candidate");
  session.push(cut, result); await until(() => api.calls.length === 3);
  expect(source.liveAnalysis?.state).toBe("superseded"); expect(api.calls[1].signal?.aborted).toBe(true);
  expect(source.liveAnalysis?.scoresPublishedAtEpochMs).toBe(publishedAt); expect(source.scoreMeasurements?.[0].score).toBe(3);
  api.answer(2, name => name === "Scene B" ? 2.8 : 0); await until(() => api.calls.length === 4);
  api.calls[3].resolve(Response.json({ model: "jev-1.14.0", answers: {} }));
  const report = await session.finish(result);
  const current = structuredClone(cut.labels);
  api.calls[1].resolve(Response.json({ model: "jev-1.14.0", answers: {
    box_0: { type: "box", box: { left: .1, top: .1, right: .5, bottom: .5 }, confidence: .99 }, visible_0: { type: "noul", noul: .99 },
  } }));
  await Bun.sleep(15);
  expect(cut.labels).toEqual(current); expect(source.labels[0].localization).toBe("candidate");
  expect(source.liveAnalysis?.completedAtEpochMs).toBeUndefined(); expect(report.analyzedFrames).toBe(2);
  expect(api.calls).toHaveLength(4);
});

for (const historical of [false, true]) test(`refinement reranks overlapping winners and fills reserves with historical source=${historical}`, async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer({ ...config, topN: 2 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 2 });
  const source = await sceneFrame(0, "A");
  source.regions = [10, 40, 110].map((x, index) => ({ id: `control-${index}`, name: `Control ${index}`, type: "dom", kind: "control", tag: "button",
    bbox: { x, y: 10, width: index === 2 ? 40 : 60, height: 40 } }));
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => name.startsWith("Control ") ? 3 - Number(name.at(-1)) * .1 : 0);
  await until(() => api.calls.length === 2);
  expect(source.labels.map(label => label.name)).toEqual(["Control 0", "Control 1"]);
  const latest = historical ? { ...structuredClone(source), id: "f1", timestampMs: 100 } : source;
  if (historical) { session.push(latest, result); await until(() => !!latest.labels[0]?.tracking); }
  api.calls[1].resolve(Response.json({ model: "jev-1.14.0", answers: {
    box_0: { type: "box", box: { left: .5, top: .1, right: .9, bottom: .9 }, confidence: .99 }, visible_0: { type: "noul", noul: .99 },
    box_1: { type: "box", box: { left: 0, top: .1, right: .4, bottom: .9 }, confidence: .99 }, visible_1: { type: "noul", noul: .99 },
  } }));
  await until(() => source.liveAnalysis?.state === "complete");
  expect(latest.labels.map(label => label.name)).toEqual(["Control 0", "Control 2"]);
  expect(latest.labels[0].localization).toBe("jev-box"); expect(latest.labels[1].score).toBe(2.8);
  if (historical) {
    expect(source.labels.map(label => label.name)).toEqual(["Control 0", "Control 1"]);
    expect(source.labels.every(label => label.localization === "candidate")).toBe(true);
    expect(source.scoreMeasurements?.filter(label => label.localization === "jev-box")).toHaveLength(2);
    await session.cancel();
  } else { await session.finish(result); expect(api.calls).toHaveLength(2); }
});

test("scores publish before refinement and final refinement cannot revive a removed then returned target", async () => {
  const api=provider(),result=capture(),reports:AttentionReport[]=[];
  const session=createLiveAnalyzer(config,directory,report=>reports.push(report),{apiKey:"test",fetch:api.fetch,refineLimit:1});
  const source=await sceneFrame(0,"A"),visible=await sceneFrame(1,"A"),removed=await sceneFrame(2,"A",false),returned=await sceneFrame(3,"A");
  session.push(source,result);await until(()=>api.calls.length===1);api.answer(0,name=>name==="Scene A"?3:0);
  await until(()=>api.calls.length===2,"refinement request after visible raw scores");
  expect(source.labels[0].localization).toBe("candidate");expect(source.labels[0].score).toBe(3);
  expect(source.liveAnalysis?.state).toBe("analyzing");expect(source.liveAnalysis?.scoresPublishedAtEpochMs).toBeDefined();
  expect(source.liveAnalysis?.completedAtEpochMs).toBeUndefined();expect(reports.at(-1)?.analyzedFrames).toBe(1);
  session.push(visible,result);session.push(removed,result);session.push(returned,result);await until(()=>!!returned.diffResolution);
  expect(visible.labels[0].score).toBe(3);expect(removed.labels).toEqual([]);expect(returned.labels).toEqual([]);
  api.calls[1].resolve(Response.json({model:"jev-1.14.0",answers:{box_0:{type:"box",box:{left:.1,top:.1,right:.5,bottom:.5},confidence:.99},visible_0:{type:"noul",noul:.99}}}));
  await until(()=>source.liveAnalysis?.state==="complete");await until(()=>api.calls.length===3);
  expect(source.labels[0].localization).toBe("jev-box");expect(source.labels[0].score).toBe(3);
  expect(visible.labels[0].score).toBe(3);expect(visible.labels[0].localization).toBe("candidate");
  expect(visible.labels[0].tracking?.sourceFrameId).toBe(source.id);expect(removed.labels).toEqual([]);
  expect(returned.labels).toEqual([]);expect(reports.at(-1)?.analyzedFrames).toBe(1);
  await session.cancel();
});

test("the final drain deadline preserves published scores and rejects late refinement", async () => {
  const api = provider(), result = capture(); let updates = 0;
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", fetch: api.fetch, refineLimit: 1, finalDrainTimeoutMs: 40 });
  const source = await sceneFrame(0, "A");
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "Scene A" ? 3 : 0);
  await until(() => api.calls.length === 2);
  const visible = structuredClone(source.labels);
  await expect(session.finish(result)).rejects.toThrow("Live final drain exceeded");
  const count = updates;
  expect(source.labels).toEqual(visible); expect(source.analysis).toBe("analyzed"); expect(api.calls[1].signal?.aborted).toBe(true);
  api.calls[1].resolve(Response.json({ model: "jev-1.14.0", answers: {
    box_0: { type: "box", box: { left: .1, top: .1, right: .5, bottom: .5 }, confidence: .99 }, visible_0: { type: "noul", noul: .99 },
  } }));
  await Bun.sleep(15);
  expect(source.labels).toEqual(visible); expect(source.scoreMeasurements?.[0].localization).toBe("candidate"); expect(updates).toBe(count);
});

test("cancelling a protected scene aborts both active and latest work without later updates", async () => {
  const api=provider(),result=capture();let updates=0;
  const session=createLiveAnalyzer(config,directory,()=>{updates++;},{apiKey:"test",fetch:api.fetch,refineLimit:0});
  const source=await sceneFrame(0,"A"),old=await sceneFrame(1,"A"),cut=await sceneFrame(2,"B"),latest=await sceneFrame(3,"B");
  session.push(source,result);await until(()=>api.calls.length===1);api.answer(0,name=>name==="Scene A"?3:0);await until(()=>source.liveAnalysis?.state==="complete");
  session.push(old,result);await until(()=>api.calls.length===2);session.push(cut,result);session.push(latest,result);await until(()=>api.calls.length===3);
  await session.cancel();const count=updates;
  expect(api.calls[2].signal?.aborted).toBe(true);expect(latest.liveAnalysis?.state).toBe("failed");
  api.answer(1);api.answer(2);await Bun.sleep(15);expect(updates).toBe(count);expect(api.calls).toHaveLength(3);
});

test("slow zero runs independently while first content is protected and final content drains", async () => {
  const api = provider(), result = capture(), updates: AttentionReport[] = [];
  const session = createLiveAnalyzer(config, directory, report => updates.push(report), { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0), one = frame(1, true), two = frame(2), last = frame(3, true);
  const eventArray = result.events;
  session.push(zero, result);
  await until(() => api.calls.length === 1, "zero request");
  expect(api.calls[0].body.state.frameId).toBe("f0");
  expect(zero.liveAnalysis?.requestStartedAtEpochMs).toBeGreaterThanOrEqual(zero.liveAnalysis!.startedAtEpochMs!);
  expect(zero.liveAnalysis?.state).toBe("analyzing");
  expect(result.completedAtEpochMs).toBeUndefined();
  result.events.push({ id: "native-mutation", type: "mutation", timestampMs: 50 });
  session.push(one, result); session.push(two, result); session.push(last, result);
  await until(() => !!last.diffResolution, "all-frame local differences");
  await until(() => api.calls.length === 2, "first content request before baseline resolves");
  expect(one.liveAnalysis?.state).toBe("analyzing");
  expect(api.calls[1].body.state.candidates?.some(item => item.name.startsWith("Target f1"))).toBe(true);
  expect(one.eventIds).toContain("native-mutation");
  expect(two.liveAnalysis?.state).toBe("coalesced");
  expect([one, two, last].every(item => (item.changes?.length ?? 0) > 0)).toBe(true);
  expect(zero.liveAnalysis?.completedAtEpochMs).toBeUndefined();
  result.completedAtEpochMs = Date.now();
  const finished = session.finish(result);
  api.answer(1);
  await until(() => api.calls.length === 3, "latest request");
  expect(api.calls[2].body.state.candidates?.some(item => item.name.startsWith("Target f3"))).toBe(true);
  api.answer(2);
  await until(() => last.liveAnalysis?.state === "complete");
  const visible = structuredClone(last.labels);
  api.answer(0);
  const report = await finished;
  expect(api.peak()).toBe(2);
  expect(report.analyzedFrames).toBe(3);
  expect(last.labels).toEqual(visible);
  expect(result.frames).toHaveLength(4);
  expect(result.events).toBe(eventArray);
  expect(one.liveAnalysis!.requestStartedAtEpochMs!).toBeLessThan(zero.liveAnalysis!.completedAtEpochMs!);
  expect(two.liveAnalysis?.startedAtEpochMs).toBeUndefined();
  expect(zero.assessment?.state).toBe("blank");
  expect(last.liveAnalysis?.state).toBe("complete");
  expect(last.labels).toHaveLength(1);
  expect(last.labels[0].frameId).toBe(last.id);
  expect(last.labels[0].tracking).toBeUndefined();
  expect(zero.liveAnalysis!.requestStartedAtEpochMs!).toBeLessThanOrEqual(result.completedAtEpochMs!);
  const before = updates.length;
  session.push(frame(4), result); await Bun.sleep(10);
  expect(updates).toHaveLength(before);
  expect(result.frames).toHaveLength(4);
});

test("rapid pushes before image reads cannot coalesce away frame zero", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0), last = frame(9, true);
  session.push(zero, result);
  for (let index = 1; index < 9; index++) session.push(frame(index), result);
  session.push(last, result);
  const finished = session.finish(result);
  await until(() => api.calls.length === 2);
  expect(api.calls[0].body.state.frameId).toBe(zero.id);
  expect(api.calls[1].body.state.candidates?.some(item => item.name.startsWith("Target f9"))).toBe(true);
  api.answer(1); api.answer(0); await finished;
  expect(api.calls).toHaveLength(2);
  expect(result.frames.filter(item => item.liveAnalysis?.state === "coalesced")).toHaveLength(8);
});

test("rapid first content is protected while metadata-only and repeated white samples are not reassessed", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0), unpainted = { ...frame(1, true), screenshot: "blank.png" }, first = frame(2, true), superseded = frame(3, true), last = frame(4, true);
  for (const current of [zero, unpainted, first, superseded, last]) session.push(current, result);
  const finished = session.finish(result);
  await until(() => api.calls.length === 2);
  expect(api.calls[0].body.state.frameId).toBe(zero.id);
  expect(api.calls[1].body.state.candidates?.some(item => item.name.startsWith("Target f2"))).toBe(true);
  expect(first.liveAnalysis?.state).toBe("analyzing");
  expect(unpainted.liveAnalysis?.state).toBe("coalesced");
  expect(unpainted.liveAnalysis?.requestStartedAtEpochMs).toBeUndefined();
  expect(unpainted.assessment).toBeUndefined();
  expect(superseded.liveAnalysis?.state).toBe("coalesced");
  api.answer(1); await until(() => api.calls.length === 3);
  expect(last.liveAnalysis?.state).toBe("analyzing");
  expect(last.liveAnalysis?.requestStartedAtEpochMs).toBeDefined();
  expect(superseded.liveAnalysis?.requestStartedAtEpochMs).toBeUndefined();
  api.answer(2); api.answer(0); await finished;
  expect(api.peak()).toBe(2);
});

test("uniform nonwhite screens and tiny painted features trigger content even without DOM candidates", async () => {
  for (const [name, color, tiny] of [["black", 0, false], ["purple", 120, false], ["tiny", 255, true]] as const) {
    const pixels = new Uint8Array(160 * 120 * 3).fill(color);
    if (name === "purple") for (let i = 0; i < pixels.length; i += 3) { pixels[i + 1] = 30; pixels[i + 2] = 180; }
    if (tiny) pixels.set([0, 0, 0], (10 * 160 + 10) * 3);
    const screenshot = `${name}.png`;
    await sharp(pixels, { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, screenshot));
    const api = provider(), result = capture();
    const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
    const zero = frame(0), painted = { ...frame(1), screenshot };
    session.push(zero, result); session.push(painted, result);
    await until(() => api.calls.length === 2);
    expect(painted.liveAnalysis?.requestStartedAtEpochMs).toBeDefined();
    expect(zero.liveAnalysis?.completedAtEpochMs).toBeUndefined();
    expect(painted.liveAnalysis?.state).toBe("analyzing");
    await session.cancel();
    expect(api.calls.every(call => call.signal?.aborted)).toBe(true);
  }
});

test("an approximately white background is deduplicated but the final blank still receives an assessment", async () => {
  await sharp(new Uint8Array(160 * 120 * 3).fill(254), { raw: { width: 160, height: 120, channels: 3 } }).png().toFile(join(directory, "almost-white.png"));
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0), duplicate = { ...frame(1), screenshot: "almost-white.png" }, first = frame(2, true), last = frame(3);
  for (const current of [zero, duplicate, first, last]) session.push(current, result);
  await until(() => api.calls.length === 2 && !!last.diffResolution);
  expect(duplicate.liveAnalysis?.requestStartedAtEpochMs).toBeUndefined();
  expect(last.liveAnalysis?.state).toBe("coalesced");
  const finished = session.finish(result); api.answer(1);
  await until(() => api.calls.length === 3);
  expect(api.calls[2].body.state.frameId).toBe(last.id);
  api.answer(2); api.answer(0); await finished;
  expect(last.assessment?.state).toBe("blank");
  expect(last.labels).toEqual([]);
  expect(api.peak()).toBe(2);
});

test("cancelling both lanes settles stalled bodies and prevents late publication", async () => {
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [], signals: (AbortSignal | null | undefined)[] = [];
  const result = capture(); let updates = 0;
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", refineLimit: 0, fetch: async (_url, init) => {
    signals.push(init.signal);
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { bodies.push(controller); } }), { headers: { "content-type": "application/json" } });
  } });
  session.push(frame(0), result); session.push(frame(1, true), result);
  await until(() => bodies.length === 2);
  const count = updates;
  await Promise.race([session.cancel(), Bun.sleep(250).then(() => { throw new Error("both-lane cancel did not settle"); })]);
  bodies.forEach(body => body.close()); await Bun.sleep(15);
  expect(signals.every(signal => signal?.aborted)).toBe(true);
  expect(updates).toBe(count);
  expect(result.frames.every(frame => frame.labels.length === 0 && !frame.assessment)).toBe(true);
});

test("late baseline failure stops the audit without clearing completed content labels", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0), first = frame(1, true);
  session.push(zero, result); session.push(first, result); await until(() => api.calls.length === 2);
  api.answer(1); await until(() => first.liveAnalysis?.state === "complete");
  const labels = structuredClone(first.labels);
  api.calls[0].resolve(new Response("private provider failure", { status: 403 }));
  await until(() => zero.liveAnalysis?.state === "failed");
  await expect(session.finish(result)).rejects.toThrow("HTTP 403");
  expect(first.labels).toEqual(labels);
  expect(first.liveAnalysis?.state).toBe("complete");
  await session.cancel();
});

test("the shared final-drain deadline aborts both independent workflows", async () => {
  const api = provider(), result = capture(); let updates = 0;
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", fetch: api.fetch, refineLimit: 0, workflowTimeoutMs: 1000, finalDrainTimeoutMs: 20 });
  const zero = frame(0), first = frame(1, true);
  session.push(zero, result); session.push(first, result); await until(() => api.calls.length === 2);
  await expect(session.finish(result)).rejects.toThrow("Live final drain exceeded its 20 ms limit");
  expect(api.calls.every(call => call.signal?.aborted)).toBe(true);
  expect([zero, first].every(frame => frame.liveAnalysis?.state === "failed")).toBe(true);
  const count = updates;
  api.answer(1); api.answer(0); await Bun.sleep(15);
  expect(updates).toBe(count);
  expect(first.labels).toEqual([]);
  expect(zero.assessment).toBeUndefined();
  await session.cancel();
});

test("a delayed source response cannot revive a target removed in an intervening frame", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = frame(0, true), removed = frame(1), returned = frame(2, true);
  session.push(source, result); await until(() => api.calls.length === 1);
  session.push(removed, result); session.push(returned, result);
  await until(() => !!returned.diffResolution);
  api.answer(0);
  await until(() => api.calls.length === 2);
  expect(source.labels).toHaveLength(1);
  expect(removed.labels).toEqual([]);
  expect(returned.labels).toEqual([]);
  const finished = session.finish(result); api.answer(1, 2.5); await finished;
  expect(returned.labels[0].score).toBe(2.5);
  expect(returned.labels[0].tracking).toBeUndefined();
});

test("all-frame tracking holds visible labels at full opacity while latest-pending work waits", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = frame(0, true);
  session.push(zero, result); await until(() => api.calls.length === 1); api.answer(0, 3.5);
  await until(() => zero.liveAnalysis?.state === "complete");
  const one = frame(1, true), two = frame(2, true), last = frame(3, true);
  session.push(one, result); await until(() => api.calls.length === 2);
  session.push(two, result); session.push(last, result);
  await until(() => !!last.diffResolution);
  for (const held of [one, two, last]) {
    expect(held.labels).toHaveLength(1);
    expect(held.labels[0].attention?.decay).toBe(1);
    expect(held.labels[0].score).toBe(3.5);
    expect(held.labels[0].tracking?.sourceFrameId).toBe(zero.id);
  }
  expect(two.liveAnalysis?.state).toBe("coalesced");
  const finished = session.finish(result); api.answer(1, 3);
  await until(() => api.calls.length === 3); api.answer(2, 2.8); await finished;
  expect(api.peak()).toBe(1);
  expect(result.frames.every(item => item.labels.length <= config.topN)).toBe(true);
});

test("an image-only tail holds published pixels through pending refinement and a new viewport zero supersedes them", async () => {
  const api = provider(), result = capture(), reports: AttentionReport[] = [];
  const source = frame(0, true), tail = { ...frame(1), screenshot: source.screenshot };
  const raster = await readRaster(join(directory, source.screenshot), source);
  const proposal = selectRegions({ ...tail, regions: [] }, raster).find(region => region.kind === "image-patch")!;
  expect(proposal).toBeDefined();
  source.regions = [{ id: "measured-control", name: "Measured crop", type: "dom", kind: "control", tag: "button", bbox: { ...proposal.bbox } }];
  source.domObservation = { status: "complete", documentTimeOrigin: 1000 };
  tail.domObservation = { status: "unavailable", reason: "postcheck-timeout", documentTimeOrigin: 1000, beforeTimestampMs: 95 };
  const session = createLiveAnalyzer(config, directory, report => reports.push(report), { apiKey: "test", fetch: api.fetch, refineLimit: 1 });
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => name === "Measured crop" ? 3 : 0); await until(() => api.calls.length === 2);
  expect(source.liveAnalysis?.scoresPublishedAtEpochMs).toBeDefined(); expect(source.liveAnalysis?.completedAtEpochMs).toBeUndefined();
  session.push(tail, result); await until(() => !!tail.diffResolution);
  const held = structuredClone(tail.labels[0]);
  expect(tail.labels).toHaveLength(1); expect(held.score).toBe(3); expect(held.type).toBe("visual-region");
  expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "f0", sourceTimestampMs: 0, sourceRegionId: "measured-control", domEvidence: "unavailable", pixelReferenceFrameId: "f0" });
  expect(tail.regions.find(region => region.id === held.regionId)?.domSource).toBeUndefined();
  expect(tail.regions.some(region => region.type === "dom")).toBe(false);
  api.calls[1].resolve(Response.json({ model: "jev-1.14.0", answers: {} }));
  await until(() => api.calls.length === 3);
  // The latest model has rebuilt sampled.regions from viewport pixels while
  // the already published held label remains tied to its original score.
  expect(tail.labels).toHaveLength(1); expect(tail.labels[0].tracking).toEqual(held.tracking); expect(tail.labels[0].score).toBe(3);
  expect(api.calls[2].body.state.candidates?.some(region => region.name === "Image detail")).toBe(true);
  api.answer(2, 0); await until(() => !!tail.liveAnalysis?.scoresPublishedAtEpochMs);
  expect(tail.labels).toEqual([]); expect(tail.scoreMeasurements?.every(label => label.score === 0)).toBe(true);
  await until(() => api.calls.length === 4);
  const finished = session.finish(result); api.calls[3].resolve(Response.json({ model: "jev-1.14.0", answers: {} })); await finished;
  expect(tail.labels).toEqual([]); expect(source.labels[0].score).toBe(3);
  expect(reports.at(-1)?.analyzedFrames).toBe(2); expect(api.calls).toHaveLength(4);
});

test("failures publish immediately, stop the next capture sample, and never become heuristic results", async () => {
  const result = capture(); let calls = 0, publishedFailure = false;
  const session = createLiveAnalyzer(config, directory, () => { publishedFailure ||= result.frames.some(item => item.liveAnalysis?.state === "failed"); }, { apiKey: "test", fetch: async () => { calls++; return new Response("secret provider text", { status: 403 }); } });
  const zero = frame(0); session.push(zero, result);
  await until(() => zero.liveAnalysis?.state === "failed");
  expect(publishedFailure).toBe(true);
  expect(() => session.push(frame(1, true), result)).toThrow("HTTP 403");
  await expect(session.finish(result)).rejects.toThrow("HTTP 403");
  expect(calls).toBe(1);
  expect(result.frames.every(item => item.labels.length === 0)).toBe(true);
  await session.cancel();
});

test("cancel aborts even an injected fetch that ignores signals and prevents later updates", async () => {
  const api = provider(), result = capture(); let updates = 0;
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", fetch: api.fetch });
  session.push(frame(0), result); await until(() => api.calls.length === 1);
  const count = updates;
  await session.cancel();
  expect(api.calls[0].signal?.aborted).toBe(true);
  api.answer(0); session.push(frame(1), result); await Bun.sleep(20);
  expect(updates).toBe(count);
  expect(api.calls).toHaveLength(1);
});

test("cancel before local preparation settles without starting a request", async () => {
  const api = provider(), result = capture();
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch });
  session.push(frame(0), result);
  await session.cancel();
  expect(api.calls).toHaveLength(0);
});

test("cancel settles while an accepted response body never finishes", async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>, requests = 0, updates = 0;
  const result = capture();
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", fetch: async () => {
    requests++;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }), { headers: { "content-type": "application/json" } });
  } });
  session.push(frame(0), result); await until(() => requests === 1);
  const count = updates;
  await Promise.race([session.cancel(), Bun.sleep(250).then(() => { throw new Error("cancel did not settle"); })]);
  body.close(); await Bun.sleep(15);
  expect(updates).toBe(count);
  expect(result.frames[0].assessment).toBeUndefined();
});

test("the final drain has a deadline even when JSON parsing is stalled", async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>, requests = 0, updates = 0;
  const result = capture();
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", workflowTimeoutMs: 1000, finalDrainTimeoutMs: 20, fetch: async () => {
    requests++;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }), { headers: { "content-type": "application/json" } });
  } });
  const zero = frame(0); session.push(zero, result); await until(() => requests === 1);
  await expect(session.finish(result)).rejects.toThrow("Live final drain exceeded its 20 ms limit");
  expect(zero.liveAnalysis?.state).toBe("failed");
  const count = updates;
  body.enqueue(new TextEncoder().encode(JSON.stringify({ model: "test", answers: { frame_state: { type: "choice", choice: "blank" }, blank_confidence: { type: "noul", noul: 0.99 } } })));
  body.close(); await Bun.sleep(15);
  expect(zero.assessment).toBeUndefined();
  expect(zero.labels).toEqual([]);
  expect(updates).toBe(count);
  await session.cancel();
});

test("a whole model workflow timeout stops further provider work", async () => {
  const api = provider(), result = capture(); let updates = 0;
  const session = createLiveAnalyzer(config, directory, () => { updates++; }, { apiKey: "test", fetch: api.fetch, workflowTimeoutMs: 20, finalDrainTimeoutMs: 1000 });
  const zero = frame(0); session.push(zero, result);
  await until(() => zero.liveAnalysis?.state === "failed");
  await expect(session.finish(result)).rejects.toThrow("Live baseline workflow exceeded its 20 ms limit");
  // Image encoding belongs to this deadline too, so a busy run may expire
  // before HTTP dispatch. Any request that did start must already be aborted.
  const requests = api.calls.length, count = updates;
  expect(requests).toBeLessThanOrEqual(1);
  api.calls.forEach((call, index) => { expect(call.signal?.aborted).toBe(true); api.answer(index); });
  await Bun.sleep(20);
  expect(api.calls).toHaveLength(requests); expect(updates).toBe(count);
  expect(zero.assessment).toBeUndefined(); expect(zero.labels).toEqual([]);
  await session.cancel(); session.push(frame(1), result); await Bun.sleep(10);
  expect(api.calls).toHaveLength(requests); expect(updates).toBe(count);
  expect(result.frames).toHaveLength(1);
});

test("an internally retained score cannot revive a target omitted from the latest model batch", async () => {
  const base: Region[] = ["a", "b", "c"].map((id, index) => ({ id, name: id, type: "dom", kind: "control", tag: "button", bbox: { x: 20 + index * 110, y: 20, width: 50, height: 30 } }));
  const extra: Region[] = Array.from({ length: 12 }, (_, index) => ({ id: `new${index}`, name: `new${index}`, type: "dom", kind: "control", tag: "button", bbox: { x: 20 + index % 5 * 90, y: 90 + Math.floor(index / 5) * 65, width: 80, height: 50 } }));
  const frames: SampleFrame[] = [];
  for (let index = 0; index < 4; index++) {
    const regions = index === 2 ? base.slice(0, 2) : index === 3 ? [...base, ...extra] : base;
    const pixels = new Uint8Array(480 * 320 * 3).fill(255);
    for (const region of regions) for (let y = region.bbox.y; y < region.bbox.y + region.bbox.height; y++) for (let x = region.bbox.x; x < region.bbox.x + region.bbox.width; x++) pixels.fill(0, (y * 480 + x) * 3, (y * 480 + x) * 3 + 3);
    const screenshot = `incumbent-${index}.png`;
    await sharp(pixels, { raw: { width: 480, height: 320, channels: 3 } }).png().toFile(join(directory, screenshot));
    frames.push({ ...frame(index), screenshot, width: 480, height: 320, regions: structuredClone(regions) });
  }
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 320 } };
  const session = createLiveAnalyzer({ ...config, topN: 3 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const score = (name: string) => ({ a: 3.9, b: 3.8, c: 3.7 }[name] ?? 0);
  session.push(frames[0], result); await until(() => api.calls.length === 1); api.answer(0, score);
  await until(() => frames[0].liveAnalysis?.state === "complete");
  session.push(frames[1], result); await until(() => api.calls.length === 2);
  session.push(frames[2], result); session.push(frames[3], result); await until(() => !!frames[3].diffResolution);
  api.answer(1, score); await until(() => api.calls.length === 3);
  expect(api.calls[2].body.state.candidates?.some(item => item.name === "c")).toBe(false);
  expect(frames[3].labels.some(label => label.regionId === "c")).toBe(false);
  const finished = session.finish(result); api.answer(2, 0); await finished;
  expect(frames[3].labels.some(label => label.regionId === "c")).toBe(false);
});

test("late responses hold two consecutive remounts but cannot restore their score after intervening removal", async () => {
  const base: Region[] = ["a", "b", "c"].map((id, index) => ({ id, name: id, type: "dom", kind: "control", tag: "button", bbox: { x: 20 + index * 110, y: 20, width: 50, height: 30 } }));
  const extra: Region[] = Array.from({ length: 12 }, (_, index) => ({ id: `new${index}`, name: `new${index}`, type: "dom", kind: "control", tag: "button", bbox: { x: 20 + index % 5 * 90, y: 90 + Math.floor(index / 5) * 65, width: 80, height: 50 } }));
  const frames: SampleFrame[] = [];
  for (let index = 0; index < 5; index++) {
    const targets = base.map(region => region.id === "c" && index > 0 ? { ...region, id: index === 1 ? "c-remount-1" : "c-remount-2" } : region);
    const regions = index === 3 ? [...targets.slice(0, 2), ...extra] : index >= 2 ? [...targets, ...extra] : targets;
    const pixels = new Uint8Array(480 * 320 * 3).fill(255);
    for (const region of regions) for (let y = region.bbox.y; y < region.bbox.y + region.bbox.height; y++) for (let x = region.bbox.x; x < region.bbox.x + region.bbox.width; x++) {
      const glyph = x >= region.bbox.x + 10 && x < region.bbox.x + 18 && y >= region.bbox.y + 8 && y < region.bbox.y + 20;
      pixels.fill(glyph ? 255 : 0, (y * 480 + x) * 3, (y * 480 + x) * 3 + 3);
    }
    const screenshot = `remount-${index}.png`;
    await sharp(pixels, { raw: { width: 480, height: 320, channels: 3 } }).png().toFile(join(directory, screenshot));
    frames.push({ ...frame(index), screenshot, width: 480, height: 320, regions: structuredClone(regions) });
  }
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 320 } };
  const session = createLiveAnalyzer({ ...config, topN: 3 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  session.push(frames[0], result); await until(() => api.calls.length === 1);
  session.push(frames[1], result); session.push(frames[2], result); await until(() => !!frames[2].diffResolution);
  api.answer(0, name => ({ a: 3.9, b: 3.8, c: 3.7 }[name] ?? 0));
  await until(() => api.calls.length === 2);
  expect(api.calls[1].body.state.candidates?.some(item => item.name === "c")).toBe(false);
  for (const index of [1, 2]) {
    const held = frames[index].labels.find(label => label.name === "c")!;
    expect(held.regionId).toBe(`c-remount-${index}`);
    expect(held.tracking).toEqual({ mode: "held", sourceFrameId: "f0", sourceTimestampMs: 0, sourceRegionId: "c" });
    expect(held.score).toBe(3.7);
  }
  session.push(frames[3], result); session.push(frames[4], result); await until(() => !!frames[4].diffResolution);
  expect(frames[3].labels.some(label => label.name === "c")).toBe(false);
  expect(frames[4].labels.some(label => label.name === "c")).toBe(false);
  api.answer(1, 0); await until(() => api.calls.length === 3);
  expect(api.calls[2].body.state.candidates?.some(item => item.name === "c")).toBe(false);
  const finished = session.finish(result); api.answer(2, 0); await finished;
  expect(frames[4].labels.some(label => label.name === "c")).toBe(false);
  expect(frames.every(frame => frame.labels.length <= 3 && new Set(frame.labels.map(label => label.regionId)).size === frame.labels.length)).toBe(true);
});

async function reserveFrame(index: number, ids: string[]): Promise<SampleFrame> {
  const regions: Region[] = ids.map(id => ({ id, name: id, type: "dom", kind: "control", tag: "button",
    bbox: { x: 10 + "abcde".indexOf(id) * 85, y: 20, width: 60, height: 40 } }));
  const pixels = new Uint8Array(480 * 120 * 3).fill(255);
  for (const region of regions) for (let y = 20; y < 60; y++) for (let x = region.bbox.x; x < region.bbox.x + 60; x++) {
    pixels.fill(x > region.bbox.x + 15 && x < region.bbox.x + 25 && y > 30 && y < 50 ? 255 : 0, (y * 480 + x) * 3, (y * 480 + x) * 3 + 3);
  }
  const screenshot = `reserve-${index}-${ids.join("")}.png`;
  await sharp(pixels, { raw: { width: 480, height: 120, channels: 3 } }).png().toFile(join(directory, screenshot));
  return { ...frame(index), screenshot, width: 480, height: 120, regions };
}

test("still-visible measured reserves fill vacancies without displacing survivors or reviving a lost tail", async () => {
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 120 } };
  const session = createLiveAnalyzer({ ...config, topN: 2 }, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await reserveFrame(0, ["a", "b", "c", "d"]);
  session.push(source, result); await until(() => api.calls.length === 1);
  api.answer(0, name => ({ a: 4, b: 3, c: 2, d: 1 }[name] ?? 0));
  await until(() => source.liveAnalysis?.state === "complete");
  expect(source.labels.map(label => label.regionId)).toEqual(["a", "b"]);
  expect(source.scoreMeasurements?.find(label => label.regionId === "d")?.score).toBe(1);
  expect(source.scoreMeasurements!.length).toBeLessThanOrEqual(8);
  expect(source.scoreMeasurements!.every(label => !label.tracking)).toBe(true);
  const lostTail = await reserveFrame(1, ["a", "b", "d"]);
  session.push(lostTail, result); await until(() => api.calls.length === 2);
  expect(lostTail.labels.map(label => label.regionId)).toEqual(["a", "b"]);
  const vacancy = await reserveFrame(2, ["b", "c", "d", "e"]);
  session.push(vacancy, result); await until(() => !!vacancy.diffResolution);
  expect(vacancy.labels.map(label => label.regionId)).toEqual(["b", "d"]);
  expect(vacancy.labels[1].tracking).toEqual({ mode: "held", sourceFrameId: source.id, sourceTimestampMs: 0 });
  expect(vacancy.labels[1].score).toBe(1);
  expect(vacancy.labels[1].attention?.evidence).toEqual([]);
  expect(vacancy.labels[1].attention?.decay).toBe(1);
  const steady = await reserveFrame(3, ["b", "c", "d", "e"]);
  session.push(steady, result); await until(() => !!steady.diffResolution);
  expect(steady.labels.map(label => label.regionId)).toEqual(["b", "d"]);
  expect(steady.scoreMeasurements).toBeUndefined();
  await session.cancel();
});

test("zero-score or never-measured candidates cannot fill an empty attention window", async () => {
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 120 } };
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await reserveFrame(0, ["a", "b"]);
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "a" ? 3 : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  const gone = await reserveFrame(1, ["b", "e"]);
  session.push(gone, result); await until(() => !!gone.diffResolution);
  expect(source.scoreMeasurements?.find(label => label.regionId === "b")?.score).toBe(0);
  expect(gone.labels).toEqual([]);
  await session.cancel();
});

test("a promoted reserve survives a later model batch that does not remeasure it", async () => {
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 120 } };
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const source = await reserveFrame(0, ["a", "b"]);
  session.push(source, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "a" ? 4 : name === "b" ? 3 : 0);
  await until(() => source.liveAnalysis?.state === "complete");
  const current = await reserveFrame(1, ["b"]);
  current.regions.push(...Array.from({ length: 12 }, (_, index): Region => ({ id: `extra-${index}`, name: `Extra ${index}`, type: "dom", kind: "control", tag: "button",
    bbox: { x: index * 38, y: 70, width: 36, height: 50 } })));
  const pixels = await sharp(join(directory, current.screenshot)).raw().toBuffer();
  for (const region of current.regions.slice(1)) for (let y = 70; y < 120; y++) for (let x = region.bbox.x; x < region.bbox.x + 36; x++) {
    pixels.fill(x > region.bbox.x + 10 && x < region.bbox.x + 18 && y > 80 && y < 110 ? 255 : 0, (y * 480 + x) * 3, (y * 480 + x) * 3 + 3);
  }
  await sharp(pixels, { raw: { width: 480, height: 120, channels: 3 } }).png().toFile(join(directory, current.screenshot));
  session.push(current, result); await until(() => api.calls.length === 2);
  expect(current.labels[0].regionId).toBe("b");
  expect(api.calls[1].body.state.candidates?.some(item => item.name === "b")).toBe(false);
  api.answer(1, 0); await until(() => current.liveAnalysis?.state === "complete");
  expect(current.scoreMeasurements?.some(label => label.regionId === "b")).toBe(false);
  expect(current.labels[0].regionId).toBe("b");
  expect(current.labels[0].score).toBe(3);
  expect(current.labels[0].tracking).toEqual({ mode: "held", sourceFrameId: source.id, sourceTimestampMs: 0 });
  await session.finish(result);
});

async function crowdedReserveFrame(index: number, ids: string[]): Promise<SampleFrame> {
  const current = await reserveFrame(index, ids);
  current.regions.push(...Array.from({ length: 12 }, (_, i): Region => ({ id: `extra-${i}`, name: `Extra ${i}`, type: "dom", kind: "control", tag: "button",
    bbox: { x: i * 38, y: 70, width: 36, height: 50 } })));
  const pixels = await sharp(join(directory, current.screenshot)).raw().toBuffer();
  for (const region of current.regions.slice(ids.length)) for (let y = 70; y < 120; y++) for (let x = region.bbox.x; x < region.bbox.x + 36; x++) {
    pixels.fill(x > region.bbox.x + 10 && x < region.bbox.x + 18 && y > 80 && y < 110 ? 255 : 0, (y * 480 + x) * 3, (y * 480 + x) * 3 + 3);
  }
  await sharp(pixels, { raw: { width: 480, height: 120, channels: 3 } }).png().toFile(join(directory, current.screenshot));
  return current;
}

test("a hidden reserve survives delayed omitted batches, fills immediately, and a later zero permanently replaces its score", async () => {
  const api = provider(), result = { ...capture(), viewport: { width: 480, height: 120 } };
  const session = createLiveAnalyzer(config, directory, undefined, { apiKey: "test", fetch: api.fetch, refineLimit: 0 });
  const zero = await reserveFrame(0, ["a", "d"]);
  session.push(zero, result); await until(() => api.calls.length === 1); api.answer(0, name => name === "a" ? 4 : name === "d" ? 2 : 0);
  await until(() => zero.liveAnalysis?.state === "complete");
  expect(zero.labels[0].regionId).toBe("a");
  const waiting = await crowdedReserveFrame(1, ["a", "d"]);
  session.push(waiting, result); await until(() => api.calls.length === 2);
  expect(api.calls[1].body.state.candidates?.some(item => item.name === "d")).toBe(false);
  const vacancy = await crowdedReserveFrame(2, ["d"]);
  session.push(vacancy, result); await until(() => !!vacancy.diffResolution);
  expect(vacancy.labels[0].regionId).toBe("d");
  expect(vacancy.labels[0].tracking?.sourceFrameId).toBe(zero.id);
  api.answer(1, name => name === "a" ? 4 : 0); await until(() => api.calls.length === 3);
  expect(api.calls[2].body.state.candidates?.some(item => item.name === "d")).toBe(false);
  expect(vacancy.labels[0].score).toBe(2);
  expect(vacancy.labels[0].tracking?.sourceFrameId).toBe(zero.id);
  api.answer(2, 0); await until(() => vacancy.liveAnalysis?.state === "complete");
  expect(vacancy.labels[0].regionId).toBe("d"); // completed source fills before another push
  expect(vacancy.scoreMeasurements?.some(label => label.regionId === "d")).toBe(false);
  const remeasured = await reserveFrame(3, ["d"]);
  session.push(remeasured, result); await until(() => api.calls.length === 4);
  expect(api.calls[3].body.state.candidates?.some(item => item.name === "d")).toBe(true);
  api.answer(3, 0); await until(() => remeasured.liveAnalysis?.state === "complete");
  expect(remeasured.labels).toEqual([]);
  expect(remeasured.scoreMeasurements?.find(label => label.regionId === "d")?.score).toBe(0);
  const later = await crowdedReserveFrame(4, ["d"]);
  session.push(later, result); await until(() => api.calls.length === 5);
  expect(api.calls[4].body.state.candidates?.some(item => item.name === "d")).toBe(false);
  expect(later.labels).toEqual([]);
  const finished = session.finish(result); api.answer(4, 0); await finished;
  expect(later.labels).toEqual([]);
});
