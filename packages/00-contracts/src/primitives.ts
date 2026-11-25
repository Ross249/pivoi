import * as z from "zod";

export const timestampMsSchema = z.number().nonnegative().brand<"TimestampMs">();
export const pixelCoordSchema = z.number().brand<"PixelCoord">();
export const pixelSizeSchema = z.number().nonnegative().brand<"PixelSize">();
export const pageScaleSchema = z.number().positive().brand<"PageScale">();
export const normalizedRatioSchema = z.number().min(0).max(1).brand<"NormalizedRatio">();
export const saliencyWeightSchema = z.number().nonnegative().brand<"SaliencyWeight">();
export const cssSelectorSchema = z.string().min(1).max(1024).brand<"CssSelector">();
export const scoreSchema = z.number().nonnegative().brand<"Score">();
export const countSchema = z.int().nonnegative().brand<"Count">();
export const frameIdSchema = z.int().positive().brand<"FrameId">();
const ipv4LoopbackPattern =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u;
const localhostSubdomainPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/u;

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, "");
  return (
    normalized === "localhost" ||
    localhostSubdomainPattern.test(normalized) ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "0.0.0.0" ||
    ipv4LoopbackPattern.test(normalized)
  );
}

export const urlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return url.username === "" && url.password === "";
}, "URLs must omit credentials");
export const faviconSchema = z.string().max(32_768).regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u);
export const pointSchema = z.strictObject({ x: pixelCoordSchema, y: pixelCoordSchema });
export const rectSchema = pointSchema.extend({ width: pixelSizeSchema, height: pixelSizeSchema });
export const viewportSchema = z.strictObject({
  width: z.int().min(160).max(4096).brand<"ViewportWidth">(),
  height: z.int().min(120).max(3072).brand<"ViewportHeight">(),
});
export const saliencyMapSchema = z
  .strictObject({
    columns: z.int().positive().max(512),
    rows: z.int().positive().max(512),
    values: z.array(normalizedRatioSchema),
  })
  .refine(
    (map) =>
      map.values.length === map.columns * map.rows &&
      Math.abs(map.values.reduce((total, value) => total + value, 0) - 1) < 1e-6,
    "Expected a normalized saliency grid",
  );
export const changeMapSchema = z
  .strictObject({
    columns: z.int().positive().max(512),
    rows: z.int().positive().max(512),
    values: z.array(normalizedRatioSchema),
  })
  .refine((map) => map.values.length === map.columns * map.rows, "Expected a rectangular pixel-change grid");

export type TimestampMs = z.infer<typeof timestampMsSchema>;
export type PixelCoord = z.infer<typeof pixelCoordSchema>;
export type PixelSize = z.infer<typeof pixelSizeSchema>;
export type PageScale = z.infer<typeof pageScaleSchema>;
export type NormalizedRatio = z.infer<typeof normalizedRatioSchema>;
export type SaliencyWeight = z.infer<typeof saliencyWeightSchema>;
export type CssSelector = z.infer<typeof cssSelectorSchema>;
export type Score = z.infer<typeof scoreSchema>;
export type Count = z.infer<typeof countSchema>;
export type FrameId = z.infer<typeof frameIdSchema>;
export type Point = z.infer<typeof pointSchema>;
export type Rect = z.infer<typeof rectSchema>;
export type Viewport = z.infer<typeof viewportSchema>;
export type SaliencyMap = z.infer<typeof saliencyMapSchema>;
export type ChangeMap = z.infer<typeof changeMapSchema>;

export const timestampMs = timestampMsSchema.parse;
export const pixelCoord = pixelCoordSchema.parse;
export const pixelSize = pixelSizeSchema.parse;
export const pageScale = pageScaleSchema.parse;
export const normalizedRatio = normalizedRatioSchema.parse;
export const saliencyWeight = saliencyWeightSchema.parse;
export const cssSelector = cssSelectorSchema.parse;
export const score = scoreSchema.parse;
export const count = countSchema.parse;
export const frameId = frameIdSchema.parse;
