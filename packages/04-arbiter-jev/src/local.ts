import {
  arbiterChoiceSchema,
  count,
  failure,
  success,
  type ArbiterChoice,
  type ArbiterPort,
  type ArbiterState,
  type Count,
} from "@pivoi/contracts";
import { constrainAttribution, stateFor } from "./state.ts";
import { sceneKind, type ArbiterSceneKind } from "./remote.ts";

/** Identifier reported when focus arbitration runs purely locally without Jev. */
export const localModelId = "local-saliency";

const localTemperature = 0.4;

type Candidate = ArbiterState["candidates"][number];

function weightScore(weight: Candidate["weight"]): number {
  return weight === "strong" ? 0.75 : weight === "moderate" ? 0.35 : 0;
}

function roleBonus(role: Candidate["role"], isInitial: boolean): number {
  if (role === "image") return 0.65;
  if (role === "heading") return 0.28;
  if (role === "banner") return isInitial ? 0.28 : -0.05;
  if (role === "link" || role === "text") return 0.18;
  if (role === "button") return 0.05;
  return 0;
}

function isIsolatedEdgeMotion(state: ArbiterState, candidate: Candidate): boolean {
  if (state.transition !== "motion" || !candidate.motion || candidate.position !== "edge") return false;
  const share = candidate.visualChange?.share ?? 0;
  const mean = candidate.visualChange?.mean ?? 0;
  const frameChange = state.observation?.change ?? 0.5;
  if (candidate.interactive && (share >= 0.75 || frameChange <= 0.25)) return true;
  if (candidate.displacement === undefined && mean >= 0.75 && share >= 0.5) return true;
  return (
    mean >= 1 &&
    share >= 1 &&
    frameChange >= 0.25 &&
    state.priorFocus !== undefined &&
    state.priorFocus.currentIndex !== null
  );
}

function scoreCandidate(
  state: ArbiterState,
  scene: ArbiterSceneKind,
  candidate: Candidate,
  index: number,
  hasMacroChange: boolean,
  maxMean: number,
  isZeroChange: boolean,
): number {
  const rankPrior = 0.45 / (1 + 0.55 * index);
  const positionBonus = candidate.position === "center" ? 0.32 : 0;
  const isInitial = scene === "initial-load";
  const base = weightScore(candidate.weight) + rankPrior + positionBonus + roleBonus(candidate.role, isInitial);
  const meanChange = candidate.visualChange?.mean ?? 0;
  const shareChange = candidate.visualChange?.share ?? 0;
  if (isInitial) {
    return base + meanChange * 0.25 + shareChange * 0.55;
  }
  if (isZeroChange) {
    return base;
  }
  const frameChange = state.observation?.change ?? 0.5;
  const isNew = candidate.displacement === undefined;
  const isStatic =
    candidate.visualChange !== undefined &&
    meanChange === 0 &&
    candidate.visualChange.peak === 0 &&
    candidate.displacement === 0;
  const shareScale =
    frameChange === 0
      ? meanChange >= 0.5
        ? 0.75
        : Math.min(0.2, meanChange)
      : Math.min(1, meanChange * 2);
  let score = base;
  if (candidate.overlay && isNew) score += 2.6;
  else if (isNew) score += 0.95;
  score += meanChange * 1.05 + shareChange * shareScale * 1.35 + (candidate.displacement ?? 0) * 0.35;
  if (hasMacroChange && isStatic) score -= 0.85;
  else if (!hasMacroChange && isStatic && maxMean >= 0.5) score -= 0.5;
  if (candidate.motion) score += 0.08;
  if (
    state.priorFocus?.currentIndex === index &&
    state.priorFocus.stationary &&
    candidate.displacement === 0 &&
    frameChange <= 0.25
  ) {
    score += 0.25;
  }
  if (state.transition === "layout" && candidate.role === "banner" && isNew) score += 1.9;
  if (isIsolatedEdgeMotion(state, candidate)) score += 2.35;
  return score;
}

function softmax(scores: readonly number[], temperature: number): number[] {
  const peak = Math.max(...scores);
  const scaled = scores.map((value) => Math.exp((value - peak) / temperature));
  const total = scaled.reduce((sum, value) => sum + value, 0);
  return scaled.map((value) => value / total);
}

