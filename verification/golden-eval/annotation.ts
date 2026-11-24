import { polygonArea, type PaintPoint } from "./regions.ts";
export const annotationVersion = "pivoi-review/4";
export type FocusType = "regions" | "no_clear_focus" | "invalid_sample";
export type Hijacked = "yes" | "no" | "not_applicable";
export interface Region {
  id: string;
  points: PaintPoint[];
}
export interface PublicSample {
  id: string;
  site: string;
  url: string;
  device: string;
  beforeIsBlank: boolean;
  viewport: { width: number; height: number };
  before: { id: string; ms: number; image: string; sourceSha256: string };
  after: { id: string; ms: number; image: string; sourceSha256: string };
}
export interface ReviewSheet {
  id: string;
  samples: PublicSample[];
  plannedCases?: Pick<PublicSample, "id" | "site" | "url" | "device">[];
}
export interface Annotation {
  schemaVersion: typeof annotationVersion;
  corpusId: string;
  sampleId: string;
  reviewer: string;
  images: { before: string; after: string };
  focusType: FocusType | null;
  regions: Region[];
  attentionShift: { from: PaintPoint; to: PaintPoint } | null;
  hijacked: Hijacked | null;
  elapsedMs: number;
  source: "freehand" | "rectangle" | "mixed";
  viewedDiff: boolean;
  note: string;
  reviewedAt: string | null;
}
export function emptyRecord(corpusId: string, sample: PublicSample, reviewer: string): Annotation {
  return {
    schemaVersion: annotationVersion,
    corpusId,
    sampleId: sample.id,
    reviewer,
    images: { before: sample.before.sourceSha256, after: sample.after.sourceSha256 },
    focusType: null,
    regions: [],
    attentionShift: null,
    hijacked: null,
    elapsedMs: 0,
    source: "freehand",
    viewedDiff: false,
    note: "",
    reviewedAt: null,
  };
}
export function answered(record: Annotation): boolean {
  return Boolean(
    record.reviewer.trim() &&
      record.focusType &&
      record.hijacked &&
      (record.focusType !== "regions" || record.regions.length > 0),
  );
}
export function parseAnnotation(
  value: unknown,
  sheet: ReviewSheet,
  format: "jsonl" | "draft" = "jsonl",
): Annotation {
  function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw Error("標註格式錯誤 · " + message);
  }
  function point(p: unknown) {
    check(p && typeof p === "object", "point");
    const p2 = p as PaintPoint;
    check(
      Object.keys(p2).length === 2 &&
        [p2.x, p2.y].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1),
      "point coordinates",
    );
  }
  check(value && typeof value === "object" && !Array.isArray(value), "record");
  const a = value as Annotation;
  const sample = sheet.samples.find((s) => s.id === a.sampleId);
  check(
    a.schemaVersion === annotationVersion && a.corpusId === sheet.id && sample,
    "corpusId / sampleId / schemaVersion",
  );
  check(
    Object.keys(a).every((key) =>
      [
        "schemaVersion",
        "corpusId",
        "sampleId",
        "reviewer",
        "images",
        "focusType",
        "regions",
        "attentionShift",
        "hijacked",
        "elapsedMs",
        "source",
        "viewedDiff",
        "note",
        "reviewedAt",
      ].includes(key),
    ),
    "unexpected field",
  );
  check(
    typeof a.reviewer === "string" &&
      a.reviewer === a.reviewer.trim() &&
      a.reviewer.length > 0 &&
      a.reviewer.length <= 160,
    "reviewer",
  );
  check(
    a.images?.before === sample.before.sourceSha256 &&
      a.images?.after === sample.after.sourceSha256 &&
      Object.keys(a.images).length === 2,
    "screenshot hashes",
  );
  check(["freehand", "rectangle", "mixed"].includes(a.source) && typeof a.viewedDiff === "boolean", "source / viewedDiff");
  check(
    a.focusType === null || ["regions", "no_clear_focus", "invalid_sample"].includes(a.focusType),
    "focusType",
  );
  check(Array.isArray(a.regions) && a.regions.length <= 12, "regions");
  const ids = new Set<string>();
  for (const region of a.regions) {
    check(
      region &&
        typeof region.id === "string" &&
        /^[a-zA-Z0-9_-]{1,80}$/u.test(region.id) &&
        !ids.has(region.id),
      "region id",
    );
    ids.add(region.id);
    check(
      Object.keys(region).every((key) => key === "id" || key === "points"),
      "region fields",
    );
    check(
      Array.isArray(region.points) && region.points.length >= 3 && region.points.length <= 512,
      "polygon points",
    );
    region.points.forEach(point);
    check(polygonArea(region.points) >= 0.00001, "標註範圍太小，請框選一個區域");
  }
  check((a.focusType === "regions") === a.regions.length > 0, "focusType / regions");
  if (a.attentionShift !== null) {
    check(a.attentionShift && a.focusType === "regions" && !sample.beforeIsBlank, "attentionShift");
    check(Object.keys(a.attentionShift).length === 2, "attentionShift fields");
    point(a.attentionShift.from);
    point(a.attentionShift.to);
  }
  check(a.hijacked === null || ["yes", "no", "not_applicable"].includes(a.hijacked), "hijacked");
  const expected =
    a.focusType === "invalid_sample" || sample.beforeIsBlank
      ? "not_applicable"
      : a.attentionShift
        ? "yes"
        : "no";
  check(a.hijacked === null || a.hijacked === expected, "attentionShift / hijacked");
  check(Number.isSafeInteger(a.elapsedMs) && a.elapsedMs >= 0, "elapsedMs");
  check(typeof a.note === "string" && a.note.length <= 4000, "note");
  check(
    (format === "draft" && a.reviewedAt === null) ||
      (typeof a.reviewedAt === "string" &&
        /^\d{4}-\d\d-\d\dT/u.test(a.reviewedAt) &&
        Number.isFinite(Date.parse(a.reviewedAt)) &&
        answered(a)),
    "reviewedAt",
  );
  return structuredClone(a);
}
