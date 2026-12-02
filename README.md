# Pivoi

Pivoi records a page loading in Chromium and shows which elements are likely to draw attention as the layout changes.

## Quick Start

Requires Node.js >= 20.12.

Install Chromium, then audit a website or local dev server.

```sh
npx @jimluo/pivoi check --setup
npx @jimluo/pivoi example.com
npx @jimluo/pivoi :5173
```

For a global install, run `npm install -g @jimluo/pivoi` and use `pivoi` for the commands below.

The optional SUM model runs locally. Install it with `npx @jimluo/pivoi check --setup --with-model` (213 MB download), or select a local graph with `--model <file>`. Use `--saliency heuristic` for the built-in model. [Model release and benchmarks](https://github.com/Ross249/pivoi/releases/tag/models-sum-ui-03b6eb88-fp32)

## Jev Mode (`--jev-mode=OFF|ON`)

By default, Pivoi runs completely locally (`--jev-mode=OFF`) using the available saliency model and local focus/hijack estimation. No API key is needed.

To enable live [TypeSafe System One (Jev)](https://docs.typesafe.ai/api/system-one) arbitration, export your key first and pass `--jev-mode=ON`.

```sh
export JEV_API_KEY="your-api-key"
npx @jimluo/pivoi example.com --jev-mode=ON
```

## Commands

```sh
pivoi <url> [options]                     Audit a page (desktop + mobile by default)
pivoi check [--setup [--with-model]]      Check dependencies, optionally install Chromium and SUM
pivoi diff <baseline> <current>           Compare two reports (.html, folder, or .json)
pivoi mcp                                 Serve audit tools over MCP stdio
pivoi --help                              Show help
```

## Options

| Option | Description |
| --- | --- |
| `--jev-mode=OFF\|ON` | Enable or disable Jev API arbitration (default: `OFF`) |
| `--device <mode>` | `both` (default), `desktop`, or `mobile` |
| `--viewport <WxH>` | Custom viewport size, e.g. `1440x900` |
| `--throttle <mode>` | Network/CPU profile: `none` (default) or `4g` |
| `--timeout <ms>` | Hard capture timeout in ms (default: `60000`) |
| `--out <path>` | Output `.html` file or folder (default: `~/Downloads/pivoi/`) |
| `--format human\|json\|md` | Select the audit or diff output format |
| `--artifacts` | Save a folder with `report.html` plus raw `data/` files |
| `--no-open` | Do not open the HTML report automatically |
| `--plain` | Plain text progress output (no interactive terminal UI) |
| `-h, --help` | Show help |
| `-v, --version` | Show version |

## Output

Open the offline HTML report in `~/Downloads/pivoi/` to review desktop and mobile captures.

- **Candidates** — Hover or focus a candidate to highlight it in the frame. Click to pin it.
- **Diagnostics** — Click a finding title to see its frame, or **Copy fix prompt** to copy instructions for your agent.

Add `--artifacts` to save `data/report.json` (`pivoi-report/3`), `data/scanpath-filmstrip.png` and the capture traces alongside `report.html`.

## For scripts and coding agents

```sh
pivoi :5173 --device desktop --format json --artifacts --no-open
pivoi diff before/report.html after/report.html --format md
```

JSON audits write a `pivoi-summary/1` object to stdout with per-device metrics, budget failures, degradations, the top findings and the report path. Progress goes to stderr.

Run `pivoi mcp` as a stdio server to use `pivoi_audit`, `pivoi_inspect_frame` and `pivoi_diff`. MCP responses are capped at 6,400 bytes. Open the audit’s `reportJsonPath` for the full evidence.

Exit codes: `0` pass, `1` error, `2` budget exceeded.

## Development

```sh
bun install --frozen-lockfile
bun run build
bun run pivoi check --setup
bun run setup:formal
bun run verify:full
```
