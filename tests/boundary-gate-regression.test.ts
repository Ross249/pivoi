import { readJevRequest } from "./jev-request-helper";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { scoreWithJev } from "../src/jev";
import type { Region, SampleFrame } from "../src/types";

test("a third boundary cannot bypass pixel validation outside the priority pair", async () => {
  const parent = join(homedir(), "Downloads", "lighthouse-vai", "test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "third-boundary-"));
  try {
    await sharp({ create: { width: 320, height: 160, channels: 3, background: "#ff8800" } })
      .png().toFile(join(directory, "flat.png"));
    const regions: Region[] = Array.from({ length: 3 }, (_, i) => ({
      id: `boundary-${i}`, name: `Boundary ${i}`, kind: "color-boundary", type: "visual-region",
      bbox: { x: 16 + i * 96, y: 32, width: 64, height: 64 },
    }));
    const frame: SampleFrame = { id: "flat", timestampMs: 0, screenshot: "flat.png", width: 320, height: 160, regions, labels: [], eventIds: [] };
    let boxQuestions = 0;
    const result = await scoreWithJev(frame, regions, undefined, directory, {
      apiKey: "test", refineLimit: 3, fetch: async (_url, init) => {
        const body = await readJevRequest(init);
        const answers: Record<string, unknown> = {};
        if (body.questions.score_0) {
          regions.forEach((_, i) => {
            answers[`score_${i}`] = { type: "score", score: 3 - i * 0.1 };
            answers[`reason_${i}`] = { type: "choice", choice: "contrast" };
          });
        } else if (body.questions.box_0) {
          boxQuestions = Object.keys(body.questions).filter(key => key.startsWith("box_")).length;
          for (let i = 0; i < boxQuestions; i++) {
            answers[`box_${i}`] = { type: "box", box: { left: 0.1, top: 0.1, right: 0.7, bottom: 0.7 }, confidence: 0.99 };
            answers[`visible_${i}`] = { type: "noul", noul: 0.99 };
          }
        } else {
          for (const key of Object.keys(body.questions)) answers[key] = { type: "choice", choice: "none", confidence: 1 };
        }
        return Response.json({ model: "jev-1.14.0", answers });
      },
    });
    expect(boxQuestions).toBe(3);
    expect(result.labels).toHaveLength(3);
    result.labels.forEach((label, i) => {
      expect(label.localization).toBe("candidate");
      expect(label.bbox).toEqual(regions[i].bbox);
      expect(label.boundaryVerification).toBeUndefined();
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
