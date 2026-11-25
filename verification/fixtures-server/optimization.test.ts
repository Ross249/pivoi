import assert from "node:assert/strict";
import { afterEach, mock, spyOn, test } from "bun:test";
import { scorePredictions, type Prediction } from "../golden-eval/score.ts";
import { localChoice } from "@pivoi/arbiter-jev";
import { arbiterStateSchema } from "@pivoi/contracts";

test("local arbitration attributes peripheral distraction only to a selected edge candidate", () => {
    const choice = localChoice(arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 1, peak: 1 },
        candidates: [
            { label: "Hero", role: "image", position: "center", weight: "strong", motion: true, interactive: false,
              visualChange: { mean: 1, share: 1, peak: 1, changedArea: 1 } },
            { label: "Corner", role: "link", position: "edge", weight: "weak", motion: true, interactive: true, displacement: 0,
              visualChange: { mean: 0.25, share: 0.75, peak: 0.5, changedArea: 0.25 } },
        ],
    }));
    assert.equal(choice.index, 0);
    assert.equal(choice.attribution, "NORMAL");
});

test("local arbitration favors a large shift over an otherwise identical stationary candidate", () => {
    const candidate = { label: "Card", role: "section", position: "center", weight: "strong", motion: false, interactive: false };
    const choice = localChoice(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0.75, peak: 1 },
        candidates: [{ ...candidate, displacement: 0 }, { ...candidate, displacement: 1 }],
    }));
    assert.equal(choice.index, 1);
});
test("OPT-2 calibration includes uncovered focus failures and targets selected-choice correctness", () => {
    const rows: Prediction[] = Array.from({ length: 4 }, (_, i) => ({ id: String(i), site: String(i), page: String(i), review: { reviewer: "test", focus: ["outside"], hijack: false }, latencyMs: 1, choice: { index: 0, confidence: 0.8 as never, probabilities: [0.8, 0.2] as never, attribution: "NORMAL", tokens: null } }));
    const result = scorePredictions(rows);
    assert.ok(result.temperatureForFutureRuns > 1, "uncovered errors must soften confidence");
    assert.ok(result.ece < 0.8);
});
test("OPT-3 candidate budget preserves a changed headline outside a crowded control panel", async () => {
    const { distinctUnits, fillSpatialSlot } = await import("../../packages/01-core-math/src/candidates.ts");
    const { candidateFocusSchema, viewportSchema, count } = await import("@pivoi/contracts");
    const controls = Array.from({ length: 8 }, (_, i) => candidateFocusSchema.parse({ frameId: 1, selector: `#control-${i}`, label: `Control ${i}`, role: "button", rect: { x: 20 + i * 100, y: 650, width: 80, height: 40 }, point: { x: 60 + i * 100, y: 670 }, saliency: 0.9 - i * 0.01, motion: 0, interactive: true, pendingHydration: false, visualChange: { mean: 0.5, peak: 0.9, share: 0.05, changedArea: 0.8 } }));
    const hero = candidateFocusSchema.parse({ frameId: 1, selector: "#hero", label: "A new story", role: "heading", rect: { x: 100, y: 160, width: 600, height: 80 }, point: { x: 400, y: 200 }, saliency: 0.5, motion: 0.3, interactive: false, pendingHydration: false, visualChange: { mean: 0.5, peak: 0.9, share: 0.4, changedArea: 0.8 } });
    const viewport = viewportSchema.parse({ width: 1000, height: 900 });
    const original = distinctUnits(controls, [], viewport, count(7));
    const result = fillSpatialSlot(original, [...controls, hero], viewport, count(8));
    assert.deepEqual(result.slice(0, 7), original);
    assert.equal(result.length, 8);
    assert.ok(result.some(c => c.selector === "#hero"));
    assert.equal(result[0]?.selector, "#control-0");
});
test("OPT-4 state retains previous visible focus to distinguish reflow from attention relocation", async () => {
    const { stateFor } = await import("@pivoi/arbiter-jev");
    const { candidateFocusSchema, viewportSchema } = await import("@pivoi/contracts");
    const before = candidateFocusSchema.parse({ frameId: 1, selector: "#title", label: "Original title", role: "heading", rect: { x: 100, y: 100, width: 400, height: 80 }, point: { x: 300, y: 140 }, saliency: 0.8, motion: 0, interactive: false, pendingHydration: false });
    const after = candidateFocusSchema.parse({ ...before, frameId: 2, prevRect: before.rect, rect: { ...before.rect, y: 200 }, point: { ...before.point, y: 240 } });
    const result = stateFor({ candidates: [after], previousFocus: before, viewport: viewportSchema.parse({ width: 1000, height: 900 }), mode: "offline", transition: "layout" });
    assert.deepEqual((result as unknown as {
        priorFocus: unknown;
    }).priorFocus, { label: "Original title", role: "heading", currentIndex: 0, stationary: false });
});
test("OPT-5 an unchanged selected focus cannot be an attention jump", async () => {
    const { constrainAttribution } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema, arbiterChoiceSchema } = await import("@pivoi/contracts");
    const state = arbiterStateSchema.parse({ transition: "motion", priorFocus: { label: "Privacy panel", role: "banner", currentIndex: 0, stationary: true }, candidates: [{ label: "Privacy panel", role: "banner", position: "center", weight: "strong", motion: true, interactive: false, overlay: true, displacement: 0 }] });
    const choice = arbiterChoiceSchema.parse({ index: 0, probabilities: [0.9, 0.1], confidence: 0.9, attribution: "PERIPHERAL_MOTION_DISTRACTION", tokens: 100 });
    const constrained = constrainAttribution(state, choice);
    assert.equal(constrained.attribution, "NORMAL");
    assert.equal(choice.attribution, "PERIPHERAL_MOTION_DISTRACTION", "preserve provider evidence");
    assert.equal(constrainAttribution({ ...state, priorFocus: { ...state.priorFocus!, currentIndex: null } }, choice).attribution, choice.attribution);
    assert.equal(constrainAttribution({ ...state, candidates: [{ ...state.candidates[0]!, displacement: 0.5 as never }] }, choice).attribution, choice.attribution);
});
test("OPT-6 a growing box with unchanged origin can still move the focus point", async () => {
    const { stateFor, constrainAttribution } = await import("@pivoi/arbiter-jev");
    const { candidateFocusSchema, viewportSchema, arbiterChoiceSchema } = await import("@pivoi/contracts");
    const before = candidateFocusSchema.parse({ frameId: 1, selector: "#panel", label: "Panel", role: "banner", rect: { x: 100, y: 100, width: 400, height: 80 }, point: { x: 300, y: 140 }, saliency: 0.8, motion: 0, interactive: false, pendingHydration: false });
    const after = candidateFocusSchema.parse({ ...before, frameId: 2, prevRect: before.rect, rect: { ...before.rect, height: 400 }, point: { x: 300, y: 300 } });
    const state = stateFor({ candidates: [after], previousFocus: before, viewport: viewportSchema.parse({ width: 1000, height: 900 }), mode: "offline", transition: "layout" });
    const choice = arbiterChoiceSchema.parse({ index: 0, probabilities: [0.9, 0.1], confidence: 0.9, attribution: "CLS_HIJACK", tokens: 10 });
    assert.equal(constrainAttribution(state, choice).attribution, "CLS_HIJACK");
});

