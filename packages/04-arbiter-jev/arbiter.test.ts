import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, mock, spyOn, test } from "bun:test";
import {
  arbiterStateSchema,
  candidateFocusSchema,
  cassetteSchema,
  timestampMs,
  viewportSchema,
  type ArbiterInput,
} from "@pivoi/contracts";
import {
  canonicalJson,
  cassetteKey,
  createArbiter,
  createLocalArbiter,
  constrainAttribution,
  defaultArbiterTemperature,
  formatArbiterPrompt,
  jevModel,
  localChoice,
  localModelId,
  readCassette,
  sceneKind,
  stateFor,
  writeCassette,
} from "./src/index.ts";

const committed = fileURLToPath(new URL("../../verification/cassettes/", import.meta.url));
const stored: { fixture: string; input: ArbiterInput; key: string }[] = JSON.parse(
  await readFile(join(committed, "inputs.json"), "utf8"),
);
const sample = stored[0];
assert.ok(sample);
const signal = new AbortController().signal;

afterEach(() => {
  mock.restore();
});

test("JEV-1 all eight fixture inputs replay their recorded provider decisions without network access", async () => {
  const http = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("Replay attempted an HTTP request.");
  }) as unknown as typeof fetch);
  const arbiter = createArbiter({ directory: committed });
  assert.equal(new Set(stored.map((item) => item.fixture)).size, 8);
  for (const { input, key } of stored) {
    const validated: ArbiterInput = {
      viewport: viewportSchema.parse(input.viewport),
      candidates: candidateFocusSchema.array().parse(input.candidates),
      ...(input.previousFocus ? {previousFocus: candidateFocusSchema.parse(input.previousFocus)} : {}),
      transition: arbiterStateSchema.shape.transition.parse(input.transition),
      mode: "replay",
      ...(input.observation ? { observation: input.observation } : {}),
    };
    const state = stateFor(validated);
    assert.equal(cassetteKey(state, jevModel), key);
    const expected = cassetteSchema.parse(JSON.parse(await readFile(join(committed, key + ".json"), "utf8")));
    assert.equal(expected.origin, "live");
    assert.ok(expected.choice.tokens && expected.choice.tokens > 0);
    const replay = await arbiter.choose(validated, signal);
    assert.deepEqual(replay, {
      ok: true,
      value: { choice: constrainAttribution(state, expected.choice), source: "replay", degradations: [] },
    });
  }
  assert.equal(http.mock.calls.length, 0);
});

test("JEV-2 changed inputs fail replay and corrupted cassettes never silently degrade", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pivoi-cassette-"));
  try {
    const input = sample.input;
    const state = stateFor(input);
    assert.equal(canonicalJson({ b: [3], a: "x" }), canonicalJson({ a: "x", b: [3] }));
    const cassette = cassetteSchema.parse(
      JSON.parse(await readFile(join(committed, sample.key + ".json"), "utf8")),
    );
    const writes = await Promise.all([
      writeCassette(directory, cassette),
      writeCassette(directory, cassette),
    ]);
    assert.ok(writes.every((result) => result.ok));
    assert.ok((await readCassette(directory, state, jevModel)).ok);
    const changed = await createArbiter({ directory }).choose(
      {
        ...input,
        candidates: input.candidates.map((candidate) => ({ ...candidate, label: "Changed semantics" })),
      },
      signal,
    );
    assert.equal(changed.ok ? null : changed.error.code, "JEV_CASSETTE_MISS");
    await writeFile(join(directory, sample.key + ".json"), JSON.stringify({ ...cassette, modelId: "other" }));
    const invalid = await readCassette(directory, state, jevModel);
    assert.equal(invalid.ok ? null : invalid.error.code, "JEV_CASSETTE_INVALID");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("JEV-3 replay recalibrates immutable raw provider probabilities at the configured temperature", async () => {
  const input = stored.find((item) => item.input.candidates.length >= 2)?.input;
  assert.ok(input);
  const raw = await createArbiter({ directory: committed }).choose({ ...input, mode: "replay" }, signal);
  const warm = await createArbiter({ directory: committed, temperature: 2 }).choose(
    { ...input, mode: "replay" },
    signal,
  );
  assert.ok(raw.ok && warm.ok);
  const roots = raw.value.choice.probabilities.map(Math.sqrt);
  const total = roots.reduce((a, b) => a + b, 0);
  assert.equal(warm.value.choice.index, raw.value.choice.index);
  assert.ok(
    roots.every((value, i) => Math.abs(value / total - (warm.value.choice.probabilities[i] ?? -1)) < 1e-9),
  );
  assert.equal(defaultArbiterTemperature, 0.65);
  const calibrated = await createArbiter({ directory: committed, temperature: defaultArbiterTemperature }).choose(
    { ...input, mode: "replay" },
    signal,
  );
  assert.ok(calibrated.ok);
  assert.equal(calibrated.value.choice.index, raw.value.choice.index);
  assert.ok(calibrated.value.choice.confidence >= raw.value.choice.confidence);
});

test("JEV-4 off mode and empty candidates resolve locally without a provider request or cassette", async () => {
  const http = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("Off mode and empty candidates must not trigger a provider request.");
  }) as unknown as typeof fetch);
  const arbiter = createArbiter({ directory: committed, apiKey: "unused-key" });
  const local = createLocalArbiter();
  const offExpected = await local.choose({ ...sample.input, mode: "off" }, signal);
  const offActual = await arbiter.choose({ ...sample.input, mode: "off" }, signal);
  assert.equal(offActual.ok, true);
  assert.deepEqual(offActual, offExpected);
  for (const mode of ["off", "on", "replay"] as const) {
    const empty = await arbiter.choose({ ...sample.input, mode, candidates: [] }, signal);
    assert.deepEqual(empty, {
      ok: true,
      value: {
        choice: { index: null, attribution: "NORMAL", confidence: 1, probabilities: [1], tokens: null },
        source: "local", degradations: [],
      },
    });
  }
  assert.equal(http.mock.calls.length, 0);
});

