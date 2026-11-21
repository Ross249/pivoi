import { captureLimitMs, errorMessage, timestampMs, type Result, type TimeSeriesMetrics } from "@peek/contracts";
import { runAudit } from "@peek/orchestrator";
import { readReport, writeFailure, writeReport } from "@peek/reporter";
import { parseArguments, type RunOptions } from "./args.ts";
import { progressPrinter } from "./progress.ts";

export type { RunOptions } from "./args.ts";
export type ExitCode = 0 | 1 | 2;
type Ports = Parameters<typeof runAudit>[0];

interface Environment {
  version: string;
  directory(): string;
  ports(options: RunOptions): Ports;
  stdout(value: string): void;
  stderr(value: string): void;
  open(path: string): Promise<Result<true>>;
  review(options: Extract<ReturnType<typeof parseArguments>, {kind:"review"}>): Promise<ExitCode>;
  verify(suite: "fast" | "full", directory: string | undefined): Promise<ExitCode>;
}

const usage = `peek · Cold-start visual attention audit

Usage
  peek run <url> [options]
  peek diff <baseline.json> <current.json>
  peek review [--corpus DIRECTORY] [--port 4173] [--no-open]
  peek review --annotations REVIEWED.jsonl [--port 4173]
  peek review --bundle [--annotations REVIEWED.jsonl] [--corpus DIRECTORY] [--out review.html]
  peek self-verify [--suite fast|full] [--out directory]

Run options
  --viewport WIDTHxHEIGHT    Chromium viewport (default 1440x900)
  --device desktop|mobile    Desktop Chromium or Pixel 7 mobile emulation (412x839)
  --throttle none|4g         Network and CPU profile (default none)
  --jev-mode offline|live|replay
  --saliency sum|umsi|heuristic
  --model FILE               Local ONNX graph for the selected model
  --cassettes DIRECTORY      Capture and Jev recordings directory
  --record                   Save capture and validated live Jev responses
  --recapture                In replay mode, fetch the site (Jev still replays)
  --quiet-window MS          Activity-free window (default 1150)
  --timeout MS               Hard capture limit, 500–120000 (default 8000, 12000 on 4g;
                             active loaders/scene downloads can extend the default to 60000)
  --wait-hidden SELECTOR     Observe a visible loader until it disappears
  --wait-for SELECTOR        Observe until a matching element becomes visible
                             After readiness, capture 3s of scene activity within the limit
  --out DIRECTORY            Report output directory
  --open | --no-open         Open the HTML report (default on interactive terminals)
  --max-pcls N --max-ttfa MS --max-hijacks N --max-churn N

Exit status
  0  Success
  1  Input, runtime, or verification failure
  2  A report was written and a requested metric budget was exceeded
`;

function exceeded(budgets: RunOptions["budgets"], values: TimeSeriesMetrics): string[] {
  return (Object.keys(budgets) as Array<keyof typeof budgets>).flatMap(metric => {
    const limit = budgets[metric];
    const value = values[metric];
    return limit !== undefined && (value === null || value > limit)
      ? [`${metric} ${value ?? "unobserved"} (budget ${limit})`] : [];
  });
}

export async function main(argv: readonly string[], env: Environment): Promise<ExitCode> {
  try {
    const command = parseArguments(argv);
    if (command.kind === "help") { env.stdout(usage); return 0; }
    if (command.kind === "version") { env.stdout(`${env.version}\n`); return 0; }
    if (command.kind === "review") return await env.review(command);
    if (command.kind === "self-verify") return await env.verify(command.suite, command.directory);
    if (command.kind === "diff") {
      const [baseline, current] = await Promise.all([readReport(command.baseline), readReport(command.current)]);
      if (!baseline.ok || !current.ok) throw Error(!baseline.ok ? baseline.error.message : current.ok ? "" : current.error.message);
      const diff = (["pCLS", "TTFA", "hijackCount", "churn"] as const).map(metric => {
        const a = baseline.value.metrics[metric], b = current.value.metrics[metric];
        return [metric, { baseline: a, current: b, delta: a === null || b === null ? null : b - a }];
      });
      env.stdout(JSON.stringify(Object.fromEntries(diff), null, 2) + "\n");
      return 0;
    }
    if (command.kind !== "run") throw Error("Unrecognized command.");
    const { options } = command;
    const directory = options.directory ?? env.directory();
    const status = (text: string) => env.stderr(`[peek] ${text}\n`);
    status(`${options.mode === "replay" && !options.recapture ? "Replaying" : "Starting cold capture"} · ${options.capture.viewport.width}×${options.capture.viewport.height}`);
    const audit = await runAudit(env.ports(options), options.capture, options.mode,
      timestampMs(captureLimitMs(options.capture) + (options.saliency === "heuristic" ? 15_000 : 65_000)),
      progressPrinter(options.capture, status));
    if (!audit.report.ok) {
      const diagnostic = await writeFailure(directory, audit.report.error, audit.trace);
      if (!diagnostic.ok) env.stderr(`${diagnostic.error.code} ${diagnostic.error.message}\n`);
      env.stderr(`${audit.report.error.code} ${audit.report.error.message}\n`);
      return 1;
    }
    const saved = await writeReport(directory, audit.report.value, audit.trace);
    if (!saved.ok) throw Error(`${saved.error.code} ${saved.error.message}`);
    const { metrics } = audit.report.value;
    env.stdout(`peek wrote ${saved.value}\n`);
    env.stdout(`TTFA ${metrics.TTFA === null ? "unobserved" : `${Math.round(metrics.TTFA)} ms`} · pCLS ${metrics.pCLS.toFixed(3)} · hijacks ${metrics.hijackCount} · churn ${metrics.churn.toFixed(2)}\n`);
    const limits = exceeded(options.budgets, metrics);
    if (limits.length) env.stderr(`Budget exceeded · ${limits.join(" · ")}\n`);
    if (options.open) {
      const result = await env.open(saved.value);
      if (!result.ok) {
        env.stderr(`${result.error.message}\n`);
        if (!limits.length) return 1;
      }
    }
    return limits.length ? 2 : 0;
  } catch (error) {
    env.stderr(`${errorMessage(error)}\n`);
    return 1;
  }
}
