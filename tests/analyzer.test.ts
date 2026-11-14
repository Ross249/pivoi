import { readJevRequest } from "./jev-request-helper";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { analyzeCapture, pixelDifference, selectFrames, selectRegions } from "../src/analyzer";
import { readRaster, type Raster } from "../src/visual-diff";
import { aggregateReport, cumulativeLayoutShift } from "../src/metrics";
import type { AttentionLabel, AuditConfig, CaptureEvent, CaptureResult, SampleFrame } from "../src/types";

const frame = (id: string, timestampMs: number): SampleFrame => ({ id, timestampMs, screenshot: `${id}.png`, width: 800, height: 600, regions: [], labels: [], eventIds: [] });
const capture = (frames: SampleFrame[], events: CaptureEvent[] = []): CaptureResult => ({ frames, events, finalUrl: "https://example.com", durationMs: 3000, viewport: { width: 800, height: 600 }, readyReached: false, warnings: [] });
const label = (regionId: string, frameId: string, score = 3, x = 0): AttentionLabel => ({ regionId, frameId, name: regionId, score, bbox: { x, y: 0, width: 200, height: 100 }, reason: "size", type: "dom", source: "jev" });
const raster = (data = new Uint8Array(96 * 96 * 3)): Raster => ({data,width:96,height:96,viewportWidth:800,viewportHeight:600});
const config: AuditConfig = { url: "https://example.com", device: "desktop", durationMs: 3000, intervalMs: 250, topN: 3, analyzer: "heuristic", ready: { type: "timeout" } };
let directory: string;
beforeAll(async () => {
  const parent = join(homedir(), "Downloads", "lighthouse-vai", "test-temp");
  await mkdir(parent, { recursive: true });
  directory = await mkdtemp(join(parent, "analysis-"));
  for (const [name, color] of [["a", "#fff"], ["b", "#f80"], ["c", "#f80"]]) await sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).png().toFile(join(directory, `${name}.png`));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

test("CLS uses max session window, excludes recent input, and respects exact boundaries", () => {
  const events: CaptureEvent[] = [
    [0, 0.1, false], [999, 0.2, false], [1100, 0.8, true], [1999, 0.4, false],
    [2998, 0.1, false], [6000, 0.7, false],
  ].map(([time, value, input], i) => ({ id: String(i), type: "layout-shift", timestampMs: time as number, value: value as number, hadRecentInput: input as boolean }));
  expect(cumulativeLayoutShift(events)).toBeCloseTo(0.7);
  const longWindow: CaptureEvent[] = Array.from({ length: 8 }, (_, i) => ({ id: String(i), type: "layout-shift", timestampMs: i * 900, value: 0.1 }));
  expect(cumulativeLayoutShift(longWindow)).toBeCloseTo(0.6);
  expect(cumulativeLayoutShift([{ id: "zero", type: "layout-shift", timestampMs: 0, value: 0 }])).toBe(0);
});

test("pixel differences count channel changes rather than file sizes or hashes", () => {
  expect(pixelDifference(new Uint8Array([0, 0, 0, 255, 0, 0]), new Uint8Array([0, 0, 0, 255, 100, 0]))).toBe(0.5);
  expect(pixelDifference(new Uint8Array([0, 0, 0]), new Uint8Array([25, 25, 25]))).toBe(0);
  expect(() => pixelDifference(new Uint8Array(3), new Uint8Array(6))).toThrow();
});

test("sampling retains endpoints and strong changes within budget", () => {
  const frames = Array.from({ length: 40 }, (_, i) => ({ ...frame(String(i), i * 100), visualChange: i === 27 ? 0.9 : 0 }));
  const samples = selectFrames(frames);
  expect(samples).toHaveLength(8);
  expect(samples[0].id).toBe("0");
  expect(samples.at(-1)?.id).toBe("39");
  expect(samples.some(sample => sample.id === "27")).toBe(true);
  expect(selectFrames(frames, 2).map(sample => sample.id)).toEqual(["0", "39"]);
});

test("coordinate regions cover image detail even without DOM candidates", () => {
  const pixels = new Uint8Array(96 * 96 * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = i % 2 ? 255 : 0;
  const regions = selectRegions(frame("canvas", 500), raster(pixels));
  expect(regions).toHaveLength(8);
  expect(regions.every(region => region.type === "visual-region")).toBe(true);
  expect(selectRegions(frame("blank", 0), raster())).toEqual([]);
});

test("candidate extraction clips offscreen rectangles and removes equivalent localized boxes", () => {
  const f = frame("page", 500);
  f.regions = [
    { id: "hero", name: "Hero", type: "dom", tag: "button", bbox: { x: -10, y: 0, width: 140, height: 100 } },
    { id: "inner", name: "Inner", type: "dom", tag: "button", bbox: { x: 0, y: 0, width: 130, height: 100 } },
    { id: "offscreen", name: "Offscreen", type: "dom", bbox: { x: 900, y: 0, width: 50, height: 40 } },
  ];
  const regions = selectRegions(f, raster());
  expect(regions).toHaveLength(1);
  expect(regions[0].bbox).toEqual({ x: 0, y: 0, width: 130, height: 100 });
});

test("temporal aggregation ignores skipped frames and distinguishes removal from Top N", () => {
  const a = frame("a", 0), skipped = frame("skip", 500), b = frame("b", 1000), c = frame("c", 2000);
  a.labels = [label("title", "a", 3.1), label("button", "a", 2.5)];
  b.labels = [label("button", "b", 3.7), label("title", "b", 3.1, 30)];
  c.labels = [label("button", "c", 3.7)];
  const report = aggregateReport(capture([a, skipped, b, c], [{ id: "shift", type: "layout-shift", timestampMs: 700, value: 0.1 }]), [a, b, c], "jev-1.14.0");
  expect(report.analyzedFrames).toBe(3);
  expect(report.timelines.find(timeline => timeline.regionId === "button")?.persistence).toBe(3 / 4);
  expect(report.timelines.find(timeline => timeline.regionId === "title")?.persistence).toBe(2 / 4);
  expect(report.diagnostics.filter(d => d.type === "disappearance")).toHaveLength(1);
  expect(report.diagnostics.map(d => d.type)).toContain("reordering");
  expect(report.diagnostics.map(d => d.type)).toContain("displacement");
  expect(report.diagnostics.map(d => d.type)).toContain("layout-correlation");
  expect(report.notes.join(" ")).toContain("not a measured fraction");
});

test("heuristic integration records real pixel changes and clearly identifies its source", async () => {
  const a = frame("a", 0), b = frame("b", 500), c = frame("c", 1000);
  for (const f of [b, c]) f.regions = [{ id: "button", type: "dom", tag: "button", name: "Start", bbox: { x: 100, y: 100, width: 200, height: 80 } }];
  const result = capture([a, b, c]);
  const report = await analyzeCapture(result, config, directory);
  expect(a.labels).toEqual([]);
  expect(b.visualChange).toBe(1);
  expect(c.visualChange).toBe(0);
  expect(report.model).toContain("not Jev");
  expect(b.labels[0].source).toBe("heuristic");
  expect(result.events.filter(event => event.type === "visual-change")).toHaveLength(1);
  expect(result.frames.every(f => f.analysis === "analyzed")).toBe(true);
  await analyzeCapture(result, config, directory);
  expect(result.events.filter(event => event.type === "visual-change")).toHaveLength(1);
});

test("Jev failures propagate instead of producing heuristic labels", async () => {
  const b = frame("b", 500);
  b.regions = [{ id: "button", type: "dom", tag: "button", name: "Start", bbox: { x: 100, y: 100, width: 200, height: 80 } }];
  await expect(analyzeCapture(capture([b]), { ...config, analyzer: "jev" }, directory, undefined, { apiKey: "test", fetch: async () => new Response("provider private data", { status: 403 }) })).rejects.toThrow("HTTP 403");
  expect(b.labels).toEqual([]);
  expect(b.analysis).toBe("skipped");
});


test("a viewport-sized section does not suppress headings and overlaid actions", () => {
  const f = frame("hero", 500);
  f.regions = [
    { id: "section", name: "Section", type: "dom", tag: "section", bbox: { x: 0, y: 0, width: 800, height: 600 } },
    { id: "heading", name: "Title", type: "dom", tag: "h1", bbox: { x: 40, y: 100, width: 280, height: 80 } },
    { id: "button", name: "Start", type: "dom", tag: "button", bbox: { x: 40, y: 200, width: 140, height: 50 } },
  ];
  const regions = selectRegions(f, raster());
  expect(regions.map(region => region.id)).toContain("heading");
  expect(regions.map(region => region.id)).toContain("button");
  expect(regions.map(region => region.id)).not.toContain("section");
});

test("sampling covers time even when many frames cluster around one event", () => {
  const frames = [0, ...Array.from({ length: 30 }, (_, i) => 500 + i), 1000, 1500, 2000, 2500, 3000].map((time, i) => frame(String(i), time));
  const times = selectFrames(frames).map(f => f.timestampMs);
  expect(times).toContain(1500);
  expect(times).toContain(2500);
  expect(times.filter(time => time >= 500 && time < 600).length).toBeLessThanOrEqual(2);
});


test("small high-contrast changes receive a sample despite larger image loads", () => {
  const frames = Array.from({length:30},(_,i)=>frame(String(i),i*100));
  frames[10].visualChange=0.8;
  frames[23].visualChange=0.00001;
  frames[23].changes=[{id:"dot",bbox:{x:100,y:100,width:2,height:2},changedPixels:4,meanDelta:200}];
  expect(selectFrames(frames).map(item=>item.id)).toContain("23");
});

test("a giant hero is replaced by bounded patches around real image detail", () => {
  const image:Raster={data:new Uint8Array(800*600*3).fill(255),width:800,height:600,viewportWidth:800,viewportHeight:600};
  for(let y=220;y<240;y++) for(let x=500;x<520;x++) image.data.fill(0,(y*800+x)*3,(y*800+x)*3+3);
  const f=frame("hero",0);
  f.regions=[{id:"image",name:"Hero image",type:"dom",kind:"media",tag:"img",bbox:{x:0,y:0,width:800,height:600}}];
  const candidates=selectRegions(f,image);
  expect(candidates.length).toBeGreaterThan(0);
  expect(candidates.every(region=>region.kind==="image-patch" && region.bbox.width<=128 && region.bbox.height<=128)).toBe(true);
  expect(candidates.some(region=>region.bbox.x<=500 && region.bbox.x+region.bbox.width>=520 && region.bbox.y<=220 && region.bbox.y+region.bbox.height>=240)).toBe(true);
});

test("shared media scan bounds preserve ordered identities, clipping and DOM evidence per frame", () => {
  const image: Raster = { data: new Uint8Array(320 * 240 * 3).fill(255), width: 320, height: 240, viewportWidth: 800, viewportHeight: 600 };
  for (const [px, py] of [[50, 50], [150, 120], [260, 190]]) for (let y = py; y < py + 8; y++) for (let x = px; x < px + 8; x++)
    image.data.fill(0, (y * 320 + x) * 3, (y * 320 + x) * 3 + 3);
  const f = frame("shared", 0);
  f.regions = [
    ["outer", 0, 0, 800, 600], ["same", 0, 0, 800, 600], ["overlap", 100, 100, 300, 260],
    // These two distinct CSS rectangles normalize to the same raster bounds.
    ["near", 100.1, 100.1, 299.8, 259.8], ["normalized", 101, 101, 298, 258],
  ].map(([id, x, y, width, height]) => ({ id: String(id), name: String(id), type: "dom", kind: "media", tag: "canvas",
    bbox: { x: Number(x), y: Number(y), width: Number(width), height: Number(height) } }));
  f.domSources = [{ id: "hit", name: "Top hit", tag: "canvas", selector: "#hit", snippet: '<canvas id="hit"></canvas>',
    bbox: { x: 0, y: 0, width: 800, height: 600 }, points: [{ x: 130, y: 130 }, { x: 380, y: 305 }, { x: 655, y: 480 }] }];
  const before = structuredClone(f);
  const candidates = selectRegions(f, image);
  expect(candidates.map(({ id, parentId, bbox, domSource }) => ({ id, parentId, bbox, domSource }))).toEqual([
    { id: "patch-outer-38-29", parentId: "outer", bbox: { x: 612.4807692307692, y: 467.75, width: 96, height: 32 }, domSource: { sourceId: "hit", evidence: "hit-test", coverage: 1 } },
    { id: "patch-outer-21-18", parentId: "outer", bbox: { x: 330.42105263157896, y: 292.75, width: 96, height: 32 }, domSource: { sourceId: "hit", evidence: "hit-test", coverage: 1 } },
    { id: "patch-overlap-0-1", parentId: "overlap", bbox: { x: 100, y: 117.75, width: 96, height: 32 }, domSource: { sourceId: "hit", evidence: "hit-test", coverage: 1 } },
    { id: "patch-overlap-13-12", parentId: "overlap", bbox: { x: 304, y: 292.75, width: 96, height: 32 }, domSource: { sourceId: "hit", evidence: "hit-test", coverage: 1 } },
    { id: "patch-viewport-6-8", parentId: undefined, bbox: { x: 91.8913043478261, y: 123.8913043478261, width: 96, height: 32 }, domSource: { sourceId: "hit", evidence: "hit-test", coverage: 1 } },
  ]);
  expect(f).toEqual(before);
  const expected = structuredClone(candidates);
  candidates[0].bbox.x = -500;
  expect(selectRegions(f, image)).toEqual(expected);
  image.data.fill(255);
  expect(selectRegions({ ...f, id: "blank-next", timestampMs: 500 }, image)).toEqual([]);
});

test("every frame keeps precise changes even when its salience analysis is skipped", async () => {
  const frames:SampleFrame[]=[];
  for(let i=0;i<14;i++){
    const f=frame(`micro-${i}`,i*100); frames.push(f);
    const pixels=new Uint8Array(800*600*3).fill(255);
    if(i) for(let y=200;y<202;y++) for(let x=100+i*8;x<102+i*8;x++) pixels.fill(0,(y*800+x)*3,(y*800+x)*3+3);
    await sharp(pixels,{raw:{width:800,height:600,channels:3}}).png().toFile(join(directory,f.screenshot));
  }
  const result=capture(frames);
  const report=await analyzeCapture(result,config,directory);
  expect(report.analyzedFrames).toBe(8);
  const skipped=frames.filter(f=>f.analysis==="skipped");
  expect(skipped).toHaveLength(6);
  expect(skipped.every(f=>(f.changes?.length??0)>0)).toBe(true);
  expect(skipped.every(f=>f.labels.length===0)).toBe(true);
  expect(frames.slice(1).every(f=>f.changes?.every(change=>change.bbox.width*change.bbox.height===4))).toBe(true);
  expect(result.events.filter(event=>event.type==="visual-change")).toHaveLength(13);
});


test("nav controls cannot crowd out a prominent heading or micro-change/image coverage", () => {
  const f=frame("diverse",500);
  const image:Raster={data:new Uint8Array(800*600*3).fill(255),width:800,height:600,viewportWidth:800,viewportHeight:600};
  const paint=(x:number,y:number,width:number,height:number,value:number)=>{
    for(let row=y;row<y+height;row++) for(let col=x;col<x+width;col++) image.data.fill(value,(row*800+col)*3,(row*800+col)*3+3);
  };
  f.regions=Array.from({length:6},(_,i)=>({id:`nav-${i}`,name:`Action ${i}`,type:"dom" as const,kind:"control" as const,tag:"button",bbox:{x:20+i*120,y:20,width:100,height:32}}));
  for(const region of f.regions){paint(region.bbox.x,20,100,32,0);paint(region.bbox.x+10,28,80,8,255);}
  f.regions.push({id:"heading",name:"Prominent headline",type:"dom",kind:"text",tag:"h1",bbox:{x:80,y:190,width:280,height:88}});
  paint(90,200,250,60,0); paint(100,210,230,30,255);
  paint(560,350,24,24,0);
  f.changes=[{id:"tiny-one",bbox:{x:700,y:500,width:2,height:2},changedPixels:4,meanDelta:200},{id:"tiny-two",bbox:{x:710,y:510,width:8,height:8},changedPixels:64,meanDelta:100}];
  const candidates=selectRegions(f,image);
  expect(candidates).toHaveLength(8);
  expect(candidates.some(region=>region.id==="heading")).toBe(true);
  expect(candidates.some(region=>region.kind==="control")).toBe(true);
  expect(candidates.filter(region=>region.kind==="pixel-change")).toHaveLength(2);
  expect(candidates.some(region=>region.kind==="image-patch")).toBe(true);
});


test("large-font measured word runs survive nav controls without admitting hero wrappers", () => {
  const f=frame("large-type",500);
  const image:Raster={data:new Uint8Array(800*600*3).fill(255),width:800,height:600,viewportWidth:800,viewportHeight:600};
  f.regions=Array.from({length:6},(_,i)=>({id:`nav-${i}`,name:`Action ${i}`,type:"dom" as const,kind:"control" as const,tag:"button",bbox:{x:20+i*120,y:20,width:100,height:32}}));
  // A ~150px display font can yield this 180px-high Range for one word.
  const measured={x:80,y:190,width:250,height:180};
  f.regions.push({id:"large-word",name:"The",text:"The",type:"dom",kind:"text",tag:"h1",bbox:measured});
  f.regions.push({id:"hero-wrapper",name:"All hero content",type:"dom",kind:"text",tag:"h1",bbox:{x:0,y:100,width:800,height:400}});
  f.regions.push({id:"large-control",name:"Large wrapper control",type:"dom",kind:"control",tag:"button",bbox:{x:400,y:190,width:250,height:180}});
  const candidates=selectRegions(f,image);
  expect(candidates.find(region=>region.id==="large-word")?.bbox).toEqual(measured);
  expect(candidates.some(region=>region.kind==="control")).toBe(true);
  expect(candidates.some(region=>region.id==="hero-wrapper")).toBe(false);
  expect(candidates.some(region=>region.id==="large-control")).toBe(false);
  expect(candidates.length).toBeLessThanOrEqual(8);
  const smallViewport={...f,width:400,height:400};
  expect(selectRegions(smallViewport,{...image,viewportWidth:400,viewportHeight:400}).some(region=>region.id==="large-word")).toBe(false);
});

test("Jev compares consecutive analyzed samples and detects changes hidden by skipped captures", async () => {
  const frames: SampleFrame[] = [];
  for (let index = 0; index < 20; index++) {
    const f = frame(`sample-gap-${index}`, index * 100);
    f.regions = [{ id: "color-target", name: "Color target", type: "dom", kind: "control", bbox: { x: 10, y: 100, width: 100, height: 100 } }];
    const pixels = new Uint8Array(800 * 600 * 3).fill(index === 0 ? 255 : 0);
    if (index >= 2) pixels.fill(255, (500 * 800 + 700) * 3, (500 * 800 + 700) * 3 + 3);
    if (index >= 3) for (let y = 100; y < 200; y++) for (let x = 10; x < 110; x++) pixels[(y * 800 + x) * 3] = 200;
    await sharp(pixels, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, f.screenshot));
    frames.push(f);
  }
  const elapsed: number[] = [];
  await analyzeCapture(capture(frames), { ...config, analyzer: "jev", topN: 5 }, directory, undefined, {
    apiKey: "test-only", refineLimit: 0,
    fetch: async (_url, init) => {
      const request = await readJevRequest(init);
      if (request.state.elapsedMs !== undefined) elapsed.push(request.state.elapsedMs);
      const answers = Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key,
        (question as { type: string }).type === "score" ? { type: "score", score: 3 } : { type: "choice", choice: "contrast" }]));
      return new Response(JSON.stringify({ model: "jev-1.14.0", answers }), { headers: { "content-type": "application/json" } });
    },
  });
  expect(frames[3].analysis).toBe("tracked");
  expect(frames[3].labels.find(item => item.regionId === "color-target")?.tracking?.mode).toBe("held");
  const firstAfter = frames.find(f => f.timestampMs > 300 && f.analysis === "analyzed")!;
  expect(firstAfter.visualChange).toBe(0);
  expect(firstAfter.labels.find(item => item.regionId === "color-target")?.attention?.evidence).toContain("pixels");
  const analyzed = frames.filter(f => f.analysis === "analyzed");
  expect(elapsed).toEqual(analyzed.slice(1).map((f, index) => f.timestampMs - analyzed[index].timestampMs));
  expect(frames.filter(f => f.analysis === "skipped").every(f => f.labels.length === 0)).toBe(true);
});

