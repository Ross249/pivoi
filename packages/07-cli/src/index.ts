import {
  captureLimitMs,
  errorMessage,
  timestampMs,
  type AuditReportFile,
  type CaptureOptions,
  type DeviceReportEntry,
  type Result,
  type TimeSeriesMetrics,
} from "@pivoi/contracts";
import { runAudit } from "@pivoi/orchestrator";
import { readReport, writeAuditReports } from "@pivoi/reporter";
import { mobileViewport, parseArguments, type RunOptions } from "./args.ts";
import { formatRunFolderName } from "./output-dir.ts";
import { progressPrinter } from "./progress.ts";
import { createProcessUi, renderCheckReport, supportsProcessUi, type CheckReport, type SummaryRow, type TerminalPort } from "./ui.ts";

export { formatRunFolderName };
export type { RunOptions } from "./args.ts";
export type { CheckItem, CheckReport, TerminalPort } from "./ui.ts";
export type ExitCode = 0 | 1 | 2;
type Ports = Parameters<typeof runAudit>[0];

interface Environment {
  version: string;
  directory(options: RunOptions): string;
  ports(options: RunOptions): Ports | Promise<Ports>;
  stdout(value: string): void;
  stderr(value: string): void;
  open(path: string): Promise<Result<true>>;
  check?(setup: boolean): Promise<CheckReport>;
  terminal?: TerminalPort;
  review(options: Extract<ReturnType<typeof parseArguments>, { kind: "review" }>): Promise<ExitCode>;
  verify(suite: "fast" | "full", directory: string | undefined): Promise<ExitCode>;
}

const usage = `Pivoi · Visual attention audit for web pages

Usage
  pivoi <url> [options]
  pivoi check [--setup]
  pivoi diff <baseline> <current>

Examples
  pivoi example.com
  pivoi localhost:3000
  pivoi :5173
  pivoi https://localhost:3000

Options
  --jev-mode=OFF|ON      Use Jev API arbitration (default: OFF)
  --device <mode>        both | desktop | mobile (default: both)
  --viewport <WxH>       Custom viewport, e.g. 1440x900
  --throttle <mode>      none | 4g (default: none)
  --timeout <ms>         Max wait time in ms (default: 60000)
  --out <path>           Output .html file or folder (default: ~/Downloads/pivoi/<time>_<site>-<run-id>.html)
  --artifacts            Also save data/ (report.json, filmstrip, traces) in a folder
  --no-open              Do not open the HTML report automatically
  --plain                Plain text progress output
  -h, --help             Show this help
  -v, --version          Show version

Environment
  export JEV_API_KEY=... Required only when --jev-mode=ON
`;

function exceeded(budgets: RunOptions["budgets"], values: TimeSeriesMetrics): string[] {
  return (Object.keys(budgets) as Array<keyof typeof budgets>).flatMap((metric) => {
    const limit = budgets[metric];
    const value = values[metric];
    return limit !== undefined && (value === null || value > limit)
      ? [`${metric} ${value ?? "unobserved"} (budget ${limit})`]
      : [];
  });
}

function formatMetrics(metrics: TimeSeriesMetrics): string {
  return `TTFA ${metrics.TTFA === null ? "unobserved" : `${Math.round(metrics.TTFA)} ms`} · pCLS ${metrics.pCLS.toFixed(3)} · hijacks ${metrics.hijackCount} · churn ${metrics.churn.toFixed(2)}`;
}

function diffMetrics(baseline: TimeSeriesMetrics, current: TimeSeriesMetrics) {
  return Object.fromEntries(
    (["pCLS", "TTFA", "hijackCount", "churn"] as const).map((metric) => {
      const a = baseline[metric];
      const b = current[metric];
      return [metric, { baseline: a, current: b, delta: a === null || b === null ? null : b - a }];
    }),
  );
}

function diffDeviceEntry(baseline: DeviceReportEntry, current: DeviceReportEntry) {
  if (baseline.status === "ok" && current.status === "ok") {
    return diffMetrics(baseline.report.metrics, current.report.metrics);
  }
  return {
    baseline: baseline.status === "ok" ? "ok" : baseline.error,
    current: current.status === "ok" ? "ok" : current.error,
  };
}

function diffReportFiles(baseline: AuditReportFile, current: AuditReportFile) {
  if (baseline.schemaVersion === "pivoi-report/1" && current.schemaVersion === "pivoi-report/1") {
    return diffMetrics(baseline.metrics, current.metrics);
  }
  if (baseline.schemaVersion === "pivoi-report-bundle/1" && current.schemaVersion === "pivoi-report-bundle/1") {
    return {
      desktop: diffDeviceEntry(baseline.devices.desktop, current.devices.desktop),
      mobile: diffDeviceEntry(baseline.devices.mobile, current.devices.mobile),
    };
  }
  if (baseline.schemaVersion === "pivoi-report/1" && current.schemaVersion === "pivoi-report-bundle/1") {
    const device = baseline.device ?? "desktop";
    const match = current.devices[device];
    if (match.status !== "ok") {
      throw new Error(`Cannot compare ${device} report: current bundle recorded ${match.error.code}.`);
    }
    return diffMetrics(baseline.metrics, match.report.metrics);
  }
  if (baseline.schemaVersion === "pivoi-report-bundle/1" && current.schemaVersion === "pivoi-report/1") {
    const device = current.device ?? "desktop";
    const match = baseline.devices[device];
    if (match.status !== "ok") {
      throw new Error(`Cannot compare ${device} report: baseline bundle recorded ${match.error.code}.`);
    }
    return diffMetrics(match.report.metrics, current.metrics);
  }
  throw new Error("Unsupported report format combination.");
}