test("JEV-5 live mode degrades with registered error codes on HTTP 503, timeout, bad model, oversized body, and respects AbortSignal", async () => {
  const noKey = await createArbiter({ directory: committed }).choose(
    { ...sample.input, mode: "on" },
    signal,
  );
  assert.equal(noKey.ok, true);
  if (noKey.ok) {
    assert.equal(noKey.value.source, "local");
    assert.ok(noKey.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_LOCAL_FALLBACK"));
  }

  let mode: "503" | "timeout" | "bad-model" | "oversized" = "503";
  spyOn(globalThis, "fetch").mockImplementation((async () => {
    if (mode === "503") return new Response("unavailable", { status: 503 });
    if (mode === "timeout") {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }
    if (mode === "bad-model") {
      return new Response(JSON.stringify({ model: "other-model", answers: {} }), { status: 200 });
    }
    return new Response("x".repeat(70_000), { status: 200 });
  }) as unknown as typeof fetch);

  const arbiter = createArbiter({ directory: committed, apiKey: "test-key", timeoutMs: timestampMs(500) });
  for (const current of ["503", "bad-model", "oversized"] as const) {
    mode = current;
    const degraded = await arbiter.choose({ ...sample.input, mode: "on" }, signal);
    assert.equal(degraded.ok, true);
    if (degraded.ok) {
      assert.equal(degraded.value.source, "local");
      assert.ok(
        degraded.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_LOCAL_FALLBACK"),
        current,
      );
    }
  }

  mode = "timeout";
  const timedOut = await arbiter.choose({ ...sample.input, mode: "on" }, signal);
  assert.equal(timedOut.ok, true);
  if (timedOut.ok) {
    assert.equal(timedOut.value.source, "local");
    assert.ok(timedOut.value.degradations.some((error) => error.code === "JEV_TIMEOUT_FALLBACK_USED"));
    assert.ok(timedOut.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_LOCAL_FALLBACK"));
  }

  const cancelled = new AbortController();
  cancelled.abort("deadline");
  const aborted = await arbiter.choose({ ...sample.input, mode: "on" }, cancelled.signal);
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.error.code, "AUDIT_DEADLINE");
});

test("JEV-6 live System One protocol sends readable text with choice+noul and validates noul bounds", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  let badNoul = false;
  spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        model: jevModel,
        answers: {
          focus: { type: "choice", choice: "c0", probabilities: { c0: 0.9, c1: 0.08, none: 0.02 } },
          hijack: { type: "noul", noul: badNoul ? 1.5 : 0.72 },
        },
        usage: { input_tokens: 480, output_tokens: 60 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch);

  const arbiter = createArbiter({ directory: committed, apiKey: "test-key", timeoutMs: timestampMs(500) });
  const layoutInput: ArbiterInput = {
    viewport: viewportSchema.parse({ width: 1000, height: 800 }),
    transition: "layout",
    mode: "on",
    observation: { beforeBlank: false, change: 0.5 as never, peak: 1 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 2,
        selector: "#promo",
        label: "Flash sale banner",
        role: "banner",
        rect: { x: 0, y: 0, width: 1000, height: 120 },
        point: { x: 500, y: 60 },
        saliency: 0.9,
        motion: 0.5,
        visualChange: { mean: 0.8, peak: 1, share: 0.7, changedArea: 1 },
        interactive: false,
        pendingHydration: false,
      },
      {
        frameId: 2,
        selector: "#hero",
        label: "Main headline",
        role: "heading",
        rect: { x: 40, y: 260, width: 600, height: 60 },
        prevRect: { x: 40, y: 120, width: 600, height: 60 },
        point: { x: 340, y: 290 },
        saliency: 0.8,
        motion: 0,
        visualChange: { mean: 0.5, peak: 0.9, share: 0.3, changedArea: 1 },
        interactive: false,
        pendingHydration: false,
      },
    ]),
  };

  const live = await arbiter.choose(layoutInput, signal);
  assert.equal(live.ok, true);
  if (live.ok) {
    assert.equal(live.value.source, "live");
    assert.equal(live.value.choice.index, 0);
    assert.equal(live.value.choice.attribution, "CLS_HIJACK");
    assert.equal(live.value.choice.tokens, 540);
  }
  assert.equal(typeof capturedBody?.state, "string");
  assert.ok(String(capturedBody?.state).includes("scene=active"));
  assert.ok(!String(capturedBody?.state).includes("priorFocus"));
  const questions = capturedBody?.questions as Record<string, { type: string; criteria?: Record<string, string> }>;
  assert.equal(questions.focus?.type, "choice");
  assert.equal(questions.focus?.criteria?.c0, "c0 banner");
  assert.equal(questions.hijack?.type, "noul");

  badNoul = true;
  const invalid = await arbiter.choose(layoutInput, signal);
  assert.equal(invalid.ok, true);
  if (invalid.ok) {
    assert.equal(invalid.value.source, "local");
    assert.ok(invalid.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_LOCAL_FALLBACK"));
  }
});