test("analysis links 2px changes and visual patches to recorded DOM evidence without changing bounds", async () => {
  const first = frame("dom-source-before", 0), next = frame("dom-source-after", 500);
  const pixels = new Uint8Array(800 * 600 * 3).fill(255);
  await sharp(pixels, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, first.screenshot));
  for (let y = 100; y < 102; y++) for (let x = 100; x < 102; x++) pixels.fill(0, (y * 800 + x) * 3, (y * 800 + x) * 3 + 3);
  await sharp(pixels, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, next.screenshot));
  next.domTimestampMs = 510;
  next.domSources = [{ id: "status", tag: "span", name: "Status", selector: "#status", snippet: '<span id="status">Ready</span>',
    bbox: { x: 98, y: 98, width: 30, height: 20 }, points: [{ x: 101, y: 101 }] }];
  const sourceBefore = structuredClone(next.domSources);
  await analyzeCapture(capture([first, next]), config, directory);
  expect(next.changes).toHaveLength(1);
  expect(next.changes![0].bbox).toEqual({ x: 100, y: 100, width: 2, height: 2 });
  expect(next.changes![0].domSource).toEqual({ sourceId: "status", evidence: "hit-test", coverage: 1 });
  expect(next.regions.find(region => region.kind === "pixel-change")?.domSource).toEqual(next.changes![0].domSource);
  const patches = selectRegions({ ...next, changes: [] }, await readRaster(join(directory, next.screenshot), next));
  expect(patches.some(region => region.kind === "image-patch" && region.domSource?.sourceId === "status")).toBe(true);
  expect(next.regions.every(region => region.bbox.width <= 128 && region.bbox.height <= 128)).toBe(true);
  expect(next.domSources).toEqual(sourceBefore);
  expect(next.domTimestampMs).toBe(510);
  expect(next.regions.every(region => !region.snippet)).toBe(true);
});

