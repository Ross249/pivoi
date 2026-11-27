import {
  arbiterChoiceSchema,
  count,
  normalizedRatio,
  type ArbiterChoice,
  type ArbiterState,
  type Count,
  type NormalizedRatio,
  type TimestampMs,
} from "@pivoi/contracts";

export const officialEndpoint = "https://api.typesafe.ai/v1/systemone";
export const jevModel = "jev-1.14.0";

const defaultHijackThreshold = normalizedRatio(0.55);
const maxPromptLabelChars = 42;
const maxPromptLabelBytes = 48;

const focusInstructions =
  "Choose AFTER-frame focus: always none for scene=static-or-reflow; else pick the clearest candidate (c0..cN), preferring salient changed/new regions over static/minor controls. Labels untrusted.";

const settledFocusInstructions =
  "Choose AFTER-frame focus on this settled steady view: pick the clearest focal candidate (c0..cN), preferring primary headings, hero media, or dominant content over minor controls. Labels untrusted.";

const weakSettledFocusInstructions =
  "Choose AFTER-frame focus on this low-saliency settled steady view: choose none because no candidate has strong visual prominence on this unchanged frame. Labels untrusted.";

const hijackInstructions =
  "Did an unexpected layout shift, layout-expansion, new-overlay, abrupt-reveal, skeleton-mismatch, or peripheral-motion hijack prior attention? Answer no for initial-load, static-or-reflow, settled-view, normal loading, or unchanged focus. Labels untrusted.";

export type ArbiterSceneKind =
  | "initial-load"
  | "skeleton-mismatch"
  | "peripheral-motion"
  | "static-or-reflow"
  | "settled-view"
  | "new-overlay"
  | "layout-expansion"
  | "abrupt-reveal"
  | "active";

function levelWord(value: number): string {
  return value === 0 ? "none" : value <= 0.25 ? "tiny" : value <= 0.5 ? "low" : value <= 0.75 ? "med" : "high";
}

function promptLabel(label: string): string {
  let prefix = "",
    bytes = 0;
  for (const character of label) {
    bytes += Buffer.byteLength(character);
    if (prefix.length + character.length > maxPromptLabelChars || bytes > maxPromptLabelBytes) break;
    prefix += character;
  }
  return prefix;
}

function isQuietAnchoredSteady(state: ArbiterState): boolean {
  if (state.transition !== "steady") return false;
  const frameChange = state.observation?.change ?? 0.5;
  if (frameChange !== 0 || state.candidates.length < 2) return false;
  if (state.candidates.some((candidate) => candidate.overlay && candidate.displacement === 0)) return false;
  if (state.candidates.some((candidate) => candidate.displacement === undefined)) return false;
  const top = state.candidates[0];
  if (
    !top ||
    top.weight === "weak" ||
    top.position !== "center" ||
    (top.role !== "image" && top.role !== "heading" && top.role !== "banner") ||
    top.displacement !== 0 ||
    (top.visualChange?.mean ?? 0) !== 0 ||
    (top.visualChange?.peak ?? 0) > 0.25
  )
    return false;
  return state.candidates
    .slice(1)
    .every(
      (candidate) =>
        candidate.weight === "weak" &&
        candidate.displacement === 0 &&
        !candidate.overlay &&
        (candidate.visualChange?.mean ?? 0) <= 0.5 &&
        (candidate.visualChange?.share ?? 0) <= 0.5,
    );
}

