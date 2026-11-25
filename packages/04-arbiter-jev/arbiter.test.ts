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
  jevModel,
  localChoice,
  localModelId,
  readCassette,
  ruleChoice,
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

test("JEV-4 offline ruleChoice handles all five transition types and empty candidates deterministically", async () => {
  const empty = ruleChoice({ candidates: [], transition: "initial" });
  assert.equal(empty.index, null);
  assert.equal(empty.attribution, "NORMAL");
  assert.deepEqual(empty.probabilities, [1]);

  const layout = ruleChoice({
    transition: "layout",
    candidates: [
      {
        label: "Hero",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
      },
      {
        label: "Sale",
        role: "banner",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
      },
    ],
  });
  assert.equal(layout.index, 1);
  assert.equal(layout.attribution, "CLS_HIJACK");

  const motion = ruleChoice({
    transition: "motion",
    candidates: [
      {
        label: "Hero",
        role: "heading",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
      },
      {
        label: "Chat",
        role: "button",
        position: "edge",
        weight: "moderate",
        motion: true,
        interactive: true,
      },
    ],
  });
  assert.equal(motion.index, 1);
  assert.equal(motion.attribution, "PERIPHERAL_MOTION_DISTRACTION");

  const skeleton = ruleChoice({
    transition: "skeleton",
    candidates: [
      {
        label: "Billboard",
        role: "banner",
        position: "center",
        weight: "strong",
        motion: false,
        interactive: false,
      },
    ],
  });
  assert.equal(skeleton.index, 0);
  assert.equal(skeleton.attribution, "SKELETON_TOPOLOGY_MISMATCH");

  const arbiter = createArbiter({ directory: committed });
  const offline = await arbiter.choose({ ...sample.input, mode: "offline" }, signal);
  assert.equal(offline.ok, true);
  if (offline.ok) {
    assert.equal(offline.value.source, "rule");
    assert.deepEqual(offline.value.degradations, []);
  }
});

test("JEV-5 live mode degrades with registered error codes on HTTP 503, timeout, bad model, oversized body, and respects AbortSignal", async () => {
  const noKey = await createArbiter({ directory: committed }).choose(
    { ...sample.input, mode: "live" },
    signal,
  );
  assert.equal(noKey.ok, true);
  if (noKey.ok) {
    assert.equal(noKey.value.source, "rule");
    assert.ok(noKey.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_RULE_FALLBACK"));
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
    const degraded = await arbiter.choose({ ...sample.input, mode: "live" }, signal);
    assert.equal(degraded.ok, true);
    if (degraded.ok) {
      assert.equal(degraded.value.source, "rule");
      assert.ok(
        degraded.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_RULE_FALLBACK"),
        current,
      );
    }
  }

  mode = "timeout";
  const timedOut = await arbiter.choose({ ...sample.input, mode: "live" }, signal);
  assert.equal(timedOut.ok, true);
  if (timedOut.ok) {
    assert.equal(timedOut.value.source, "rule");
    assert.ok(timedOut.value.degradations.some((error) => error.code === "JEV_TIMEOUT_FALLBACK_USED"));
    assert.ok(timedOut.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_RULE_FALLBACK"));
  }

  const cancelled = new AbortController();
  cancelled.abort("deadline");
  const aborted = await arbiter.choose({ ...sample.input, mode: "live" }, cancelled.signal);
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
    mode: "live",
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
    assert.equal(invalid.value.source, "rule");
    assert.ok(invalid.value.degradations.some((error) => error.code === "JEV_UNAVAILABLE_RULE_FALLBACK"));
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
    mode: "live",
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
  const res = await local.choose({ ...sample.input, mode: "offline" }, signal);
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

test("JEV-10 V2-tuned local arbiter retains focus on active reflow, localized media updates, and weak settled views", () => {
  const activeReflow = localChoice(arbiterStateSchema.parse({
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
  assert.notEqual(activeReflow.index, null, "Active reflow with real visual change must keep focus on a changed candidate.");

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