test("JEV-7 settled-view with >=2 candidates omits none from criteria and appends zero none probability", async () => {
  const capturedBodies: Record<string, unknown>[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
    const hasNone = "none" in (questions.focus?.criteria ?? {});
    return new Response(
      JSON.stringify({
        model: jevModel,
        answers: {
          focus: hasNone
            ? { type: "choice", choice: "c0", probabilities: { c0: 0.9, none: 0.1 } }
            : { type: "choice", choice: "c0", probabilities: { c0: 0.85, c1: 0.15 } },
          hijack: { type: "noul", noul: 0.08 },
        },
        usage: { input_tokens: 420, output_tokens: 50 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch);

  const arbiter = createArbiter({ directory: committed, apiKey: "test-key", timeoutMs: timestampMs(500) });
  const twoCandidates: ArbiterInput = {
    viewport: viewportSchema.parse({ width: 1000, height: 800 }),
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0 as never, peak: 0 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 3, selector: "#hero", label: "Python documentation", role: "heading",
        rect: { x: 40, y: 80, width: 500, height: 60 }, prevRect: { x: 40, y: 80, width: 500, height: 60 },
        point: { x: 290, y: 110 }, saliency: 0.9, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 3, selector: "#cta", label: "Download", role: "button",
        rect: { x: 40, y: 180, width: 160, height: 40 }, prevRect: { x: 40, y: 180, width: 160, height: 40 },
        point: { x: 120, y: 200 }, saliency: 0.4, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  const multi = await arbiter.choose(twoCandidates, signal);
  assert.equal(multi.ok, true);
  if (multi.ok) {
    assert.equal(multi.value.source, "live");
    assert.equal(multi.value.choice.index, 0);
    assert.deepEqual(multi.value.choice.probabilities, [0.85, 0.15, 0]);
  }
  const firstQuestions = capturedBodies[0]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (firstQuestions.focus?.criteria ?? {}), false, "Settled view with >=2 candidates must omit none.");
  assert.ok(String(capturedBodies[0]?.state).includes("scene=settled-view"));

  const single = await arbiter.choose({ ...twoCandidates, candidates: [twoCandidates.candidates[0]!] }, signal);
  assert.equal(single.ok, true);
  const secondQuestions = capturedBodies[1]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (secondQuestions.focus?.criteria ?? {}), true, "Single-candidate settled view must keep none so choice has >=2 options.");
});

test("JEV-8 local no-Jev arbiter scores frames deterministically without network, handles overlays and static reflows", async () => {
  const http = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("Local no-Jev arbiter must never call fetch.");
  }) as unknown as typeof fetch);
  const local = createLocalArbiter();
  assert.equal(local.modelId, localModelId);

  const staticReflow = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    observation: { beforeBlank: false, change: 0, peak: 0 },
    candidates: [
      {
        label: "Hero",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
    ],
  }));
  assert.equal(staticReflow.index, null);
  assert.equal(staticReflow.attribution, "NORMAL");

  const overlay = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Hero",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
      {
        label: "Cookie consent modal",
        role: "section",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: true,
        overlay: true,
        visualChange: { mean: 1, peak: 1, share: 1, changedArea: 1 },
      },
    ],
  }));
  assert.equal(overlay.index, 1);
  assert.equal(overlay.attribution, "CLS_HIJACK");

  const fullScreenMotion = localChoice(arbiterStateSchema.parse({
    transition: "motion",
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Hero video",
        role: "image",
        position: "center",
        weight: "strong",
        motion: true,
        interactive: false,
        visualChange: { mean: 0.75, peak: 1, share: 0.75, changedArea: 1 },
      },
      {
        label: "Corner link",
        role: "link",
        position: "edge",
        weight: "weak",
        motion: true,
        interactive: true,
        displacement: 0,
        visualChange: { mean: 0.25, peak: 0.25, share: 0.25, changedArea: 0.25 },
      },
    ],
  }));
  assert.equal(fullScreenMotion.index, 0);
  assert.equal(fullScreenMotion.attribution, "NORMAL");

  const saliencyState = arbiterStateSchema.parse({
    transition: "initial",
    candidates: [
      { label: "Title", role: "heading", position: "center", weight: "strong", motion: false, interactive: false },
      { label: "Article", role: "heading", position: "center", weight: "moderate", motion: false, interactive: false },
    ],
  });
  const distinct = localChoice(saliencyState);
  const ambiguous = localChoice({
    ...saliencyState,
    candidates: saliencyState.candidates.map(candidate => ({ ...candidate, weight: "strong" })),
  });
  assert.equal(distinct.index, 0);
  assert.equal(ambiguous.index, 0);
  assert.ok(distinct.confidence > ambiguous.confidence);
  for (const choice of [distinct, ambiguous, staticReflow, overlay, fullScreenMotion]) {
    assert.ok(Math.abs(choice.probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-12);
    assert.equal(choice.confidence, choice.probabilities[choice.index ?? choice.probabilities.length - 1]);
  }
  assert.deepEqual(localChoice(saliencyState), distinct);
  const cancelled = await local.choose(sample.input, AbortSignal.abort());
  assert.equal(cancelled.ok ? null : cancelled.error.code, "AUDIT_DEADLINE");
  const res = await local.choose({ ...sample.input, mode: "off" }, signal);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.value.source, "local");
    assert.deepEqual(res.value.degradations, []);
  }
  assert.equal(http.mock.calls.length, 0);
});

