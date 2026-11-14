import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import sharp from "sharp";
import { mapRefinedBox, parseJevLabels, prepareImage, prepareRegionImage, scoreWithJev } from "../src/jev";
import type { Region, SampleFrame } from "../src/types";

const region: Region = { id: "button", type: "dom", name: "Start", bbox: { x: 10, y: 10, width: 100, height: 40 } };
const frame: SampleFrame = { id: "f1", timestampMs: 500, screenshot: "f1.png", width: 800, height: 600, regions: [region], labels: [], eventIds: [] };
const response = () => ({ model: "jev-1.14.0", answers: { score_0: { type: "score", score: 3.2 }, reason_0: { type: "choice", choice: "contrast" } } });
let directory: string;
beforeAll(async () => {
  const parent = join(homedir(), "Downloads", "lighthouse-vai", "test-temp");
  await mkdir(parent, { recursive: true });
  directory = await mkdtemp(join(parent, "jev-"));
  await sharp({ create: { width: 800, height: 600, channels: 3, background: "#ff8800" } }).png().toFile(join(directory, "f1.png"));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

describe("Jev contract", () => {
  test("uses official assets/header endpoint and keeps decimal score", async () => {
    let calls = 0;
    const result = await scoreWithJev(frame, [region], undefined, directory, {
      apiKey: "test-only", refineLimit: 0, fetch: (async (url, init) => {
        calls++;
        expect(url).toBe("https://api.typesafe.ai/v1/systemone");
        expect(new Headers(init?.headers).get("TypeSafe-Danger-Zone-Images")).toBe("true");
        const payload = JSON.parse(String(init?.body));
        expect(payload.model).toBe("jev-1.14.0");
        expect(Object.keys(payload.questions)).toHaveLength(2);
        expect(payload.assets[payload.state.currentScreenshot].format).toBe("jpg");
        expect(payload.assets[payload.state.currentScreenshot].data_base64).not.toStartWith("data:");
        return Response.json(response());
      }),
    });
    expect(calls).toBe(1);
    expect(result.labels[0]).toMatchObject({ score: 3.2, source: "jev", reason: "contrast" });
  });
  test("retries bounded rate limits and redacts provider error bodies", async () => {
    const delays: number[] = [];
    let calls = 0;
    await expect(scoreWithJev(frame, [region], undefined, directory, { apiKey: "secret", sleep: async ms => { delays.push(ms); }, fetch: (async () => {
      calls++;
      return new Response("secret", { status: 429, headers: { "retry-after": "999" } });
    }) })).rejects.toThrow("Rate limit remained exceeded");
    expect(calls).toBe(3);
    expect(delays).toEqual([5000, 5000]);
  });
  test("does not retry credentials or silently use heuristics", async () => {
    let calls = 0;
    await expect(scoreWithJev(frame, [region], undefined, directory, { apiKey: "secret", fetch: (async () => {
      calls++;
      return new Response("secret", { status: 401 });
    }) })).rejects.toThrow("HTTP 401");
    expect(calls).toBe(1);
  });
  test("retries transient transport failures within the same bounded budget", async () => {
    let calls = 0;
    const delays: number[] = [];
    const result = await scoreWithJev(frame, [region], undefined, directory, { apiKey: "secret", refineLimit: 0, sleep: async ms => { delays.push(ms); }, fetch: async () => {
      if (++calls < 3) throw new Error("provider echoed secret");
      return Response.json(response());
    } });
    expect(result.labels[0].score).toBe(3.2);
    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1000]);
    calls = 0;
    await expect(scoreWithJev(frame, [region], undefined, directory, { apiKey: "secret", sleep: async () => {}, fetch: async () => {
      calls++; throw new Error("provider echoed secret");
    } })).rejects.toThrow("Jev request failed or exceeded its 30-second timeout.");
    expect(calls).toBe(3);
  });
  test("rejects missing key before reading images", async () => {
    await expect(scoreWithJev(frame, [region], undefined, "missing", { apiKey: "" })).rejects.toThrow("JEV_API_KEY");
  });
  test("validates every expected answer", () => {
    for (const score of [NaN, Infinity, -1, 4.1, "3"]) {
      const body = response();
      (body.answers.score_0 as { score: unknown }).score = score;
      expect(() => parseJevLabels(body, frame, [region])).toThrow("invalid salience score");
    }
    const body = response();
    body.answers.reason_0.choice = "invented";
    expect(() => parseJevLabels(body, frame, [region])).toThrow("invalid salience reason");
    expect(() => parseJevLabels({ model: "jev", answers: {} }, frame, [region])).toThrow();
  });
  test("pads very narrow images into accepted dimension range", async () => {
    const path = join(directory, "narrow.png");
    await sharp({ create: { width: 40, height: 2000, channels: 3, background: "#fff" } }).png().toFile(path);
    const result = await sharp(Buffer.from(await prepareImage(path), "base64")).metadata();
    expect(result.width).toBe(280);
    expect(result.height).toBe(1024);
  });
});


