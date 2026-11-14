import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { commitNavigationReset } from "../src/navigation-reset";

function fixture(goto: () => Promise<unknown>) {
  const emitter = new EventEmitter();
  let url = "about:blank";
  const frame = { url: () => url };
  const page = Object.assign(emitter, { mainFrame: () => frame, goto }) as unknown as Page;
  const navigate = (value = "about:blank") => { url = value; emitter.emit("framenavigated", frame); };
  const listeners = () => ["framenavigated", "close", "crash"].map(event => emitter.listenerCount(event));
  return { emitter, page, navigate, listeners };
}

test("reset requires a new main-frame blank commit, not its existing URL or a child commit", async () => {
  const state = fixture(async () => null);
  let completed = false;
  const result = commitNavigationReset(state.page, Date.now() + 1000).then(() => { completed = true; });
  state.emitter.emit("framenavigated", { url: () => "about:blank" });
  state.navigate("chrome-error://chromewebdata/");
  await Promise.resolve();
  expect(completed).toBe(false);
  state.navigate();
  await result;
  expect(completed).toBe(true);
  expect(state.listeners()).toEqual([0, 0, 0]);
});

test("only the exact preceding Chrome error interruption can await the reset commit", async () => {
  const state = fixture(async () => { throw new Error('page.goto: Navigation to "about:blank" is interrupted by another navigation to "chrome-error://chromewebdata/"\nCall log:'); });
  const result = commitNavigationReset(state.page, Date.now() + 1000);
  state.navigate();
  await result;
  expect(state.listeners()).toEqual([0, 0, 0]);
});

test("an unrelated reset failure remains fatal and removes all listeners", async () => {
  for (const message of ["goto: net::ERR_ABORTED", 'goto: Navigation to "about:blank" is interrupted by another navigation to "https://example.com/"',
    'Timeout: Navigation to "about:blank" is interrupted by another navigation to "chrome-error://chromewebdata/"']) {
    const state = fixture(async () => { throw new Error(message); });
    await expect(commitNavigationReset(state.page, Date.now() + 1000)).rejects.toThrow(message);
    expect(state.listeners()).toEqual([0, 0, 0]);
  }
});

test("the original deadline still bounds a goto that never settles after its blank commit", async () => {
  const state = fixture(() => new Promise(() => {}));
  const result = commitNavigationReset(state.page, Date.now() + 20);
  state.navigate();
  await expect(result).rejects.toThrow("observation deadline");
  expect(state.listeners()).toEqual([0, 0, 0]);
});

for (const event of ["close", "crash"] as const) test(`${event} ends recovery even after the blank commit`, async () => {
  const state = fixture(() => new Promise(() => {}));
  const result = commitNavigationReset(state.page, Date.now() + 1000);
  state.navigate();
  state.emitter.emit(event);
  await expect(result).rejects.toThrow(event === "close" ? "closed" : "crashed");
  expect(state.listeners()).toEqual([0, 0, 0]);
});

test("an expired observation deadline starts no reset", async () => {
  let calls = 0;
  const state = fixture(async () => { calls++; });
  await expect(commitNavigationReset(state.page, Date.now() - 1)).rejects.toThrow("observation deadline");
  expect(calls).toBe(0);
  expect(state.listeners()).toEqual([0, 0, 0]);
});