test("DOM association runs on every measured frame even when salience is skipped", async () => {
  const frames: SampleFrame[] = [];
  for (let index = 0; index < 11; index++) {
    const f = frame(`source-skipped-${index}`, index * 100); frames.push(f);
    const pixels = new Uint8Array(800 * 600 * 3).fill(255);
    if (index % 2) for (let y = 100; y < 102; y++) for (let x = 100; x < 102; x++) pixels.fill(0, (y * 800 + x) * 3, (y * 800 + x) * 3 + 3);
    await sharp(pixels, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, f.screenshot));
    f.domSources = [{ id: "canvas", name: "Animated canvas", selector: "#canvas", tag: "canvas", bbox: { x: 0, y: 0, width: 800, height: 600 }, points: [{ x: 101, y: 101 }] }];
  }
  await analyzeCapture(capture(frames), config, directory);
  const skipped = frames.filter(f => f.analysis === "skipped");
  expect(skipped).toHaveLength(3);
  expect(skipped.every(f => f.labels.length === 0 && f.changes?.length === 1)).toBe(true);
  expect(skipped.every(f => f.changes?.[0].domSource?.sourceId === "canvas")).toBe(true);
  expect(frames.slice(1).every(f => f.changes?.[0].bbox.width === 2 && f.changes[0].bbox.height === 2)).toBe(true);
});

