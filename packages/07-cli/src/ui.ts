import { readyWindowMs, type ArbiterMode, type AuditProgress, type CaptureOptions, type Count, type TimestampMs } from "@pivoi/contracts";

export interface CheckItem {
  label: string;
  detail: string;
  status: "ok" | "missing" | "optional";
  required: boolean;
  hint?: string;
}

export interface CheckReport {
  items: readonly CheckItem[];
  ready: boolean;
  setupHint?: string;
}

export interface TerminalPort {
  readonly isTTY: boolean;
  columns(): Count;
  rows(): Count;
  write(chunk: string): void;
  interval(ms: TimestampMs, callback: () => void): () => void;
  onInterrupt(callback: () => void): () => void;
}

export interface SummaryRow {
  device: string;
  ok: boolean;
  text: string;
}

export interface ProcessUi {
  readonly interactive: boolean;
  start(): void;
  beginDevice(capture: CaptureOptions): void;
  update(capture: CaptureOptions, event: AuditProgress): void;
  finishDevice(device: string, detail: string, ok: boolean): void;
  writing(): void;
  stop(): void;
  signOff(targetUrl: string, mode: ArbiterMode, savedPath: string, rows: readonly SummaryRow[]): string;
}

const canvasWidth = 80;
const canvasHeight = 24;
const contentWidth = 66;
const logo = [
  "    ____   ____ _    __ ____   ____",
  "   / __ \\ /  _/| |  / // __ \\ /  _/",
  "  / /_/ / / /  | | / // / / / / /  ",
  " / ____/_/ /   | |/ // /_/ /_/ /   ",
  "/_/    /___/   |___/ \\____//___/   ",
];
const logoWidth = Math.max(...logo.map((line) => line.length));

type Style = "normal" | "bold" | "dim" | "invert";

interface Cell {
  ch: string;
  style: Style;
}

const styleCodes: Record<Style, string> = {
  normal: "\x1b[0m",
  bold: "\x1b[0;1m",
  dim: "\x1b[0;2m",
  invert: "\x1b[0;7;1m",
};

/** Return true when the terminal supports the 80x24 interactive process view. */
export function supportsProcessUi(terminal?: TerminalPort): boolean {
  return terminal?.isTTY === true && terminal.columns() >= canvasWidth && terminal.rows() >= canvasHeight;
}

function dots(label: string, value: string, width: number): string {
  const gap = Math.max(2, width - label.length - value.length - 2);
  return `${label} ${".".repeat(gap)} `;
}

