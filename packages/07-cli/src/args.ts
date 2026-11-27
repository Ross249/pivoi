import {
  captureOptionsSchema,
  defaultMaxWaitForLoadMs,
  deviceSchema,
  isLoopbackHost,
  score,
  timestampMs,
  viewportSchema,
  type ArbiterMode,
  type CaptureOptions,
  type SaliencyModel,
  type Score,
  type TimestampMs,
} from "@pivoi/contracts";

export const mobileViewport = viewportSchema.parse({ width: 412, height: 839 });

type RequestedSaliency = SaliencyModel | "auto";

export interface RunOptions {
  capture: CaptureOptions;
  bothDevices: boolean;
  mode: ArbiterMode;
  saliency: RequestedSaliency;
  model: string | undefined;
  directory: string | undefined;
  artifacts: boolean;
  cassettes: string | undefined;
  record: boolean;
  recapture: boolean;
  filterTailNoise: boolean;
  attentionDecay: boolean;
  open: boolean;
  plain: boolean;
  budgets: {
    pCLS: Score | undefined;
    TTFA: TimestampMs | undefined;
    hijackCount: Score | undefined;
    churn: Score | undefined;
  };
}

export type Command =
  | { kind: "help" | "version" }
  | { kind: "check"; setup: boolean; plain: boolean }
  | { kind: "run"; options: RunOptions }
  | {
      kind: "review";
      bundle: boolean;
      annotations: string | undefined;
      corpus: string | undefined;
      out: string | undefined;
      port: number;
      open: boolean;
    }
  | { kind: "diff"; baseline: string; current: string }
  | { kind: "self-verify"; suite: "fast" | "full"; directory: string | undefined };

const values = new Set([
  "viewport",
  "device",
  "throttle",
  "jev-mode",
  "out",
  "cassettes",
  "saliency",
  "model",
  "timeout",
  "max-wait-for-fcp",
  "max-wait-for-load",
  "quiet-window",
  "wait-hidden",
  "wait-for",
  "max-pcls",
  "max-ttfa",
  "max-hijacks",
  "max-churn",
  "suite",
  "port",
  "corpus",
  "annotations",
]);
const booleans = new Set([
  "offline-jev",
  "record",
  "recapture",
  "filter-tail-noise",
  "no-filter-tail-noise",
  "attention-decay",
  "open",
  "no-open",
  "artifacts",
  "bundle",
  "plain",
  "setup",
]);