test("static targets retain an uninterrupted Top N window across unscored screenshots", async () => {
  const frames = Array.from({ length: 20 }, (_, index) => ({ ...frame(`hold-${index}`, index * 1000), screenshot: "b.png",
    regions: [{ id: "button", name: "Start", type: "dom" as const, kind: "control" as const, bbox: { x: 20, y: 20, width: 100, height: 40 } }] }));
  const report = await analyzeCapture(capture(frames), config, directory);
  expect(report.analyzedFrames).toBe(8);
  expect(frames.every(item => item.labels.some(label => label.regionId === "button"))).toBe(true);
  const tracked = frames.filter(item => item.analysis === "tracked");
  expect(tracked).toHaveLength(12);
  expect(tracked.every(item => item.labels.every(label => (label.tracking?.sourceTimestampMs ?? Infinity) < item.timestampMs && label.attention?.decay === 1))).toBe(true);
  expect(report.timelines.find(item => item.regionId === "button")?.samples).toHaveLength(20);
});

test("chromatic transitions receive candidates while text edges are not duplicated as image detail", () => {
  const f = frame("color-plus-type", 500);
  const image: Raster = { data: new Uint8Array(800 * 600 * 3).fill(255), width: 800, height: 600, viewportWidth: 800, viewportHeight: 600 };
  for (let y = 0; y < 160; y++) for (let x = 0; x < 800; x++) image.data.set([220 - Math.floor(x / 5), 90 + Math.floor(x / 5), 220], (y * 800 + x) * 3);
  f.regions = Array.from({ length: 8 }, (_, index) => ({ id: `word-${index}`, name: "Text", parentId: "heading", type: "dom" as const,
    kind: "text" as const, tag: "h1", bbox: { x: index % 4 * 190, y: 250 + Math.floor(index / 4) * 150, width: 180, height: 120 } }));
  for (const region of f.regions) for (let y = region.bbox.y; y < region.bbox.y + 120; y++) for (let x = region.bbox.x; x < region.bbox.x + 180; x++) {
    if (x % 20 < 10) image.data.fill(0, (y * 800 + x) * 3, (y * 800 + x) * 3 + 3);
  }
  const candidates = selectRegions(f, image);
  expect(candidates.length).toBeLessThanOrEqual(8);
  expect(candidates.some(region => region.kind === "color-boundary" && region.bbox.y < 160)).toBe(true);
  expect(candidates.some(region => region.kind === "text")).toBe(true);
  expect(candidates.filter(region => region.kind === "image-patch").every(region => region.bbox.y < 250)).toBe(true);
});

