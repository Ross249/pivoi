// Synthetic codec/store fixtures only. These are never published as examples.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { exportExample } from "../scripts/export-examples";
import { AuditStore } from "../src/store";
import type { Audit, AuditPair, SampleFrame } from "../src/types";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const parent = join(homedir(), "Downloads/lighthouse-homepage-examples/test-temp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "export-")); directories.push(directory);
  const source = new AuditStore(join(directory, "originals")); await source.init();
  const pairId = crypto.randomUUID(), desktopId = crypto.randomUUID(), mobileId = crypto.randomUUID(), createdAt = new Date().toISOString();
  const frames = (): SampleFrame[] => [0, 1, 2, 3].map(index => ({ id: `frame-000${index}`, timestampMs: index * 500, screenshot: `frame-000${index}.png`,
    width: 32, height: 24, regions: [], labels: [], eventIds: [], ...(index === 0 ? { assessment: { source: "jev" as const, model: "fixture-only", state: "blank" as const, blankConfidence: 1 },
      liveAnalysis: { state: "complete" as const, queuedAtEpochMs: 1, requestStartedAtEpochMs: 2, completedAtEpochMs: 3 } } : {}) }));
  const audit = (device: "desktop" | "mobile", id: string, sibling: string): Audit => ({ id, pairId, pairedAuditId: sibling, createdAt, status: "complete", progress: "Fixture only", annotations: [],
    config: { url: "https://www.google.com/", device, analyzer: "jev", durationMs: 20000, intervalMs: 500, topN: 5, ready: { type: "timeout" } },
    capture: { frames: frames(), events: [], finalUrl: "https://www.google.com/", durationMs: 20000, viewport: { width: 32, height: 24 }, readyReached: false, warnings: [], pageAccess: "ok" },
    report: { cls: 0, timelines: [], diagnostics: [], analyzedFrames: 1, model: "fixture-only", notes: ["Synthetic test fixture; not a precomputed website report."] } });
  const pair: AuditPair = { id: pairId, createdAt, audits: { desktop: audit("desktop", desktopId, mobileId), mobile: audit("mobile", mobileId, desktopId) } };
  await source.savePair(pair);
  for (const item of Object.values(pair.audits)) for (const [index, frame] of item.capture!.frames.entries()) {
    const bytes = new Uint8Array(32 * 24 * 4).fill(255);
    if (index > 0) for (let y = 0; y < 24; y++) for (let x = 0; x < 32; x++) {
      const at = (y * 32 + x) * 4; bytes[at] = x * 8; bytes[at + 1] = 255 - x * 8; bytes[at + 2] = y * 10;
    }
    if (index === 3) bytes[0] = 55;
    await sharp(bytes, { raw: { width: 32, height: 24, channels: 4 } }).png({ compressionLevel: index === 2 ? 9 : 0 }).toFile(join(source.path(item.id), frame.screenshot));
  }
  return { source, pair, output: join(directory, "portable"), options: { source: source.directory, pairId, siteId: "google", captureRevision: "a".repeat(40), output: join(directory, "portable") } };
}