test("JEV-9 local arbiter resists micro-change jitter on near-still frames and separates shifted headers from new layout banners", () => {
  const microShimmer = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    priorFocus: { label: "Hero headline", role: "heading", currentIndex: 0, stationary: true },
    observation: { beforeBlank: false, change: 0, peak: 0.5 },
    candidates: [
      {
        label: "Hero headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
      {
        label: "Background graphic",
        role: "image",
        position: "center",
        weight: "weak",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0.25, peak: 0.5, share: 1, changedArea: 0.25 },
      },
    ],
  }));
  assert.equal(microShimmer.index, 0, "Micro-change on a near-still frame must not pull focus off a strong static heading.");
  assert.equal(microShimmer.attribution, "NORMAL");

  const shiftedHeader = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Site header",
        role: "banner",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0.5,
        visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Cookie consent",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        visualChange: { mean: 1, peak: 1, share: 0.25, changedArea: 1 },
      },
    ],
  }));
  assert.equal(shiftedHeader.attribution, "NORMAL", "An existing shifted header banner is not a newly injected CLS banner hijack.");

  const injectedBanner = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Hero headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0.5,
        visualChange: { mean: 0.5, peak: 1, share: 0.25, changedArea: 1 },
      },
      {
        label: "Flash sale",
        role: "banner",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        visualChange: { mean: 1, peak: 1, share: 0.75, changedArea: 1 },
      },
    ],
  }));
  assert.equal(injectedBanner.index, 1);
  assert.equal(injectedBanner.attribution, "CLS_HIJACK");
});