test("Box coordinates undo padding and retain only a smaller visible target", () => {
  const image = {data:"",width:280,height:280,contentWidth:280,contentHeight:140,source:{x:10,y:20,width:100,height:50}};
  const box = {type:"box",box:{left:0.25,right:0.75,top:0.1,bottom:0.4},confidence:0.8};
  const visible = {type:"noul",noul:0.9};
  expect(mapRefinedBox(box,visible,image,image.source)?.bbox).toEqual({x:35,y:30,width:50,height:30});
  expect(mapRefinedBox({...box,box:{...box.box,bottom:1}},visible,image,image.source)).toBeUndefined();
  expect(mapRefinedBox(box,{type:"noul",noul:0.2},image,image.source)).toBeUndefined();
  expect(mapRefinedBox({...box,confidence:0.1},visible,image,image.source)).toBeUndefined();
  for (const invalid of [-0.1,NaN,Infinity,1.1]) expect(mapRefinedBox({...box,box:{...box.box,left:invalid}},visible,image,image.source)).toBeUndefined();
});

test("crop preparation maps device pixels back into original CSS coordinates", async () => {
  const path=join(directory,"retina.png");
  await sharp({create:{width:1600,height:1200,channels:3,background:"#fff"}}).png().toFile(path);
  const candidate={x:100,y:100,width:100,height:50};
  const image=await prepareRegionImage(path,candidate,{width:800,height:600});
  expect(image.source).toEqual(candidate);
  const actual=await sharp(Buffer.from(image.data,"base64")).metadata();
  expect(actual.width).toBe(560); expect(actual.height).toBe(280);
  expect(mapRefinedBox({type:"box",box:{left:0.25,right:0.75,top:0.25,bottom:0.75},confidence:0.9},{type:"noul",noul:0.9},image,candidate)?.bbox).toEqual({x:125,y:112.5,width:50,height:25});
});

test("Box wire contract includes presence gate and refines the displayed label", async () => {
  let calls=0;
  const result=await scoreWithJev(frame,[region],undefined,directory,{apiKey:"test",fetch:async(_url,init)=>{
    calls++;
    const body=JSON.parse(String(init.body));
    if (body.questions.score_0) return Response.json(response());
    expect(body.questions.box_0.type).toBe("box");
    expect(body.questions.box_0).not.toHaveProperty("criteria");
    expect(body.questions.visible_0.type).toBe("noul");
    expect(body.assets[body.state.crops[0].image].format).toBe("png");
    return Response.json({model:"jev-1.14.0",answers:{box_0:{type:"box",box:{left:0.1,right:0.6,top:0.1,bottom:0.6},confidence:0.91},visible_0:{type:"noul",noul:0.94}}});
  }});
  expect(calls).toBe(2);
  expect(result.labels[0].localization).toBe("jev-box");
  expect(result.labels[0].candidateBbox).toEqual(region.bbox);
  expect(result.labels[0].bbox.width*result.labels[0].bbox.height).toBeLessThan(region.bbox.width*region.bbox.height/2);
  expect(result.warnings).toEqual([]);
});

test("unavailable Box retains honest localized candidates without replacing real Jev scores", async () => {
  let calls=0;
  const result=await scoreWithJev(frame,[region],undefined,directory,{apiKey:"test",sleep:async()=>{},fetch:async(_url,init)=>{
    calls++;
    const body=JSON.parse(String(init.body));
    return body.questions.score_0?Response.json(response()):new Response("unsupported box",{status:400});
  }});
  expect(calls).toBe(2);
  expect(result.labels[0]).toMatchObject({source:"jev",score:3.2,localization:"candidate",bbox:region.bbox});
  expect(result.warnings[0]).toContain("unavailable");
});

