import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Audit } from "./types";

export class AuditStore {
  readonly audits = new Map<string, Audit>();
  private writes = new Map<string, Promise<void>>();
  constructor(readonly directory: string) {}

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\da-f-]{36}$/.test(entry.name)) continue;
      try {
        const audit = await Bun.file(join(this.directory, entry.name, "audit.json")).json() as Audit;
        if (audit.id !== entry.name || typeof audit.createdAt !== "string" || !Number.isFinite(Date.parse(audit.createdAt)) ||
          !audit.config || typeof audit.config !== "object" || typeof audit.config.url !== "string" ||
          !Array.isArray(audit.annotations) || typeof audit.progress !== "string" ||
          !["queued", "recording", "analyzing", "complete", "failed"].includes(audit.status) ||
          (audit.status === "complete" && (!audit.capture || !audit.report)) ||
          (audit.capture && (!Array.isArray(audit.capture.frames) || !Array.isArray(audit.capture.events))) ||
          (audit.report && (!Array.isArray(audit.report.timelines) || !Array.isArray(audit.report.diagnostics) || !Array.isArray(audit.report.notes)))) continue;
        this.audits.set(audit.id, audit);
        if (!["complete", "failed"].includes(audit.status)) {
          audit.status = "failed";
          audit.error = "The app stopped before this audit finished. Start a new analysis.";
          audit.progress = "Interrupted";
          await this.save(audit);
        }
      } catch { /* Ignore incomplete/corrupt files; other reports remain available. */ }
    }
  }

  path(id: string): string { return join(this.directory, id); }
  list(): Audit[] { return [...this.audits.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  get(id: string): Audit | undefined { return this.audits.get(id); }

  save(audit: Audit): Promise<void> {
    const snapshot = JSON.stringify(audit, null, 2);
    const pending = (this.writes.get(audit.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const directory = this.path(audit.id);
      await mkdir(directory, { recursive: true });
      const temp = join(directory, "audit.json.tmp");
      await Bun.write(temp, snapshot);
      await rename(temp, join(directory, "audit.json"));
      this.audits.set(audit.id, audit);
    });
    this.writes.set(audit.id, pending);
    return pending.finally(() => {
      if (this.writes.get(audit.id) === pending) this.writes.delete(audit.id);
    });
  }
}
