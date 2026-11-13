import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import sharp from "sharp";
import { parseJevLabels, prepareImage, scoreWithJev } from "../src/jev";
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
      apiKey: "test-only", fetch: (async (url, init) => {
        calls++;
        expect(url).toBe("https://api.typesafe.ai/v1/systemone");
        expect(new Headers(init?.headers).get("TypeSafe-Danger-Zone-Images")).toBe("true");
        const payload = JSON.parse(String(init?.body));
        expect(payload.model).toBe("jev-1.14.0");
        expect(Object.keys(payload.questions)).toHaveLength(2);
        expect(payload.assets[payload.state.currentScreenshot].format).toBe("jpg");
        expect(payload.assets[payload.state.currentScreenshot].data_base64).not.toStartWith("data:");
        return Response.json(response());
      }) as typeof fetch,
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
    }) as typeof fetch })).rejects.toThrow("Rate limit remained exceeded");
    expect(calls).toBe(3);
    expect(delays).toEqual([5000, 5000]);
  });
  test("does not retry credentials or silently use heuristics", async () => {
    let calls = 0;
    await expect(scoreWithJev(frame, [region], undefined, directory, { apiKey: "secret", fetch: (async () => {
      calls++;
      return new Response("secret", { status: 401 });
    }) as typeof fetch })).rejects.toThrow("HTTP 401");
    expect(calls).toBe(1);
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