test("missing or hallucinated Box answers do not invent precision", async () => {
  const result=await scoreWithJev(frame,[region],undefined,directory,{apiKey:"test",fetch:async(_url,init)=>{
    const body=JSON.parse(String(init.body));
    return Response.json(body.questions.score_0?response():{model:"jev-1.14.0",answers:{box_0:{type:"box",box:{left:0.1,right:0.6,top:0.1,bottom:0.6},confidence:0.9},visible_0:{type:"noul",noul:0.1}}});
  }});
  expect(result.labels[0].localization).toBe("candidate");
  expect(result.labels[0].bbox).toEqual(region.bbox);
  expect(result.warnings[0]).toContain("retained");
});


test("tiny changed candidates send magnified current/previous evidence without enlarging their bounds", async () => {
  const tiny:Region={...region,id:"tiny",kind:"pixel-change",bbox:{x:100,y:200,width:2,height:2}};
  let calls=0;
  const result=await scoreWithJev(frame,[tiny],frame,directory,{apiKey:"test",fetch:async(_url,init)=>{
    calls++;
    const payload=JSON.parse(String(init.body));
    expect(payload.state.candidates[0].bounds).toEqual(tiny.bbox);
    const detail=payload.state.detailImages[0];
    expect(detail.bounds.width).toBe(64);
    expect(payload.assets[detail.current].format).toBe("png");
    expect(payload.assets[detail.previous].format).toBe("png");
    return Response.json(response());
  }});
  expect(calls).toBe(1); // The measured two-pixel region does not need a Box guess.
  expect(result.labels[0].bbox).toEqual(tiny.bbox);
  expect(result.labels[0].localization).toBe("candidate");
});

test("media boundary crops follow a displaced parent and retain explicit comparison geometry", async () => {
  const parent: Region = { ...region, id: "canvas", kind: "media", tag: "canvas", bbox: { x: 200, y: 100, width: 200, height: 200 } };
  const patch: Region = { id: "boundary", parentId: parent.id, type: "visual-region", kind: "image-patch", name: "Color transition", bbox: { x: 250, y: 150, width: 32, height: 96 } };
  const current = { ...frame, regions: [parent, patch] };
  const previous = { ...frame, timestampMs: 100, regions: [{ ...parent, bbox: { ...parent.bbox, x: 100, y: 80 } }] };
  let calls = 0;
  const result = await scoreWithJev(current, [patch], previous, directory, { apiKey: "test", fetch: async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init.body));
    if (body.questions.score_0) {
      expect(body.state.elapsedMs).toBe(400);
      const detail = body.state.detailImages[0];
      expect(detail.comparison).toBe("parent-relative");
      expect(detail.previousBounds).toEqual({ x: detail.bounds.x - 100, y: detail.bounds.y - 20, width: detail.bounds.width, height: detail.bounds.height });
      expect(detail.previousAnchor).toEqual(previous.regions[0].bbox);
      expect(body.assets[detail.previous].format).toBe("png");
      return Response.json(response());
    }
    const crop = body.state.crops[0];
    expect(crop.comparison).toBe("parent-relative");
    expect(crop.previousBounds).toEqual({ x: 150, y: 130, width: 32, height: 96 });
    expect(body.questions.box_0.instructions).toContain("color-transition boundary");
    expect(body.questions.box_0.instructions).toContain("current image");
    expect(body.questions.visible_0.instructions).toContain("gradient transition");
    return Response.json({ model: "jev-1.14.0", answers: { box_0: { type: "box", box: { left: 0.1, right: 0.5, top: 0.1, bottom: 0.8 }, confidence: 0.91 }, visible_0: { type: "noul", noul: 0.9 } } });
  } });
  expect(calls).toBe(2);
  expect(result.labels[0].localization).toBe("jev-box");
  expect(result.labels[0].bbox.width).toBeLessThan(patch.bbox.width);
});

test("media without captured parent identifies its paired crop as a viewport comparison", async () => {
  const patch: Region = { ...region, type: "visual-region", kind: "image-patch" };
  await scoreWithJev(frame, [patch], frame, directory, { apiKey: "test", refineLimit: 0, fetch: async (_url, init) => {
    const body = JSON.parse(String(init.body));
    const detail = body.state.detailImages[0];
    expect(detail.comparison).toBe("viewport");
    expect(detail.previousBounds).toEqual(detail.bounds);
    expect(detail).not.toHaveProperty("previousAnchor");
    return Response.json(response());
  } });
});