test("text-parent coverage chooses a large visible run before smaller or clipped siblings", () => {
  const f = frame("text-representative", 500);
  const sibling = (id: string, bbox: SampleFrame["regions"][number]["bbox"]) => ({ id, name: id, type: "dom" as const, kind: "text" as const, tag: "h1", parentId: "heading", bbox });
  f.regions = [
    sibling("bottom-clipped", { x: 50, y: 550, width: 280, height: 170 }),
    sibling("already-clipped", { x: 400, y: 510, width: 280, height: 90 }),
    sibling("right-clipped", { x: 750, y: 200, width: 280, height: 170 }),
    sibling("smaller-word", { x: 50, y: 200, width: 140, height: 170 }),
    sibling("visible-large-word", { x: 220, y: 200, width: 280, height: 170 }),
    sibling("whole-heading", { x: 0, y: 0, width: 800, height: 600 }),
    ...Array.from({ length: 8 }, (_, index) => ({ id: `control-${index}`, name: "Action", type: "dom" as const, kind: "control" as const, bbox: { x: index * 90, y: 20, width: 80, height: 30 } })),
  ];
  const candidates = selectRegions(f, raster());
  expect(candidates).toHaveLength(8);
  expect(candidates.filter(region => region.kind === "text").map(region => region.id)).toEqual(["visible-large-word"]);
  expect(candidates.find(region => region.id === "visible-large-word")?.bbox).toEqual({ x: 220, y: 200, width: 280, height: 170 });
  expect(candidates.some(region => region.id === "whole-heading")).toBe(false);
});