const portOnlyPattern = /^:\d{1,5}(?:[/?#].*)?$/u;
const explicitLoopbackPattern =
  /^(?:(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/iu;
const domainHostPattern =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:[/?#].*)?$/iu;

export function normalizeTargetUrl(raw: string): string | undefined {
  if (!raw || raw.startsWith("-")) return undefined;
  if (/^https?:\/\//iu.test(raw)) return raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) return undefined;
  if (portOnlyPattern.test(raw)) {
    const candidate = `http://localhost${raw}`;
    return URL.canParse(candidate) ? new URL(candidate).href : undefined;
  }
  if (explicitLoopbackPattern.test(raw)) {
    const candidate = `http://${raw}`;
    if (!URL.canParse(candidate)) return undefined;
    const parsed = new URL(candidate);
    return isLoopbackHost(parsed.hostname) ? parsed.href : undefined;
  }
  if (domainHostPattern.test(raw)) {
    const httpsCandidate = `https://${raw}`;
    return URL.canParse(httpsCandidate) ? new URL(httpsCandidate).href : undefined;
  }
  return undefined;
}

function parseJevMode(raw: string | undefined): ArbiterMode {
  if (raw === undefined) return "offline";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "offline") return "offline";
  if (normalized === "on" || normalized === "live") return "live";
  if (normalized === "replay") return "replay";
  throw new Error(`Invalid --jev-mode value ${raw}. Use ON or OFF.`);
}

function number(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value) || !Number.isFinite(Number(value))) {
    throw new Error(`Expected a finite nonnegative number, received ${value}.`);
  }
  return Number(value);
}

function optionalBudget<T>(value: string | undefined, parse: (value: unknown) => T): T | undefined {
  return value === undefined ? undefined : parse(number(value));
}

export function parseArguments(argv: readonly string[]): Command {
  if (!argv.length || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    return { kind: "help" };
  }
  if (argv.length === 1 && ["--version", "-v"].includes(argv[0] ?? "")) return { kind: "version" };
  const input = [...argv];
  const first = input[0] ?? "";
  const aliases = ["run", "check", "diff", "self-verify", "review"];
  const kind = aliases.includes(first)
    ? input.shift()
    : normalizeTargetUrl(first) !== undefined
      ? "run"
      : undefined;
  if (!kind) throw new Error(`Unknown command ${first}. Run pivoi --help.`);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  while (input.length) {
    const argument = input.shift() ?? "";
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    const separator = argument.indexOf("=");
    const flag = argument.slice(2, separator === -1 ? undefined : separator);
    if (flags.has(flag)) throw new Error(`Duplicate option --${flag}.`);
    if (booleans.has(flag) && separator === -1) {
      flags.set(flag, "true");
      continue;
    }
    if (!values.has(flag)) throw new Error(`Unknown option --${flag}.`);
    const value = separator === -1 ? input.shift() : argument.slice(separator + 1);
    if (!value || (separator === -1 && value.startsWith("--"))) {
      throw new Error(`Missing value for --${flag}.`);
    }
    flags.set(flag, value);
  }
  if (kind === "check") {
    const allowed = ["setup", "plain"];
    if (positional.length || [...flags.keys()].some((key) => !allowed.includes(key))) {
      throw new Error("Usage: pivoi check [--setup] [--plain]");
    }
    return {
      kind,
      setup: flags.has("setup"),
      plain: flags.has("plain"),
    };
  }
  if (flags.has("setup")) {
    throw new Error("Use --setup with pivoi check.");
  }
  if (kind === "review") {
    const bundle = flags.has("bundle");
    const allowed = bundle
      ? ["bundle", "out", "open", "no-open", "corpus", "annotations"]
      : ["port", "open", "no-open", "corpus", "annotations"];
    if (
      positional.length ||
      [...flags.keys()].some((k) => !allowed.includes(k)) ||
      (flags.has("open") && flags.has("no-open"))
    ) {
      throw new Error("Usage: pivoi review [--port N] or pivoi review --bundle [--out FILE]");
    }
    const port = number(flags.get("port"), 4173) ?? 4173;
    if (!Number.isSafeInteger(port) || port > 65535) throw new Error("Invalid review port.");
    return {
      kind,
      bundle,
      annotations: flags.get("annotations"),
      corpus: flags.get("corpus"),
      out: flags.get("out"),
      port,
      open: flags.has("open") || (!flags.has("no-open") && !bundle && process.stdout.isTTY === true),
    };
  }
  if (flags.has("port") || flags.has("bundle") || flags.has("corpus") || flags.has("annotations")) {
    throw new Error("Use --port, --bundle, --corpus and --annotations with pivoi review.");
  }
  if (kind === "diff") {
    const [baseline, current] = positional;
    if (positional.length !== 2 || !baseline || !current || flags.size) {
      throw new Error("Usage: pivoi diff <baseline> <current>");
    }
    return { kind, baseline, current };
  }
  if (kind === "self-verify") {
    const suite = flags.get("suite") ?? "fast";
    if (
      positional.length ||
      [...flags.keys()].some((flag) => flag !== "suite" && flag !== "out") ||
      (suite !== "fast" && suite !== "full")
    ) {
      throw new Error("Usage: pivoi self-verify [--suite fast|full] [--out directory]");
    }
    return { kind, suite, directory: flags.get("out") };
  }

  const [rawUrl] = positional;
  const url = rawUrl ? normalizeTargetUrl(rawUrl) : undefined;
  if (!url || positional.length !== 1 || flags.has("suite")) {
    throw new Error("Usage: pivoi <url> [options]");
  }
  const requestedDevice = flags.get("device") ?? (flags.has("viewport") ? "desktop" : "both");
  const bothDevices = requestedDevice === "both";
  const device = bothDevices ? "desktop" : deviceSchema.parse(requestedDevice);
  const dimensions = /^(\d+)x(\d+)$/iu.exec(
    flags.get("viewport") ?? (device === "mobile" ? `${mobileViewport.width}x${mobileViewport.height}` : "1440x900"),
  );
  if (!dimensions) throw new Error("Viewport must be WIDTHxHEIGHT, for example 1440x900.");
  const mode = parseJevMode(flags.get("jev-mode"));
  if (flags.has("offline-jev") && flags.has("jev-mode") && mode !== "offline") {
    throw new Error("Conflicting Jev modes.");
  }
  if (flags.has("open") && flags.has("no-open")) throw new Error("Conflicting report opening options.");
  if (flags.has("filter-tail-noise") && flags.has("no-filter-tail-noise")) {
    throw new Error("Conflicting tail noise filter options.");
  }
  if (flags.has("record") && mode !== "live") throw new Error("--record requires --jev-mode=ON.");
  if (flags.has("recapture") && mode !== "replay") throw new Error("--recapture requires --jev-mode replay.");
  const explicitSaliency = flags.get("saliency");
  if (
    explicitSaliency !== undefined &&
    explicitSaliency !== "sum" &&
    explicitSaliency !== "umsi" &&
    explicitSaliency !== "heuristic"
  ) {
    throw new Error("Choose sum, umsi, or heuristic saliency.");
  }
  const saliency: RequestedSaliency = explicitSaliency ?? (flags.has("model") ? "sum" : "auto");
  if (saliency === "heuristic" && flags.has("model")) {
    throw new Error("--model requires SUM or UMSI++ saliency.");
  }
  const maxHijacks = number(flags.get("max-hijacks"));
  if (maxHijacks !== undefined && !Number.isSafeInteger(maxHijacks)) {
    throw new Error("--max-hijacks requires an integer.");
  }
  const throttle = flags.get("throttle") ?? "none";
  const timeoutMs = number(flags.get("timeout"));
  const maxWaitForLoadMs = number(flags.get("max-wait-for-load"));
  const maxWaitForFcpMs = number(flags.get("max-wait-for-fcp"));
  const defaultQuiet = Math.min(1150, timeoutMs ?? maxWaitForLoadMs ?? defaultMaxWaitForLoadMs);
  const hidden = flags.get("wait-hidden");
  const visible = flags.get("wait-for");
  if (hidden && visible) throw new Error("Choose one readiness signal: --wait-hidden or --wait-for.");
  const directory = flags.get("out");
  const artifacts = flags.has("artifacts");
  if (artifacts && directory && /\.html?$/iu.test(directory)) {
    throw new Error("--artifacts requires a directory path for --out, not an .html file.");
  }
  return {
    kind: "run",
    options: {
      bothDevices,
      capture: captureOptionsSchema.parse({
        url,
        device,
        viewport: { width: Number(dimensions[1]), height: Number(dimensions[2]) },
        throttle,
        quietMs: number(flags.get("quiet-window"), defaultQuiet),
        timeoutMs,
        maxWaitForLoadMs,
        maxWaitForFcpMs,
        ...(hidden || visible ? { wait: { state: hidden ? "hidden" : "visible", selector: hidden ?? visible } } : {}),
      }),
      mode,
      saliency,
      model: flags.get("model"),
      directory,
      artifacts,
      cassettes: flags.get("cassettes"),
      record: flags.has("record"),
      recapture: flags.has("recapture"),
      filterTailNoise: !flags.has("no-filter-tail-noise"),
      attentionDecay: flags.has("attention-decay"),
      open: flags.has("open") || (!flags.has("no-open") && process.stdout.isTTY === true),
      plain: flags.has("plain"),
      budgets: {
        pCLS: optionalBudget(flags.get("max-pcls"), score),
        TTFA: optionalBudget(flags.get("max-ttfa"), timestampMs),
        hijackCount: maxHijacks === undefined ? undefined : score(maxHijacks),
        churn: optionalBudget(flags.get("max-churn"), score),
      },
    },
  };
}
