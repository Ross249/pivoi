import {
  arbiterStateSchema,
  normalizedRatio,
  type ArbiterChoice,
  type ArbiterInput,
  type ArbiterState,
} from "@pivoi/contracts";

function level(value: number) {
  return normalizedRatio(
    value < 0.005 ? 0 : value < 0.05 ? 0.25 : value < 0.2 ? 0.5 : value < 0.5 ? 0.75 : 1,
  );
}

/** Quantize grounded candidates and frame motion into a compact arbiter state. */
export function stateFor(input: ArbiterInput): ArbiterState {
  const { viewport } = input;
  const priorSelector = input.previousFocus?.selector;
  const priorIndex = priorSelector
    ? input.candidates.slice(0, 8).findIndex((c) => c.selector === priorSelector)
    : -1;
  const matchedPrior = priorIndex >= 0 ? input.candidates[priorIndex] : undefined;
  return arbiterStateSchema.parse({
    transition: input.observation?.beforeBlank ? "initial" : input.transition,
    ...(input.previousFocus && !input.observation?.beforeBlank && input.transition !== "initial"
      ? {
          priorFocus: {
            label: input.previousFocus.label.replace(/\s+/gu, " ").trim().slice(0, 90) || input.previousFocus.role,
            role: input.previousFocus.role,
            currentIndex: priorIndex < 0 ? null : priorIndex,
            stationary:
              matchedPrior !== undefined &&
              Math.hypot(
                matchedPrior.point.x - input.previousFocus.point.x,
                matchedPrior.point.y - input.previousFocus.point.y,
              ) <= 1,
          },
        }
      : {}),
    ...(input.observation
      ? {
          observation: {
            beforeBlank: input.observation.beforeBlank,
            change: level(input.observation.change),
            peak: level(input.observation.peak),
          },
        }
      : {}),
    candidates: input.candidates.slice(0, 8).map((candidate) => ({
      label: candidate.label.replace(/\s+/gu, " ").trim().slice(0, 90) || candidate.role,
      role: candidate.role,
      position:
        (candidate.point.x < viewport.width * 0.22 || candidate.point.x > viewport.width * 0.78) &&
        (candidate.point.y < viewport.height * 0.24 || candidate.point.y > viewport.height * 0.76)
          ? "edge"
          : "center",
      weight: candidate.saliency >= 0.72 ? "strong" : candidate.saliency >= 0.49 ? "moderate" : "weak",
      motion: candidate.motion >= 0.22,
      interactive: candidate.interactive,
      overlay: Boolean(candidate.isOpaqueOverlay),
      ...(candidate.visualChange
        ? {
            visualChange: {
              mean: level(candidate.visualChange.mean),
              peak: level(candidate.visualChange.peak),
              share: level(candidate.visualChange.share),
              changedArea: level(candidate.visualChange.changedArea),
            },
          }
        : {}),
      ...(candidate.prevRect && !input.observation?.beforeBlank && input.transition !== "initial"
        ? {
            displacement: level(
              Math.hypot(candidate.rect.x - candidate.prevRect.x, candidate.rect.y - candidate.prevRect.y) /
                Math.hypot(viewport.width, viewport.height),
            ),
          }
        : {}),
    })),
  });
}

/** Reject impossible diversions on initial/blank/unfocused frames or stationary unchanged focus. */
export function constrainAttribution(state: ArbiterState, choice: ArbiterChoice): ArbiterChoice {
  if (state.transition === "initial" || state.observation?.beforeBlank || choice.index === null) {
    return choice.attribution === "NORMAL" ? choice : { ...choice, attribution: "NORMAL" };
  }
  if (
    state.priorFocus?.currentIndex === choice.index &&
    state.priorFocus.stationary &&
    state.candidates[choice.index]?.displacement === 0 &&
    choice.attribution !== "SKELETON_TOPOLOGY_MISMATCH"
  ) {
    return { ...choice, attribution: "NORMAL" };
  }
  return choice;
}