test("the first Jev request assesses the zero-second white screenshot before later candidates", async () => {
  const zero = frame("a", 0), loaded = frame("b", 500);
  loaded.regions = [{ id: "button", name: "Start", type: "dom", kind: "control", bbox: { x: 100, y: 100, width: 100, height: 50 } }];
  const requests: { state: Record<string, unknown>; questions: Record<string, { type: string }> }[] = [];
  const report = await analyzeCapture(capture([zero, loaded]), { ...config, analyzer: "jev" }, directory, undefined, {
    apiKey: "test", refineLimit: 0, fetch: async (_url, init) => {
      const request = await readJevRequest(init); requests.push(request);
      if (request.questions.frame_state) return Response.json({ model: "jev-1.14.0", answers: { frame_state: { type: "choice", choice: "blank" }, blank_confidence: { type: "noul", noul: 0.99 } } });
      return Response.json({ model: "jev-1.14.0", answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key,
        (question as { type: string }).type === "score" ? { type: "score", score: 3 } : { type: "choice", choice: "contrast" }])) });
    },
  });
  expect(requests).toHaveLength(2);
  expect(requests[0].state.timestampMs).toBe(0);
  expect(requests[0].state.frameId).toBe("a");
  expect(requests[0].questions.frame_state.type).toBe("choice");
  expect(requests[1].questions.score_0.type).toBe("score");
  expect(zero.analysis).toBe("analyzed");
  expect(zero.assessment).toEqual({ source: "jev", model: "jev-1.14.0", state: "blank", blankConfidence: 0.99 });
  expect(zero.labels).toEqual([]);
  expect(loaded.labels.length).toBeGreaterThan(0);
  expect(loaded.assessment).toBeUndefined();
  expect(report.model).toBe("jev-1.14.0");
  expect(report.analyzedFrames).toBe(2);
});