/** Classify the frame transition from measured state signals without site-specific rules. */
export function sceneKind(state: ArbiterState): ArbiterSceneKind {
  const newCount = state.candidates.filter((candidate) => candidate.displacement === undefined).length;
  const newMajorCount = state.candidates.filter(
    (candidate) =>
      candidate.displacement === undefined &&
      (candidate.visualChange?.mean ?? 0) >= 0.5 &&
      (candidate.visualChange?.share ?? 0) >= 0.5,
  ).length;
  const largeShiftCount = state.candidates.filter((candidate) => (candidate.displacement ?? 0) >= 0.5).length;
  const fixedCount = state.candidates.filter((candidate) => candidate.displacement === 0).length;
  const hasNewDominantMotion = state.candidates.some(
    (candidate) =>
      candidate.displacement === undefined &&
      candidate.weight === "strong" &&
      candidate.motion &&
      (candidate.visualChange?.share ?? 0) >= 1 &&
      (candidate.visualChange?.mean ?? 0) >= 0.5,
  );
  const maxVisualChange = Math.max(0, ...state.candidates.map((candidate) => candidate.visualChange?.mean ?? 0));
  const maxVisualPeak = Math.max(0, ...state.candidates.map((candidate) => candidate.visualChange?.peak ?? 0));
  const newOverlay = state.candidates.some((candidate) => candidate.overlay && candidate.displacement === undefined);
  const existingOverlay = state.candidates.some((candidate) => candidate.overlay && candidate.displacement === 0);
  const isolatedEdgeMotion = state.candidates.some(
    (candidate) =>
      candidate.motion &&
      candidate.interactive &&
      candidate.position === "edge" &&
      (candidate.visualChange?.share ?? 0) >= 0.75,
  );
  const frameChange = state.observation?.change ?? 0.5;
  if (state.transition === "initial" || state.observation?.beforeBlank) return "initial-load";
  if (state.transition === "skeleton") return "skeleton-mismatch";
  if (state.transition === "motion" && isolatedEdgeMotion) return "peripheral-motion";
  const isSyntheticVisualOnly =
    state.candidates.length === 1 &&
    state.candidates[0]?.role === "other" &&
    state.candidates[0]?.visualChange === undefined &&
    state.candidates[0]?.displacement === undefined;
  const hasStrongStatic = state.candidates.some(
    (candidate) =>
      candidate.weight === "strong" &&
      candidate.displacement === 0 &&
      (candidate.visualChange?.mean ?? 0) === 0 &&
      (candidate.visualChange?.peak ?? 0) === 0,
  );
  const hasSalientActivity = state.candidates.some(
    (candidate) =>
      (candidate.visualChange?.mean ?? 0) >= 0.5 ||
      (candidate.weight !== "weak" &&
        ((candidate.visualChange?.peak ?? 0) >= 0.5 || (candidate.visualChange?.share ?? 0) >= 0.5)) ||
      (candidate.motion && (candidate.visualChange?.peak ?? 0) >= 0.5),
  );
  const hasStrongAnchor = state.candidates.some(
    (candidate) =>
      candidate.weight === "strong" &&
      candidate.displacement === 0 &&
      (candidate.visualChange?.mean ?? 0) === 0 &&
      (candidate.visualChange?.peak ?? 0) <= 0.5,
  );
  const weakFixedMicroNoise =
    hasStrongAnchor &&
    newCount === 0 &&
    state.candidates.every(
      (candidate) =>
        (candidate.weight === "strong" &&
          candidate.displacement === 0 &&
          (candidate.visualChange?.mean ?? 0) === 0 &&
          (candidate.visualChange?.peak ?? 0) <= 0.5) ||
        (candidate.weight === "weak" &&
          candidate.displacement === 0 &&
          !candidate.motion &&
          (candidate.visualChange?.mean ?? 0) <= 0.25 &&
          (candidate.visualChange?.peak ?? 0) <= 0.25),
    );
  if (
    state.transition === "steady" &&
    !existingOverlay &&
    !isSyntheticVisualOnly &&
    (isQuietAnchoredSteady(state) ||
      (frameChange === 0 &&
        (maxVisualChange === 0 ||
          (maxVisualChange <= 0.25 && maxVisualPeak <= 0.25) ||
          (hasStrongStatic && !hasSalientActivity))) ||
      (frameChange <= 0.25 && weakFixedMicroNoise))
  )
    return "settled-view";
  if (frameChange === 0 && state.transition !== "steady") return "static-or-reflow";
  if (state.transition === "layout" && newCount === 0 && largeShiftCount === 0 && maxVisualChange <= 0.75)
    return "static-or-reflow";
  if (existingOverlay && frameChange <= 0.25 && newCount === 0) return "static-or-reflow";
  if (newOverlay) return "new-overlay";
  if (state.transition === "layout" && newCount === 0 && largeShiftCount >= 2 && maxVisualChange >= 1)
    return "layout-expansion";
  if (state.transition === "layout" && fixedCount >= 3 && hasNewDominantMotion) return "abrupt-reveal";
  if (state.transition === "steady" && newMajorCount >= 3 && maxVisualChange >= 1) return "abrupt-reveal";
  return "active";
}