test("JEV-10 local arbiter aligns static-or-reflow with none, keeps focus on active shifts, and separates real CLS hijacks from normal loads", () => {
  const pureReflow = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    observation: { beforeBlank: false, change: 0.5, peak: 1 },
    candidates: [
      {
        label: "Headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0.25,
        visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Product photo",
        role: "image",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: false,
        displacement: 0.25,
        visualChange: { mean: 0.5, peak: 1, share: 0.75, changedArea: 1 },
      },
    ],
  }));
  assert.equal(pureReflow.index, null, "Pure reflow without new elements or large shifts returns no clear focus, matching remote Jev.");
  assert.equal(pureReflow.attribution, "NORMAL");

  const activeShiftWithNew = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    observation: { beforeBlank: false, change: 0, peak: 0.5 },
    candidates: [
      {
        label: "New section",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        visualChange: { mean: 0.5, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Moved link",
        role: "link",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: true,
        displacement: 0.5,
        visualChange: { mean: 0.5, peak: 1, share: 0.5, changedArea: 1 },
      },
    ],
  }));
  assert.notEqual(activeShiftWithNew.index, null, "Layout transition with newly appeared elements and large shifts retains focus.");

  const normalLayoutLoad = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    priorFocus: { label: "Logo", role: "image", currentIndex: null, stationary: false },
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        visualChange: { mean: 1, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Sign in",
        role: "button",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: true,
        visualChange: { mean: 1, peak: 1, share: 0.25, changedArea: 1 },
      },
      {
        label: "Learn more",
        role: "link",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: true,
        visualChange: { mean: 1, peak: 1, share: 0.25, changedArea: 1 },
      },
    ],
  }));
  assert.equal(normalLayoutLoad.attribution, "NORMAL", "Normal progressive load with all-new elements must not false-positive as CLS_HIJACK.");

  const displacedPriorHijack = localChoice(arbiterStateSchema.parse({
    transition: "layout",
    priorFocus: { label: "Main headline", role: "heading", currentIndex: 1, stationary: false },
    observation: { beforeBlank: false, change: 0.75, peak: 1 },
    candidates: [
      {
        label: "Accept cookies",
        role: "button",
        position: "center",
        weight: "strong",
        motion: true,
        interactive: true,
        visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Main headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0.75,
        visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 },
      },
      {
        label: "Search",
        role: "button",
        position: "edge",
        weight: "moderate",
        motion: false,
        interactive: true,
        displacement: 0.75,
        visualChange: { mean: 0.75, peak: 1, share: 0.25, changedArea: 1 },
      },
    ],
  }));
  assert.equal(displacedPriorHijack.index, 0);
  assert.equal(displacedPriorHijack.attribution, "CLS_HIJACK");

  const localizedMedia = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    priorFocus: { label: "Static headline", role: "heading", currentIndex: 0, stationary: true },
    observation: { beforeBlank: false, change: 0, peak: 0.5 },
    candidates: [
      {
        label: "Static headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
      {
        label: "Hero graphic",
        role: "image",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0.5, peak: 1, share: 1, changedArea: 1 },
      },
    ],
  }));
  assert.equal(localizedMedia.index, 1, "Substantial localized media update on frameChange=0 must draw focus.");

  const newlyAppeared = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    observation: { beforeBlank: false, change: 0.25, peak: 0.5 },
    candidates: [
      {
        label: "Fixed promo",
        role: "banner",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        displacement: 0,
        visualChange: { mean: 0.25, peak: 0.5, share: 0.75, changedArea: 0.75 },
      },
      {
        label: "Product hero",
        role: "image",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: false,
        visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 },
      },
    ],
  }));
  assert.equal(newlyAppeared.index, 1, "Newly appeared hero media must beat a fixed banner.");

  const weakSettled = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    observation: { beforeBlank: false, change: 0, peak: 0 },
    candidates: [
      {
        label: "Scene canvas",
        role: "image",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: false,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
      {
        label: "Caption",
        role: "link",
        position: "center",
        weight: "weak",
        motion: false,
        interactive: true,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
    ],
  }));
  assert.equal(weakSettled.index, null, "Zero-change settled view without strong candidates yields no clear focus.");

  const strongSettled = localChoice(arbiterStateSchema.parse({
    transition: "steady",
    observation: { beforeBlank: false, change: 0, peak: 0 },
    candidates: [
      {
        label: "Primary headline",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
      {
        label: "Sign up",
        role: "button",
        position: "center",
        weight: "moderate",
        motion: false,
        interactive: true,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 },
      },
    ],
  }));
  assert.equal(strongSettled.index, 0, "Zero-change settled view with a strong headline retains focus.");
});

