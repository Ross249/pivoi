import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnnotation } from "../golden-eval/annotation.ts";
import { inRegion, regionOverlap } from "../golden-eval/regions.ts";
import { matchRegion } from "../golden-eval/synthesize.ts";
import { domNodeSchema } from "@pivoi/contracts";

test("PAINT-1 freehand polygons are independent of candidate indices and bind to the displayed screenshots", () => {
  const sheet = {
    id: "test-corpus",
    samples: [
      {
        id: "one",
        site: "test",
        url: "https://example.test",
        device: "desktop",
        beforeIsBlank: false,
        viewport: { width: 1440, height: 900 },
        before: { id: "a", ms: 1, image: "before.webp", sourceSha256: "a".repeat(64) },
        after: { id: "b", ms: 2, image: "after.webp", sourceSha256: "b".repeat(64) },
      },
    ],
  };
  const annotation = {
    schemaVersion: "pivoi-review/4",
    corpusId: sheet.id,
    sampleId: "one",
    reviewer: "human",
    focusType: "regions",
    regions: [
      {
        id: "r1",
        points: [
          { x: 0.2, y: 0.2 },
          { x: 0.5, y: 0.2 },
          { x: 0.35, y: 0.5 },
        ],
      },
    ],
    attentionShift: null,
    hijacked: "no",
    elapsedMs: 3500,
    note: "",
    reviewedAt: new Date(0).toISOString(),
    source: "freehand",
    viewedDiff: false,
    images: { before: "a".repeat(64), after: "b".repeat(64) },
  };
  assert.deepEqual(parseAnnotation(annotation, sheet), annotation);
  assert.throws(() =>
    parseAnnotation({ ...annotation, images: { ...annotation.images, after: "c".repeat(64) } }, sheet),
  );
  assert.throws(() =>
    parseAnnotation(
      {
        ...annotation,
        regions: [
          {
            id: "bad",
            points: [
              { x: 0, y: 0 },
              { x: 1, y: 1 },
            ],
          },
        ],
      },
      sheet,
    ),
  );
});

test("PAINT-2 polygon matching uses the drawn shape, not its enclosing box", () => {
  const triangle = [
    { x: 0, y: 0 },
    { x: 0.4, y: 0 },
    { x: 0, y: 0.4 },
  ];
  assert.equal(inRegion({ x: 0.3, y: 0.3 }, triangle), false);
  assert.equal(inRegion({ x: 0.1, y: 0.1 }, triangle), true);
  assert.equal(inRegion({ x: 0.2, y: 0.2 }, triangle), true);
  assert.equal(regionOverlap(triangle, { x: 0.3, y: 0.3, width: 0.1, height: 0.1 }).intersection, 0);
  const cover = regionOverlap(triangle, { x: 0, y: 0, width: 0.4, height: 0.4 });
  assert.ok(Math.abs(cover.iou - 0.5) < 1e-9);
  assert.ok(Math.abs(cover.regionCoverage - 1) < 1e-9);
});
test("PAINT-3 DOM synthesis merges icons into their control and leaves unmatched visual regions intact", () => {
  const base = {
    depth: 1,
    interactive: false,
    pendingHydration: false,
    fontSize: 16,
    color: "black",
    background: "white",
  };
  const nodes = domNodeSchema.array().parse([
    {
      ...base,
      selector: "#page",
      label: "Entire page",
      role: "section",
      rect: { x: 0, y: 0, width: 1000, height: 1000 },
    },
    {
      ...base,
      selector: "#buy",
      label: "Buy",
      role: "button",
      interactive: true,
      rect: { x: 200, y: 200, width: 200, height: 100 },
    },
    {
      ...base,
      selector: "#icon",
      label: "Cart",
      role: "image",
      semanticOwner: "#buy",
      rect: { x: 210, y: 220, width: 30, height: 30 },
    },
  ]);
  const region = {
    id: "one",
    points: [
      { x: 0.19, y: 0.19 },
      { x: 0.41, y: 0.19 },
      { x: 0.41, y: 0.31 },
      { x: 0.19, y: 0.31 },
    ],
  };
  const matches = matchRegion(region, nodes, { width: 1000, height: 1000 });
  assert.deepEqual(
    matches.map((m) => m.selector),
    ["#buy"],
  );
  const outside = { id: "two", points: region.points.map((p) => ({ x: p.x + 0.4, y: p.y + 0.4 })) };
  assert.deepEqual(matchRegion(outside, nodes, { width: 1000, height: 1000 }), []);
});
test("PAINT-4 public review identity does not depend on model weights, candidates or DOM mappings", async () => {
  const { readCorpus, publicSheet } = await import("../golden-eval/corpus.ts");
  const rows = await readCorpus();
  const baseline = publicSheet(rows);
  const changed = rows.map((row) => ({ ...row, candidates: [], state: { ...row.state, candidates: [] } }));
  assert.deepEqual(publicSheet(changed), baseline);
  assert.ok(!JSON.stringify(baseline).includes('"candidates"'));
});

