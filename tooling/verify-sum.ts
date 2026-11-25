import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { InferenceSession, Tensor } from "onnxruntime-node";

const graph = resolve(process.argv[2] ?? ".cache/pivoi-models/sum-ui.onnx");
const prefix = graph.replace(/\.onnx$/u, "");

async function floats(file: string): Promise<Float32Array<ArrayBuffer>> {
  const bytes = await readFile(file);
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Float32Array(copy);
}

const [input, reference] = await Promise.all([floats(`${prefix}.input.f32`), floats(`${prefix}.reference.f32`)]);
const start = performance.now();
const session = await InferenceSession.create(graph, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
try {
  const loaded = performance.now();
  const outputs = await session.run({
    image: new Tensor("float32", input, [1, 3, 256, 256]),
    condition: new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]),
  });
  const saliency = outputs.saliency;
  assert.ok(saliency, "Expected saliency output tensor from SUM graph");
  const elapsed = performance.now() - loaded;
  assert.equal(saliency.type, "float32");
  const data = saliency.data as Float32Array;
  assert.equal(data.length, reference.length);
  let maxAbsoluteError = 0;
  let squaredError = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const [i, expected] of reference.entries()) {
    const actual = data[i];
    assert.ok(actual !== undefined && Number.isFinite(actual) && Number.isFinite(expected));
    min = Math.min(min, actual);
    max = Math.max(max, actual);
    const diff = Math.abs(expected - actual);
    maxAbsoluteError = Math.max(maxAbsoluteError, diff);
    squaredError += diff ** 2;
  }
  assert.ok(max - min > 0.01, "Expected a nonconstant saliency map");
  assert.ok(maxAbsoluteError <= 0.0002, `SUM reference parity error ${maxAbsoluteError}`);
  const result = {
    model: "SUM",
    condition: 3,
    input: [1, 3, 256, 256],
    output: saliency.dims,
    reference: "Upstream PyTorch architecture and checkpoint with a CPU selective-scan recurrence",
    graphSha256: createHash("sha256").update(await readFile(graph)).digest("hex"),
    min,
    max,
    maxAbsoluteError,
    rootMeanSquaredError: Math.sqrt(squaredError / reference.length),
    loadMs: Math.round(loaded - start),
    inferenceMs: Math.round(elapsed),
  };
  await writeFile(`${prefix}.verification.json`, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} finally {
  await session.release();
}
