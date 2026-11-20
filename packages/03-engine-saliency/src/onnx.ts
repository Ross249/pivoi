import sharp from "sharp";
import { saliencyWeight, type CapturedFrame, type SaliencyModel, type SaliencyWeight } from "@peek/contracts";

type ModelKind = Exclude<SaliencyModel, "heuristic">;
interface StaticModel {
  predict(frame: CapturedFrame, grid: { columns: number; rows: number }): Promise<SaliencyWeight[]>;
  close(): Promise<void>;
}

export async function loadStaticModel(path: string, kind: ModelKind): Promise<StaticModel> {
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const session = await InferenceSession.create(path, { executionProviders: ["cpu"], intraOpNumThreads: 2 });
  try {
    const image = session.inputMetadata.find(input => input.isTensor && input.type === "float32" && input.shape.length === 4);
    if (!image?.isTensor) throw Error("ONNX graph needs a float32 NCHW image input.");
    const [, channels, h, w] = image.shape;
    if (channels !== 3 || typeof h !== "number" || typeof w !== "number" || h < 1 || w < 1 || h * w > 1_048_576) {
      throw Error("ONNX graph needs a fixed, valid RGB input shape.");
    }
    const condition = session.inputMetadata.find(input => input.isTensor && input.type === "float32"
      && input.shape.length === 2 && input.shape[1] === 4);
    if (session.inputMetadata.length !== (condition ? 2 : 1) || kind === "sum" && !condition) {
      throw Error("SUM needs a float32 [1,4] input for UI condition 3.");
    }
    const outputName = session.outputNames[0];
    if (!outputName || session.outputNames.length !== 1) throw Error("ONNX graph must expose one saliency map.");
    return {
      async predict(frame, grid) {
        const pixels = await sharp(Buffer.from(frame.png, "base64"), { limitInputPixels: 13_000_000 })
          .resize(w, h, { fit: "fill", kernel: "linear" }).toColourspace("srgb").removeAlpha().raw().toBuffer();
        const means = [0.485, 0.456, 0.406];
        const scales = [0.229, 0.224, 0.225];
        const cells = w * h;
        const input = new Float32Array(3 * cells);
        for (let channel = 0; channel < 3; channel++) {
          for (let index = 0; index < cells; index++) {
            input[channel * cells + index] = ((pixels[index * 3 + channel] ?? 0) / 255 - (means[channel] ?? 0)) / (scales[channel] ?? 1);
          }
        }
        const feeds: Record<string, InstanceType<typeof Tensor>> = { [image.name]: new Tensor("float32", input, [1, 3, h, w]) };
        if (condition) feeds[condition.name] = new Tensor("float32", new Float32Array([0, 0, 0, 1]), [1, 4]);
        const result = (await session.run(feeds))[outputName];
        if (!result || result.type !== "float32") throw Error("ONNX output is missing a float32 saliency map.");
        const width = result.dims.at(-1) ?? 0, height = result.dims.at(-2) ?? 0;
        if (width < 1 || height < 1 || width * height !== result.data.length || result.dims.length < 2) {
          throw Error("ONNX output must contain a single 2D saliency map.");
        }
        let max = 0;
        const values = Array.from({ length: grid.columns * grid.rows }, (_, index) => {
          const x = Math.min(width - 1, Math.floor((index % grid.columns + 0.5) * width / grid.columns));
          const y = Math.min(height - 1, Math.floor((Math.floor(index / grid.columns) + 0.5) * height / grid.rows));
          const observed = Number(result.data[y * width + x] ?? 0);
          if (!Number.isFinite(observed)) throw Error("ONNX produced non-finite saliency.");
          const value = Math.max(0, observed);
          max = Math.max(max, value);
          return value;
        });
        return values.map(value => saliencyWeight(max ? value / max * 0.22 : 0));
      },
      close: () => session.release(),
    };
  } catch (error) {
    await session.release();
    throw error;
  }
}
