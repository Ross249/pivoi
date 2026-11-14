# lighthouse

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

Enter an HTTP(S) URL or domain, such as `typesafe.ai` or `paper.design`. Every run starts fresh Desktop and Mobile captures together and presents them in Desktop and Mobile tabs. Switching tabs retains each device’s frame and annotations. Settings contain duration (up to 4 minutes), interval, Top N, analyzer, and an optional ready condition. Capture targets must be public; a local development mode is not exposed. A fixed observation deadline does **not** mean the page is interactive. Explicit readiness checks either an enabled visible selector or `window.appReady === true` (using your chosen property name).

Domains without a scheme start with HTTPS and display the completed address. If that initial connection fails because HTTPS is unsupported or the connection is refused/reset, capture may retry the same address once over HTTP within the original observation window. Reports record that retry and the effective URL. Explicit HTTPS, certificate errors, DNS failures, HTTP responses (including redirects), and blocked destinations never trigger a downgrade. Repeating or reopening a domain-based run preserves its original transport choice until the URL is edited.

Frames and attention results appear while capture is still running. The viewer advances after local visibility tracking is ready, keeping the screenshot and labels together while the next sample prepares. Selecting any frame pauses following until you choose **Follow latest**; manually opened pending frames show their preparation state. Per-frame status distinguishes model requests, completed results, and frames bypassed in favor of a newer sample. Annotations and playback become available when the audit completes. Reports include region overlays, synchronized events, label timelines, diagnostics, JSON export, and a draggable screenshot carousel. Report files survive restarts and explicit links can be reopened. Each device completes independently; failures never silently become heuristic results.

Diagnostics name captured DOM tags and selectors above sanitized HTML. Direct, sampled, parent, and overlapping associations are distinguished, including multiple possible sources. Missing historical evidence stays unavailable, with coordinates collapsed. Tip sits below Diagnostics and explains measurement limits.

## CLI

```sh
bun run audit https://typesafe.ai --analyzer jev
bun run audit https://paper.design/ --duration 8000
bun run audit https://example.com --analyzer heuristic --selector '#start'
```

Run `bun run audit --help` for options. Stop the web server before using the CLI with the same report directory, or choose a different `DATA_DIR`. One process owns each report directory to protect active jobs and annotations; stale ownership is recovered after process death. The CLI also captures both devices. Open its returned `/?pair=<id>` link after starting the web app with the same report directory (`DATA_DIR` if customized). Existing `/?audit=<id>` links still open a single report without starting another capture. Exit status is nonzero if either device fails.

## Files and configuration

Reports, captured PNGs, and annotations default to `~/Downloads/lighthouse-vai/audits/<id>/`. Each device report is `audit.json`; screenshots use relative filenames. Pair manifests under `.pairs/` link the two reports. Development review notes and smoke artifacts are also under Downloads, outside Git.

| Environment variable | Meaning |
| --- | --- |
| `JEV_API_KEY` | Jev/TypeSafe API credential, server-side only |
| `DATA_DIR` | Optional absolute report directory |
| `PORT` | Local server port, default 3000 |
| `VAI_TRUST_FAKE_IP_DNS=1` | Explicit local proxy DNS compatibility, below |

Some local proxy clients map public hostnames to `198.18.0.0/15`. These reserved addresses are rejected by default. On such a machine, use `VAI_TRUST_FAKE_IP_DNS=1 bun start`, or the CLI `--proxy-dns` flag. This mode accepts **hostnames only**, verifies their real A/AAAA records through Cloudflare HTTPS DNS, and still rejects private/reserved destinations and raw reserved-IP URLs. It assumes the local proxy is trusted. Normal environments do not need this setting.

## Measurement and model limits

