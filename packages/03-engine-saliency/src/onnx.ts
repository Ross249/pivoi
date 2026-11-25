import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { saliencyWeight, type CapturedFrame, type SaliencyModel, type SaliencyWeight } from "@pivoi/contracts";

type ModelKind = Exclude<SaliencyModel, "heuristic">;
interface BatchItem {
  frame: CapturedFrame;
  grid: { columns: number; rows: number };
}
interface StaticModel {
  predictBatch(items: readonly BatchItem[], signal: AbortSignal): Promise<SaliencyWeight[][]>;
  close(): Promise<void>;
}

const workerScript = `
import { parentPort, workerData } from "node:worker_threads";
const { InferenceSession, Tensor } = await import(workerData.ortUrl);
const session = await InferenceSession.create(workerData.path, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
parentPort.on("message", async message => {
  if (message.type === "close") {
    await session.release();
    parentPort.close();
    return;
  }
  try {
    const input = new Float32Array(message.buffer);
    const feeds = { [workerData.imageName]: new Tensor("float32", input, [1, 3, workerData.h, workerData.w]) };
    if (workerData.conditionName) {
      feeds[workerData.conditionName] = new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]);
    }
    const result = (await session.run(feeds))[workerData.outputName];
    if (!result || result.type !== "float32") throw Error("ONNX output is missing a float32 saliency map.");
    const width = result.dims.at(-1) ?? 0;
    const height = result.dims.at(-2) ?? 0;
    if (width < 1 || height < 1 || width * height !== result.data.length || result.dims.length < 2) {
      throw Error("ONNX output must contain a single 2D saliency map.");
    }
    const copy = new Float32Array(result.data.length);
    copy.set(result.data);
    parentPort.postMessage({ id: message.id, width, height, buffer: copy.buffer }, [copy.buffer]);
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) });
  }
});
parentPort.postMessage({ ready: true });
`;

async function preprocess(frame: CapturedFrame, w: number, h: number): Promise<Float32Array<ArrayBuffer>> {
  const { default: sharp } = await import("sharp");
  const pixels = await sharp(Buffer.from(frame.png, "base64"), { limitInputPixels: 13_000_000 })
    .resize(w, h, { fit: "fill", kernel: "linear" }).toColourspace("srgb").removeAlpha().raw().toBuffer();
  const means = [0.485, 0.456, 0.406];
  const scales = [0.229, 0.224, 0.225];
  const cells = w * h;
  const input = new Float32Array(new ArrayBuffer(3 * cells * Float32Array.BYTES_PER_ELEMENT));
  for (let channel = 0; channel < 3; channel++) {
    for (let index = 0; index < cells; index++) {
      input[channel * cells + index] = ((pixels[index * 3 + channel] ?? 0) / 255 - (means[channel] ?? 0)) / (scales[channel] ?? 1);
    }
  }
  return input;
}

function sampleGrid(data: ArrayLike<number>, width: number, height: number, grid: { columns: number; rows: number }): SaliencyWeight[] {
  let max = 0;
  const values = Array.from({ length: grid.columns * grid.rows }, (_, index) => {
    const x = Math.min(width - 1, Math.floor((index % grid.columns + 0.5) * width / grid.columns));
    const y = Math.min(height - 1, Math.floor((Math.floor(index / grid.columns) + 0.5) * height / grid.rows));
    const observed = Number(data[y * width + x] ?? 0);
    if (!Number.isFinite(observed)) throw new Error("ONNX produced non-finite saliency.");
    const value = Math.max(0, observed);
    max = Math.max(max, value);
    return value;
  });
  return values.map(value => saliencyWeight(max ? value / max * 0.22 : 0));
}