test("lossless example export preserves every frame, deduplicates decoded pixels and reloads natively", async () => {
  const state = await fixture(), original = await readFile(join(state.source.path(state.pair.audits.desktop.id), "audit.json"));
  const result = await exportExample(state.options);
  expect(result.devices.desktop.frames).toBe(4); expect(result.devices.desktop.uniqueImages).toBe(3);
  const store = new AuditStore(join(state.output, "reports")); await store.init();
  const restored = store.getPair(state.pair.id)!;
  expect(restored.audits.desktop.report).toEqual(state.pair.audits.desktop.report);
  for (const device of ["desktop", "mobile"] as const) {
    const audit = restored.audits[device], before = state.pair.audits[device];
    expect(audit.capture!.frames.map(frame => frame.id)).toEqual(before.capture!.frames.map(frame => frame.id));
    expect(audit.capture!.frames[1].screenshot).toBe(audit.capture!.frames[2].screenshot);
    const provenance = await Bun.file(join(store.path(audit.id), "assets.json")).json();
    expect(provenance.originalAuditSha256).toBe(digest(await readFile(join(state.source.path(audit.id), "audit.json"))));
    expect(provenance.exportedAuditSha256).toBe(digest(await readFile(join(store.path(audit.id), "audit.json"))));
    expect(provenance.frames[1].originalPngSha256).not.toBe(provenance.frames[2].originalPngSha256);
    for (const [index, frame] of audit.capture!.frames.entries()) {
      const expected = await sharp(join(state.source.path(audit.id), before.capture!.frames[index].screenshot)).ensureAlpha().raw().toBuffer();
      const actual = await sharp(join(store.path(audit.id), frame.screenshot)).ensureAlpha().raw().toBuffer();
      expect(actual.equals(expected)).toBe(true);
      expect(provenance.frames[index].exportedWebpSha256).toBe(digest(await readFile(join(store.path(audit.id), frame.screenshot))));
    }
  }
  expect(await readFile(join(state.source.path(state.pair.audits.desktop.id), "audit.json"))).toEqual(original);
  await expect(exportExample(state.options)).rejects.toThrow("never overwritten");
});

test("missing source pixels cannot commit a half pair or modify the originals", async () => {
  const state = await fixture();
  const path = join(state.source.path(state.pair.audits.mobile.id), "audit.json"), original = await readFile(path);
  await rm(join(state.source.path(state.pair.audits.mobile.id), "frame-0003.png"));
  await expect(exportExample(state.options)).rejects.toThrow();
  expect((await readdir(join(state.output, "reports"))).filter(name => !name.startsWith("."))).toEqual([]);
  expect(await Bun.file(join(state.output, "reports", ".pairs", `${state.pair.id}.json`)).exists()).toBe(false);
  expect(await readFile(path)).toEqual(original);
});

test("heuristic or unassessed-zero input is rejected before any report is exported", async () => {
  const state = await fixture();
  const audit = state.pair.audits.desktop;
  delete audit.capture!.frames[0].assessment;
  await state.source.save(audit);
  await expect(exportExample(state.options)).rejects.toThrow("zero frame");
  audit.config.analyzer = "heuristic"; await state.source.save(audit);
  await expect(exportExample(state.options)).rejects.toThrow("complete, linked Jev");
  expect((await readdir(join(state.output, "reports"))).filter(name => !name.startsWith("."))).toEqual([]);
});


test("canonical source/output overlap is rejected before creating any export files", async () => {
  const state = await fixture();
  const auditPath = join(state.source.path(state.pair.audits.desktop.id), "audit.json"), original = await readFile(auditPath);
  for (const output of [state.source.directory, join(state.source.directory, "nested"), dirname(state.source.directory)])
    await expect(exportExample({ ...state.options, output })).rejects.toThrow("must not overlap");
  const alias = join(dirname(state.source.directory), "source-alias");
  await symlink(state.source.directory, alias, "dir");
  await expect(exportExample({ ...state.options, output: join(alias, "nested") })).rejects.toThrow("must not overlap");
  expect(await Bun.file(join(state.source.directory, "manifest.json")).exists()).toBe(false);
  expect(await readFile(auditPath)).toEqual(original);
});


test("symlinked report children cannot redirect output into the source tree", async () => {
  const state = await fixture(), destination = join(state.source.directory, "untouched");
  await mkdir(destination);
  for (const [index, child] of ["reports", "reports/.pairs"].entries()) {
    const output = join(dirname(state.source.directory), `linked-${index}`);
    await mkdir(dirname(join(output, child)), { recursive: true });
    await symlink(destination, join(output, child), "dir");
    await expect(exportExample({ ...state.options, output })).rejects.toThrow("symlinked report");
    expect(await readdir(destination)).toEqual([]);
  }
  const dangling = join(dirname(state.source.directory), "dangling");
  await symlink(join(state.source.directory, "not-created"), dangling, "dir");
  await expect(exportExample({ ...state.options, output: join(dangling, "nested") })).rejects.toThrow("dangling symlink");
  expect(await Bun.file(join(state.source.directory, "not-created", "manifest.json")).exists()).toBe(false);
});
