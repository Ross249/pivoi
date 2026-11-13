import { mkdir, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Audit, AuditPair } from "./types";

interface PairRecord { id: string; createdAt: string; desktopId: string; mobileId: string }
const validId = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(value);

export class AuditStore {
  readonly audits = new Map<string, Audit>();
  private pairs = new Map<string, PairRecord>();
  private pairAdmissions = new Set<string>();
  private writes = new Map<string, Promise<void>>();
  constructor(readonly directory: string) {}

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const pairDirectory = join(this.directory, ".pairs");
    await mkdir(pairDirectory, { recursive: true });
    const committed = new Map<string, PairRecord>();
    for (const entry of await readdir(pairDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const record = await Bun.file(join(pairDirectory, entry.name)).json() as PairRecord;
        if (!validId(record.id) || entry.name !== `${record.id}.json` || !validId(record.desktopId) || !validId(record.mobileId) || record.desktopId === record.mobileId || typeof record.createdAt !== "string" || !Number.isFinite(Date.parse(record.createdAt))) continue;
        committed.set(record.id, record);
      } catch { /* A partial manifest never commits a pair. */ }
    }
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !validId(entry.name)) continue;
      try {
        const audit = await Bun.file(join(this.directory, entry.name, "audit.json")).json() as Audit;
        if (audit.id !== entry.name || typeof audit.createdAt !== "string" || !Number.isFinite(Date.parse(audit.createdAt)) ||
          !audit.config || typeof audit.config !== "object" || typeof audit.config.url !== "string" ||
          !Array.isArray(audit.annotations) || typeof audit.progress !== "string" ||
          !["queued", "recording", "analyzing", "complete", "failed"].includes(audit.status) ||
          (audit.status === "complete" && (!audit.capture || !audit.report)) ||
          (audit.capture && (!Array.isArray(audit.capture.frames) || !Array.isArray(audit.capture.events))) ||
          (audit.report && (!Array.isArray(audit.report.timelines) || !Array.isArray(audit.report.diagnostics) || !Array.isArray(audit.report.notes)))) continue;
        if (audit.pairId !== undefined || audit.pairedAuditId !== undefined) {
          const pair = committed.get(audit.pairId ?? "");
          if (!pair || !["desktop", "mobile"].includes(audit.config.device)) continue;
          const ownId = audit.config.device === "desktop" ? pair.desktopId : pair.mobileId;
          const siblingId = audit.config.device === "desktop" ? pair.mobileId : pair.desktopId;
          if (audit.id !== ownId || audit.pairedAuditId !== siblingId) continue;
        }
        this.audits.set(audit.id, audit);
        if (!["complete", "failed"].includes(audit.status)) {
          audit.status = "failed";
          audit.error = "The app stopped before this audit finished. Start a new analysis.";
          audit.progress = "Interrupted";
          await this.save(audit);
        }
      } catch { /* Ignore incomplete/corrupt files; other reports remain available. */ }
    }
    for (const record of committed.values()) {
      if (this.audits.has(record.desktopId) && this.audits.has(record.mobileId)) this.pairs.set(record.id, record);
    }
  }

  path(id: string): string { return join(this.directory, id); }
  list(): Audit[] { return [...this.audits.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  get(id: string): Audit | undefined { return this.audits.get(id); }
  getPair(id: string): AuditPair | undefined {
    const record = this.pairs.get(id);
    if (!record) return;
    const desktop = this.audits.get(record.desktopId), mobile = this.audits.get(record.mobileId);
    if (!desktop || !mobile) return;
    return { id: record.id, createdAt: record.createdAt, audits: { desktop, mobile } };
  }

  /** Both private snapshots precede one atomic commit marker. Neither audit is
   * exposed or queued until that marker commits; abandoned drafts are ignored
   * on restart. Only directories created by this operation can be rolled back. */
  async savePair(pair: AuditPair): Promise<void> {
    const { desktop, mobile } = pair.audits;
    if (![pair.id, desktop.id, mobile.id].every(validId) || typeof pair.createdAt !== "string" || !Number.isFinite(Date.parse(pair.createdAt)) || desktop.id === mobile.id ||
      desktop.pairId !== pair.id || mobile.pairId !== pair.id || desktop.pairedAuditId !== mobile.id || mobile.pairedAuditId !== desktop.id ||
      desktop.config.device !== "desktop" || mobile.config.device !== "mobile") throw new Error("Invalid paired audit links.");
    if (this.pairs.has(pair.id) || this.pairAdmissions.has(pair.id) || this.audits.has(desktop.id) || this.audits.has(mobile.id)) throw new Error("Paired audit already exists.");
    this.pairAdmissions.add(pair.id);
    try { await this.commitPair(pair); }
    finally { this.pairAdmissions.delete(pair.id); }
  }

  private async commitPair(pair: AuditPair): Promise<void> {
    const { desktop, mobile } = pair.audits;
    const pairDirectory = join(this.directory, ".pairs");
    await mkdir(pairDirectory, { recursive: true });
    const manifest = join(pairDirectory, `${pair.id}.json`), temporary = `${manifest}.${crypto.randomUUID()}.tmp`;
    if (await Bun.file(manifest).exists()) throw new Error("Paired audit already exists.");
    const created: string[] = [];
    try {
      for (const audit of [desktop, mobile]) { const directory = this.path(audit.id); await mkdir(directory); created.push(directory); }
      const writes = await Promise.allSettled([this.persist(desktop, false), this.persist(mobile, false)]);
      const failed = writes.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      const record: PairRecord = { id: pair.id, createdAt: pair.createdAt, desktopId: desktop.id, mobileId: mobile.id };
      await Bun.write(temporary, JSON.stringify(record));
      await rename(temporary, manifest);
      this.audits.set(desktop.id, desktop); this.audits.set(mobile.id, mobile);
      this.pairs.set(pair.id, record);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      await Promise.all(created.map(directory => rm(directory, { recursive: true, force: true })));
      throw error;
    }
  }

  save(audit: Audit): Promise<void> { return this.persist(audit, true); }
  private persist(audit: Audit, publish: boolean): Promise<void> {
    const snapshot = JSON.stringify(audit, null, 2);
    const pending = (this.writes.get(audit.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const directory = this.path(audit.id);
      await mkdir(directory, { recursive: true });
      const temp = join(directory, "audit.json.tmp");
      await Bun.write(temp, snapshot);
      await rename(temp, join(directory, "audit.json"));
      if (publish) this.audits.set(audit.id, audit);
    });
    this.writes.set(audit.id, pending);
    return pending.finally(() => {
      if (this.writes.get(audit.id) === pending) this.writes.delete(audit.id);
    });
  }
}
