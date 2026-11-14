import { expect, test } from "bun:test";
import { validateBoundaryPixels } from "../src/boundary-validation";
import type { Raster } from "../src/visual-diff";

function raster(pixel: (x: number, y: number) => number[]): Raster {
  const data = new Uint8Array(96 * 64 * 3);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 96; x++) data.set(pixel(x, y), (y * 96 + x) * 3);
  return { data, width: 96, height: 64, viewportWidth: 192, viewportHeight: 128 };
}
const box = { x: 64, y: 24, width: 64, height: 80 };
test("model-returned bounds must contain both colors of a real gradient", () => {
  const image = raster(x => [220 - x, 70 + x, 210]);
  const before = { ...box };
  expect(validateBoundaryPixels(image, box)?.axis).toBe("x");
  expect(box).toEqual(before);
  const edge = raster(x => x < 48 ? [230, 50, 150] : [70, 170, 210]);
  expect(validateBoundaryPixels(edge, box)?.contrast).toBeGreaterThan(100);
  expect(validateBoundaryPixels(edge, { x: 0, y: 0, width: 60, height: 60 })).toBeUndefined();
});
test("uniform fields, neutral typography and random color noise cannot verify a boundary", () => {
  expect(validateBoundaryPixels(raster(() => [180, 80, 210]), box)).toBeUndefined();
  expect(validateBoundaryPixels(raster((x,y) => ((x+y)%13<6 ? [0,0,0] : [255,255,255])), box)).toBeUndefined();
  let seed = 42;
  const noise = raster(() => Array.from({length:3}, () => { seed = (Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24; }));
  expect(validateBoundaryPixels(noise, box)).toBeUndefined();
  expect(validateBoundaryPixels(noise, { ...box, width: 0 })).toBeUndefined();
});
test("grain and a small neutral occlusion do not hide a coherent color boundary", () => {
  const image = raster((x,y) => y < 10 ? [255,255,255] : [220 - x + (x*7+y*13)%9, 70+x, 210]);
  expect(validateBoundaryPixels(image, {x:64,y:10,width:64,height:80})).toBeDefined();
  expect(validateBoundaryPixels(image, {x:64,y:0,width:64,height:16})).toBeUndefined();
  const navigation = raster((x,y) => y < 20 ? [255,255,255] : [220-x,70+x,210]);
  expect(validateBoundaryPixels(navigation, {x:64,y:0,width:64,height:80})).toBeUndefined();
});
