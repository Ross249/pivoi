import { expect, test } from "bun:test";
import { CaptureCommands, CaptureCommandTimeout } from "../src/capture-command";

test("a soft timeout retains one real pending operation and discards its late value", async () => {
  const commands = new CaptureCommands();
  let complete!: (value: string) => void;
  const late = new Promise<string>(resolve => { complete = resolve; });
  await expect(commands.run(() => late, 10)).rejects.toBeInstanceOf(CaptureCommandTimeout);
  expect(commands.busy).toBe(true);
  let nextCalls = 0;
  await expect(commands.run(async () => { nextCalls++; return "wrong"; }, 10)).rejects.toThrow("still pending");
  expect(nextCalls).toBe(0);
  const waiting = commands.idleUntil(Date.now() + 1000);
  complete("stale screenshot");
  expect(await waiting).toBe(true);
  expect(await commands.run(async () => "fresh screenshot", 100)).toBe("fresh screenshot");
  expect(commands.busy).toBe(false);
});

test("a permanently pending operation cannot extend the idle deadline or start extra work", async () => {
  const commands = new CaptureCommands();
  await expect(commands.run(() => new Promise(() => {}), 10)).rejects.toBeInstanceOf(CaptureCommandTimeout);
  const start = Date.now();
  expect(await commands.idleUntil(start + 20)).toBe(false);
  expect(Date.now() - start).toBeLessThan(300);
  expect(commands.busy).toBe(true);
});

test("expired budgets never invoke the command", async () => {
  const commands = new CaptureCommands();
  let calls = 0;
  expect(await commands.idleUntil(Date.now())).toBe(false);
  await expect(commands.run(async () => { calls++; }, 0)).rejects.toBeInstanceOf(CaptureCommandTimeout);
  expect(calls).toBe(0);
});

test("late transport failure is handled and remains fatal after the soft timeout", async () => {
  const commands = new CaptureCommands();
  let reject!: (error: Error) => void;
  const late = new Promise<never>((_resolve, rejectOperation) => { reject = rejectOperation; });
  await expect(commands.run(() => late, 10)).rejects.toBeInstanceOf(CaptureCommandTimeout);
  const waiting = commands.idleUntil(Date.now() + 1000);
  reject(new Error("Target page, context or browser has been closed"));
  await expect(waiting).rejects.toThrow("browser has been closed");
  expect(() => commands.checkFailure()).toThrow("browser has been closed");
  await expect(commands.run(async () => "never", 10)).rejects.toThrow("browser has been closed");
});

test("ordinary command errors propagate without turning into timeout evidence", async () => {
  const commands = new CaptureCommands();
  const failure = new Error("Unexpected transport error");
  await expect(commands.run(() => Promise.reject(failure), 100)).rejects.toBe(failure);
  expect(commands.busy).toBe(false);
});
