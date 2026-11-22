import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

async function stageReviewCorpus() {
  const source = "verification/golden-eval";
  const target = "dist/review-corpus";
  await rm(target, { recursive: true, force: true });
  await Promise.all([
    mkdir(join(target, "images"), { recursive: true }),
    mkdir(join(target, "dom"), { recursive: true }),
  ]);
  const raw = await readFile(join(source, "dataset.jsonl"), "utf8");
  const files = new Set(["dataset.jsonl", "review.template.html"]);
  for (const line of raw.trim().split(/\r?\n/u).filter(Boolean)) {
    const sample = JSON.parse(line);
    if (sample.qualityFlags?.length) continue;
    for (const asset of [sample.before?.image, sample.after?.image, sample.dom?.before, sample.dom?.after]) {
      if (asset) files.add(asset);
    }
  }
  await Promise.all([...files].map(file => copyFile(join(source, file), join(target, file))));
}

await mkdir("dist", { recursive: true });
await Promise.all([
  Bun.build({
    entrypoints: ["tooling/entry.ts"], outdir: "dist", naming: "peek.mjs", target: "bun",
    external: ["playwright-core", "sharp", "onnxruntime-node"],
  }),
  Bun.build({
    entrypoints: ["verification/golden-eval/review-client.ts"], outdir: "dist",
    naming: "review-client.js", target: "browser", format: "iife",
  }),
  copyFile("verification/fixtures-server/fixture.ttf", "dist/fixture.ttf"),
  stageReviewCorpus(),
]);
