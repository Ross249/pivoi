import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });
await Promise.all([
  build({
    entryPoints: ["tooling/entry.ts"], outfile: "dist/peek.mjs", platform: "node",
    target: "node24", format: "esm", bundle: true, sourcemap: false,
    external: ["playwright-core", "sharp", "onnxruntime-node"],
  }),
  build({entryPoints:["verification/golden-eval/review-client.ts"],outfile:"dist/review-client.js",platform:"browser",target:"es2022",format:"iife",bundle:true}),
  copyFile("verification/fixtures-server/fixture.ttf", "dist/fixture.ttf"),
]);