function asciiBar(ratio: number, width: number): string {
  const inner = Math.max(2, width - 2);
  const clamped = Math.max(0, Math.min(1, ratio));
  const fill = Math.round(clamped * inner);
  return `[${"=".repeat(Math.max(0, fill - 1))}${fill > 0 ? ">" : ""}${" ".repeat(inner - fill)}]`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

function formatSec(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))}s`;
}

function modeTag(mode: ArbiterMode): string {
  return mode === "live" ? "jev-on" : mode === "replay" ? "replay" : "no-jev";
}

function modeBadge(mode: ArbiterMode): string {
  return mode === "live" ? " JEV ON " : mode === "replay" ? " REPLAY " : " JEV OFF ";
}

class Canvas {
  private cells: Cell[] = [];
  private shown: Cell[] | undefined;

  constructor() {
    this.clear();
  }

  clear(): void {
    this.cells = Array.from({ length: canvasWidth * canvasHeight }, () => ({
      ch: " ",
      style: "normal",
    }));
  }

  resetDiff(): void {
    this.shown = undefined;
  }

  put(x: number, y: number, ch: string, style: Style = "normal"): void {
    if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) return;
    this.cells[y * canvasWidth + x] = { ch, style };
  }

  text(x: number, y: number, value: string, style: Style = "normal"): void {
    let cursor = x;
    for (const ch of value) {
      this.put(cursor, y, ch, style);
      cursor++;
    }
  }

  diff(): string {
    let out = "";
    let pen: Style | undefined;
    let writeAt = -1;
    for (const [i, cell] of this.cells.entries()) {
      const prev = this.shown?.[i];
      if (prev && prev.ch === cell.ch && prev.style === cell.style) {
        continue;
      }
      const row = Math.floor(i / canvasWidth) + 1;
      const col = (i % canvasWidth) + 1;
      if (writeAt !== i) out += `\x1b[${row};${col}H`;
      if (pen !== cell.style) {
        out += styleCodes[cell.style];
        pen = cell.style;
      }
      out += cell.ch;
      writeAt = i % canvasWidth === canvasWidth - 1 ? -1 : i + 1;
    }
    this.shown = this.cells.map((cell) => ({ ...cell }));
    return out ? `${out}\x1b[0m` : "";
  }
}

function drawLockup(canvas: Canvas, tag: string): void {
  for (const [index, line] of logo.entries()) {
    canvas.text(0, index, line, "bold");
  }

  const subRule = "─".repeat(Math.max(4, contentWidth - tag.length - 2));
  canvas.text(0, 6, subRule, "dim");
  canvas.text(contentWidth - tag.length, 6, tag, "bold");
}

interface StepView {
  key: string;
  label: string;
  state: "pending" | "active" | "done" | "failed";
  detail: string;
  ratio: number;
}

/** Create the left-aligned process UI using native terminal styling with automatic plain fallback. */
export function createProcessUi(config: {
  url: string;
  mode: ArbiterMode;
  bothDevices: boolean;
  primaryDevice: string;
  replaying?: boolean;
  artifacts?: boolean;
  viewportLabel: string;
  plain: boolean;
  terminal?: TerminalPort | undefined;
}): ProcessUi {
  const terminal = config.terminal;
  let canRender = !config.plain && supportsProcessUi(terminal);
  const canvas = new Canvas();
  const browser: StepView = {
    key: "browser",
    label: config.replaying ? "capture cassette" : "chromium browser",
    state: "pending",
    detail: "pending",
    ratio: 0,
  };
  const steps: StepView[] = [
    browser,
    {
      key: config.primaryDevice,
      label: `${config.primaryDevice} ${config.viewportLabel}`,
      state: "pending",
      detail: "pending",
      ratio: 0,
    },
    ...(config.bothDevices
      ? [{ key: "mobile", label: "mobile 412x839", state: "pending" as const, detail: "pending", ratio: 0 }]
      : []),
    { key: "report", label: config.artifacts ? "report + filmstrip" : "html report", state: "pending", detail: "pending", ratio: 0 },
  ];

  let activeStage = "STARTING";
  let activeDevice = config.primaryDevice;
  let activeTimer = "0.0s";
  let activeStepNumber = 1;
  let active = false;
  let lastCols = 0;
  let lastRows = 0;
  let stopTimer: (() => void) | undefined;
  let stopSignal: (() => void) | undefined;

  const findStep = (device: string): StepView =>
    steps.find((step) => step.key === device) ?? browser;

  function renderFrame(): void {
    if (!active || !terminal) return;
    const cols = terminal.columns();
    const rows = terminal.rows();
    if (cols < canvasWidth || rows < canvasHeight) {
      canRender = false;
      restore();
      return;
    }
    let prefix = "";
    if (cols !== lastCols || rows !== lastRows) {
      prefix = "\x1b[0m\x1b[2J";
      lastCols = cols;
      lastRows = rows;
      canvas.resetDiff();
    }
    canvas.clear();
    drawLockup(canvas, modeTag(config.mode));

    const cmdFlag = config.mode === "live" ? "ON" : config.mode === "replay" ? "replay" : "OFF";
    canvas.text(0, 8, "$", "dim");
    canvas.text(2, 8, truncate(`pivoi ${config.url} --jev-mode=${cmdFlag}`, contentWidth - 2), "bold");

    for (const [index, step] of steps.entries()) {
      const y = 10 + index;
      if (step.state === "active") {
        const bar = asciiBar(step.ratio, 20);
        const prefixText = `${truncate(step.label, 18).padEnd(18)} ${bar} `;
        const rightText = truncate(step.detail, contentWidth - prefixText.length);
        canvas.text(0, y, prefixText, "normal");
        canvas.text(prefixText.length, y, rightText, "bold");
      } else {
        const value = truncate(step.detail, 30);
        const line = dots(step.label, value, contentWidth);
        canvas.text(0, y, line, "dim");
        canvas.text(line.length, y, value, step.state === "pending" ? "dim" : "bold");
      }
    }

    const statusY = 11 + steps.length;
    const badge = ` ${String(activeStepNumber).padStart(2, "0")}/${String(steps.length).padStart(2, "0")} `;
    canvas.text(0, statusY, badge, "invert");
    canvas.text(badge.length + 1, statusY, ` ${activeStage} `, "invert");
    canvas.text(21, statusY, activeDevice.padEnd(8), "dim");
    canvas.text(30, statusY, truncate(activeTimer, 22), "normal");
    const chip = modeBadge(config.mode);
    canvas.text(contentWidth - chip.length, statusY, chip, "invert");
    canvas.text(0, statusY + 2, "ctrl-c abort  ·  --plain raw logs", "dim");

    const frame = prefix + canvas.diff();
    if (frame) terminal.write(frame);
  }

  function restore(): void {
    if (!active || !terminal) return;
    active = false;
    stopTimer?.();
    stopTimer = undefined;
    stopSignal?.();
    stopSignal = undefined;
    terminal.write("\x1b[0m\x1b[2J\x1b[?25h\x1b[?1049l");
  }

  return {
    get interactive() {
      return canRender;
    },
    start() {
      if (!canRender || !terminal || active) return;
      active = true;
      terminal.write("\x1b[?1049h\x1b[?25l");
      stopSignal = terminal.onInterrupt(restore);
      renderFrame();
      stopTimer = terminal.interval(250 as TimestampMs, () => {
        renderFrame();
      });
    },
    beginDevice(capture) {
      const step = findStep(capture.device ?? "desktop");
      step.state = "active";
      step.detail = "launching";
      if (browser.state === "pending") {
        browser.state = "active";
        browser.detail = config.replaying ? "opening" : "launching";
      }
      step.ratio = 0.08;
      activeDevice = capture.device ?? "desktop";
      activeStage = "CAPTURING";
      activeTimer = "0.0s";
      activeStepNumber = Math.max(1, steps.indexOf(step) + 1);
      renderFrame();
    },
    update(capture, event) {
      const step = findStep(capture.device ?? "desktop");
      step.state = "active";
      browser.state = "done";
      browser.detail = "ok";
      if (event.phase === "scoring") {
        activeStage = "SCORING";
        step.ratio = 0.85;
        step.detail = `${event.frames} frames · ${event.endedBy}`;
        activeTimer = `${event.frames} frames`;
      } else {
        const ratio = event.limitMs > 0 ? Math.min(0.78, Math.max(0.1, event.elapsedMs / event.limitMs)) : 0.35;
        step.ratio = event.phase === "ready" ? 0.72 : ratio;
        activeStage = event.phase === "ready" ? "READY" : event.phase === "loading" ? "LOADING" : "CAPTURING";
        activeTimer = `${formatSec(event.elapsedMs)} / ${formatSec(event.limitMs)}`;
        const detail =
          event.phase === "ready"
            ? `ready ${formatSec(readyWindowMs)} tail`
            : event.overlay
              ? `overlay · ${activeTimer}`
              : event.assets
                ? `${event.assets} assets · ${activeTimer}`
                : activeTimer;
        step.detail = detail;
      }
      renderFrame();
    },
    finishDevice(device, detail, ok) {
      const step = findStep(device);
      if (browser.state === "active") {
        browser.state = ok ? "done" : "failed";
        browser.detail = ok ? "ok" : "failed";
      }
      step.state = ok ? "done" : "failed";
      step.ratio = 1;
      step.detail = detail;
      renderFrame();
    },
    writing() {
      const step = findStep("report");
      step.state = "active";
      step.ratio = 0.6;
      step.detail = config.artifacts ? "rendering html + filmstrip" : "rendering html";
      activeStage = "WRITING";
      activeDevice = "report";
      activeStepNumber = steps.length;
      renderFrame();
    },
    stop() {
      restore();
    },
    signOff(targetUrl, mode, savedPath, rows) {
      const bold = "\x1b[1m";
      const dim = "\x1b[2m";
      const reset = "\x1b[0m";
      const tag = modeTag(mode);
      const lines: string[] = [""];
      for (const line of logo) lines.push(`${bold}${line}${reset}`);
      lines.push(`${dim}${tag}${reset}`);
      lines.push("");
      lines.push(`${dim}target${reset}   ${bold}${targetUrl}${reset}`);
      for (const row of rows) {
        lines.push(`${dim}${row.device.padEnd(8)}${reset} ${row.ok ? bold : dim}${row.text}${reset}`);
      }
      lines.push(`${dim}saved${reset}    ${savedPath}`);
      lines.push("");
      return `${lines.join("\n")}\n`;
    },
  };
}

/** Render the left-aligned dependency checklist for pivoi check without custom terminal colors. */
export function renderCheckReport(report: CheckReport, options: { plain: boolean; tty: boolean }): string {
  const styled = options.tty && !options.plain;
  const bold = styled ? "\x1b[1m" : "";
  const dim = styled ? "\x1b[2m" : "";
  const invert = styled ? "\x1b[7;1m" : "[";
  const invertEnd = styled ? "\x1b[0m" : "]";
  const reset = styled ? "\x1b[0m" : "";
  const lines: string[] = [];

  if (styled) {
    lines.push("");
    for (const line of logo) lines.push(`${bold}${line}${reset}`);
    lines.push(`${dim}check ${"─".repeat(Math.max(4, logoWidth - 6))}${reset}`);
    lines.push("");
  } else {
    lines.push("Pivoi · environment check");
  }

  for (const item of report.items) {
    const statusText = item.status === "ok" ? "ok" : item.status === "missing" ? "missing" : "optional";
    const right = `${item.detail} · ${statusText}`;
    const leader = dots(item.label, right, 60);
    const tone = item.status === "missing" ? bold : item.status === "optional" ? dim : "";
    lines.push(`${dim}${leader}${reset}${tone}${right}${reset}`);
    if (item.hint) {
      lines.push(`  ${dim}→ ${item.hint}${reset}`);
    }
  }

  lines.push("");
  if (report.ready) {
    lines.push(`${invert} READY ${invertEnd}  ${dim}run:${reset} ${bold}npx @jimluo/pivoi example.com${reset}`);
  } else {
    const hint = report.setupHint ?? "npx @jimluo/pivoi check --setup";
    lines.push(`${invert} SETUP NEEDED ${invertEnd}  ${dim}run:${reset} ${bold}${hint}${reset}`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}