test("blank-only Jev audits use the bounded sample budget and never invent focus boxes", async () => {
  const frames = Array.from({ length: 12 }, (_, index) => ({ ...frame(`blank-${index}`, index * 500), screenshot: "a.png" }));
  const result = capture(frames);
  let calls = 0;
  const options = { apiKey: "test", fetch: async () => { calls++; return Response.json({ model: "jev-1.14.0", answers: {
    frame_state: { type: "choice", choice: "blank" }, blank_confidence: { type: "noul", noul: 0.97 },
  } }); } };
  const report = await analyzeCapture(result, { ...config, analyzer: "jev" }, directory, undefined, options);
  expect(calls).toBe(8);
  expect(report.analyzedFrames).toBe(8);
  expect(report.model).toBe("jev-1.14.0");
  expect(frames.filter(item => item.assessment?.state === "blank")).toHaveLength(8);
  expect(frames.every(item => item.labels.length === 0)).toBe(true);
  const heuristic = await analyzeCapture(result, config, directory, undefined, options);
  expect(calls).toBe(8);
  expect(heuristic.model).toContain("not Jev");
  expect(frames.every(item => item.assessment === undefined)).toBe(true);
});

test("an empty recording says Jev was not called instead of claiming a model result", async () => {
  let calls = 0;
  const report = await analyzeCapture(capture([]), { ...config, analyzer: "jev" }, directory, undefined, { apiKey: "test", fetch: async () => { calls++; throw new Error("Should not be called"); } });
  expect(calls).toBe(0);
  expect(report.analyzedFrames).toBe(0);
  expect(report.model).toBe("Jev not called: no sampled frames");
});