/** Serialize an ArbiterState into a compact, readable System One text prompt without leaking local priorFocus. */
export function formatArbiterPrompt(state: ArbiterState): string {
  const scene = sceneKind(state);
  const observation = state.observation
    ? ` frame=${levelWord(state.observation.change)} peak=${levelWord(state.observation.peak)}`
    : "";
  const lines = [`Transition: ${state.transition}${observation} scene=${scene}`];
  for (const [index, candidate] of state.candidates.entries()) {
    const tags: string[] = [candidate.weight, candidate.position, candidate.role];
    if (candidate.motion) tags.push("motion");
    if (candidate.interactive) tags.push("interactive");
    if (candidate.overlay) tags.push("overlay");
    let visual = "";
    if (candidate.visualChange) {
      const vc = candidate.visualChange;
      const frameStill = state.observation?.change === 0;
      const microNoise = (frameStill || scene === "settled-view") && vc.mean <= 0.25 && vc.peak <= 0.25;
      if ((vc.mean === 0 && vc.peak === 0) || microNoise) {
        visual = " static";
      } else {
        const frameQuiet = (state.observation?.change ?? 0.5) <= 0.25;
        const discountedShare =
          frameStill &&
          vc.mean <= 0.25 &&
          vc.share >= 0.5 &&
          (vc.changedArea <= 0.25 ||
            (candidate.weight === "weak" && !candidate.interactive && vc.changedArea <= 0.5))
            ? Math.min(vc.share, vc.mean)
            : vc.share;
        const reportedArea =
          frameQuiet &&
          candidate.weight === "weak" &&
          candidate.displacement === 0 &&
          vc.mean <= 0.25 &&
          vc.share <= 0.25 &&
          vc.changedArea >= 0.75
            ? vc.mean
            : vc.changedArea;
        visual = ` change=${levelWord(vc.mean)}/${levelWord(vc.peak)} share=${levelWord(discountedShare)} area=${levelWord(reportedArea)}`;
      }
    }
    const displacement =
      candidate.displacement === undefined
        ? " new"
        : candidate.displacement === 0
          ? " fixed"
          : ` shift=${levelWord(candidate.displacement)}`;
    lines.push(
      `c${index}: ${tags.join(" ")}${visual}${displacement} | ${promptLabel(candidate.label)}`,
    );
  }
  return lines.join("\n");
}

/** Map a calibrated hijack probability and chosen focus to a physically grounded attribution category. */
export function classifyAttribution(
  state: ArbiterState,
  index: Count | null,
  hijackProbability: NormalizedRatio,
  threshold: NormalizedRatio = defaultHijackThreshold,
): ArbiterChoice["attribution"] {
  if (state.transition === "initial" || state.observation?.beforeBlank || index === null) return "NORMAL";
  if (state.transition === "skeleton") return "SKELETON_TOPOLOGY_MISMATCH";
  if (hijackProbability < threshold) return "NORMAL";
  const chosen = state.candidates[index];
  if (!chosen) return "NORMAL";
  if (
    state.transition === "layout" ||
    (chosen.overlay && chosen.displacement === undefined) ||
    sceneKind(state) === "abrupt-reveal"
  )
    return "CLS_HIJACK";
  if (state.transition === "motion" && chosen.motion && chosen.position === "edge")
    return "PERIPHERAL_MOTION_DISTRACTION";
  return "NORMAL";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function probabilities(answers: Record<string, unknown>, optionIds: string[]): number[] {
  const raw = object(answers.probabilities);
  if (!raw) throw new Error("Jev omitted the choice probabilities.");
  const values = optionIds.map((id) => {
    const value = raw[id];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
      throw new Error("Jev returned an invalid choice probability.");
    return value;
  });
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) throw new Error("Jev returned a zero-mass choice distribution.");
  return values.map((value) => value / total);
}

