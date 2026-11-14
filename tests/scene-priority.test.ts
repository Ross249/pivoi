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

test("one empty-window emergency bypasses a 795ms cooldown but consumes the existing three-priority budget", () => {
  const priorities = new ScenePriority(), before = raster(30), after = raster(200);
  expect(priorities.reserve(14211, .99, before, after)).toBe(true);
  const empty = { emptyWindow: true, protectedFirstScore: false };
  expect(priorities.reserve(15006, 0, before, after, empty)).toBe(false);
  expect(priorities.reserve(15006, .2, before, after, empty)).toBe(false);
  expect(priorities.reserve(15006, .95, before, before, empty)).toBe(false);
  expect(priorities.reserve(15006, .95, before, after, { ...empty, emptyWindow: false })).toBe(false);
  expect(priorities.reserve(15006, .95, before, after, empty)).toBe("empty-window-emergency");
  expect(priorities.reserve(15606, .95, before, after, empty)).toBe(false);
  expect(priorities.reserve(16506, .95, before, after)).toBe(true);
  expect(priorities.reserve(20000, .95, before, after, empty)).toBe(false);
});

test("a pending protected score can yield once only for an empty genuine cut, without extending quota", () => {
  const priorities = new ScenePriority(), before = raster(30), after = raster(200);
  const protectedScore = { emptyWindow: false, protectedFirstScore: true };
  expect(priorities.reserve(1000, .99, before, after)).toBe(true);
  expect(priorities.reserve(3000, .95, before, after, protectedScore)).toBe(false);
  expect(priorities.reserve(1000, .95, before, after, { ...protectedScore, emptyWindow: true })).toBe(false);
  expect(priorities.reserve(3000, .95, before, after, { ...protectedScore, emptyWindow: true })).toBe("empty-window-emergency");
  expect(priorities.reserve(5000, .95, before, after, { ...protectedScore, emptyWindow: true })).toBe(false);
  expect(priorities.reserve(5000, .95, before, after)).toBe(true);
  expect(priorities.reserve(7000, .95, before, after, { ...protectedScore, emptyWindow: true })).toBe(false);
});
