import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  arbiterStateSchema,
  pointSchema,
  rectSchema,
  viewportSchema,
  type ArbiterState,
  type DomNode,
  type Rect,
  type Point,
  type Viewport,
} from "@pivoi/contracts";
import { parseAnnotation, type Annotation, type PublicSample, type ReviewSheet } from "./annotation.ts";
import { acceptedCandidates } from "./matching.ts";
import { readDom } from "./dom-evidence.ts";

export const corpusRoot = fileURLToPath(new URL("./", import.meta.url));
export interface Review {
  focus: (number | "none" | "outside")[];
  hijack: boolean | null;
  reviewer: string;
  invalid?: boolean;
}
interface Snapshot {
  id: string;
  ms: number;
  image: string;
  sourceSha256: string;
}
export interface Sample {
  id: string;
  url: string;
  pageGroup: string;
  context: string;
  viewport: Viewport;
  beforeIsBlank: boolean;
  qualityFlags: string[];
  before: Snapshot;
  after: Snapshot;
  candidates: {
    selector: string | null;
    label?: string;
    rect: Rect;
    point?: Point;
    prevRect?: Rect | undefined;
    isOpaqueOverlay?: boolean | undefined;
  }[];
  state: ArbiterState;
  provenance: {
    capture: string;
    device?: string;
    domSkewMs?: number;
    category?: string;
    language?: string;
    homepage?: boolean;
  };
  review: Review | null;
  dom?: { before: string | null; after: string | null };
}
export async function readCorpus(root = corpusRoot): Promise<Sample[]> {
  const all: Sample[] = (await readFile(join(root, "dataset.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const rows = all.filter((s) => !s.qualityFlags?.length);
  assert.ok(rows.length > 0, "No eligible transitions in this corpus.");
  assert.equal(new Set(rows.map((s) => s.id)).size, rows.length);
  assert.equal(new Set(rows.map((s) => s.before.image + s.after.image)).size, rows.length);
  const images = new Set<string>();
  for (const s of rows) {
    arbiterStateSchema.parse(s.state);
    viewportSchema.parse(s.viewport);
    assert.equal(s.candidates.length, s.state.candidates.length);
    assert.ok(typeof s.id === "string" && s.id.trim());
    assert.equal(typeof s.beforeIsBlank, "boolean");
    assert.ok(s.before.ms < s.after.ms && s.before.image !== s.after.image);
    for (const c of s.candidates) {
      rectSchema.parse(c.rect);
      if (c.point) pointSchema.parse(c.point);
      if (c.prevRect) rectSchema.parse(c.prevRect);
    }
    for (const f of [s.before, s.after]) {
      assert.match(f.sourceSha256, /^[a-f0-9]{64}$/u);
      assert.match(f.image, /^images\/[a-f0-9]{64}\.webp$/u);
      images.add(f.image);
    }
    for (const side of ["before", "after"] as const) await readDom(root, s.dom?.[side], s[side].sourceSha256);
  }
  await Promise.all(
    [...images].map(async (name) =>
      assert.equal(
        createHash("sha256")
          .update(await readFile(join(root, name)))
          .digest("hex"),
        name.slice(7, -5),
      ),
    ),
  );
  return rows;
}
export function publicSheet(rows: Sample[]): ReviewSheet {
  const samples: PublicSample[] = rows.map((s) => ({
    id: s.id,
    site: s.pageGroup,
    url: s.url,
    device: s.provenance.device ?? (s.viewport.width < 700 ? "mobile" : "desktop"),
    viewport: s.viewport,
    beforeIsBlank: s.beforeIsBlank,
    before: { ...s.before },
    after: { ...s.after },
  }));
  const id = createHash("sha256").update(JSON.stringify(samples)).digest("hex").slice(0, 16);
  return { id, samples };
}
export function toReview(r: Annotation, sample: Sample, nodes: readonly DomNode[]): Review {
  const accepted = acceptedCandidates(sample, r.regions, nodes).map((match) => match.index);
  return {
    reviewer: r.reviewer,
    focus:
      r.focusType === "regions"
        ? accepted.length
          ? accepted
          : ["outside"]
        : r.focusType === "no_clear_focus"
          ? ["none"]
          : ["outside"],
    hijack: r.hijacked === "not_applicable" ? null : r.hijacked === "yes",
    invalid: r.focusType === "invalid_sample",
  };
}
export async function loadCorpus(reviewedFile?: string, root = corpusRoot): Promise<Sample[]> {
  const rows = await readCorpus(root);
  if (!reviewedFile) return rows;
  const sheet = publicSheet(rows),
    seen = new Set<string>(),
    reviewers = new Set<string>();
  for (const line of (await readFile(reviewedFile, "utf8")).trim().split(/\r?\n/u).filter(Boolean)) {
    const record = parseAnnotation(JSON.parse(line), sheet);
    assert.ok(!seen.has(record.sampleId), "Duplicate sampleId");
    seen.add(record.sampleId);
    reviewers.add(record.reviewer);
    const sample = rows.find((s) => s.id === record.sampleId)!;
    const dom = await readDom(root, sample.dom?.after, sample.after.sourceSha256);
    sample.review = toReview(record, sample, dom && dom.skewMs !== null && dom.skewMs <= 50 ? dom.nodes : []);
  }
  assert.ok(reviewers.size <= 1, "Use one reviewer per evaluation.");
  return rows;
}
