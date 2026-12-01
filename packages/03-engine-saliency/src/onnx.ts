import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { saliencyWeight, type CapturedFrame, type SaliencyWeight } from "@pivoi/contracts";

interface BatchItem {
  frame: CapturedFrame;
  grid: { columns: number; rows: number };
}
interface StaticModel {
  predictBatch(items: readonly BatchItem[], signal: AbortSignal): Promise<SaliencyWeight[][]>;
  close(): Promise<void>;
}
interface WorkerConfig {
  ortUrl: string;
  path: string;
  imageName: string;
  conditionName: string;
  outputName: string;
  w: number;
  h: number;
}
interface WorkerMessage {
  ready?: boolean;
  id?: number;
  width?: number;
  height?: number;
  buffer?: ArrayBuffer;
  error?: string;
}

interface WorkerListener {
  entry: PooledWorker;
  onMsg: (message: WorkerMessage) => void;
  onErr: (error: unknown) => void;
  onExit: (code: number) => void;
}

const staticScale = 0.025;

const workerScript = `
import { parentPort, workerData } from "node:worker_threads";
const { InferenceSession, Tensor } = await import(workerData.ortUrl);
const session = await InferenceSession.create(workerData.path, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
const condition = new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]);
parentPort.on("message", async message => {
  if (message.type === "close") {
    await session.release();
    parentPort.close();
    return;
  }
  try {
    const input = new Float32Array(message.buffer);
    const feeds = { [workerData.imageName]: new Tensor("float32", input, [1, 3, workerData.h, workerData.w]) };
    feeds[workerData.conditionName] = condition;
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
    const col = index % grid.columns;
    const row = Math.floor(index / grid.columns);
    const x0 = Math.floor(col * width / grid.columns);
    const x1 = Math.max(x0 + 1, Math.floor((col + 1) * width / grid.columns));
    const y0 = Math.floor(row * height / grid.rows);
    const y1 = Math.max(y0 + 1, Math.floor((row + 1) * height / grid.rows));
    let sum = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const observed = Number(data[y * width + x] ?? 0);
        if (!Number.isFinite(observed)) throw new Error("ONNX produced non-finite saliency.");
        sum += Math.max(0, observed);
      }
    }
    const value = sum / ((x1 - x0) * (y1 - y0));
    max = Math.max(max, value);
    return value;
  });
  return values.map(value => saliencyWeight(max ? value / max * staticScale : 0));
}

interface PooledWorker {
  worker: Worker;
  ready: boolean;
  busy: boolean;
}

function createWorkerPool(workerData: WorkerConfig) {
  const script = new URL("data:text/javascript," + encodeURIComponent(workerScript));
  const pool: PooledWorker[] = [];

  return {
    async run(
      inputs: Float32Array<ArrayBuffer>[],
      items: readonly BatchItem[],
      workerCount: number,
      signal: AbortSignal,
    ): Promise<SaliencyWeight[][]> {
      const outputs = Array.from<SaliencyWeight[]>({ length: items.length });
      let nextIndex = 0;
      let completed = 0;
      let settled = false;

      while (pool.length < workerCount) {
        pool.push({ worker: new Worker(script, { workerData }), ready: false, busy: false });
      }
      const active = pool.slice(0, workerCount);
      for (const entry of active) entry.worker.ref();

      return new Promise<SaliencyWeight[][]>((resolve, reject) => {
        const listeners: WorkerListener[] = [];
        const detachAll = () => {
          for (const { entry, onMsg, onErr, onExit } of listeners) {
            entry.worker.off("message", onMsg);
            entry.worker.off("error", onErr);
            entry.worker.off("exit", onExit);
            entry.busy = false;
            entry.worker.unref();
          }
        };
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          detachAll();
          void Promise.allSettled(pool.splice(0).map(entry => entry.worker.terminate()));
          reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onAbort = () => fail(signal.reason ?? new Error("ONNX inference was aborted."));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });

        const dispatch = (entry: PooledWorker) => {
          if (settled || entry.busy || !entry.ready || nextIndex >= inputs.length) return;
          const id = nextIndex++;
          const input = inputs[id];
          if (!input) return;
          entry.busy = true;
          entry.worker.postMessage({ id, buffer: input.buffer }, [input.buffer]);
        };

        for (const entry of active) {
          const onMsg = (message: WorkerMessage) => {
            if (settled) return;
            if (message.ready) {
              entry.ready = true;
              dispatch(entry);
              return;
            }
            entry.busy = false;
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
                detachAll();
                resolve(outputs);
                return;
              }
              dispatch(entry);
            } catch (error) {
              fail(error);
            }
          };
          const onErr = (error: unknown) => fail(error);
          const onExit = (code: number) => {
            if (!settled) fail(new Error(`ONNX worker exited with status ${code}.`));
          };
          listeners.push({ entry, onMsg, onErr, onExit });
          entry.worker.on("message", onMsg);
          entry.worker.on("error", onErr);
          entry.worker.on("exit", onExit);
          if (entry.ready) dispatch(entry);
        }
      });
    },
    async close(): Promise<void> {
      await Promise.allSettled(pool.splice(0).map(entry => entry.worker.terminate()));
    },
  };
}

export async function loadStaticModel(path: string): Promise<StaticModel> {
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const session = await InferenceSession.create(path, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
  try {
    const image = session.inputMetadata.find(input => input.isTensor && input.type === "float32" && input.shape.length === 4);
    if (!image?.isTensor) throw new Error("ONNX graph needs a float32 NCHW image input.");
    const [batch, channels, h, w] = image.shape;
    if (batch !== 1 || channels !== 3 || typeof h !== "number" || typeof w !== "number" || h < 1 || w < 1 || h * w > 1_048_576) {
      throw new Error("ONNX graph needs a fixed, valid RGB input shape.");
    }
    const condition = session.inputMetadata.find(input => input.isTensor && input.type === "float32"
      && input.shape.length === 2 && input.shape[0] === 1 && input.shape[1] === 4);
    if (!condition) throw new Error("SUM needs a float32 [1,4] input for UI condition 3.");
    if (session.inputMetadata.length !== 2) throw new Error("ONNX graph has unsupported extra inputs.");
    const outputName = session.outputNames[0];
    if (!outputName || session.outputNames.length !== 1) throw new Error("ONNX graph must expose one saliency map.");
    const imageName = image.name;
    const conditionName = condition.name;
    const outName = outputName;
    const inputHeight = h;
    const inputWidth = w;
    const ortUrl = import.meta.resolve("onnxruntime-node");
    const conditionTensor = new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]);
    const pool = createWorkerPool({ ortUrl, path, imageName, conditionName, outputName: outName, w: inputWidth, h: inputHeight });

    async function predictOne(input: Float32Array<ArrayBuffer>, grid: { columns: number; rows: number }): Promise<SaliencyWeight[]> {
      const feeds: Record<string, InstanceType<typeof Tensor>> = {
        [imageName]: new Tensor("float32", input, [1, 3, inputHeight, inputWidth]),
        [conditionName]: conditionTensor,
      };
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
        const maxSlots = Math.min(items.length, Math.max(1, Math.floor(availableParallelism() / 2)), 4);
        if (items.length === 1 || maxSlots <= 1) {
          const outputs: SaliencyWeight[][] = [];
          for (const [index, input] of inputs.entries()) {
            signal.throwIfAborted();
            const item = items[index];
            if (!item) continue;
            outputs.push(await predictOne(input, item.grid));
          }
          return outputs;
        }
        const [firstInput, ...restInputs] = inputs;
        const [firstItem, ...restItems] = items;
        if (!firstInput || !firstItem) return [];
        const [firstOutput, restOutputs] = await Promise.all([
          predictOne(firstInput, firstItem.grid),
          pool.run(restInputs, restItems, Math.min(restItems.length, maxSlots - 1), signal),
        ]);
        return [firstOutput, ...restOutputs];
      },
      async close() {
        await Promise.allSettled([pool.close(), session.release()]);
      },
    };
  } catch (error) {
    await session.release();
    throw error;
  }
}