test("PAINT-5 synthesis preserves raw strokes and verifies screenshot-bound DOM evidence", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readCorpus, publicSheet, corpusRoot } = await import("../golden-eval/corpus.ts");
  const { readDom } = await import("../golden-eval/dom-evidence.ts");
  const { emptyRecord } = await import("../golden-eval/annotation.ts");
  const { synthesize } = await import("../golden-eval/synthesize.ts");
  const rows = await readCorpus(),
    sheet = publicSheet(rows);
  const row = rows.find((r) => r.dom?.after)!;
  assert.ok(row, "The painting corpus must keep original DOM evidence.");
  const dom = await readDom(corpusRoot, row.dom!.after, row.after.sourceSha256);
  assert.ok(dom?.nodes.length);
  await assert.rejects(() => readDom(corpusRoot, row.dom!.after, "0".repeat(64)));
  const node = dom.nodes.find((n) => n.role === "heading" && n.rect.width > 20 && n.rect.height > 20)!;
  assert.ok(node);
  const x = Math.max(0, node.rect.x / row.viewport.width),
    y = Math.max(0, node.rect.y / row.viewport.height);
  const right = Math.min(1, (node.rect.x + node.rect.width) / row.viewport.width),
    bottom = Math.min(1, (node.rect.y + node.rect.height) / row.viewport.height);
  const annotation = {
    ...emptyRecord(sheet.id, sheet.samples.find((s) => s.id === row.id)!, "automated-fixture"),
    focusType: "regions",
    regions: [
      {
        id: "test",
        points: [
          { x, y },
          { x: right, y },
          { x: right, y: bottom },
          { x, y: bottom },
        ],
      },
    ],
    hijacked: row.beforeIsBlank ? "not_applicable" : "no",
    reviewedAt: new Date(1).toISOString(),
  };
  const directory = await mkdtemp(join(tmpdir(), "pivoi-synthesis-"));
  try {
    const input = join(directory, "painted.jsonl");
    const original = JSON.stringify(annotation) + "\n";
    await writeFile(input, original);
    const summary = await synthesize(input, corpusRoot, join(directory, "result"));
    assert.equal(summary.reviewed, 1);
    assert.equal(summary.matchedRegions, 1);
    assert.equal(await readFile(join(directory, "result/raw-painted.jsonl"), "utf8"), original);
    const result = JSON.parse((await readFile(join(directory, "result/ground-truth.jsonl"), "utf8")).trim());
    assert.deepEqual(result.human.regions, annotation.regions);
    assert.ok(result.regions[0].matches.some((m: { selector: string }) => m.selector === node.selector));
    assert.ok(summary.remaining.length === rows.length - 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PAINT-6 a rough circle across text rows retains partial DOM associations without inventing one answer", () => {
  const nodes = domNodeSchema.array().parse(
    [300, 380].map((y, index) => ({
      selector: "#paragraph" + index,
      label: "A wide text row " + index,
      role: "text",
      rect: { x: 100, y, width: 800, height: 50 },
      depth: 2,
      interactive: false,
      pendingHydration: false,
      fontSize: 18,
      color: "black",
      background: "white",
    })),
  );
  const region = {
    id: "rough",
    points: [
      { x: 0.4, y: 0.29 },
      { x: 0.6, y: 0.29 },
      { x: 0.6, y: 0.44 },
      { x: 0.4, y: 0.44 },
    ],
  };
  const matches = matchRegion(region, nodes, { width: 1000, height: 1000 });
  assert.equal(matches.length, 2);
  assert.ok(matches.every((match) => match.relation === "partial"));
});

