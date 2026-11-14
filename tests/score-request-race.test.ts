import { expect, test } from "bun:test";
import { raceScoreRequest } from "../src/score-request-race";
import type { ScoreRequestAttempt } from "../src/types";

function fixture(delayMs = 5) {
  const controller = new AbortController(), events: ScoreRequestAttempt[] = [];
  const calls: { signal: AbortSignal; resolve: (body: unknown) => void; reject: (cause: unknown) => void }[] = [];
  const options = { delayMs, signal: controller.signal, reserveDuplicate: () => true,
    onAttempt: (event: ScoreRequestAttempt) => { events.push(event); } };
  const request = (signal: AbortSignal) => new Promise<unknown>((resolve, reject) => calls.push({ signal, resolve, reject }));
  const validate = (body: unknown) => { if (typeof body !== "number" || !Number.isFinite(body) || body < 0) throw Error("invalid score"); return body; };
  const run = () => raceScoreRequest(request, validate, options, cause => cause instanceof Error && cause.message === "HTTP 401");
  return { controller, events, calls, options, run };
}
async function until(check: () => boolean) {
  for (let count = 0; !check(); count++) { if (count > 100) throw Error("Race did not progress"); await Bun.sleep(1); }
}

test("a fast valid primary needs no backup; a slow primary loses to one valid identical request", async () => {
  const fast = fixture(), early = fast.run(); fast.calls[0].resolve(2);
  expect(await early).toBe(2); await Bun.sleep(10); expect(fast.calls).toHaveLength(1);
  expect(fast.events.map(event => event.state)).toEqual(["pending", "won"]);
  const slow = fixture(), result = slow.run(); await until(() => slow.calls.length === 2);
  slow.calls[1].resolve(3); expect(await result).toBe(3);
  expect(slow.calls[0].signal.aborted).toBe(true);
  slow.calls[0].resolve(4); await Bun.sleep(1);
  expect(slow.events.filter(event => event.state === "won").map(event => event.ordinal)).toEqual([2]);
  expect(new Set(slow.events.map(event => event.id)).size).toBe(2);
  expect(slow.events.filter(event => event.state !== "pending").every(event => event.settledAtEpochMs! >= event.startedAtEpochMs)).toBe(true);
});

test("zero is an authoritative valid winner; invalid replies can never win", async () => {
  const zero = fixture(), result = zero.run(); await until(() => zero.calls.length === 2);
  zero.calls[0].resolve(0); expect(await result).toBe(0); expect(zero.calls[1].signal.aborted).toBe(true);
  const invalid = fixture(30_000), recovery = invalid.run(); invalid.calls[0].resolve("not a score");
  await until(() => invalid.calls.length === 2); invalid.calls[1].resolve(1.5);
  expect(await recovery).toBe(1.5); expect(invalid.events.filter(event => event.state === "failed")).toHaveLength(1);
  const failedBackup = fixture(), primary = failedBackup.run(); await until(() => failedBackup.calls.length === 2);
  failedBackup.calls[1].resolve(null); await Bun.sleep(1); failedBackup.calls[0].resolve(2.5);
  expect(await primary).toBe(2.5);
});

test("early transport failure has one bounded backup; hard failures and exhausted groups settle promptly", async () => {
  const transport = fixture(30_000), result = transport.run(); transport.calls[0].reject(Error("transport"));
  await until(() => transport.calls.length === 2); transport.calls[1].reject(Error("still unavailable"));
  await expect(result).rejects.toThrow("still unavailable"); expect(transport.calls).toHaveLength(2);
  const hard = fixture(30_000), rejected = hard.run(); hard.calls[0].reject(Error("HTTP 401"));
  await expect(rejected).rejects.toThrow("HTTP 401"); expect(hard.calls).toHaveLength(1);
  const concurrentHard = fixture(), stopped = concurrentHard.run(); await until(() => concurrentHard.calls.length === 2);
  concurrentHard.calls[0].reject(Error("HTTP 401")); await expect(stopped).rejects.toThrow("HTTP 401");
  expect(concurrentHard.calls[1].signal.aborted).toBe(true);
});

test("refilled windows or exhausted duplicate budgets do not launch a late backup", async () => {
  const f = fixture(); let checks = 0;
  f.options.reserveDuplicate = () => { checks++; return false; };
  const result = f.run(); await Bun.sleep(15); expect(f.calls).toHaveLength(1); expect(checks).toBe(1);
  f.calls[0].reject(Error("failed later")); await expect(result).rejects.toThrow("failed later");
  expect(checks).toBe(1); expect(f.calls).toHaveLength(1);
});

test("audit cancellation aborts both attempts, ignores late answers, and never starts a pre-cancelled group", async () => {
  const f = fixture(), result = f.run(); await until(() => f.calls.length === 2); f.controller.abort();
  await expect(result).rejects.toThrow("cancelled"); expect(f.calls.every(call => call.signal.aborted)).toBe(true);
  f.calls.forEach(call => call.resolve(4)); await Bun.sleep(1);
  expect(f.events.some(event => event.state === "won")).toBe(false);
  const pre = fixture(); pre.controller.abort(); await expect(pre.run()).rejects.toThrow("cancelled"); expect(pre.calls).toHaveLength(0);
});

test("observer exceptions at start, winner, or cancellation cannot leak pending requests or hang", async () => {
  const start = fixture(30_000); start.options.onAttempt = () => { throw Error("observer start"); };
  await expect(start.run()).rejects.toThrow("observer start"); expect(start.calls[0].signal.aborted).toBe(true);
  const winner = fixture(); winner.options.onAttempt = event => { if (event.state === "won") throw Error("observer winner"); };
  const result = winner.run(); await until(() => winner.calls.length === 2); winner.calls[1].resolve(3);
  await expect(result).rejects.toThrow("observer winner"); expect(winner.calls[0].signal.aborted).toBe(true);
  const cancel = fixture(); cancel.options.onAttempt = event => { if (event.state === "cancelled") throw Error("observer cancellation"); };
  const stopped = cancel.run(); await until(() => cancel.calls.length === 2); cancel.controller.abort();
  await expect(stopped).rejects.toThrow("cancelled"); expect(cancel.calls.every(call => call.signal.aborted)).toBe(true);
  const duringStart = fixture(30_000); duringStart.options.onAttempt = () => { duringStart.controller.abort(); };
  await expect(duringStart.run()).rejects.toThrow("cancelled"); expect(duringStart.calls[0].signal.aborted).toBe(true);
});

test("reservation cancellation and failure-policy exceptions settle without starting late work", async () => {
  const f = fixture();
  f.options.reserveDuplicate = () => { f.controller.abort(); return true; };
  const result = f.run();
  await expect(result).rejects.toThrow("cancelled"); expect(f.calls).toHaveLength(1); expect(f.calls[0].signal.aborted).toBe(true);
  const controller = new AbortController(); let calls = 0;
  const policy = raceScoreRequest(async () => { calls++; throw Error("transport"); }, value => value,
    { delayMs: 30_000, signal: controller.signal, reserveDuplicate: () => true, onAttempt: () => {} },
    () => { throw Error("policy failed"); });
  await expect(policy).rejects.toThrow("policy failed"); expect(calls).toBe(1);
});
