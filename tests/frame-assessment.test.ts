import { readJevRequest } from "./jev-request-helper";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { assessFrameWithJev, parseFrameAssessment } from "../src/frame-assessment";
import type { SampleFrame } from "../src/types";

const response = (choice: unknown = "blank", noul: unknown = 0.98) => ({ model: "jev-1.14.0", answers: {
  frame_state: { type: "choice", choice }, blank_confidence: { type: "noul", noul },
} });
const frame: SampleFrame = { id: "frame-0000", timestampMs: 0, screenshot: "zero.png", width: 800, height: 600, regions: [], labels: [], eventIds: [] };
let directory: string;
beforeAll(async () => {
  const parent = join(homedir(), "Downloads/lighthouse-vai-boundary-refine/test-temp");
  await mkdir(parent, { recursive: true }); directory = await mkdtemp(join(parent, "frame-assessment-"));
  await sharp({ create: { width: 800, height: 600, channels: 3, background: "white" } }).png().toFile(join(directory, frame.screenshot));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

test("Jev assesses the actual zero-second screenshot without needing a region", async () => {
  let requests = 0;
  const assessment = await assessFrameWithJev(frame, directory, { apiKey: "test", fetch: async (_url, init) => {
    requests++;
    const request = await readJevRequest(init);
    expect(request.state.frameId).toBe("frame-0000");
    expect(request.state.timestampMs).toBe(0);
    expect(request.state.viewport).toEqual({ width: 800, height: 600 });
    expect(Object.keys(request.questions)).toEqual(["frame_state", "blank_confidence"]);
    expect(request.questions.frame_state.type).toBe("choice");
    expect(request.questions.blank_confidence.type).toBe("noul");
    const asset = request.assets[request.state.currentScreenshot];
    const pixels = await sharp(Buffer.from(asset.data_base64, "base64")).raw().toBuffer();
    expect(pixels.every(value => value === 255)).toBe(true);
    return Response.json(response());
  } });
  expect(requests).toBe(1);
  expect(assessment).toEqual({ source: "jev", model: "jev-1.14.0", state: "blank", blankConfidence: 0.98 });
  expect(frame.labels).toEqual([]);
});

test("content and uncertain model judgments do not become blank-screen claims", () => {
  expect(parseFrameAssessment(response("content", 0.03)).state).toBe("content");
  expect(parseFrameAssessment(response("uncertain", 0.5)).state).toBe("uncertain");
  expect(parseFrameAssessment(response("blank", 0.4)).state).toBe("uncertain");
  expect(parseFrameAssessment(response("content", 0.95)).state).toBe("uncertain");
  expect(parseFrameAssessment(response("uncertain", 0.99)).state).toBe("uncertain");
  expect(parseFrameAssessment(response("blank", 0.8)).state).toBe("blank");
  expect(parseFrameAssessment(response("content", 0.2)).state).toBe("content");
});

test("malformed frame judgments are rejected instead of becoming an empty analysis", () => {
  for (const value of [null, {}, { ...response(), model: "" }, response(["blank"]), response("missing"), response("blank", NaN), response("blank", -0.1), response("blank", 1.1), response("blank", "0.9")]) {
    expect(() => parseFrameAssessment(value)).toThrow();
  }
});

test("candidate-free assessment preserves sanitized Jev request failures", async () => {
  await expect(assessFrameWithJev(frame, directory, { apiKey: "private-key", fetch: async () => new Response("private provider response", { status: 403 }) })).rejects.toThrow("Jev request failed (HTTP 403). Check JEV_API_KEY and API access.");
  expect(frame.labels).toEqual([]);
});
