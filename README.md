# Pivoi

Cold-start visual attention auditing for web pages. Pivoi captures first-screen loading in Chromium, aligns visual changes and layout shifts with visible DOM elements, and saves a self-contained offline HTML report.

## Quick Start

Requires Node.js >= 20.12.

Check dependencies and install Chromium.

```sh
npx @jimluo/pivoi check --setup
```

To use the neural SUM model, run `npx @jimluo/pivoi check --setup --with-model` once. This opt-in downloads the pinned 213 MB FP32 release, verifies both SHA-256 checksums, and installs the 231 MB graph in the user cache. On the 40 reviewed golden pairs, local SUM arbitration reaches 90% Top-1 agreement (target >= 82%), 100% hijack recall (target >= 90%), 85.7% hijack precision, 3.0% false positive rate, and 0.099 ECE. Run `pivoi check` to see the active path and ONNX runtime status. [Model release and benchmarks](https://github.com/Ross249/pivoi/releases/tag/models-sum-ui-03b6eb88-fp32)

Audits run model inference offline. Model lookup uses `--model <file>`, `PIVOI_SUM_ONNX`, the source checkout’s `.cache/pivoi-models/sum-ui.onnx`, then the user cache under `${XDG_CACHE_HOME:-~/.cache}/pivoi/models` (`%LOCALAPPDATA%/pivoi/models` on Windows). Use `--saliency heuristic` to select the built-in model.

Audit a website or local dev server.

```sh
npx @jimluo/pivoi example.com
npx @jimluo/pivoi localhost:3000
npx @jimluo/pivoi :5173
npx @jimluo/pivoi https://localhost:3000
```

Loopback targets (`localhost`, `*.localhost`, `127.x.x.x`, `[::1]`, `0.0.0.0`, and `:port` shorthand) bypass system proxies, accept self-signed local HTTPS certificates, and ignore persistent dev-server HMR/SSE connections during network quiet detection.

For a global installation, run these commands.

```sh
npm install -g @jimluo/pivoi
pivoi check --setup
pivoi example.com
```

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

By default, each run saves one offline HTML report in `~/Downloads/pivoi/` (combining desktop and mobile in the same viewer):

```text
~/Downloads/pivoi/2026-11-27_10-12-19_example.com-<id>.html
```

Single-device runs add `_desktop` or `_mobile`. Pass `--out <path>` to choose a custom file or folder.

Add `--artifacts` to save a folder with raw data alongside `report.html`:

- `report.html` — interactive desktop + mobile viewer
- `data/report.json` — metrics (`TTFA`, `pCLS`, `hijacks`, `churn`, `AHI`, `H(t)`)
- `data/scanpath-filmstrip.png` — keyframe strip with gaze overlay
- `data/*statechart.mmd` & `data/*state-trace.jsonl` — capture state traces

HTML and JSON both use `pivoi-report/3`. Each successful device report includes the captured frames, DOM evidence and diagnostic findings. The Studio inspector links each finding to its frame and shows the affected element, the suspected cause and a suggested fix. Regenerate older reports with the current CLI.

## For scripts and coding agents

```sh
pivoi :5173 --device desktop --format json --artifacts --no-open
pivoi diff before/report.html after/report.html --format md
```

JSON audits write a single `pivoi-summary/1` object to stdout. It contains per-device metrics, budget failures, degradations, up to five findings and the report location. With `--artifacts`, the summary also includes paths to the report JSON and filmstrip. Progress goes to stderr.

Configure an MCP client to launch `pivoi` with the argument `mcp` using stdio. Use `pivoi_audit` to capture a URL, `pivoi_inspect_frame` to inspect one frame, and `pivoi_diff` to compare device metrics and findings between captures. Both diff interfaces accept HTML files, JSON reports and audit folders containing `report.html`.

MCP limits each tool result to 6,400 UTF-8 bytes. If an audit URL or artifact paths exceed the preview budget, a `kind: "compact"` result includes device metrics, counts and exact artifact paths. Open `reportJsonPath` for the full URL and evidence. When space permits only one path, the result retains the JSON path. A `kind: "artifact"` result contains just the exit code and JSON path. If even that path exceeds the budget, the tool returns the error `MCP_RESULT_TOO_LARGE`.

Exit codes: `0` pass, `1` error, `2` budget exceeded.

## Development

```sh
bun install --frozen-lockfile
bun run build
bun run pivoi check --setup
bun run setup:formal
bun run verify:full
```