async function runWorkerPool(
  inputs: Float32Array<ArrayBuffer>[],
  items: readonly BatchItem[],
  workerCount: number,
  workerData: { ortUrl: string; path: string; imageName: string; conditionName: string | null; outputName: string; w: number; h: number },
  signal: AbortSignal,
): Promise<SaliencyWeight[][]> {
  const outputs = Array.from<SaliencyWeight[]>({ length: items.length });
  const workers: Worker[] = [];
  let nextIndex = 0;
  let completed = 0;
  let settled = false;

  return new Promise<SaliencyWeight[][]>((resolve, reject) => {
    const terminateAll = () => {
      void Promise.allSettled(workers.map(worker => worker.terminate()));
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      terminateAll();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onAbort = () => fail(signal.reason ?? new Error("ONNX inference was aborted."));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const dispatch = (worker: Worker) => {
      if (settled) return;
      if (nextIndex >= inputs.length) {
        worker.postMessage({ type: "close" });
        return;
      }
      const id = nextIndex++;
      const input = inputs[id];
      if (!input) return;
      const buffer = input.buffer;
      worker.postMessage({ id, buffer }, [buffer]);
    };

    const script = new URL("data:text/javascript," + encodeURIComponent(workerScript));
    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(script, { workerData });
      workers.push(worker);
      worker.on("message", (message: { ready?: boolean; id?: number; width?: number; height?: number; buffer?: ArrayBuffer; error?: string }) => {
        if (settled) return;
        if (message.ready) {
          dispatch(worker);
          return;
        }
        if (message.error) {
          fail(new Error(message.error));
          return;
        }
        if (message.id === undefined || !message.buffer || !message.width || !message.height) {
          fail(new Error("ONNX worker returned an invalid message."));
          return;
        }
        try {
          const item = items[message.id];
          if (!item) {
            fail(new Error("ONNX worker returned an unknown frame id."));
            return;
          }
          outputs[message.id] = sampleGrid(new Float32Array(message.buffer), message.width, message.height, item.grid);
          completed++;
          if (completed === items.length) {
            settled = true;
            signal.removeEventListener("abort", onAbort);
            for (const active of workers) active.postMessage({ type: "close" });
            resolve(outputs);
            return;
          }
          dispatch(worker);
        } catch (error) {
          fail(error);
        }
      });
      worker.on("error", fail);
      worker.on("exit", code => {
        if (!settled && code !== 0) fail(new Error(`ONNX worker exited with status ${code}.`));
      });
    }
  });
}

export async function loadStaticModel(path: string, kind: ModelKind): Promise<StaticModel> {
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const session = await InferenceSession.create(path, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
  try {
    const image = session.inputMetadata.find(input => input.isTensor && input.type === "float32" && input.shape.length === 4);
    if (!image?.isTensor) throw new Error("ONNX graph needs a float32 NCHW image input.");
    const [, channels, h, w] = image.shape;
    if (channels !== 3 || typeof h !== "number" || typeof w !== "number" || h < 1 || w < 1 || h * w > 1_048_576) {
      throw new Error("ONNX graph needs a fixed, valid RGB input shape.");
    }
    const condition = session.inputMetadata.find(input => input.isTensor && input.type === "float32"
      && input.shape.length === 2 && input.shape[1] === 4);
    if (kind === "sum" && !condition) throw new Error("SUM needs a float32 [1,4] input for UI condition 3.");
    if (session.inputMetadata.length !== (condition ? 2 : 1)) throw new Error("ONNX graph has unsupported extra inputs.");
    const outputName = session.outputNames[0];
    if (!outputName || session.outputNames.length !== 1) throw new Error("ONNX graph must expose one saliency map.");
    const imageName = image.name;
    const conditionName = condition?.name ?? null;
    const outName = outputName;
    const inputHeight = h;
    const inputWidth = w;
    const ortUrl = import.meta.resolve("onnxruntime-node");

    async function predictOne(input: Float32Array<ArrayBuffer>, grid: { columns: number; rows: number }): Promise<SaliencyWeight[]> {
      const feeds: Record<string, InstanceType<typeof Tensor>> = { [imageName]: new Tensor("float32", input, [1, 3, inputHeight, inputWidth]) };
      if (conditionName) feeds[conditionName] = new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]);
      const result = (await session.run(feeds))[outName];
      if (!result || result.type !== "float32") throw new Error("ONNX output is missing a float32 saliency map.");
      const width = result.dims.at(-1) ?? 0, height = result.dims.at(-2) ?? 0;
      if (width < 1 || height < 1 || width * height !== result.data.length || result.dims.length < 2) {
        throw new Error("ONNX output must contain a single 2D saliency map.");
      }
      return sampleGrid(result.data as Float32Array, width, height, grid);
    }

    return {
      async predictBatch(items, signal) {
        signal.throwIfAborted();
        if (!items.length) return [];
        const inputs = await Promise.all(items.map(item => preprocess(item.frame, inputWidth, inputHeight)));
        signal.throwIfAborted();
        const workerCount = Math.min(items.length, Math.max(1, Math.floor(availableParallelism() / 2)), 4);
        if (items.length === 1 || workerCount <= 1) {
          const outputs: SaliencyWeight[][] = [];
          for (const [index, input] of inputs.entries()) {
            signal.throwIfAborted();
            const item = items[index];
            if (!item) continue;
            outputs.push(await predictOne(input, item.grid));
          }
          return outputs;
        }
        return runWorkerPool(
          inputs,
          items,
          workerCount,
          { ortUrl, path, imageName, conditionName, outputName: outName, w: inputWidth, h: inputHeight },
          signal,
        );
      },
      close: () => session.release(),
    };
  } catch (error) {
    await session.release();
    throw error;
  }
}