test("gradient candidates retain detail evidence and refine color rather than typography", async () => {
  const candidates: Region[] = [0, 1, 2].map(i => ({ ...region, id: `change-${i}`, kind: "pixel-change", bbox: { x: 20 + i * 60, y: 20, width: 2, height: 2 } }));
  candidates.push({ ...region, id: "heading", kind: "text", text: "Start" });
  candidates.push({ id: "gradient", type: "visual-region", kind: "color-boundary", name: "Color transition", bbox: { x: 200, y: 100, width: 96, height: 64 } });
  let calls = 0;
  const result = await scoreWithJev(frame, candidates, frame, directory, { apiKey: "test", refineLimit: 1, fetch: async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init.body));
    if (body.questions.score_0) {
      expect(body.state.detailImages).toHaveLength(3);
      expect(body.state.detailImages[0].candidateIndex).toBe(4);
      expect(body.state.detailImages[0].previous).toBeDefined();
      expect(body.questions.score_4.instructions).toContain("not overlapping typography");
      const answers = Object.fromEntries(candidates.flatMap((_, i) => [
        [`score_${i}`, { type: "score", score: i === 4 ? 2 : 3.2 }],
        [`reason_${i}`, { type: "choice", choice: "contrast" }],
      ]));
      return Response.json({ model: "jev-1.14.0", answers });
    }
    if (body.questions.boundary_tile_0) return Response.json({ model: "jev-1.14.0", answers: { boundary_tile_0: { type: "choice", choice: "none", confidence: 1 } } });
    expect(body.state.crops[0].bounds).toEqual(candidates[4].bbox);
    expect(body.questions.box_0.instructions).toContain("do not substitute text edges");
    expect(body.questions.visible_0.instructions).toContain("grain alone do not qualify");
    return Response.json({ model: "jev-1.14.0", answers: { box_0: { type: "box", box: { left: 0.1, right: 0.7, top: 0.1, bottom: 0.7 }, confidence: 0.8 }, visible_0: { type: "noul", noul: 0.2 } } });
  } });
  expect(calls).toBe(3);
  expect(result.labels[4]).toMatchObject({ score: 2, localization: "candidate", bbox: candidates[4].bbox });
});

test("model-selected boundary tiles require independent presence and coherent color pixels", async () => {
  const data = new Uint8Array(800 * 600 * 3);
  for (let y = 0; y < 600; y++) for (let x = 0; x < 800; x++) {
    const t = Math.max(0, Math.min(64, x - 200));
    data.set([220 - t * 2, 70 + t * 2, 210], (y * 800 + x) * 3);
  }
  await sharp(data, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, "gradient.png"));
  const boundary: Region = { id: "boundary", type: "visual-region", kind: "color-boundary", name: "Color transition", bbox: { x: 200, y: 100, width: 64, height: 64 } };
  for (const [presence, screenshot, expected] of [[0.9, "gradient.png", "jev-tile"], [0.79, "gradient.png", "candidate"], [0.99, "f1.png", "candidate"]] as const) {
    let calls = 0;
    const result = await scoreWithJev({ ...frame, screenshot }, [boundary], undefined, directory, { apiKey: "test", refineLimit: 1, fetch: async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init.body));
      if (body.questions.score_0) return Response.json(response());
      if (body.questions.box_0) return Response.json({model:"jev-1.14.0",answers:{box_0:{type:"box",box:{left:.2,right:.8,top:.2,bottom:.8},confidence:.2},visible_0:{type:"noul",noul:.96}}});
      if (body.questions.boundary_tile_0) {
        expect(body.questions.boundary_tile_0.criteria.none).toBeDefined();
        expect(Object.keys(body.questions.boundary_tile_0.criteria)).toHaveLength(10);
        return Response.json({model:"jev-1.14.0",answers:{boundary_tile_0:{type:"choice",choice:"tile_1_1",confidence:.23,probabilities:{none:.01,tile_1_1:.31}}}});
      }
      expect(body.questions.boundary_present_0.instructions).toContain("central area");
      return Response.json({model:"jev-1.14.0",answers:{boundary_present_0:{type:"noul",noul:presence}}});
    } });
    const label = result.labels[0];
    expect(calls).toBe(4);
    expect(label.localization).toBe(expected);
    expect(label.score).toBe(3.2);
    expect(label.candidateBbox).toEqual(boundary.bbox);
    if (expected === "jev-tile") {
      expect(label.bbox).toEqual({x:212,y:112,width:40,height:40});
      expect(label.localizationConfidence).toBe(.23);
      expect(label.boundaryVerification).toMatchObject({method:"jev-tile",presence:.9,choiceConfidence:.23,choiceProbability:.31});
      expect(label.boundaryVerification!.contrast).toBeGreaterThan(12);
    } else {
      expect(label.bbox).toEqual(boundary.bbox);
      expect(label.boundaryVerification).toBeUndefined();
    }
  }
});
