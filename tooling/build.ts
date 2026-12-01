import { chmod } from "node:fs/promises";

const builds = await Promise.all([
  Bun.build({
    entrypoints: ["tooling/entry.ts"],
    outdir: "dist",
    naming: "pivoi.mjs",
    target: "node",
    banner: "#!/usr/bin/env node",
    external: ["playwright-core", "sharp", "onnxruntime-node", "undici"],
  }),
  Bun.build({
    entrypoints: ["verification/golden-eval/review-client.ts"],
    outdir: "dist",
    naming: "review-client.js",
    target: "browser",
    format: "iife",
  }),
  Bun.build({
    entrypoints: ["verification/golden-eval/review-app.ts"],
    outdir: "dist",
    naming: "review-app.mjs",
    target: "node",
  }),
]);

for (const result of builds) {
  if (!result.success) {
    const details = result.logs.map(log => log.message).join("\n");
    throw new Error(`Bun.build failed:\n${details}`);
  }
}

await chmod("dist/pivoi.mjs", 0o755);
