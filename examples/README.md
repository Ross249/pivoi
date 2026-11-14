# Homepage report examples

This collection stores paired Desktop and Mobile Jev audits of popular homepages with different visual styles. Each capture begins with a real zero-second screenshot and uses a 20-second observation window, a requested 500ms interval, and Top 5 attention. Actual capture intervals and model response times remain in each report.

All six pairs below were captured on November 14, 2026 using `jev-1.14.0` and code revision `2040c0ab0ee3ed91219f506aa3df720c9a227a5c`. The collection retains all **446 frames across 12 reports**, with 205 distinct lossless image assets. The image payload is 30.7 MiB; complete report JSON is 24.2 MiB. [manifest.json](manifest.json) records pair IDs, dates, model, frame counts, observed page state and image provenance. Opening an example makes no model request.

| Homepage | October 2026 rank | Visual style |
| --- | ---: | --- |
| Google | 1 | Minimal search |
| Wikipedia | 11 | Encyclopedia portal with fundraising overlay |
| GitHub | 39 | Developer storytelling and motion |
| Apple | 50 | Product photography and media hero |
| eBay | 52 | Commerce carousel and live shopping cards |
| BBC | 69 | Photo-led news columns and headlines |

Ranks are from [Similarweb's October 2026 global top 100](https://www.similarweb.com/blog/research/market-research/most-visited-websites/), published November 10 and checked November 14, 2026. Styles describe the selection intent; the actual page can vary by locale, consent state, experiments and date. Challenges or unavailable pages are recorded as such and are not presented as successful homepage examples. The captures include a Wikipedia fundraising panel, a reserved desktop advertisement area above BBC news, and different desktop/mobile eBay merchandising. BBC news paints first, then a Terms of Use & Privacy modal appears on both devices; the full transition is preserved without accepting or dismissing it. These are observed homepage states; no consent or access challenge was bypassed. Amazon was excluded after a connection failure and Microsoft after its bounded preflight remained white.

## Open saved reports

From the repository root, install dependencies and start the existing viewer with this report directory:

```sh
bun install
PORT=3001 DATA_DIR="$PWD/examples/reports" bun start
```

After the server starts, open a saved pair below. Desktop and Mobile are separate tabs in each report.

| Saved report | Frames D / M | Median capture interval D / M |
| --- | ---: | ---: |
| [Google](http://127.0.0.1:3001/?pair=1edb589a-240c-4cf1-89b7-8e15f5ad386d) | 37 / 39 | 498 / 499.5 ms |
| [Wikipedia](http://127.0.0.1:3001/?pair=a7eab585-ecc8-44ab-b582-77b786b5662c) | 40 / 36 | 498 / 499 ms |
| [GitHub](http://127.0.0.1:3001/?pair=fe668cd3-640a-41cf-9bf6-00647cfbae74) | 34 / 34 | 506 / 500 ms |
| [Apple](http://127.0.0.1:3001/?pair=bcf48470-350a-4bbc-a9be-3de20f16549e) | 40 / 40 | 499 / 498 ms |
| [eBay](http://127.0.0.1:3001/?pair=e4e65ce4-09a0-40f0-b90c-43c1853bd6de) | 34 / 33 | 501 / 513.5 ms |
| [BBC](http://127.0.0.1:3001/?pair=c8ed1d03-3897-46a7-bfef-64da4814a87a) | 40 / 39 | 500 / 500.5 ms |

The 500ms interval is requested cadence; recorded timings include slower startup and rendering samples. The final historical window contains five labels in each report, which is not evidence of uninterrupted live Top5 coverage.

The existing Desktop/Mobile tabs, timeline and annotations work normally. Opening saved reports needs no Jev API key or new capture. A viewer can update annotation files; use a copy of `examples/reports` if you want the checkout to stay unchanged. Only one server or CLI process may own a report directory.

The layout is the native AuditStore format:

```text
examples/
  manifest.json
  reports/
    .pairs/<pairId>.json
    <auditId>/audit.json
    <auditId>/assets.json
    <auditId>/asset-<decoded-pixel-sha256>.webp
```

## Image fidelity and provenance

Every recorded frame is preserved. Screenshots retain their original dimensions and decoded RGBA pixels in **lossless WebP**. Frames with identical decoded pixels within an audit reference one shared asset; frame IDs, timestamps and labels remain separate. There is no resizing, lossy quality adjustment, skipped-frame reconstruction or model rescore during export.

`assets.json` maps every frame to the original PNG filename/hash and exported WebP filename/hash, dimensions and byte counts. It also records the original `audit.json` SHA-256 and exported report SHA-256. The exporter checks a decoded-pixel round trip before accepting each unique image. Reports preserve all original data except the screenshot filename. Raw original PNGs and capture intermediates remain in Downloads outside Git; the hashes identify those originals without embedding machine-specific paths.

Saved final reports contain historical annotations and model lifecycle timestamps. They are not a recording of every intermediate live viewer state. Use explicit live SSE evidence when evaluating delivery-time gaps; do not infer that a final historical label was already visible at capture time.

## Add a completed capture

First run an authorized real paired audit into a separate Downloads directory using the final reviewed code. Keep the original files. Then export a completed pair:

```sh
bun scripts/export-examples.ts \
  --source "$HOME/Downloads/lighthouse-homepage-examples/audits" \
  --pair <pairId> \
  --site google \
  --capture-revision <40-character-git-commit>
```

The capture revision is supplied from the capture run's provenance; exporting does not independently prove which code performed that earlier run. The exporter checks paired links, complete Jev results, a model-assessed zero frame, all source images, lossless pixels and native store compatibility. It stages both reports before publishing the native pair marker and manifest entry, and refuses to overwrite an existing example. Source and output directories must be separate, including symlink aliases. `--output <directory>` writes an isolated example collection for review instead of this one. The exporter performs no browser navigation or model request.

Exporter regression fixtures cover native store loading, preserved frames, exact lossless gradient pixels, deduplication across different PNG encodings, source hashes, refusal to overwrite, and rollback when an image is missing. They use explicitly synthetic fixtures in Downloads; those fixtures are not included as homepage reports.

Publication spans multiple files: the pair marker is atomic, but the whole export is not a crash-atomic transaction. An ordinary exception rolls back only output paths created by that invocation. If the process is killed during publication, keep the partial output for inspection and rerun with a fresh `--output` directory; no deletion of the original reports or earlier example collection is needed. Do not interpret a remaining `planned` manifest entry as a committed report.

Run the small, offline exporter regression suite with `bun test tests/export-examples.test.ts`.
