import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { DomNode } from "@pivoi/contracts";
import { parseAnnotation, type Region } from "./annotation.ts";
import { publicSheet, readCorpus, corpusRoot } from "./corpus.ts";
import { readDom } from "./dom-evidence.ts";
import { regionBounds, regionOverlap } from "./regions.ts";

import { acceptedCandidates, acceptanceRule, normalizedRect, semanticNode } from "./matching.ts";

export function matchRegion(
  region: Region,
  nodes: readonly DomNode[],
  viewport: { width: number; height: number },
) {
  const bySelector = new Map(nodes.map((node) => [node.selector, node]));
  const units = new Map<string, DomNode>();
  for (const node of nodes) {
    const owner = node.semanticOwner ? bySelector.get(node.semanticOwner) : undefined;
    const unit = owner?.interactive ? owner : node;
    if (!semanticNode(unit)) continue;
    units.set(unit.selector, unit);
  }
  return [...units.values()]
    .flatMap((node) => {
      const rect = normalizedRect(node.rect, viewport);
      const overlap = regionOverlap(region.points, rect);
      const aligned =
        (node.isOpaqueOverlay && overlap.regionCoverage >= 0.5) ||
        overlap.iou >= 0.2 ||
        (overlap.nodeCoverage >= 0.6 && overlap.regionCoverage >= 0.05) ||
        (overlap.regionCoverage >= 0.6 && overlap.nodeCoverage >= 0.15);
      if (!aligned && !(overlap.regionCoverage >= 0.05 && overlap.nodeCoverage >= 0.1)) return [];
      return [
        {
          selector: node.selector,
          label: node.fullLabel ?? node.label,
          role: node.role,
          rect: node.rect,
          ...overlap,
          relation: aligned ? "aligned" : "partial",
          ...(node.isOpaqueOverlay ? { isOpaqueOverlay: true } : {}),
        },
      ];
    })
    .sort(
      (a, b) =>
        b.iou - a.iou || b.nodeCoverage - a.nodeCoverage || a.selector.localeCompare(b.selector, "en"),
    );
}

export async function synthesize(annotationsFile: string, root: string, destination: string) {
  const samples = await readCorpus(root),
    sheet = publicSheet(samples);
  const bytes = await readFile(annotationsFile);
  const annotations = bytes
    .toString("utf8")
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => parseAnnotation(JSON.parse(line), sheet));
  assert.ok(
    annotations.length && new Set(annotations.map((a) => a.sampleId)).size === annotations.length,
    "Expected distinct reviewed samples",
  );
  assert.equal(new Set(annotations.map((a) => a.reviewer)).size, 1, "Use one reviewer per synthesis");
  const results = [];
  for (const a of annotations) {
    const sample = samples.find((s) => s.id === a.sampleId)!;
    const dom = await readDom(root, sample.dom?.after, sample.after.sourceSha256);
    const usable = dom && dom.skewMs !== null && dom.skewMs <= 50;
    const regions = a.regions.map((region) => {
      const matches = usable ? matchRegion(region, dom.nodes, sample.viewport) : [];
      return {
        ...region,
        bounds: regionBounds(region.points),
        status: !usable
          ? "dom-unavailable"
          : !matches.length
            ? "unmatched"
            : !matches.some((match) => match.relation === "aligned")
              ? "ambiguous"
              : matches.length === 1
                ? "matched"
                : "multiple-units",
        matches,
      };
    });
    const accepted = acceptedCandidates(sample, a.regions, usable ? dom.nodes : []);
    results.push({
      schemaVersion: "pivoi-ground-truth/2",
      corpusId: sheet.id,
      sampleId: a.sampleId,
      human: a,
      domEvidence: sample.dom?.after ?? null,
      domSource: dom?.source ?? null,
      domSkewMs: dom?.skewMs ?? null,
      regions,
      acceptedCandidateIndices: accepted.map((match) => match.index),
      candidateMatches: accepted,
      acceptanceRule,
      attentionShift: a.attentionShift
        ? {
            ...a.attentionShift,
            distancePx: Math.hypot(
              (a.attentionShift.to.x - a.attentionShift.from.x) * sample.viewport.width,
              (a.attentionShift.to.y - a.attentionShift.from.y) * sample.viewport.height,
            ),
          }
        : null,
    });
  }
  const summary = {
    schemaVersion: 1,
    corpusId: sheet.id,
    samples: samples.length,
    reviewed: annotations.length,
    status: annotations.length === samples.length ? "complete" : "partial",
    rawAnnotationsSha256: createHash("sha256").update(bytes).digest("hex"),
    drawnRegions: results.reduce((n, r) => n + r.regions.length, 0),
    matchedRegions: results
      .flatMap((r) => r.regions)
      .filter((r) => r.matches.some((match) => match.relation === "aligned")).length,
    ambiguousRegions: results.flatMap((r) => r.regions).filter((r) => r.status === "ambiguous").length,
    unmatchedRegions: results.flatMap((r) => r.regions).filter((r) => r.status === "unmatched").length,
    unavailableDom: results
      .filter((r) => r.regions.some((g) => g.status === "dom-unavailable"))
      .map((r) => r.sampleId),
    partialDom: results.filter((r) => r.domSource !== "capture-snapshot").map((r) => r.sampleId),
    remaining: samples.filter((s) => !annotations.some((a) => a.sampleId === s.id)).map((s) => s.id),
  };
  const existing = await readdir(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  assert.equal(
    existing.length,
    0,
    "Synthesis destination is not empty. Choose a new --out directory; previous raw annotations are preserved.",
  );
  await mkdir(dirname(destination), { recursive: true });
  const stage = await mkdtemp(destination + ".building-");
  try {
    await writeFile(join(stage, "raw-painted.jsonl"), bytes);
    await writeFile(
      join(stage, "ground-truth.jsonl"),
      results.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await writeFile(join(stage, "synthesis-summary.json"), JSON.stringify(summary, null, 2) + "\n");
    await rename(stage, destination);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return summary;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: { annotations: { type: "string" }, corpus: { type: "string" }, out: { type: "string" } },
  });
  if (!values.annotations || !values.out)
    throw new Error("Use --annotations FILE --out DIRECTORY [--corpus DIRECTORY]");
  console.log(
    await synthesize(resolve(values.annotations), resolve(values.corpus ?? corpusRoot), resolve(values.out)),
  );
}
