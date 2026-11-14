import { readJevRequest } from "./jev-request-helper";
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
        const payload = await readJevRequest(init);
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
  test("paired full-image preparation preserves current and previous pixels and rejects missing comparison evidence", async () => {
    const previous = { ...frame, id: "earlier", timestampMs: 100, screenshot: "earlier.png", width: 320, height: 400 };
    await sharp({ create: { width: 320, height: 400, channels: 3, background: "#0088ff" } }).png().toFile(join(directory, previous.screenshot));
    let calls = 0;
    await scoreWithJev(frame, [region], previous, directory, { apiKey: "test", refineLimit: 0, fetch: async (_url, init) => {
      calls++;
      const payload = await readJevRequest(init);
      expect(payload.state.elapsedMs).toBe(400);
      expect(payload.state.currentScreenshot).not.toBe(payload.state.previousScreenshot);
      expect(Object.keys(payload.assets)).toHaveLength(2);
      const currentImage = sharp(Buffer.from(payload.assets[payload.state.currentScreenshot].data_base64, "base64"));
      const previousImage = sharp(Buffer.from(payload.assets[payload.state.previousScreenshot].data_base64, "base64"));
      expect(await currentImage.metadata()).toMatchObject({ width: 800, height: 600, format: "jpeg" });
      expect(await previousImage.metadata()).toMatchObject({ width: 320, height: 400, format: "jpeg" });
      const currentPixels = await currentImage.stats(), previousPixels = await previousImage.stats();
      expect(currentPixels.channels[0].mean).toBeGreaterThan(240); expect(currentPixels.channels[2].mean).toBeLessThan(15);
      expect(previousPixels.channels[0].mean).toBeLessThan(15); expect(previousPixels.channels[2].mean).toBeGreaterThan(240);
      return Response.json(response());
    } });
    expect(calls).toBe(1);
    await expect(scoreWithJev(frame, [region], { ...previous, screenshot: "missing-comparison.png" }, directory, {
      apiKey: "test", refineLimit: 0, fetch: async () => { calls++; return Response.json(response()); },
    })).rejects.toThrow();
    expect(calls).toBe(1);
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
  test("PNG preparation preserves encoded evidence across pixel formats, rotation, resize and padding", async () => {
    const pixels = Buffer.alloc(1200 * 64 * 4);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 1200; x++) {
      const i = (y * 1200 + x) * 4;
      pixels[i] = x % 256; pixels[i + 1] = y * 4; pixels[i + 2] = (x + y) % 256; pixels[i + 3] = x % 3 ? 255 : 91;
    }
    const input = () => sharp(pixels, { raw: { width: 1200, height: 64, channels: 4 } });
    const fixtures = [
      ["rgba.png", await input().png().toBuffer()],
      ["gray.png", await input().greyscale().png().toBuffer()],
      ["sixteen.png", await input().toColourspace("rgb16").png().toBuffer()],
      ["palette.png", await input().png({ palette: true }).toBuffer()],
      ["oriented.png", await input().withMetadata({ orientation: 6 }).png().toBuffer()],
      ["existing-jpeg.jpg", await input().jpeg().toBuffer()],
    ] as const;
    for (const [name, data] of fixtures) {
      const path = join(directory, name);
      await Bun.write(path, data);
      // Compatibility oracle: the previous encoded intermediate path. Comparing
      // final JPEG bytes also covers rounding, channel interpretation and padding.
      const resized = await sharp(path).rotate().flatten({ background: "#fff" })
        .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }).toBuffer({ resolveWithObject: true });
      const expected = await sharp(resized.data).extend({ top: 0, left: 0,
        right: Math.max(0, 280 - resized.info.width), bottom: Math.max(0, 280 - resized.info.height), background: "#fff",
      }).jpeg({ quality: 85 }).toBuffer();
      expect(Buffer.from(await prepareImage(path), "base64").equals(expected)).toBe(true);
    }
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
    const body=await readJevRequest(init);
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

test("validated candidate scores publish before delayed refinement without later mutation", async () => {
  let release!: (response: Response) => void, entered!: () => void;
  const refining = new Promise<void>(resolve => { entered = resolve; });
  const late = new Promise<Response>(resolve => { release = resolve; });
  const snapshots: { labels: import("../src/types").AttentionLabel[]; model: string }[] = [];
  const run = scoreWithJev(frame, [region], undefined, directory, {
    apiKey: "test", onScores: scores => { snapshots.push(scores); }, fetch: async (_url, init) => {
      const body = await readJevRequest(init);
      if (body.questions.score_0) return Response.json(response());
      entered(); return late;
    },
  });
  await refining;
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].labels[0]).toMatchObject({ score: 3.2, localization: "candidate", bbox: region.bbox });
  expect(snapshots[0].labels[0].boundaryVerification).toBeUndefined();
  release(Response.json({ model: "jev-1.14.0", answers: {
    box_0: { type: "box", box: { left: .1, right: .6, top: .1, bottom: .6 }, confidence: .91 }, visible_0: { type: "noul", noul: .94 },
  } }));
  const refined = await run;
  expect(refined.labels[0].localization).toBe("jev-box");
  expect(refined.labels[0].bbox).not.toEqual(region.bbox);
  expect(snapshots[0].labels[0]).toMatchObject({ score: 3.2, localization: "candidate", bbox: region.bbox });
  snapshots[0].labels[0].score = 99;
  expect(refined.labels[0].score).toBe(3.2);
});

