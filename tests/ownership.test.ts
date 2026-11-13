import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireOwnership } from "../src/ownership";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function directory() {
  const root = join(homedir(), "Downloads/lighthouse-vai/test-temp");
  await mkdir(root, { recursive: true });
  const path = await mkdtemp(join(root, "ownership-"));
  directories.push(path);
  return path;
}
test("a live writer excludes second startup and releases ownership", async () => {
  const path = await directory();
  const first = await acquireOwnership(path);
  await expect(acquireOwnership(path)).rejects.toThrow("Another VAI server or CLI");
  const release = first.release();
  expect(first.release()).toBe(release);
  await release;
  const second = await acquireOwnership(path);
  await first.release(); // Old owners cannot release the new generation.
  await expect(acquireOwnership(path)).rejects.toThrow("Another VAI server or CLI");
  await second.release();
});
test("a dead process can be recovered without admitting two writers", async () => {
  const path = await directory();
  const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  await Bun.write(join(path, ".owner.lock"), JSON.stringify({pid:child.pid, token:"dead"}));
  const attempts = await Promise.allSettled([acquireOwnership(path), acquireOwnership(path)]);
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
  for (const attempt of attempts) if (attempt.status === "fulfilled") await attempt.value.release();
});
test("unknown ownership is not deleted on startup", async () => {
  const path = await directory();
  await Bun.write(join(path, ".owner.lock"), "partial");
  await expect(acquireOwnership(path)).rejects.toThrow("Cannot verify report ownership");
  expect(await Bun.file(join(path, ".owner.lock")).text()).toBe("partial");
});