export async function main(argv: readonly string[], env: Environment): Promise<ExitCode> {
  try {
    const command = parseArguments(argv);
    if (command.kind === "help") {
      env.stdout(usage);
      return 0;
    }
    if (command.kind === "version") {
      env.stdout(`${env.version}\n`);
      return 0;
    }
    if (command.kind === "check") {
      if (!env.check) throw new Error("Environment check is unavailable.");
      const report = await env.check(command.setup);
      env.stdout(
        renderCheckReport(report, {
          plain: command.plain,
          tty: supportsProcessUi(env.terminal),
        }),
      );
      return report.ready ? 0 : 1;
    }
    if (command.kind === "review") return await env.review(command);
    if (command.kind === "self-verify") return await env.verify(command.suite, command.directory);
    if (command.kind === "diff") {
      const [baseline, current] = await Promise.all([readReport(command.baseline), readReport(command.current)]);
      if (!baseline.ok || !current.ok) {
        throw new Error(!baseline.ok ? baseline.error.message : current.ok ? "" : current.error.message);
      }
      env.stdout(`${JSON.stringify(diffReportFiles(baseline.value, current.value), null, 2)}\n`);
      return 0;
    }
    if (command.kind !== "run") throw new Error("Unrecognized command.");

    const { options } = command;
    const directory = options.directory ?? env.directory(options);
    const ports = await env.ports(options);
    const ui = createProcessUi({
      url: options.capture.url,
      mode: options.mode,
      bothDevices: options.bothDevices,
      primaryDevice: options.capture.device ?? "desktop",
      replaying: options.mode === "replay" && !options.recapture,
      artifacts: options.artifacts,
      viewportLabel: `${options.capture.viewport.width}x${options.capture.viewport.height}`,
      plain: options.plain,
      terminal: env.terminal,
    });

    const auditDevice = async (capture: CaptureOptions) => {
      const device = capture.device ?? "desktop";
      if (ui.interactive) {
        ui.beginDevice(capture);
      } else {
        const status = (text: string) => env.stderr(`[${device}] ${text}\n`);
        status(
          `${options.mode === "replay" && !options.recapture ? "Replaying" : "Starting cold capture"} · ${capture.viewport.width}×${capture.viewport.height}`,
        );
      }
      const plainProgress = progressPrinter(capture, text => env.stderr(`[${device}] ${text}\n`));
      const onProgress: typeof plainProgress = event => {
        if (ui.interactive) ui.update(capture, event);
        if (!ui.interactive) plainProgress(event);
      };
      const result = await runAudit(
        ports,
        capture,
        options.mode,
        timestampMs(captureLimitMs(capture) + (options.saliency === "heuristic" ? 15_000 : 65_000)),
        onProgress,
      );
      if (ui.interactive) {
        ui.finishDevice(
          device,
          result.report.ok ? `done (${result.report.value.frames.length} frames)` : result.report.error.code,
          result.report.ok,
        );
      }
      return result;
    };

    let primary: Awaited<ReturnType<typeof auditDevice>>;
    let mobile: Awaited<ReturnType<typeof auditDevice>> | undefined;
    let saved: Result<string>;
    try {
      ui.start();
      primary = await auditDevice(options.capture);
      mobile = options.bothDevices
        ? await auditDevice({ ...options.capture, device: "mobile", viewport: mobileViewport })
        : undefined;
      if (ui.interactive) ui.writing();
      saved = await writeAuditReports(directory, primary, mobile, { artifacts: options.artifacts });
    } finally {
      ui.stop();
    }

    if (!saved.ok) throw new Error(`${saved.error.code} ${saved.error.message}`);

    let code: ExitCode = 0;
    const summaryRows: SummaryRow[] = [];
    for (const [device, audit] of [
      [options.capture.device ?? "desktop", primary],
      ["mobile", mobile],
    ] as const) {
      if (!audit) continue;
      if (!audit.report.ok) {
        summaryRows.push({ device, ok: false, text: `${audit.report.error.code} ${audit.report.error.message}` });
        if (!ui.interactive) env.stderr(`[${device}] ${audit.report.error.code} ${audit.report.error.message}\n`);
        code = 1;
        continue;
      }
      const { metrics } = audit.report.value;
      const line = formatMetrics(metrics);
      const limits = exceeded(options.budgets, metrics);
      summaryRows.push({
        device,
        ok: limits.length === 0,
        text: limits.length ? `${line} · budget exceeded` : line,
      });
      if (!ui.interactive) env.stdout(`[${device}] ${line}\n`);
      if (limits.length) {
        env.stderr(`[${device}] Budget exceeded · ${limits.join(" · ")}\n`);
        if (!code) code = 2;
      }
    }

    const hasReport = primary.report.ok || mobile?.report.ok === true;
    const outputFile = saved.value;
    if (ui.interactive) {
      env.stdout(ui.signOff(options.capture.url, options.mode, outputFile, summaryRows));
    } else {
      env.stdout(`pivoi wrote ${saved.value}\n`);
    }

    if (options.open && hasReport) {
      const result = await env.open(outputFile);
      if (!result.ok) {
        env.stderr(`${result.error.message}\n`);
        if (code === 0) return 1;
      }
    }
    return code;
  } catch (error) {
    env.stderr(`${errorMessage(error)}\n`);
    return 1;
  }
}
