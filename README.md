# Visual Attention Insights

A local web developer tool for inspecting what might draw attention while a page loads. Record a fresh Chromium session, score selected screenshots with Jev, and inspect visual regions, DOM events, layout shifts, and prominence changes along a synchronized timeline.

Plain TypeScript + Bun, native HTML/CSS/SVG, Playwright, and Sharp. Oxc (`oxlint`) handles linting. No frontend framework, database service, or hosted queue.

## Run

Requires Bun 1.4.4 or later.

```sh
bun install
bunx playwright install chromium
# Create .env with JEV_API_KEY=your-key (or use explicit heuristic preview).
bun start
```

Open http://127.0.0.1:3000. The server binds to loopback only. `bun dev` is a local development alias: frontend assets use Bun's HTML hot reload; restart the process after backend edits. Backend watch mode is intentionally disabled because Bun reuses its PID and would conflict with report ownership recovery.

Enter a public HTTP(S) website, such as https://typesafe.ai or https://paper.design/. Advanced settings select desktop/mobile, observation duration, sample interval, Top N, analyzer, and optional ready condition. A fixed observation deadline does **not** mean the page is interactive. Explicit readiness checks either an enabled visible selector or `window.appReady === true` (using your chosen property name).

Reports include a screenshot filmstrip, keyboard/playback controls, region overlays, synchronized events, label timelines, diagnostics, JSON export, and saved human rectangle annotations. Historical reports survive restarts. Failed jobs remain visible with a reason; Jev errors never silently become heuristic results.

## CLI

```sh
bun run audit https://typesafe.ai --analyzer jev
bun run audit https://paper.design/ --device mobile --duration 8000
bun run audit https://example.com --analyzer heuristic --selector '#start'
```

Run `bun run audit --help` for options. Stop the web server before using the CLI with the same report directory, or choose a different `DATA_DIR`. One process owns each report directory to protect active jobs and annotations; stale ownership is recovered after process death. CLI reports appear after starting the web app again. Exit status is nonzero on failure.

## Files and configuration

Reports, captured PNGs, and annotations default to `~/Downloads/lighthouse-vai/audits/<id>/`. Each report is `audit.json`; screenshots use relative filenames. Development review notes and smoke artifacts are also under Downloads, outside Git.

| Environment variable | Meaning |
| --- | --- |
| `JEV_API_KEY` | Jev/TypeSafe API credential, server-side only |
| `DATA_DIR` | Optional absolute report directory |
| `PORT` | Local server port, default 3000 |
| `VAI_TRUST_FAKE_IP_DNS=1` | Explicit local proxy DNS compatibility, below |

Some local proxy clients map public hostnames to `198.18.0.0/15`. These reserved addresses are rejected by default. On such a machine, use `VAI_TRUST_FAKE_IP_DNS=1 bun start`, or the CLI `--proxy-dns` flag. This mode accepts **hostnames only**, verifies their real A/AAAA records through Cloudflare HTTPS DNS, and still rejects private/reserved destinations and raw reserved-IP URLs. It assumes the local proxy is trusted. Normal environments do not need this setting.

## Measurement and model limits

- Cold start means a new browser context with cache disabled; the target server is not restarted. Recording, DNS validation, and instrumentation introduce overhead. This is not a Lighthouse or field Web Vitals replacement.
- All captured frames are retained; up to eight representative frames are analyzed, including endpoints, large visual changes, and time coverage. Skipped frames have **no inferred labels**.
- Up to eight DOM/coordinate candidates are scored per sample. DOM capture covers the main document only; shadow-root and cross-origin iframe internals are not inspected. Coarse image tiles provide limited coverage for canvas/background details.
- Jev `jev-1.14.0` returns experimental 0–4 prominence ratings and contributing factors. They are **not eye-tracking probabilities**, a real gaze path, or a website quality score. The [official image API](https://docs.typesafe.ai/images) is experimental.
- Heuristic preview is explicitly labeled and uses only region area and position; it does not interpret image content.
- Visual change is a thresholded RGB difference on 96×96 thumbnails. Label persistence is the fraction of analyzed samples, not continuous dwell time. Layout correlation is temporal association, not causation.
- CLS uses the maximum session window during the recording, excluding recent-input shifts. FCP/LCP are observations within this bounded, instrumented session.
- Human rectangles are subjective reference annotations, not eye-tracking ground truth. Reports and screenshots stay local, but **Jev mode sends selected screenshots and candidate metadata to TypeSafe's API**.
- This is a single-user local tool for public websites. Do not expose it as a public hosted audit service. It excludes logged-in pages, internal URLs, custom ports, and server cold-start orchestration.

## Checks

```sh
bun run check
```

Runs Oxc lint, TypeScript, and Bun tests. Chromium fixture tests cover frame/event alignment, stable region IDs, readiness, mobile coordinates, and network boundaries. API tests cover persistence, failure states, annotations and export. Analyzer tests cover Jev wire format/errors, image dimensions, real pixel difference, sampling, candidate selection and temporal metrics. Tests do not require a live Jev key or call the paid API.

With the local server running, `bun run smoke` explicitly runs two **live paid Jev audits** through the UI (typesafe.ai desktop and paper.design mobile) and checks overlays, annotations, JSON export, reload and mobile layout. It saves evidence under `~/Downloads/lighthouse-vai/acceptance` and is not part of CI.

## Modules

`src/capture.ts` records browser frames/events. `src/jev.ts` implements the official HTTP image API without an SDK. `src/analyzer.ts` selects and labels samples; `src/metrics.ts` aggregates them. `src/api.ts` manages local jobs and report routes. `web/` is the vanilla TypeScript report viewer. `scripts/audit.ts` provides the CLI.