- Cold start means a new browser context with cache disabled; the target server is not restarted. Recording, DNS validation, and instrumentation introduce overhead. This is not a Lighthouse or field Web Vitals replacement.
- All captured frames are retained. An empty zero-second screenshot starts its own baseline assessment during capture; the first visibly changed sample starts content analysis without waiting for that response and is protected until its request starts. Content has one active workflow, one protected scene-change sample, and one latest pending sample per device. At most two uncancelled workflows run per device (four for a paired audit), including the baseline. The final sample is preserved. Every screenshot still receives local change detection and visible-target tracking; **Held** labels keep their original scoring time and are not new model measurements.
- Intermediate screenshots matching the initial empty baseline within pixel tolerance are coalesced without another model request or a fabricated blank judgment. Colored screens and tiny painted features count as content; DOM metadata alone does not. A late zero-second result updates only its own assessment and cannot clear the current label window.
- Candidate extraction favors visible text lines, leaf controls, and local image detail, including open shadow roots and same-origin frames. Cross-origin frames and closed shadow roots remain available as screenshot pixels. Up to eight compact candidates are scored per sample; areas outside that set can still attract attention. Jev Box can refine the bounds; stored localization metadata distinguishes model refinement from candidate bounds.
- Top N is a sliding active window: visible incumbents remain at full opacity until scored candidates replace them. Freshness declines internally to give changed candidates a chance to enter; it does not make the displayed window disappear. Visible pixel and geometry changes renew attention; captured DOM signatures classify visible DOM changes; observed animation requires visible pixel or geometry change. Missing targets are removed, and tracked scores retain their original measurement time.
- A DOM remount can retain a held label only with unique semantic, geometric, and pixel agreement. An icon-only control may use its independently captured child icon as the pixel anchor when surrounding page content changes. `regionId` identifies the current node; `tracking.sourceRegionId` preserves the original scored node. Ambiguous matches and intervening disappearance remove continuity.
- Each measured frame keeps its actual `scoreMeasurements` batch (at most eight candidates). A bounded pool of 32 continuously validated positive-score targets survives across batches and fills compatible Top N vacancies immediately, including the completed source frame. Existing visible labels keep priority; a new measurement replaces the same target's old score, including zero. Lost reserves cannot return without a new measurement. Held-score provenance can point to a measurement outside the source frame's Top N labels.
- DOM candidates retain their scoring source while using the most recent continuously validated DOM appearance to check a later remount. Full DOM snapshots keep ambiguity checks intact; a disappearance still clears the target. Visual patches retain their original measurement raster across samples and batches, so small changes cannot accumulate into an unrelated image while keeping an old score. Localization provenance remains separate from scoring time.
- Chromatic transitions have their own candidate budget, using smoothed color differences at multiple scales. Jev first attempts Box localization. When Box is uncertain, it ranks smaller overlapping tiles inside the candidate. At most three plausible tiles per boundary enter one separate verification batch, with the original choice preferred and an explicit "none" respected. A Jev presence assessment must confirm the transition (≥0.8), and coherent chromatic pixel differences must verify both sides. The inspector distinguishes candidate bounds, **Jev Box**, and **Jev-verified boundary**; a ranked alternative shows its rank and probability rather than inheriting the winning choice's confidence. Tiles identify a smaller transition area, not a pixel contour.
- To cover different visible features, text fragments from one DOM element share priority, and Top N ≥ 3 can reserve one verified color-transition label with positive Jev prominence, even when its global prominence is low. Unverified color candidates still require at least 0.5/4. Such labels explicitly report **color-feature coverage**; this is a coverage policy, not a claim that their raw prominence exceeds every omitted text or control. Top 1 and Top 2 use the ordinary window ranking.
- An inconclusive new localization does not erase an earlier verified boundary while its current pixels still match and pass the chromatic gate. Prominence can be freshly scored while geometry is preserved; the inspector and exported provenance distinguish these two measurement times.
- The saved 0s pre-navigation screenshot is handed to the live analyzer before navigation starts; its Jev request runs concurrently with capture. Candidate-free samples receive an explicit blank/content/uncertain assessment and do not manufacture focus boxes. `capturedAtEpochMs`, capture start/end epochs, and per-frame `liveAnalysis` queue/request/completion times distinguish screenshot time from actual request timing. Capture continues while the provider is busy, and completion waits for the latest pending sample without rerunning offline analysis.
- Validated initial Jev scores enter the live attention pool before Box/tile localization finishes, using candidate bounds. `scoresPublishedAtEpochMs` records this publication; the sample remains analyzing until `completedAtEpochMs`. Refinement changes geometry without a new prominence score, cannot revive a target lost since publication, and does not erase earlier published historical windows. Detail crop preparation runs at most three candidate pairs concurrently.
- After measured attention has existed, a compatible window below Top N and a changing sample that differs in at least 65% of pixels from the active or previous model scene can prioritize a new scene. Valid survivors remain visible; the pool need not be empty. The local change need not reach 65%, allowing gradual transitions. Initial score publication rechecks the newest prepared sample before refinement; an earlier observed cut stays eligible even if this newest sample is locally unchanged. An obsolete active workflow is aborted; its late callbacks cannot publish. The first priority sample survives latest-sample coalescing. Priorities are limited to three per device, separated by at least 1500 capture milliseconds; active priority work cannot itself be preempted. `supersededAtEpochMs` and `supersededByFrameId` identify interrupted work without claiming completion.
- Each model workflow and the final post-capture drain have a 60-second limit, including response-body reads. A failed workflow is shown immediately and stops capture on the next sample; late responses cannot publish after cancellation.
- A delayed result is checked against all intervening screenshots before it can update the latest attention window. A disappeared target cannot be resurrected merely because similar pixels return later. Visible incumbents remain until validated replacement or removal, rather than fading while a request is pending.
- Sampling intervals follow the observation clock, including capture work rather than waiting another interval after it. Missed ticks coalesce into one fresh attempt; event-triggered attempts stay at least 100ms apart by start time. Commands remain serial, so a slow browser can still miss the requested cadence without creating catch-up queues or extending the deadline.
- Each screenshot is bracketed by DOM samples with separate `domBeforeTimestampMs` and `domTimestampMs`. Only unchanged node identity, content, resource, style signature, geometry and hit-test evidence is retained; this is a conservative sequential check, not an atomic snapshot. Post-only first paint and moving DOM geometry remain image evidence until a stable bracket is available. Oversized resource identities are omitted rather than compared as truncated URL prefixes. Up to 256 viewport hit-test points and 128 distinct source nodes provide additional DOM associations without enlarging visual change bounds. Selectors identify nodes within their captured document or shadow scope; `>>>` denotes an open shadow root and `::frame` an accessible frame. Inaccessible internals retain host evidence only. Hit tests and geometric overlaps do not prove which node painted every changed pixel, and later frames are never used to invent missing earlier evidence.
- A busy renderer can miss a sample without failing the entire audit. Screenshot timeouts leave explicit gaps; Post-image DOM timeouts retain only the fresh image, without earlier geometry. A pre-image DOM timeout skips that attempt, then permits one image-only recovery after the unfinished command actually settles; it cannot queue a screenshot behind a stalled command. At most one underlying capture command remains outstanding, late results are discarded, and recovery stays within the original deadline. Warnings report missing evidence; capture completion does not imply every requested interval was sampled. Unknown transport errors, closed targets, and observer failures still fail the run.
- Jev `jev-1.14.0` returns experimental 0–4 prominence ratings and contributing factors. They are **not eye-tracking probabilities**, a real gaze path, or a website quality score. The [official image API](https://docs.typesafe.ai/images) is experimental.
- Heuristic preview is explicitly labeled and ranks local pixel contrast and changes; it does not interpret content or use Jev.
- Changes are measured on every captured frame, independently of AI sampling, with aspect-preserving RGB rasters up to 1024 pixels. Connected components retain tiny changes; large or dense changes split into bounded local regions. Values below the pixel threshold and changes between captures can still be missed. Label persistence includes validated held labels across recorded frames, not dwell time; layout correlation is temporal association, not causation.
- CLS uses the maximum session window during the recording, excluding recent-input shifts. FCP/LCP are observations within this bounded, instrumented session.
- Human rectangles are subjective reference annotations, not eye-tracking ground truth. Reports and screenshots stay local, but **Jev mode sends selected screenshots and candidate metadata to TypeSafe's API**.
- General HTTP(S) sites, valid custom ports, redirects, and SPA fragments are supported. The API and CLI accept public destinations only, excluding internal and reserved addresses. Desktop and Mobile use distinct browser profiles, viewport sizes, and touch behavior.
- Authentication, CAPTCHA, browser verification, and site-specific access restrictions may prevent content capture. Recognized challenges and HTTP failures are reported as such. This is a single-user local app, not a hosted audit service or server cold-start orchestrator.

## Checks

```sh
bun run check
```

Runs Oxc lint, TypeScript, and Bun tests. Chromium fixture tests cover frame/event alignment, stable region IDs, readiness, mobile coordinates, and network boundaries. API tests cover persistence, failure states, annotations and export. Analyzer tests cover Jev wire format/errors, image dimensions, real pixel difference, sampling, candidate selection and temporal metrics. Tests do not require a live Jev key or call the paid API.

With the local server running, `bun run smoke` explicitly runs two paired submissions through the UI (**four live paid Jev audits**: Desktop and Mobile for both typesafe.ai and paper.design). It checks device tab switching, DOM evidence and source links, named code blocks, Tip placement, carousel dragging and unclipped timestamps, overlays, annotations, JSON export, selected-tab reload, and mobile layout. Set `VAI_SMOKE_ANALYZER=heuristic` for local checks without paid API calls. Evidence is saved under `~/Downloads/lighthouse-vai-v6/acceptance`; this is not part of CI.

## Modules

`src/capture.ts` publishes saved browser frames/events. `src/live-analyzer.ts` coordinates incremental analysis and the bounded model queue; `src/audit-runner.ts` shares the capture/analysis lifecycle between server and CLI. `src/jev.ts` implements the official HTTP image API. `src/analyzer.ts` supplies candidate selection and the offline analysis helper; `src/metrics.ts` aggregates results. `src/api.ts` manages jobs and routes. `web/` is the report viewer.
