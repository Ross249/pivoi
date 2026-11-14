import { expect, test } from "bun:test";
import { MAX_SCENE_PRIORITIES, ScenePriority } from "../src/scene-priority";
import type { Raster } from "../src/visual-diff";

const raster = (level: number): Raster => ({data:new Uint8Array(100 * 3).fill(level),width:10,height:10,viewportWidth:10,viewportHeight:10});
test("scene priorities require a changing stale scene and bound repeated cuts", () => {
  const priorities = new ScenePriority(), before=raster(30), after=raster(200);
  expect(priorities.reserve(0,.9,undefined,after)).toBe(false);
  expect(priorities.reserve(0,0,before,after)).toBe(false);
  expect(priorities.reserve(0,.9,after,after)).toBe(false);
  expect(priorities.reserve(0,.9,before,raster(35))).toBe(false);
  expect(priorities.reserve(0,.01,before,after)).toBe(true);
  expect(priorities.reserve(1499,1,before,after)).toBe(false);
  for(let index=1;index<MAX_SCENE_PRIORITIES;index++) expect(priorities.reserve(index*1500,1,before,after)).toBe(true);
  expect(priorities.reserve(60_000,1,before,after)).toBe(false);
});