test("OPT-7 filling a spare slot never duplicates a semantic unit localized by motion", async () => {
    const { fillSpatialSlot } = await import("../../packages/01-core-math/src/candidates.ts");
    const { candidateFocusSchema, viewportSchema, count } = await import("@pivoi/contracts");
    const candidate = candidateFocusSchema.parse({frameId:1,selector:"#media",label:"Media",role:"image",rect:{x:0,y:0,width:1000,height:900},point:{x:500,y:100},saliency:0.8,motion:0.8,interactive:false,pendingHydration:false,visualChange:{mean:0.5,peak:1,share:1,changedArea:1}});
    const localized = candidateFocusSchema.parse({...candidate,point:{x:500,y:800}});
    assert.equal(fillSpatialSlot([localized],[candidate],viewportSchema.parse({width:1000,height:900}),count(8)).length,1);
});

test("OPT-8 sceneKind separates static/reflow frames from active changes, new overlays, and peripheral motion", async () => {
    const { sceneKind } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema } = await import("@pivoi/contracts");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "initial",
        observation: { beforeBlank: true, change: 0.5, peak: 1 },
        candidates: [{ label: "Hero", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false }],
    })), "initial-load");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [{ label: "Title", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, displacement: 0.25, visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 } }],
    })), "static-or-reflow");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 0, peak: 0.75 },
        candidates: [{ label: "Ticker", role: "image", position: "edge", weight: "strong", motion: true, interactive: false, overlay: false, displacement: 0.25, visualChange: { mean: 0.5, peak: 0.75, share: 0.5, changedArea: 1 } }],
    })), "static-or-reflow");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 0, peak: 0.75 },
        candidates: [{ label: "Chat now", role: "button", position: "edge", weight: "strong", motion: true, interactive: true, overlay: false, displacement: 0, visualChange: { mean: 0.5, peak: 0.75, share: 1, changedArea: 1 } }],
    })), "peripheral-motion");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.75, peak: 1 },
        candidates: [{ label: "Consent", role: "banner", position: "center", weight: "strong", motion: true, interactive: false, overlay: true, visualChange: { mean: 0.75, peak: 1, share: 1, changedArea: 1 } }],
    })), "new-overlay");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.25, peak: 0.75 },
        candidates: [{ label: "Consent", role: "banner", position: "center", weight: "strong", motion: true, interactive: false, overlay: true, displacement: 0, visualChange: { mean: 0.25, peak: 0.75, share: 1, changedArea: 0.75 } }],
    })), "static-or-reflow");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.5, peak: 0.75 },
        candidates: [{ label: "Consent", role: "banner", position: "center", weight: "strong", motion: true, interactive: false, overlay: true, displacement: 0, visualChange: { mean: 0.5, peak: 0.75, share: 1, changedArea: 1 } }],
    })), "active");
    const abruptReveal = arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [
            { label: "Lead photo", role: "link", position: "center", weight: "strong", motion: true, interactive: true, overlay: false, visualChange: { mean: 1, peak: 1, share: 0.75, changedArea: 1 } },
            { label: "Story one", role: "heading", position: "center", weight: "moderate", motion: false, interactive: false, overlay: false, visualChange: { mean: 0.5, peak: 0.75, share: 0.5, changedArea: 1 } },
            { label: "Story two", role: "heading", position: "center", weight: "moderate", motion: false, interactive: false, overlay: false, visualChange: { mean: 0.5, peak: 0.75, share: 0.5, changedArea: 1 } },
        ],
    });
    assert.equal(sceneKind(abruptReveal), "abrupt-reveal");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [
            { label: "Weather map", role: "text", position: "center", weight: "strong", motion: true, interactive: false, overlay: false, displacement: 0.25, visualChange: { mean: 1, peak: 1, share: 0.75, changedArea: 1 } },
            { label: "Subtitle", role: "text", position: "center", weight: "moderate", motion: false, interactive: false, overlay: false, displacement: 0.5, visualChange: { mean: 1, peak: 1, share: 0.5, changedArea: 1 } },
            { label: "Map link", role: "link", position: "center", weight: "moderate", motion: false, interactive: true, overlay: false, displacement: 0.5, visualChange: { mean: 0.75, peak: 1, share: 0.75, changedArea: 1 } },
        ],
    })), "layout-expansion");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [
            { label: "Single photo", role: "link", position: "center", weight: "strong", motion: true, interactive: true, overlay: false, visualChange: { mean: 0.75, peak: 1, share: 1, changedArea: 0.75 } },
            { label: "Existing title", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 } },
        ],
    })), "active");
});