test("JEV-11 remote arbiter aligns weak settled-view, near-settled micro-noise, and frame=none container share suppression", async () => {
  const capturedBodies: Record<string, unknown>[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
    const criteria = questions.focus?.criteria ?? {};
    const keys = Object.keys(criteria);
    const chosen = keys.includes("none") ? "none" : (keys[0] ?? "c0");
    const probs = Object.fromEntries(keys.map((id) => [id, id === chosen ? 1 : 0]));
    return new Response(
      JSON.stringify({
        model: jevModel,
        answers: {
          focus: { type: "choice", choice: chosen, probabilities: probs },
          hijack: { type: "noul", noul: 0.05 },
        },
        usage: { input_tokens: 400, output_tokens: 40 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch);

  const viewport = viewportSchema.parse({ width: 1440, height: 900 });
  const arbiter = createArbiter({ directory: committed, apiKey: "test-key", timeoutMs: timestampMs(500) });

  const weakSettledInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0 as never, peak: 0 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 4, selector: "#home", label: "Navigate to home", role: "link",
        rect: { x: 71, y: 20, width: 104, height: 32 }, prevRect: { x: 71, y: 20, width: 104, height: 32 },
        point: { x: 123, y: 36 }, saliency: 0.68, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
      {
        frameId: 4, selector: "#hero", label: "The product development system", role: "heading",
        rect: { x: 78, y: 272, width: 1282, height: 128 }, prevRect: { x: 78, y: 272, width: 1282, height: 128 },
        point: { x: 719, y: 336 }, saliency: 0.45, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
    ]),
  };
  const weakSettledState = stateFor(weakSettledInput);
  assert.equal(sceneKind(weakSettledState), "settled-view");
  const weakSettledRes = await arbiter.choose(weakSettledInput, signal);
  assert.equal(weakSettledRes.ok, true);
  const weakQuestions = capturedBodies[0]?.questions as Record<string, { criteria?: Record<string, string>; instructions?: string }>;
  assert.equal("none" in (weakQuestions.focus?.criteria ?? {}), true, "Weak settled-view must keep none option.");
  assert.match(weakQuestions.focus?.instructions ?? "", /none/iu);
  assert.match(weakQuestions.focus?.instructions ?? "", /low-saliency/iu);

  const nearSettledZeroFrameInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0 as never, peak: 0.08 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 10, selector: "#hero", label: "Primary headline", role: "heading",
        rect: { x: 78, y: 272, width: 1282, height: 128 }, prevRect: { x: 78, y: 272, width: 1282, height: 128 },
        point: { x: 719, y: 336 }, saliency: 0.98, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 10, selector: "#launch", label: "Faster app launch", role: "heading",
        rect: { x: 373, y: 643, width: 630, height: 27 }, prevRect: { x: 373, y: 643, width: 630, height: 27 },
        point: { x: 688, y: 656 }, saliency: 0.35, motion: 0,
        visualChange: { mean: 0.02, peak: 0.1, share: 0.02, changedArea: 0.02 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 10, selector: "#linear-btn", label: "Linear", role: "button",
        rect: { x: 76, y: 543, width: 97, height: 28 }, prevRect: { x: 76, y: 543, width: 97, height: 28 },
        point: { x: 125, y: 557 }, saliency: 0.25, motion: 0,
        visualChange: { mean: 0.01, peak: 0.02, share: 0.02, changedArea: 0.25 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  assert.equal(sceneKind(stateFor(nearSettledZeroFrameInput)), "settled-view");
  await arbiter.choose(nearSettledZeroFrameInput, signal);
  const nearSettledZeroQuestions = capturedBodies[1]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (nearSettledZeroQuestions.focus?.criteria ?? {}), false, "Strong near-settled frame must omit none.");

  const nearSettledTinyFrameInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.01 as never, peak: 0.03 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 11, selector: "#hero", label: "Primary headline", role: "heading",
        rect: { x: 78, y: 272, width: 1282, height: 128 }, prevRect: { x: 78, y: 272, width: 1282, height: 128 },
        point: { x: 719, y: 336 }, saliency: 0.98, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 11, selector: "#linear-btn", label: "Linear", role: "button",
        rect: { x: 76, y: 543, width: 97, height: 28 }, prevRect: { x: 76, y: 543, width: 97, height: 28 },
        point: { x: 125, y: 557 }, saliency: 0.25, motion: 0,
        visualChange: { mean: 0.01, peak: 0.02, share: 0.02, changedArea: 0.25 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  const nearSettledTinyState = stateFor(nearSettledTinyFrameInput);
  assert.equal(sceneKind(nearSettledTinyState), "settled-view");
  await arbiter.choose(nearSettledTinyFrameInput, signal);
  const nearSettledTinyQuestions = capturedBodies[2]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (nearSettledTinyQuestions.focus?.criteria ?? {}), false, "Strong fixed frame with weak micro-noise must omit none.");
  const nearSettledTinyPrompt = formatArbiterPrompt(nearSettledTinyState);
  assert.match(nearSettledTinyPrompt, /c1: weak center button interactive static fixed \| Linear/u);
  assert.doesNotMatch(nearSettledTinyPrompt, /area=high/u);

  const nonStrongMicroJitterInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.001 as never, peak: 0.035 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 4, selector: "#home", label: "Navigate to home", role: "link",
        rect: { x: 71, y: 20, width: 104, height: 32 },
        point: { x: 123, y: 36 }, saliency: 0.68, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
      {
        frameId: 4, selector: "#now", label: "Now", role: "link",
        rect: { x: 1059, y: 20, width: 52, height: 32 },
        point: { x: 1085, y: 36 }, saliency: 0.5, motion: 0,
        visualChange: { mean: 0.023, peak: 0.035, share: 0.06, changedArea: 0.6 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  const microJitterState = stateFor(nonStrongMicroJitterInput);
  assert.equal(sceneKind(microJitterState), "settled-view");
  await arbiter.choose(nonStrongMicroJitterInput, signal);
  const microJitterQuestions = capturedBodies[3]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (microJitterQuestions.focus?.criteria ?? {}), true, "Non-strong micro-jitter settled frame must keep none.");
  const microJitterPrompt = formatArbiterPrompt(microJitterState);
  assert.match(microJitterPrompt, /c1: moderate center link interactive static new \| Now/u);
  assert.doesNotMatch(microJitterPrompt, /area=high/u);

  const giantBackdropInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.003 as never, peak: 0.135 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 9, selector: "#hero", label: "The product development system", role: "heading",
        rect: { x: 78, y: 272, width: 1282, height: 128 }, prevRect: { x: 78, y: 272, width: 1282, height: 128 },
        point: { x: 719, y: 336 }, saliency: 0.98, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 9, selector: "#karri", label: "Avatar of Karri", role: "image",
        rect: { x: 1083, y: 805, width: 14, height: 14 },
        point: { x: 1090, y: 812 }, saliency: 0.31, motion: 0,
        visualChange: { mean: 0.12, peak: 0.12, share: 0.01, changedArea: 1 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 9, selector: "#backdrop", label: "f=auto,fit=scale down", role: "image",
        rect: { x: 0, y: 491, width: 1440, height: 409 },
        point: { x: 720, y: 696 }, saliency: 0.29, motion: 0.13,
        visualChange: { mean: 0.007, peak: 0.135, share: 1, changedArea: 0.10 }, interactive: false, pendingHydration: false,
      },
    ]),
  };
  const giantBackdropState = stateFor(giantBackdropInput);
  assert.equal(sceneKind(giantBackdropState), "active");
  const giantBackdropPrompt = formatArbiterPrompt(giantBackdropState);
  assert.match(giantBackdropPrompt, /c2: weak center image change=tiny\/low share=tiny area=low new \| f=auto,fit=scale down/u);

  const edgeMagnetInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.004 as never, peak: 0.12 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 9, selector: "#hero", label: "Stay in focus", role: "heading",
        rect: { x: 100, y: 200, width: 500, height: 80 }, prevRect: { x: 100, y: 200, width: 500, height: 80 },
        point: { x: 350, y: 240 }, saliency: 0.9, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 9, selector: "#chat", label: "Chat now", role: "button",
        rect: { x: 1300, y: 820, width: 100, height: 40 }, prevRect: { x: 1300, y: 820, width: 100, height: 40 },
        point: { x: 1350, y: 840 }, saliency: 0.6, motion: 0.35,
        visualChange: { mean: 0.02, peak: 0.12, share: 0.85, changedArea: 0.15 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  const edgeMagnetState = stateFor(edgeMagnetInput);
  assert.equal(sceneKind(edgeMagnetState), "active");
  const edgeMagnetPrompt = formatArbiterPrompt(edgeMagnetState);
  assert.match(edgeMagnetPrompt, /c1: moderate edge button motion interactive change=tiny\/low share=high area=low fixed \| Chat now/u);
});

test("JEV-12 synthetic visual fallback, quiet anchored steady media, shimmer anchor, and weak fixed area noise", async () => {
  const capturedBodies: Record<string, unknown>[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
    const criteria = questions.focus?.criteria ?? {};
    const keys = Object.keys(criteria);
    const chosen = keys.includes("none") ? "none" : (keys[0] ?? "c0");
    const probs = Object.fromEntries(keys.map((id) => [id, id === chosen ? 1 : 0]));
    return new Response(
      JSON.stringify({
        model: jevModel,
        answers: {
          focus: { type: "choice", choice: chosen, probabilities: probs },
          hijack: { type: "noul", noul: 0.05 },
        },
        usage: { input_tokens: 400, output_tokens: 40 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch);

  const viewport = viewportSchema.parse({ width: 1440, height: 900 });
  const mobileViewport = viewportSchema.parse({ width: 412, height: 839 });
  const arbiter = createArbiter({ directory: committed, apiKey: "test-key", timeoutMs: timestampMs(500) });

  const syntheticVisualState = stateFor({
    viewport: mobileViewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.003 as never, peak: 0.24 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 6, selector: null, label: "Visual focus", role: "other",
        rect: { x: 162, y: 308, width: 30, height: 30 },
        point: { x: 177, y: 323 }, saliency: 0.28, motion: 0,
        interactive: false, pendingHydration: false,
      },
    ]),
  });
  assert.equal(sceneKind(syntheticVisualState), "active", "Single synthetic Visual focus fallback must not be classified as settled-view.");

  const shimmerAnchorInput: ArbiterInput = {
    viewport: mobileViewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.0086 as never, peak: 0.067 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 9, selector: "#hero", label: "Primary headline", role: "heading",
        rect: { x: 24, y: 180, width: 360, height: 200 }, prevRect: { x: 24, y: 180, width: 360, height: 200 },
        point: { x: 203, y: 280 }, saliency: 0.93, motion: 0,
        visualChange: { mean: 0, peak: 0.06, share: 0.05, changedArea: 0.07 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 9, selector: "#launch", label: "Faster app launch", role: "heading",
        rect: { x: 60, y: 560, width: 280, height: 30 }, prevRect: { x: 60, y: 560, width: 280, height: 30 },
        point: { x: 200, y: 575 }, saliency: 0.35, motion: 0,
        visualChange: { mean: 0.02, peak: 0.03, share: 0.02, changedArea: 0.86 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 9, selector: "#linear-btn", label: "Linear", role: "button",
        rect: { x: 60, y: 620, width: 120, height: 30 }, prevRect: { x: 60, y: 620, width: 120, height: 30 },
        point: { x: 120, y: 635 }, saliency: 0.26, motion: 0,
        visualChange: { mean: 0.02, peak: 0.03, share: 0.02, changedArea: 0.86 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  const shimmerAnchorState = stateFor(shimmerAnchorInput);
  assert.equal(sceneKind(shimmerAnchorState), "settled-view");
  await arbiter.choose(shimmerAnchorInput, signal);
  const shimmerQuestions = capturedBodies[0]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (shimmerQuestions.focus?.criteria ?? {}), false, "Strong shimmer anchor with weak micro-noise must omit none.");
  const shimmerPrompt = formatArbiterPrompt(shimmerAnchorState);
  assert.match(shimmerPrompt, /c1: weak center heading static fixed \| Faster app launch/u);
  assert.match(shimmerPrompt, /c2: weak center button interactive static fixed \| Linear/u);

  const quietMediaInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.003 as never, peak: 0.18 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 12, selector: "#video", label: "Video player", role: "image",
        rect: { x: 180, y: 200, width: 1080, height: 400 }, prevRect: { x: 180, y: 200, width: 1080, height: 400 },
        point: { x: 720, y: 398 }, saliency: 0.61, motion: 0,
        visualChange: { mean: 0, peak: 0.03, share: 0.1, changedArea: 0.04 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 12, selector: "#logo1", label: "mercado libre logo", role: "image",
        rect: { x: 350, y: 860, width: 140, height: 40 }, prevRect: { x: 350, y: 860, width: 140, height: 40 },
        point: { x: 420, y: 880 }, saliency: 0.38, motion: 0,
        visualChange: { mean: 0.08, peak: 0.14, share: 0.1, changedArea: 0.86 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 12, selector: "#logo2", label: "microsoft logo", role: "image",
        rect: { x: 520, y: 860, width: 140, height: 40 }, prevRect: { x: 520, y: 860, width: 140, height: 40 },
        point: { x: 590, y: 880 }, saliency: 0.35, motion: 0,
        visualChange: { mean: 0.08, peak: 0.14, share: 0.1, changedArea: 0.86 }, interactive: false, pendingHydration: false,
      },
    ]),
  };
  assert.equal(sceneKind(stateFor(quietMediaInput)), "settled-view");
  await arbiter.choose(quietMediaInput, signal);
  const quietMediaQuestions = capturedBodies[1]?.questions as Record<string, { criteria?: Record<string, string>; instructions?: string }>;
  assert.equal("none" in (quietMediaQuestions.focus?.criteria ?? {}), false, "Quiet anchored steady hero media must omit none.");
  assert.match(quietMediaQuestions.focus?.instructions ?? "", /settled steady view: pick the clearest focal candidate/u);

  const edgeNavInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0 as never, peak: 0 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 2, selector: "#home", label: "Navigate to home", role: "link",
        rect: { x: 71, y: 20, width: 104, height: 32 }, prevRect: { x: 71, y: 20, width: 104, height: 32 },
        point: { x: 123, y: 36 }, saliency: 0.68, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
      {
        frameId: 2, selector: "#contact", label: "Contact", role: "link",
        rect: { x: 1111, y: 20, width: 72, height: 32 }, prevRect: { x: 1111, y: 20, width: 72, height: 32 },
        point: { x: 1147, y: 36 }, saliency: 0.45, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  await arbiter.choose(edgeNavInput, signal);
  const edgeNavQuestions = capturedBodies[2]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (edgeNavQuestions.focus?.criteria ?? {}), true, "Edge nav link must remain weak settled-view with none.");

  const newWeakHeadingInput: ArbiterInput = {
    viewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0 as never, peak: 0 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 3, selector: "#title", label: "Framer", role: "heading",
        rect: { x: 300, y: 200, width: 800, height: 100 },
        point: { x: 700, y: 250 }, saliency: 0.65, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 3, selector: "#sub", label: "Sign up", role: "link",
        rect: { x: 600, y: 360, width: 160, height: 40 },
        point: { x: 680, y: 380 }, saliency: 0.42, motion: 0,
        visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 }, interactive: true, pendingHydration: false,
      },
    ]),
  };
  await arbiter.choose(newWeakHeadingInput, signal);
  const newWeakQuestions = capturedBodies[3]?.questions as Record<string, { criteria?: Record<string, string> }>;
  assert.equal("none" in (newWeakQuestions.focus?.criteria ?? {}), true, "Unanchored new moderate heading must still keep none.");

  const weakAreaNoiseState = stateFor({
    viewport: mobileViewport,
    transition: "steady",
    mode: "on",
    observation: { beforeBlank: false, change: 0.009 as never, peak: 0.2 as never },
    candidates: candidateFocusSchema.array().parse([
      {
        frameId: 8, selector: "#hero", label: "The product development system", role: "heading",
        rect: { x: 24, y: 180, width: 360, height: 200 }, prevRect: { x: 24, y: 180, width: 360, height: 200 },
        point: { x: 203, y: 280 }, saliency: 0.97, motion: 0,
        visualChange: { mean: 0.02, peak: 0.2, share: 0.44, changedArea: 0.39 }, interactive: false, pendingHydration: false,
      },
      {
        frameId: 8, selector: "#loops", label: "New Loops →", role: "link",
        rect: { x: 24, y: 450, width: 92, height: 26 }, prevRect: { x: 24, y: 450, width: 92, height: 26 },
        point: { x: 70, y: 463 }, saliency: 0.22, motion: 0,
        visualChange: { mean: 0.04, peak: 0.1, share: 0.03, changedArea: 0.71 }, interactive: true, pendingHydration: false,
      },
    ]),
  });
  assert.equal(sceneKind(weakAreaNoiseState), "active");
  const weakAreaPrompt = formatArbiterPrompt(weakAreaNoiseState);
  assert.match(weakAreaPrompt, /c0: strong center heading change=tiny\/med share=med area=med fixed \| The product development system/u);
  assert.match(weakAreaPrompt, /c1: weak center link interactive change=tiny\/low share=tiny area=tiny fixed \| New Loops →/u);
});
