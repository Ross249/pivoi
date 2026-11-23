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

const localTemperature = 0.65;

type Candidate = ArbiterState["candidates"][number];

function weightScore(weight: Candidate["weight"]): number {
  return weight === "strong" ? 1.35 : weight === "moderate" ? 0.78 : 0.2;
}

function settledRoleBonus(role: Candidate["role"]): number {
  if (role === "heading" || role === "banner") return 0.55;
  if (role === "image") return 0.4;
  if (role === "button") return 0.18;
  return 0;
}

function activeRoleBonus(role: Candidate["role"]): number {
  if (role === "banner") return 0.35;
  if (role === "heading" || role === "image") return 0.2;
  if (role === "button") return 0.1;
  return 0;
}

function isIsolatedEdgeMotion(state: ArbiterState, candidate: Candidate): boolean {
  if (state.transition !== "motion" || !candidate.motion || candidate.position !== "edge") return false;
  const share = candidate.visualChange?.share ?? 0;
  const mean = candidate.visualChange?.mean ?? 0;
  const frameChange = state.observation?.change ?? 0.5;
  if (candidate.interactive && (share >= 0.75 || frameChange <= 0.25)) return true;
  return candidate.displacement === undefined && mean >= 0.75 && share >= 0.5;
}

function scoreCandidate(
  state: ArbiterState,
  scene: ArbiterSceneKind,
  candidate: Candidate,
  index: number,
  hasMacroChange: boolean,
): number {
  const rankPrior = 0.55 / (1 + 0.55 * index);
  const base = weightScore(candidate.weight) + rankPrior;
  if (scene === "settled-view" || scene === "initial-load") {
    const positionBonus = candidate.position === "center" ? 0.18 : 0;
    const changeBoost = candidate.visualChange
      ? candidate.visualChange.mean * 0.4 + candidate.visualChange.share * 0.55
      : 0;
    return base + settledRoleBonus(candidate.role) + positionBonus + changeBoost;
  }
  const frameChange = state.observation?.change ?? 0.5;
  const isNew = candidate.displacement === undefined;
  const meanChange = candidate.visualChange?.mean ?? 0;
  const shareChange = candidate.visualChange?.share ?? 0;
  const isStatic =
    candidate.visualChange !== undefined && meanChange === 0 && candidate.visualChange.peak === 0 &&
    candidate.displacement === 0;
  const shareScale = frameChange === 0 ? Math.min(0.25, meanChange) : Math.min(1, meanChange * 2);
  let score = base + (frameChange === 0 ? settledRoleBonus(candidate.role) : activeRoleBonus(candidate.role));
  if (candidate.overlay && isNew) score += 2.6;
  else if (isNew) score += 0.48;
  score += meanChange * 0.95 + shareChange * shareScale * 1.25 + (candidate.displacement ?? 0) * 0.5;
  if (hasMacroChange && isStatic) score -= 0.7;
  if (candidate.motion) score += 0.35;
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
  if (
    state.transition === "layout" &&
    chosen.displacement === undefined &&
    (chosen.role === "banner" ||
      chosen.overlay ||
      (frameChange >= 0.5 &&
        state.candidates.some((candidate) => (candidate.displacement ?? 0) >= 0.5) &&
        state.priorFocus?.currentIndex === null))
  ) {
    return "CLS_HIJACK";
  }
  if (isIsolatedEdgeMotion(state, chosen)) {
    return "PERIPHERAL_MOTION_DISTRACTION";
  }
  return "NORMAL";
}

/** Estimate focus and hijacks locally using a softmax temperature of 0.65 fitted on 40 reviewed frame pairs. */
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
  const hasMacroChange =
    frameChange >= 0.25 &&
    candidates.some((candidate) => (candidate.visualChange?.mean ?? 0) >= 0.5 || candidate.displacement === undefined);
  const candidateScores = candidates.map((candidate, index) =>
    scoreCandidate(state, scene, candidate, index, hasMacroChange),
  );
  const bestCandidate = Math.max(...candidateScores);
  let noneScore = bestCandidate - 1.5;
  if (scene === "static-or-reflow") noneScore = bestCandidate + 1.2;
  if (scene === "settled-view" && candidates.length >= 2) noneScore = -Infinity;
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