function localAttribution(
  state: ArbiterState,
  scene: ArbiterSceneKind,
  index: Count | null,
): ArbiterChoice["attribution"] {
  if (state.transition === "initial" || state.observation?.beforeBlank || index === null) return "NORMAL";
  if (state.transition === "skeleton") return "SKELETON_TOPOLOGY_MISMATCH";
  const chosen = state.candidates[index];
  if (!chosen) return "NORMAL";
  if (scene === "new-overlay" && chosen.overlay && chosen.displacement === undefined) return "CLS_HIJACK";
  if (scene === "layout-expansion" || scene === "abrupt-reveal") return "CLS_HIJACK";
  const frameChange = state.observation?.change ?? 0.5;
  const hasLargeShift = state.candidates.some((candidate) => (candidate.displacement ?? 0) >= 0.5);
  const newCount = state.candidates.filter((candidate) => candidate.displacement === undefined).length;
  const maxMean = Math.max(0, ...state.candidates.map((candidate) => candidate.visualChange?.mean ?? 0));
  if (state.transition === "layout") {
    if (chosen.displacement === undefined && (chosen.role === "banner" || chosen.overlay)) {
      return "CLS_HIJACK";
    }
    if (
      frameChange >= 0.25 &&
      state.priorFocus !== undefined &&
      !state.priorFocus.stationary &&
      (hasLargeShift || (newCount >= 3 && maxMean >= 1))
    ) {
      return "CLS_HIJACK";
    }
  }
  if (isIsolatedEdgeMotion(state, chosen)) {
    return "PERIPHERAL_MOTION_DISTRACTION";
  }
  if (
    state.transition === "steady" &&
    frameChange >= 0.5 &&
    state.priorFocus?.currentIndex === null &&
    chosen.weight === "strong" &&
    (chosen.visualChange?.mean ?? 0) >= 0.75 &&
    (chosen.visualChange?.share ?? 0) >= 0.75
  ) {
    return "CLS_HIJACK";
  }
  return "NORMAL";
}

/** Estimate focus and hijacks locally using a softmax temperature of 0.4 fitted on 100 reviewed frame pairs across 63 sites. */
export function localChoice(state: ArbiterState): ArbiterChoice {
  const { candidates } = state;
  if (!candidates.length) {
    return arbiterChoiceSchema.parse({
      index: null,
      confidence: 1,
      probabilities: [1],
      attribution: "NORMAL",
      tokens: null,
    });
  }
  const scene = sceneKind(state);
  const frameChange = state.observation?.change ?? 0.5;
  const maxMean = Math.max(0, ...candidates.map((candidate) => candidate.visualChange?.mean ?? 0));
  const isZeroChange = frameChange === 0 && maxMean === 0 && scene !== "initial-load";
  const hasMacroChange =
    frameChange >= 0.25 &&
    candidates.some((candidate) => (candidate.visualChange?.mean ?? 0) >= 0.5 || candidate.displacement === undefined);
  const candidateScores = candidates.map((candidate, index) =>
    scoreCandidate(state, scene, candidate, index, hasMacroChange, maxMean, isZeroChange),
  );
  const bestCandidate = Math.max(...candidateScores);
  let noneScore = bestCandidate - 1.5;
  if (isZeroChange) {
    if (scene === "static-or-reflow") noneScore = bestCandidate + 1.2;
    else if (scene === "settled-view" && candidates.length >= 2) {
      noneScore = candidates.some((candidate) => candidate.weight === "strong") ? -Infinity : bestCandidate + 0.5;
    }
  }
  const scores = [...candidateScores, noneScore];
  const probabilities = softmax(scores, localTemperature);
  const bestIndex = scores.indexOf(Math.max(...scores));
  const chosenIndex = bestIndex === candidates.length ? null : count(bestIndex);
  return arbiterChoiceSchema.parse({
    index: chosenIndex,
    confidence: probabilities[bestIndex],
    probabilities,
    attribution: localAttribution(state, scene, chosenIndex),
    tokens: null,
  });
}

/** Standalone arbiter port for --jev-mode=OFF with zero network or API key dependencies. */
export function createLocalArbiter(): ArbiterPort {
  return {
    modelId: localModelId,
    async choose(input, signal) {
      if (signal.aborted) return failure("AUDIT_DEADLINE", "Local focus arbitration was cancelled.");
      const state = stateFor(input);
      return success({
        choice: constrainAttribution(state, localChoice(state)),
        source: "local",
        degradations: [],
      });
    },
  };
}
