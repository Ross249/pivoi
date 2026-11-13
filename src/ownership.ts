import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

/** One writer owns a report directory. Process death leaves a recoverable PID
 * record; a live app/CLI can never be mistaken for an interrupted previous run. */
export async function acquireOwnership(directory: string): Promise<{ release(): Promise<void> }> {
  await mkdir(directory, { recursive: true });
  const path = join(directory, ".owner.lock");
  const recoveryPath = join(directory, ".owner-recovery.lock");
  const token = crypto.randomUUID();
  const record = JSON.stringify({ pid: process.pid, token });
  const claim = async () => {
    const file = await open(path, "wx", 0o600);
    try { await file.writeFile(record); }
    catch (error) { await unlink(path).catch(() => {}); throw error; }
    finally { await file.close(); }
  };
  try { await claim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Serialize stale-lock recovery. A second claimant may fail, but cannot
    // delete a new live owner's lock between checking and replacing it.
    let recovery;
    try { recovery = await open(recoveryPath, "wx", 0o600); }
    catch { throw new Error(`Report ownership is being recovered. Retry shortly; if no VAI process is running, remove ${recoveryPath}.`); }
    try {
      let previous: { pid?: number };
      try { previous = JSON.parse(await readFile(path, "utf8")); }
      catch { throw new Error(`Cannot verify report ownership. If no VAI process is running, remove ${path}.`); }
      if (!Number.isInteger(previous.pid) || previous.pid! <= 0) throw new Error(`Invalid ownership record at ${path}.`);
      let alive = true;
      try { process.kill(previous.pid!, 0); }
      catch (probe) { if ((probe as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
      if (alive) throw new Error(`Another VAI server or CLI (PID ${previous.pid}) is using ${directory}. Stop it or choose a different DATA_DIR.`);
      await unlink(path);
      await claim();
    } finally {
      await recovery.close();
      await unlink(recoveryPath).catch(() => {});
    }
  }
  let releasePromise: Promise<void> | undefined;
  return {
    release() {
      return releasePromise ??= (async () => {
      try {
        const owner = JSON.parse(await readFile(path, "utf8")) as { token?: string };
        if (owner.token === token) await unlink(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      })();
    },
  };
}