test("invalid or rejected early score publication cannot proceed to refinement", async () => {
  let published = 0, calls = 0;
  let failure: unknown;
  try { await scoreWithJev(frame, [region], undefined, directory, { apiKey: "test",
    onScores: () => { published++; }, fetch: async () => { calls++; return Response.json({ model: "jev", answers: {} }); },
  }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect(published).toBe(0); expect(calls).toBe(1);
  calls = 0; failure = undefined;
  try { await scoreWithJev(frame, [region], undefined, directory, { apiKey: "test",
    onScores: () => { published++; throw new Error("Publication cancelled"); }, fetch: async () => { calls++; return Response.json(response()); },
  }); } catch (error) { failure = error; }
  expect((failure as Error).message).toBe("Publication cancelled");
  expect(published).toBe(1); expect(calls).toBe(1);
});

test("scene backup sends identical full evidence and questions and publishes exactly one validated batch", async () => {
  const candidates: Region[] = Array.from({ length: 8 }, (_, index) => ({ id: `detail-${index}`, type: "visual-region",
    kind: "image-patch", name: `Detail ${index}`, bbox: { x: 20 + index * 70, y: 50, width: 32, height: 32 } }));
  const current = { ...frame, regions: candidates }, previous = { ...frame, id: "earlier", timestampMs: 100 };
  let release!: (response: Response) => void, publications = 0;
  const requests: RequestInit[] = [], events: import("../src/types").ScoreRequestAttempt[] = [];
  const answer = { model: "jev-1.14.0", answers: Object.fromEntries(candidates.flatMap((_, index) => [
    [`score_${index}`, { type: "score", score: index < 5 ? 3 - index * .2 : 0 }], [`reason_${index}`, { type: "choice", choice: "contrast" }],
  ])) };
  const run = scoreWithJev(current, candidates, previous, directory, { apiKey: "test", refineLimit: 0,
    scoreHedge: { delayMs: 5, signal: new AbortController().signal, eligibleAtDispatch: () => true, reserveDuplicate: () => true,
      onAttempt: event => { events.push(event); } }, onScores: () => { publications++; },
    fetch: async (_url, init) => { requests.push(init); return requests.length === 1 ? new Promise(resolve => { release = resolve; }) : Response.json(answer); },
  });
  const result = await run;
  expect(requests).toHaveLength(2); expect(requests[1].body).toBe(requests[0].body);
  const payload = await readJevRequest(requests[1]);
  expect(Object.keys(payload.questions)).toHaveLength(16); expect(Object.keys(payload.assets)).toHaveLength(8);
  expect(payload.state.candidates).toHaveLength(8); expect(payload.state.previousScreenshot).toBeDefined();
  expect(result.labels.filter(label => label.score > 0)).toHaveLength(5);
  expect(result.labels.every(label => label.reason === "contrast")).toBe(true);
  expect(publications).toBe(1); expect(requests[0].signal?.aborted).toBe(true);
  release(Response.json(answer)); await Bun.sleep(10); expect(publications).toBe(1);
  expect(events.filter(event => event.state === "won").map(event => event.ordinal)).toEqual([2]);
});

test("hedged score groups stop on HTTP4xx and never nest retries; refinement still requests only once", async () => {
  const hedge = { delayMs: 5, signal: new AbortController().signal, eligibleAtDispatch: () => true, reserveDuplicate: () => true, onAttempt: () => {} };
  for (const status of [401, 429, 503]) {
    let calls = 0;
    await expect(scoreWithJev(frame, [region], undefined, directory, { apiKey: "test", refineLimit: 0, scoreHedge: hedge,
      sleep: async () => { throw Error("Nested retry forbidden"); }, fetch: async () => { calls++; return new Response("", { status }); },
    })).rejects.toThrow(`HTTP ${status}`);
    expect(calls).toBe(status === 503 ? 2 : 1);
  }
  let calls = 0, publications = 0;
  await scoreWithJev(frame, [region], undefined, directory, { apiKey: "test", scoreHedge: hedge,
    onScores: () => { publications++; }, fetch: async (_url, init) => {
      calls++; const body = await readJevRequest(init);
      if (body.questions.score_0) return Response.json(response());
      await Bun.sleep(15); return Response.json({ model: "jev", answers: {} });
    },
  });
  expect(calls).toBe(2); expect(publications).toBe(1);
});

test("dispatch eligibility is checked after preparation and can retain ordinary request retries", async () => {
  let calls = 0, reservations = 0;
  await scoreWithJev(frame, [region], undefined, directory, { apiKey: "test", refineLimit: 0, sleep: async () => {},
    scoreHedge: { delayMs: 1, signal: new AbortController().signal, eligibleAtDispatch: () => false,
      reserveDuplicate: () => { reservations++; return true; }, onAttempt: () => { throw Error("No race expected"); } },
    fetch: async () => ++calls < 3 ? new Response("", { status: 503 }) : Response.json(response()),
  });
  expect(calls).toBe(3); expect(reservations).toBe(0);
});

test("unavailable Box retains honest localized candidates without replacing real Jev scores", async () => {
  let calls=0;
  const result=await scoreWithJev(frame,[region],undefined,directory,{apiKey:"test",sleep:async()=>{},fetch:async(_url,init)=>{
    calls++;
    const body=await readJevRequest(init);
    return body.questions.score_0?Response.json(response()):new Response("unsupported box",{status:400});
  }});
  expect(calls).toBe(2);
  expect(result.labels[0]).toMatchObject({source:"jev",score:3.2,localization:"candidate",bbox:region.bbox});
  expect(result.warnings[0]).toContain("unavailable");
});

test("missing or hallucinated Box answers do not invent precision", async () => {
  const result=await scoreWithJev(frame,[region],undefined,directory,{apiKey:"test",fetch:async(_url,init)=>{
    const body=await readJevRequest(init);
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
    const payload=await readJevRequest(init);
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
    const body = await readJevRequest(init);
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
    const body = await readJevRequest(init);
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
    const body = await readJevRequest(init);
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
      const body = await readJevRequest(init);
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
    expect(calls).toBe(screenshot === "f1.png" ? 3 : 4);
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

type TileChoice = { choice: string; confidence?: number; probabilities?: Record<string, unknown> };
const rankedTiles: TileChoice = { choice: "tile_0_0", confidence: .42,
  probabilities: { none: .01, tile_0_0: .4, tile_1_1: .3, tile_2_2: .2, tile_0_1: .09 } };

async function probeTileAlternatives(choices: TileChoice[], presences: (number | undefined)[], x = 200) {
  const data = new Uint8Array(800 * 600 * 3);
  for (let y = 0; y < 600; y++) for (let x = 0; x < 800; x++) {
    const t = Math.max(0, Math.min(64, x - 200));
    data.set([220 - t * 2, 70 + t * 2, 210], (y * 800 + x) * 3);
  }
  const screenshot = "alternative-gradient.png";
  await sharp(data, { raw: { width: 800, height: 600, channels: 3 } }).png().toFile(join(directory, screenshot));
  const boundaries: Region[] = choices.map((_, i) => ({ id: `boundary-${i}`, type: "visual-region", kind: "color-boundary", name: "Color transition", bbox: { x, y: 100 + i * 150, width: 64, height: 64 } }));
  let calls = 0;
  const verificationCrops: { x: number; y: number; width: number; height: number }[][] = [];
  const result = await scoreWithJev({ ...frame, screenshot }, boundaries, undefined, directory, { apiKey: "test", refineLimit: 2, fetch: async (_url, init) => {
    calls++;
    const body = await readJevRequest(init);
    if (body.questions.score_0) return Response.json({ model: "jev-1.14.0", answers: Object.fromEntries(boundaries.flatMap((_, i) => [
      [`score_${i}`, { type: "score", score: 2 - i * .1 }], [`reason_${i}`, { type: "choice", choice: "contrast" }],
    ])) });
    if (body.questions.box_0) return Response.json({ model: "jev-1.14.0", answers: Object.fromEntries(boundaries.flatMap((_, i) => [
      [`box_${i}`, { type: "box", box: { left: .2, right: .8, top: .2, bottom: .8 }, confidence: .2 }], [`visible_${i}`, { type: "noul", noul: .96 }],
    ])) });
    if (body.questions.boundary_tile_0) return Response.json({ model: "jev-1.14.0", answers: Object.fromEntries(choices.map((choice, i) => [`boundary_tile_${i}`, { type: "choice", ...choice }])) });
    const count = Object.keys(body.questions).length;
    expect(count).toBeLessThanOrEqual(6);
    expect(Object.keys(body.assets)).toHaveLength(count);
    verificationCrops.push(Object.values(body.state.crops).map((crop) => (crop as { bounds: typeof boundaries[number]["bbox"] }).bounds));
    return Response.json({ model: "jev-1.14.0", answers: Object.fromEntries(Array.from({ length: count }, (_, i) => i)
      .filter(i => presences[i] !== undefined).map(i => [`boundary_present_${i}`, { type: "noul", noul: presences[i] }])) });
  } });
  return { ...result, calls, verificationCrops, boundaries };
}

test("bounded model-ranked alternatives preserve winner priority and honest per-tile provenance", async () => {
  for (const [presences, rank, probability, bbox] of [
    [[.9, .99, .99], 1, .4, { x: 200, y: 100, width: 39, height: 39 }],
    [[.79, .9, .99], 2, .3, { x: 212, y: 112, width: 40, height: 40 }],
    [[.79, .79, .8], 3, .2, { x: 225, y: 125, width: 39, height: 39 }],
  ] as const) {
    const result = await probeTileAlternatives([rankedTiles], [...presences]);
    const label = result.labels[0];
    expect(result.calls).toBe(4);
    expect(result.verificationCrops).toHaveLength(1);
    expect(result.verificationCrops[0]).toHaveLength(3);
    expect(label.bbox).toEqual(bbox);
    expect(label.candidateBbox).toEqual(result.boundaries[0].bbox);
    expect(label.score).toBe(2);
    expect(label.boundaryVerification).toMatchObject({ choiceRank: rank, choiceProbability: probability, choiceConfidence: .42, presence: presences[rank - 1] });
    expect(label.localizationConfidence).toBe(rank === 1 ? .42 : undefined);
  }
});

test("none vetoes alternatives, absent probabilities retain only the winner, and implausible alternatives are excluded", async () => {
  for (const choice of ["none", "invalid_tile"]) {
    const result = await probeTileAlternatives([{ ...rankedTiles, choice }], [.99, .99, .99]);
    expect(result.calls).toBe(3);
    expect(result.verificationCrops).toEqual([]);
    expect(result.labels[0].localization).toBe("candidate");
  }
  for (const probabilities of [undefined, { tile_1_1: .3 }, { tile_0_0: NaN, tile_1_1: .3 }, { tile_0_0: .4, tile_1_1: .19, tile_2_2: .09, tile_0_1: NaN, tile_1_0: Infinity, tile_1_2: "0.5" }]) {
    const result = await probeTileAlternatives([{ ...rankedTiles, probabilities }], [.79]);
    expect(result.verificationCrops[0]).toHaveLength(1);
    expect(result.labels[0].localization).toBe("candidate");
  }
});

test("pixel-invalid winners are excluded before verification without reranking the alternative", async () => {
  const result = await probeTileAlternatives([{ choice: "tile_0_0", confidence: .55, probabilities: { tile_0_0: .4, tile_2_2: .3 } }], [.9], 160);
  expect(result.verificationCrops).toEqual([[{ x: 185, y: 125, width: 39, height: 39 }]]);
  expect(result.labels[0].boundaryVerification).toMatchObject({ choiceRank: 2, choiceProbability: .3, choiceConfidence: .55 });
  expect(result.labels[0].localizationConfidence).toBeUndefined();
});

test("two boundaries use one six-tile batch and a missing verification answer cannot partially update labels", async () => {
  const denseChoice = { ...rankedTiles, probabilities: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`tile_${Math.floor(i / 3)}_${i % 3}`, i ? .1 : .2])) };
  const result = await probeTileAlternatives([denseChoice, denseChoice], [.79, .9, .9, .79, .79, .9]);
  expect(result.calls).toBe(4);
  expect(result.verificationCrops).toHaveLength(1);
  expect(result.verificationCrops[0]).toHaveLength(6);
  expect(result.labels.map(label => label.boundaryVerification?.choiceRank)).toEqual([2, 3]);
  const malformed = await probeTileAlternatives([rankedTiles], [.9, .9, undefined]);
  expect(malformed.calls).toBe(4);
  expect(malformed.labels[0]).toMatchObject({ localization: "candidate", bbox: malformed.boundaries[0].bbox });
  expect(malformed.labels[0].boundaryVerification).toBeUndefined();
  const rejected = await probeTileAlternatives([rankedTiles], [.79, .79, .79]);
  expect(rejected.calls).toBe(4);
  expect(rejected.labels[0].localization).toBe("candidate");
});
