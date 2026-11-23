await Promise.all([
  Bun.build({
    entrypoints: ["tooling/entry.ts"],
    outdir: "dist",
    naming: "pivoi.mjs",
    target: "node",
    external: ["playwright-core", "sharp", "onnxruntime-node"],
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
