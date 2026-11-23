# Pivoi

Cold-start visual attention auditing for web pages. Pivoi captures first-screen loading in Chromium, aligns visual changes and layout shifts with visible DOM elements, and generates an offline HTML report and scanpath filmstrip.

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
pivoi diff <baseline.json> <current.json> Compare metrics between two audits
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
| `--out <dir>` | Report output directory (default: `~/Downloads/pivoi/<run>`) |
| `--no-open` | Do not open `report.html` automatically |
| `--plain` | Plain text progress output (no interactive terminal UI) |
| `-h, --help` | Show help |
| `-v, --version` | Show version |

## Output

Each audit saves these files under `~/Downloads/pivoi/<timestamp>-<pid>/` by default.

- `report.html` — interactive timeline, heatmap, DOM boxes, and gaze path
- `report.json` — machine-readable metrics (`TTFA`, `pCLS`, `hijacks`, `churn`, `AHI`, `H(t)`)
- `scanpath-filmstrip.png` — keyframe strip with gaze overlay
- `statechart.mmd` & `state-trace.jsonl` — capture state machine trace

Exit codes: `0` pass, `1` runtime/input error, `2` metric budget exceeded.

## Development

```sh
bun install --frozen-lockfile
bun run build
bun run pivoi check --setup
bun run setup:formal
bun run verify:full
```