test("OPT-9 classifyAttribution and constrainAttribution enforce physical diversion causality", async () => {
    const { classifyAttribution, constrainAttribution } = await import("@pivoi/arbiter-jev");
    const { arbiterChoiceSchema, arbiterStateSchema, count, normalizedRatio } = await import("@pivoi/contracts");
    const initial = arbiterStateSchema.parse({
        transition: "initial",
        observation: { beforeBlank: true, change: 0.5, peak: 1 },
        candidates: [{ label: "Hero", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false }],
    });
    assert.equal(classifyAttribution(initial, count(0), normalizedRatio(0.95)), "NORMAL");
    assert.equal(
        constrainAttribution(initial, arbiterChoiceSchema.parse({ index: 0, confidence: 0.9, probabilities: [0.9, 0.1], attribution: "CLS_HIJACK", tokens: 10 })).attribution,
        "NORMAL",
    );
    const centerMotion = arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [{ label: "Accept all", role: "button", position: "center", weight: "strong", motion: true, interactive: true, overlay: false }],
    });
    assert.equal(classifyAttribution(centerMotion, count(0), normalizedRatio(0.8)), "NORMAL");
    const edgeMotion = arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [{ label: "Chat now", role: "button", position: "edge", weight: "strong", motion: true, interactive: true, overlay: false }],
    });
    assert.equal(classifyAttribution(edgeMotion, count(0), normalizedRatio(0.6)), "PERIPHERAL_MOTION_DISTRACTION");
    const newOverlay = arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.75, peak: 1 },
        candidates: [{ label: "Consent", role: "banner", position: "center", weight: "strong", motion: true, interactive: false, overlay: true }],
    });
    assert.equal(classifyAttribution(newOverlay, count(0), normalizedRatio(0.75)), "CLS_HIJACK");
    const abruptReveal = arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [
            { label: "Lead photo", role: "link", position: "center", weight: "strong", motion: true, interactive: true, overlay: false, visualChange: { mean: 1, peak: 1, share: 0.75, changedArea: 1 } },
            { label: "Story one", role: "heading", position: "center", weight: "moderate", motion: false, interactive: false, overlay: false, visualChange: { mean: 0.5, peak: 0.75, share: 0.5, changedArea: 1 } },
            { label: "Story two", role: "heading", position: "center", weight: "moderate", motion: false, interactive: false, overlay: false, visualChange: { mean: 0.5, peak: 0.75, share: 0.5, changedArea: 1 } },
        ],
    });
    assert.equal(classifyAttribution(abruptReveal, count(0), normalizedRatio(0.65)), "CLS_HIJACK");
    assert.equal(classifyAttribution(abruptReveal, count(0), normalizedRatio(0.48)), "NORMAL");
    assert.equal(classifyAttribution(newOverlay, null, normalizedRatio(0.95)), "NORMAL");
    assert.equal(
        constrainAttribution(newOverlay, arbiterChoiceSchema.parse({ index: null, confidence: 0.9, probabilities: [0.1, 0.9], attribution: "CLS_HIJACK", tokens: 10 })).attribution,
        "NORMAL",
    );
});