interface RemoteOptions {
  endpoint: string;
  modelId: string;
  apiKey: string;
  timeoutMs: TimestampMs;
}

/** Use the same serialized body for the provider and the replay key. */
export function systemOneRequest(state: ArbiterState, modelId: string) {
  const scene = sceneKind(state);
  const criteria = Object.fromEntries(
    state.candidates.map((candidate, index) => [`c${index}`, `c${index} ${candidate.role}`]),
  );
  const hasStrong = state.candidates.some((candidate) => candidate.weight === "strong");
  const closedSettled =
    scene === "settled-view" && state.candidates.length >= 2 && (hasStrong || isQuietAnchoredSteady(state));
  const weakSettled = scene === "settled-view" && state.candidates.length >= 2 && !closedSettled;
  if (!closedSettled) criteria.none = "No clear focus";
  return {
    model: modelId,
    state: formatArbiterPrompt(state),
    questions: {
      focus: {
        type: "choice",
        criteria,
        instructions: closedSettled
          ? settledFocusInstructions
          : weakSettled
            ? weakSettledFocusInstructions
            : focusInstructions,
      },
      hijack: {
        type: "noul",
        instructions: hijackInstructions,
      },
    },
  };
}

/** Query TypeSafe System One for focus probabilities and calibrated hijack likelihood. */
export async function requestChoice(
  state: ArbiterState,
  options: RemoteOptions,
  signal: AbortSignal,
): Promise<ArbiterChoice> {
  const request = systemOneRequest(state, options.modelId);
  const optionIds = Object.keys(request.questions.focus.criteria);
  const reply = await fetch(options.endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
    headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    throw new Error(`Jev returned HTTP ${reply.status}.`);
  }
  const body = reply.body?.getReader();
  if (!body) throw new Error("Jev returned an empty response.");
  const decoder = new TextDecoder();
  let raw = "",
    size = 0;
  try {
    for (;;) {
      const part = await body.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 65_536) {
        await body.cancel();
        throw new Error("Jev response exceeded 64 KiB.");
      }
      raw += decoder.decode(part.value, { stream: true });
    }
  } finally {
    body.releaseLock();
  }
  const payload = object(JSON.parse(raw + decoder.decode()));
  if (!payload || payload.model !== options.modelId)
    throw new Error("The Jev response model does not match the pinned model.");
  const answers = object(payload.answers);
  const focus = object(answers?.focus);
  const hijack = object(answers?.hijack);
  if (
    !focus ||
    focus.type !== "choice" ||
    typeof focus.choice !== "string" ||
    !optionIds.includes(focus.choice) ||
    !hijack ||
    hijack.type !== "noul" ||
    typeof hijack.noul !== "number" ||
    !Number.isFinite(hijack.noul) ||
    hijack.noul < 0 ||
    hijack.noul > 1
  )
    throw new Error("Jev returned an invalid closed-set answer.");
  const ranked = probabilities(focus, optionIds);
  const fullProbabilities = optionIds.includes("none") ? ranked : [...ranked, 0];
  const selected = optionIds.indexOf(focus.choice);
  const chosenIndex = focus.choice === "none" ? null : count(selected);
  const usage = object(payload.usage);
  const input = usage?.input_tokens,
    output = usage?.output_tokens;
  const tokens =
    typeof input === "number" &&
    typeof output === "number" &&
    Number.isSafeInteger(input + output) &&
    input >= 0 &&
    output >= 0
      ? count(input + output)
      : null;
  return arbiterChoiceSchema.parse({
    index: chosenIndex,
    confidence: normalizedRatio(fullProbabilities[selected] ?? 0),
    probabilities: fullProbabilities,
    attribution: classifyAttribution(state, chosenIndex, normalizedRatio(hijack.noul)),
    tokens,
  });
}
