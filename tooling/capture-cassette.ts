import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureBundleSchema, errorMessage, failure, success, type CaptureOptions, type CapturePort } from "@peek/contracts";

function location(directory: string, options: CaptureOptions) {
  const key = createHash("sha256").update(JSON.stringify([
    "peek-capture/1", new URL(options.url).href, options.viewport.width, options.viewport.height,
    options.throttle, options.quietMs, options.timeoutMs,
    ...(options.adaptiveTimeout ? ["adaptive-60s"] : []),
    ...(options.wait ? [options.wait.state, options.wait.selector] : []),
    ...(options.device === "mobile" ? ["pixel-7"] : []),
  ])).digest("hex");
  const folder = join(directory, "captures");
  return { key, folder, path: join(folder, `${key}.json`) };
}

export function recordCapture(directory: string, driver: CapturePort): CapturePort {
  return {
    async capture(options, signal, notify, progress) {
      const captured = await driver.capture(options, signal, notify, progress);
      if (!captured.ok) return captured;
      const { key, folder, path } = location(directory, options);
      const staging = join(folder, `.${key}.${randomUUID()}.tmp`);
      try {
        await mkdir(folder, { recursive: true });
        await writeFile(staging, JSON.stringify({ key, bundle: captured.value }), { flag: "wx", signal });
        signal.throwIfAborted();
        await rename(staging, path);
        return captured;
      } catch (error) {
        try { await rm(staging, { force: true }); }
        catch (cleanup) {
          return failure("CAPTURE_CASSETTE_WRITE_FAILED", `Could not clear staged capture ${key}. ${errorMessage(cleanup)}`);
        }
        return signal.aborted ? failure("AUDIT_DEADLINE", "Capture recording was cancelled.")
          : failure("CAPTURE_CASSETTE_WRITE_FAILED", `Could not record capture ${key}. ${errorMessage(error)}`);
      }
    },
  };
}

export function replayCapture(directory: string): CapturePort {
  return {
    async capture(options, signal, notify) {
      const { key, path } = location(directory, options);
      try {
        const record: unknown = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
        if (!record || typeof record !== "object" || !("key" in record) || record.key !== key || !("bundle" in record)) {
          return failure("CAPTURE_CASSETTE_INVALID", `Capture ${key} does not match the requested profile.`);
        }
        const parsed = captureBundleSchema.safeParse(record.bundle);
        if (!parsed.success || parsed.data.viewport.width !== options.viewport.width
          || parsed.data.viewport.height !== options.viewport.height) {
          return failure("CAPTURE_CASSETTE_INVALID", `Capture ${key} contains invalid evidence.`);
        }
        signal.throwIfAborted();
        for (const frame of parsed.data.frames) notify({ action: "frame", frame });
        notify({ action: "drain" });
        return success(parsed.data);
      } catch (error) {
        if (signal.aborted) return failure("AUDIT_DEADLINE", "Capture replay was cancelled.");
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return failure("CAPTURE_CASSETTE_MISS", `No capture for ${key}. Record the same URL and capture options with --jev-mode live --record.`);
        }
        return failure("CAPTURE_CASSETTE_INVALID", `Could not read capture ${key}. ${errorMessage(error).slice(0, 200)}`);
      }
    },
  };
}