test("OPT-10 formatArbiterPrompt omits priorFocus and caps long labels cleanly", async () => {
    const { formatArbiterPrompt } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema } = await import("@pivoi/contracts");
    const prompt = formatArbiterPrompt(arbiterStateSchema.parse({
        transition: "layout",
        priorFocus: { label: "SECRET_PRIOR_SENTINEL", role: "heading", currentIndex: null, stationary: false },
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [{ label: "A".repeat(80), role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 } }],
    }));
    assert.ok(!prompt.includes("SECRET_PRIOR_SENTINEL"));
    assert.ok(!prompt.includes("A".repeat(45)));
    assert.ok(prompt.includes("c0: strong center heading change=med/high share=low area=high new | " + "A".repeat(42)));
});

test("OPT-12 eight dense CJK labels stay within the UTF-8 allowance without losing candidate signals", async () => {
    const { formatArbiterPrompt } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema } = await import("@pivoi/contracts");
    const state = arbiterStateSchema.parse({
        transition: "motion",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: Array.from({ length: 8 }, (_, index) => ({
            label: index === 7 ? "A".repeat(41) + "📰" : "首頁動態視線劫持".repeat(8),
            role: "button", position: "edge", weight: "strong", motion: true, interactive: true, overlay: true,
            visualChange: { mean: 0.75, peak: 1, share: 0.5, changedArea: 1 }, displacement: 0.25,
        })),
    });
    const [header, ...candidates] = formatArbiterPrompt(state).split("\n");
    assert.equal(header, "Transition: motion frame=low peak=high scene=active");
    assert.equal(candidates.length, 8);
    for (const [index, line] of candidates.entries()) {
        const [signals, label] = line.split(" | ");
        assert.equal(signals, `c${index}: strong edge button motion interactive overlay change=med/high share=low area=high shift=tiny`);
        assert.equal(label, index === 7 ? "A".repeat(41) : state.candidates[index]!.label.slice(0, 16));
        assert.ok(Buffer.byteLength(label!) <= 48);
    }
});

