import {
  arbiterSchemaVersion,
  arbiterStateSchema,
  errorMessage,
  failure,
  normalizedRatio,
  success,
  timestampMs,
  type ArbiterChoice,
  type ArbiterInput,
  type ArbiterPort,
  type ArbiterState,
  type AuditError,
  type TimestampMs,
} from "@peek/contracts";
import { cassetteKey, readCassette, writeCassette } from "./cassette.ts";
import { jevModel, officialEndpoint, requestChoice } from "./remote.ts";

export { canonicalJson, cassetteKey, readCassette, writeCassette } from "./cassette.ts";
export {
  classifyAttribution,
  formatArbiterPrompt,
  jevModel,
  officialEndpoint,
  requestChoice,
  sceneKind,
  type ArbiterSceneKind,
} from "./remote.ts";

/** Default temperature from the leave-one-site-out calibration. */
export const defaultArbiterTemperature = normalizedRatio(0.65);

function level(value: number) {
  return normalizedRatio(
    value < 0.005 ? 0 : value < 0.05 ? 0.25 : value < 0.2 ? 0.5 : value < 0.5 ? 0.75 : 1,
  );
}
export function stateFor(input: ArbiterInput): ArbiterState {
  const { viewport } = input;
  const priorIndex = input.previousFocus?.selector
    ? input.candidates.slice(0, 8).findIndex((c) => c.selector === input.previousFocus!.selector)
    : -1;
  return arbiterStateSchema.parse({
    transition: input.observation?.beforeBlank ? "initial" : input.transition,
    ...(input.previousFocus && !input.observation?.beforeBlank && input.transition !== "initial"
      ? { priorFocus: {
          label: input.previousFocus.label.replace(/\s+/gu, " ").trim().slice(0, 90) || input.previousFocus.role,
          role: input.previousFocus.role,
          currentIndex: priorIndex < 0 ? null : priorIndex,
          stationary: priorIndex >= 0 &&
            Math.hypot(
              input.candidates[priorIndex]!.point.x - input.previousFocus.point.x,
              input.candidates[priorIndex]!.point.y - input.previousFocus.point.y,
            ) <= 1,
        } }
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

export function ruleChoice(state: ArbiterState): ArbiterChoice {
  const { candidates, transition } = state;
  const banner =
    transition === "layout" ? candidates.findIndex((candidate) => candidate.role === "banner") : -1;
  const motion =
    transition === "motion"
      ? candidates.findIndex((candidate) => candidate.motion && candidate.position === "edge")
      : -1;
  const index = banner >= 0 ? banner : motion >= 0 ? motion : candidates.length ? 0 : null;
  const attribution =
    banner >= 0
      ? "CLS_HIJACK"
      : motion >= 0
        ? "PERIPHERAL_MOTION_DISTRACTION"
        : transition === "skeleton"
          ? "SKELETON_TOPOLOGY_MISMATCH"
          : "NORMAL";
  const confidence = normalizedRatio(index === null ? 1 : 0.82);
  return {
    index,
    confidence,
    attribution,
    tokens: null,
    probabilities: [...candidates, null].map((_, i) =>
      normalizedRatio(i === (index ?? candidates.length) ? confidence : (1 - confidence) / candidates.length),
    ),
  };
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

function calibrate(choice: ArbiterChoice, temperature: number): ArbiterChoice {
  if (temperature === 1) return choice;
  const peak = Math.max(...choice.probabilities);
  const tempered = choice.probabilities.map((p) => (p === peak ? 1 : (p / peak) ** (1 / temperature)));
  const total = tempered.reduce((sum, value) => sum + value, 0);
  const probabilities = tempered.map((p) => normalizedRatio(p / total));
  return {
    ...choice,
    probabilities,
    confidence: probabilities[choice.index ?? probabilities.length - 1] ?? normalizedRatio(0),
  };
}

interface Options {
  directory: string;
  apiKey?: string;
  endpoint?: string;
  modelId?: string;
  record?: boolean;
  timeoutMs?: TimestampMs;
  temperature?: number;
}

export function createArbiter(options: Options): ArbiterPort {
  const temperature = options.temperature ?? 1;
  if (!Number.isFinite(temperature) || temperature <= 0)
    throw Error("Jev temperature must be finite and positive.");
  const modelId = options.modelId ?? jevModel;
  const endpoint = options.endpoint ?? officialEndpoint;
  const origin = endpoint === officialEndpoint ? "live" : "fixture-mock";
  const inflight = new Map<string, Promise<Awaited<ReturnType<ArbiterPort["choose"]>>>>();
  const recorded = new Map<string, ArbiterChoice>();
  return {
    modelId,
    async choose(input, signal) {
      const state = stateFor(input);
      if (signal.aborted) return failure("AUDIT_DEADLINE", "Jev arbitration was cancelled.");
      if (input.mode === "offline" || !state.candidates.length) {
        return success({ choice: constrainAttribution(state, ruleChoice(state)), source: "rule", degradations: [] });
      }
      if (input.mode === "replay") {
        const replay = await readCassette(options.directory, state, modelId);
        return replay.ok
          ? success({
              choice: calibrate(constrainAttribution(state, replay.value.choice), temperature),
              source: "replay",
              degradations: [],
            })
          : replay;
      }
      const key = cassetteKey(state, modelId);
      const persisted = options.record ? recorded.get(key) : undefined;
      if (persisted) {
        return success({ choice: calibrate(constrainAttribution(state, persisted), temperature), source: "live", degradations: [] });
      }
      const pending = inflight.get(key);
      if (pending) return pending;
      const run = (async (): Promise<Awaited<ReturnType<ArbiterPort["choose"]>>> => {
        const degradations: AuditError[] = [];
        try {
          if (!options.apiKey) throw Error("JEV_API_KEY is missing.");
          let choice = await requestChoice(
            state,
            {
              endpoint,
              modelId,
              apiKey: options.apiKey,
              timeoutMs: options.timeoutMs ?? timestampMs(1800),
            },
            signal,
          );
          if (options.record) {
            const saved = await writeCassette(options.directory, {
              schemaVersion: arbiterSchemaVersion,
              modelId,
              state,
              choice,
              origin,
            });
            if (!saved.ok) return saved;
            choice = saved.value.choice;
            recorded.set(key, choice);
          }
          return success({ choice: calibrate(constrainAttribution(state, choice), temperature), source: "live", degradations });
        } catch (error) {
          if (signal.aborted) return failure("AUDIT_DEADLINE", "Jev arbitration was cancelled.");
          if (error instanceof Error && error.name === "TimeoutError") {
            degradations.push({
              code: "JEV_TIMEOUT_FALLBACK_USED",
              message: "The Jev deadline elapsed and rule arbitration completed the frame.",
            });
          }
          degradations.push({
            code: "JEV_UNAVAILABLE_RULE_FALLBACK",
            message: errorMessage(error).slice(0, 230),
          });
          return success({ choice: constrainAttribution(state, ruleChoice(state)), source: "rule", degradations });
        }
      })();
      inflight.set(key, run);
      try {
        return await run;
      } finally {
        inflight.delete(key);
      }
    },
  };
}
