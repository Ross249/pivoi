import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { domNodeSchema, type DomNode } from "@pivoi/contracts";

export interface DomEvidence {
  schemaVersion: "pivoi-dom/1";
  imageSha256: string;
  source: "capture-snapshot" | "archived-regions" | "candidate-only";
  timestampMs: number;
  skewMs: number | null;
  nodes: DomNode[];
}
export async function writeDom(root: string, value: DomEvidence): Promise<string> {
  const text = JSON.stringify(value) + "\n";
  const name = "dom/" + createHash("sha256").update(text).digest("hex") + ".json";
  await mkdir(join(root, "dom"), { recursive: true });
  await writeFile(join(root, name), text);
  return name;
}
export async function readDom(
  root: string,
  name: string | null | undefined,
  imageSha256: string,
): Promise<DomEvidence | null> {
  if (!name) return null;
  assert.match(name, /^dom\/[a-f0-9]{64}\.json$/u);
  const bytes = await readFile(join(root, name));
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    name.slice(4, -5),
    "DOM content hash mismatch",
  );
  const data: DomEvidence = JSON.parse(bytes.toString("utf8"));
  assert.equal(data.schemaVersion, "pivoi-dom/1");
  assert.equal(data.imageSha256, imageSha256, "DOM belongs to a different screenshot");
  assert.ok(["capture-snapshot", "archived-regions", "candidate-only"].includes(data.source));
  assert.ok(Number.isFinite(data.timestampMs) && data.timestampMs >= 0);
  assert.ok(data.skewMs === null || (Number.isFinite(data.skewMs) && data.skewMs >= 0));
  data.nodes = domNodeSchema.array().max(900).parse(data.nodes);
  return data;
}