test("PAINT-7 DOM synthesis reports stale, absent, partial and multiple evidence, and rejects conflicts before writing", async () => {
  const { mkdtemp, symlink, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readCorpus, publicSheet, corpusRoot } = await import("../golden-eval/corpus.ts");
  const { writeDom } = await import("../golden-eval/dom-evidence.ts");
  const { emptyRecord } = await import("../golden-eval/annotation.ts");
  const { synthesize } = await import("../golden-eval/synthesize.ts");
  const directory = await mkdtemp(join(tmpdir(), "pivoi-dom-branches-"));
  try {
    const samples = (await readCorpus())
      .slice(0, 5)
      .map((s) => ({ ...s, dom: { before: null, after: null as string | null } }));
    await symlink(join(corpusRoot, "images"), join(directory, "images"));
    for (const [i, s] of samples.entries())
      if (i !== 1) {
        const base = {
          depth: 1,
          interactive: false,
          pendingHydration: false,
          fontSize: 20,
          color: "black",
          background: "white",
          role: "heading",
        };
        const nodes =
          i === 4
            ? []
            : [0, 1].map((n) => ({
                ...base,
                selector: "#text" + n,
                label: "Text " + n,
                rect: {
                  x: s.viewport.width * (0.15 + n * 0.3),
                  y: s.viewport.height * 0.2,
                  width: s.viewport.width * 0.2,
                  height: s.viewport.height * 0.1,
                },
              }));
        s.dom.after = await writeDom(directory, {
          schemaVersion: "pivoi-dom/1",
          imageSha256: s.after.sourceSha256,
          timestampMs: s.after.ms,
          source: i === 2 ? "archived-regions" : "capture-snapshot",
          skewMs: i === 0 ? 51 : 0,
          nodes: domNodeSchema.array().parse(nodes),
        });
      }
    await writeFile(join(directory, "dataset.jsonl"), samples.map((s) => JSON.stringify(s)).join("\n"));
    const sheet = publicSheet(samples),
      annotations = sheet.samples.map((s) => ({
        ...emptyRecord(sheet.id, s, "automated-synthesis-fixture"),
        focusType: "regions",
        regions: [
          {
            id: "r",
            points: [
              { x: 0.1, y: 0.1 },
              { x: 0.8, y: 0.1 },
              { x: 0.8, y: 0.4 },
              { x: 0.1, y: 0.4 },
            ],
          },
        ],
        hijacked: s.beforeIsBlank ? "not_applicable" : "no",
        reviewedAt: new Date(1).toISOString(),
      }));
    const file = join(directory, "input.jsonl"),
      out = join(directory, "output");
    await writeFile(file, annotations.map((a) => JSON.stringify(a)).join("\n"));
    const summary = await synthesize(file, directory, out);
    assert.deepEqual(
      summary.unavailableDom,
      samples.slice(0, 2).map((s) => s.id),
    );
    assert.ok(summary.partialDom.includes(samples[2]!.id));
    assert.equal(summary.unmatchedRegions, 1);
    const result = (await readFile(join(out, "ground-truth.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(result[3].regions[0].status, "multiple-units");
    await assert.rejects(() => synthesize(file, directory, out), /destination is not empty/u);
    for (const bad of [
      [annotations[0], annotations[0]],
      [annotations[0], { ...annotations[1], reviewer: "other" }],
    ]) {
      await writeFile(file, bad.map((a) => JSON.stringify(a)).join("\n"));
      await assert.rejects(() => synthesize(file, directory, join(directory, "bad")));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
