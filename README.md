# Pivoi

Cold-start visual attention auditing for web pages. Pivoi captures first-screen loading in Chromium, aligns visual changes and layout shifts with visible DOM elements, and saves a self-contained offline HTML report.

## Quick Start

Requires Node.js >= 20.12.

Check dependencies and install Chromium.

```sh
npx @jimluo/pivoi check --setup
```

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

By default, Pivoi runs completely locally (`--jev-mode=OFF`) using built-in saliency and local focus/hijack estimation. No API key is needed.

To enable live [TypeSafe System One (Jev)](https://docs.typesafe.ai/api/system-one) arbitration, export your key first and pass `--jev-mode=ON`.

```sh
export JEV_API_KEY="your-api-key"
npx @jimluo/pivoi example.com --jev-mode=ON
```

## Commands

```sh
pivoi <url> [options]                     Audit a page (desktop + mobile by default)
pivoi check [--setup]                     Check dependencies and install Chromium
pivoi diff <baseline> <current>           Compare two reports (.html, folder, or .json)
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

HTML and JSON use one `pivoi-report/2` contract: `devices` contains desktop and/or mobile success or error entries, with matching `summary` entries. The HTML embeds the complete report in a single `#data` payload, including DOM evidence. Older report and annotation formats are rejected; regenerate them with the current CLI. Corpus manifests must select a device explicitly.

`pivoi diff` accepts `.html` reports, audit folders (reads `report.html`), or `.json` files.

Exit codes: `0` pass, `1` error, `2` budget exceeded.

## Development

```sh
bun install --frozen-lockfile
bun run build
bun run pivoi check --setup
bun run setup:formal
bun run verify:full
```