test("OPT-14 late dominant media injection into an already-fixed layout classifies as abrupt-reveal", async () => {
    const { sceneKind } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema } = await import("@pivoi/contracts");
    const fixedItem = (label: string) => ({
        label, role: "link" as const, position: "center" as const, weight: "moderate" as const,
        motion: false, interactive: true, overlay: false, displacement: 0,
        visualChange: { mean: 0.5, peak: 1, share: 0.25, changedArea: 1 },
    });
    const injectedHero = {
        label: "Late promo carousel", role: "image" as const, position: "center" as const, weight: "strong" as const,
        motion: true, interactive: false, overlay: false,
        visualChange: { mean: 0.75, peak: 1, share: 1, changedArea: 1 },
    };
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0.5, peak: 1 },
        candidates: [injectedHero, fixedItem("Nav 1"), fixedItem("Nav 2"), fixedItem("Nav 3")],
    })), "abrupt-reveal");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0.75, peak: 1 },
        candidates: [
            injectedHero,
            { ...fixedItem("New story"), displacement: undefined },
            { ...fixedItem("New CTA"), displacement: undefined },
            { ...fixedItem("New card"), displacement: undefined },
        ],
    })), "active");
});

afterEach(() => {
    mock.restore();
});

test("OPT-13 the cassette key commits to the exact outbound Jev request as well as the local state", async () => {
    const { createHash } = await import("node:crypto");
    const { arbiterSchemaVersion, arbiterStateSchema, timestampMs } = await import("@pivoi/contracts");
    const { canonicalJson, cassetteKey, jevModel, officialEndpoint, requestChoice } = await import("@pivoi/arbiter-jev");
    const state = arbiterStateSchema.parse({
        transition: "initial",
        candidates: [{ label: "Headline", role: "heading", position: "center", weight: "strong", motion: false, interactive: false }],
    });
    let body: string | undefined;
    spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init: RequestInit) => {
        body = String(init.body);
        return Response.json({
            model: jevModel,
            answers: { focus: { type: "choice", choice: "c0", probabilities: { c0: 0.9, none: 0.1 } }, hijack: { type: "noul", noul: 0 } },
        });
    }) as unknown as typeof fetch);
    await requestChoice(state, { apiKey: "fixture", endpoint: officialEndpoint, modelId: jevModel, timeoutMs: timestampMs(500) }, new AbortController().signal);
    assert.ok(body);
    assert.equal(cassetteKey(state, jevModel), createHash("sha256")
        .update(canonicalJson(state)).update(arbiterSchemaVersion).update(body).digest("hex"));
});

test("OPT-11 settled steady frames classify as settled-view while localized motion stays active and static layout stays static-or-reflow", async () => {
    const { sceneKind } = await import("@pivoi/arbiter-jev");
    const { arbiterStateSchema } = await import("@pivoi/contracts");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        priorFocus: { label: "Python 3.15.2 documentation", role: "heading", currentIndex: 0, stationary: true },
        observation: { beforeBlank: false, change: 0, peak: 0 },
        candidates: [{ label: "Python 3.15.2 documentation", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, displacement: 0, visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 } }],
    })), "settled-view");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "steady",
        observation: { beforeBlank: false, change: 0, peak: 0.5 },
        candidates: [
            { label: "Stay in focus", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, displacement: 0, visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 } },
            { label: "Chat now", role: "button", position: "edge", weight: "moderate", motion: false, interactive: true, overlay: false, displacement: 0, visualChange: { mean: 0.25, peak: 0.5, share: 1, changedArea: 0.75 } },
        ],
    })), "active");
    assert.equal(sceneKind(arbiterStateSchema.parse({
        transition: "layout",
        observation: { beforeBlank: false, change: 0, peak: 0.25 },
        candidates: [{ label: "Article title", role: "heading", position: "center", weight: "strong", motion: false, interactive: false, overlay: false, displacement: 0, visualChange: { mean: 0, peak: 0, share: 0, changedArea: 0 } }],
    })), "static-or-reflow");
});
