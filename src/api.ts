import { basename, join } from "node:path";
import { defaultConfig, parseConfig } from "./config";
import { assertTargetUrl } from "./security";
import { AuditStore } from "./store";
import type { Annotation, Audit, AuditConfig, AuditPair, AttentionReport, CaptureResult, ProgressCallback } from "./types";

interface Pipeline {
  capture(config: AuditConfig, directory: string, progress: ProgressCallback): Promise<CaptureResult>;
  analyze(capture: CaptureResult, config: AuditConfig, directory: string, progress: ProgressCallback): Promise<AttentionReport>;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
function failure(message: string, status = 400): Response { return json({ error: message }, status); }

async function body(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new Error("Send application/json.");
  if (Number(request.headers.get("content-length")) > 16384) throw new Error("Request body is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("A JSON request body is required.");
  let content = "";
  let size = 0;
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) { await reader.cancel(); throw new Error("Request body is too large."); }
      content += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(content + decoder.decode());
}

export function createApi(store: AuditStore, pipeline: Pipeline, options: { blockedLoopbackPorts?: readonly number[] } = {}) {
  const queue: Audit[] = [];
  let running = 0;
  let admissions = 0;
  const annotationWrites = new Map<string, Promise<Response>>();
  async function serializeAnnotations(id: string, operation: () => Promise<Response>): Promise<Response> {
    const pending = (annotationWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    annotationWrites.set(id, pending);
    try { return await pending; }
    finally { if (annotationWrites.get(id) === pending) annotationWrites.delete(id); }
  }
  const listeners = new Map<string, Set<(audit: Audit) => void>>();
  const notify = (audit: Audit) => { for (const fn of listeners.get(audit.id) ?? []) fn(audit); };

  async function run(audit: Audit) {
    const progress = (message: string) => { audit.progress = message; notify(audit); };
    try {
      audit.status = "recording";
      progress("Opening a fresh browser session…");
      await store.save(audit);
      audit.capture = await pipeline.capture(audit.config, store.path(audit.id), progress);
      if (audit.capture.pageAccess === "challenge") throw new Error("The website presented an access challenge. Visual analysis was skipped.");
      if (audit.capture.pageAccess === "http-error" || (audit.capture.httpStatus ?? 200) >= 400) throw new Error(`The website returned an HTTP error${audit.capture.httpStatus ? ` (${audit.capture.httpStatus})` : ""}. Visual analysis was skipped.`);
      audit.status = "analyzing";
      progress(audit.config.analyzer === "jev" ? "Scoring visual regions with Jev…" : "Computing heuristic preview…");
      await store.save(audit);
      audit.report = await pipeline.analyze(audit.capture, audit.config, store.path(audit.id), progress);
      audit.status = "complete";
      audit.progress = "Analysis complete";
    } catch (error) {
      audit.status = "failed";
      audit.progress = "Analysis failed";
      audit.error = error instanceof Error ? error.message : "Unexpected analysis error";
      if (process.env.JEV_API_KEY) audit.error = audit.error.split(process.env.JEV_API_KEY).join("[redacted]");
    }
    try { await store.save(audit); } catch { audit.status = "failed"; audit.error = "Could not save the report. Check disk access and free space."; }
    notify(audit);
  }
  function drain() {
    while (running < 2 && queue.length) {
      // A linked pair waits for both worker slots, rather than recording one
      // device while its sibling remains queued behind an unrelated job.
      const first = queue[0];
      const together = first.pairedAuditId && queue[1]?.id === first.pairedAuditId;
      if (together && running !== 0) return;
      const group = queue.splice(0, together ? 2 : 1);
      for (const audit of group) {
        running++;
        void run(audit).finally(() => { running--; drain(); });
      }
    }
  }

  function sharedInput(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a JSON settings object.");
    const value = input as Record<string, unknown>;
    if (value.network !== undefined && value.network !== "public") throw new Error("Only public websites can be analyzed.");
    return value;
  }

  return async function api(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return failure("This app only serves localhost.", 403);
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return failure("Cross-origin requests are not allowed.", 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return failure("Cross-site requests are not allowed.", 403);
    try {
      const parts = url.pathname.split("/").filter(Boolean);
      if (url.pathname === "/api/config" && request.method === "GET") {
        return json({ jevConfigured: Boolean(process.env.JEV_API_KEY), defaults: defaultConfig() });
      }
      if (url.pathname === "/api/audit-pairs") {
        if (request.method !== "POST") return failure("Method not allowed", 405);
        if (queue.length + admissions + 2 > 4) return failure("The local queue is full. Wait for an audit to finish.", 429);
        admissions += 2;
        try {
          const input = sharedInput(await body(request));
          const config = parseConfig({ ...input, device: "desktop", network: "public" });
          await assertTargetUrl(config.url, { network: "public", blockedLoopbackPorts: options.blockedLoopbackPorts });
          const id = crypto.randomUUID(), desktopId = crypto.randomUUID(), mobileId = crypto.randomUUID(), createdAt = new Date().toISOString();
          const make = (device: "desktop" | "mobile", auditId: string, siblingId: string): Audit => ({ id: auditId, createdAt, pairId: id, pairedAuditId: siblingId,
            config: { ...structuredClone(config), device }, status: "queued", progress: "Waiting for browser…", annotations: [] });
          const pair: AuditPair = { id, createdAt, audits: { desktop: make("desktop", desktopId, mobileId), mobile: make("mobile", mobileId, desktopId) } };
          await store.savePair(pair);
          queue.push(pair.audits.desktop, pair.audits.mobile);
          const response = json(pair, 202);
          drain();
          return response;
        } finally { admissions -= 2; }
      }
      if (parts[0] === "api" && parts[1] === "audit-pairs" && parts.length === 3 && request.method === "GET") {
        const pair = store.getPair(parts[2]);
        return pair ? json(pair) : failure("Audit pair not found", 404);
      }
      if (url.pathname === "/api/audits") {
        if (request.method === "GET") return json(store.list().slice(0, 30).map(audit => ({ ...audit, capture: undefined, report: undefined })));
        if (request.method !== "POST") return failure("Method not allowed", 405);
        // Reserve a slot before reading the body or resolving DNS: concurrent
        // requests must not all pass the capacity check while awaiting I/O.
        if (queue.length + admissions >= 4) return failure("The local queue is full. Wait for an audit to finish.", 429);
        admissions++;
        try {
          const config = parseConfig(sharedInput(await body(request)));
          await assertTargetUrl(config.url, { network: "public", blockedLoopbackPorts: options.blockedLoopbackPorts });
          const audit: Audit = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), config,
            status: "queued", progress: "Waiting for browser…", annotations: [] };
          await store.save(audit);
          queue.push(audit);
          const response = json(audit, 202);
          drain();
          return response;
        } finally { admissions--; }
      }
      if (parts[0] !== "api" || parts[1] !== "audits" || !parts[2]) return failure("Not found", 404);
      const audit = store.get(parts[2]);
      if (!audit) return failure("Audit not found", 404);
      if (parts.length === 3 && request.method === "GET") return json(audit);
      if (parts[3] === "report" && request.method === "GET") {
        return new Response(JSON.stringify(audit, null, 2), { headers: {
          "Content-Type": "application/json", "Content-Disposition": `attachment; filename="lighthouse-${audit.id}.json"`, "Cache-Control": "no-store",
        } });
      }
      if (parts[3] === "events" && request.method === "GET") {
        const encoder = new TextEncoder();
        let cleanup = () => {};
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            const finish = () => {
              if (closed) return;
              closed = true;
              clearInterval(heartbeat);
              listeners.get(audit.id)?.delete(send);
              request.signal.removeEventListener("abort", finish);
              try { controller.close(); } catch { /* Already canceled. */ }
            };
            const send = (current: Audit) => {
              if (closed) return;
              try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(current)}\n\n`)); } catch { finish(); return; }
              if (["complete", "failed"].includes(current.status)) finish();
            };
            cleanup = finish;
            if (!listeners.has(audit.id)) listeners.set(audit.id, new Set());
            listeners.get(audit.id)!.add(send);
            request.signal.addEventListener("abort", finish, { once: true });
            heartbeat = setInterval(() => { if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n")); }, 10000);
            send(audit);
          },
          cancel() { cleanup(); },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" } });
      }
      if (parts[3] === "frames" && parts.length === 5 && request.method === "GET") {
        const name = decodeURIComponent(parts[4]);
        if (basename(name) !== name || !audit.capture?.frames.some(frame => frame.screenshot === name)) return failure("Frame not found", 404);
        const file = Bun.file(join(store.path(audit.id), name));
        if (!await file.exists()) return failure("Frame not found", 404);
        return new Response(file, { headers: { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" } });
      }
      if (parts[3] === "annotations") {
        if (audit.status !== "complete") return failure("Annotations are available after analysis completes.", 409);
        if (request.method === "POST" && parts.length === 4) {
          const data = await body(request) as Partial<Annotation>;
          return await serializeAnnotations(audit.id, async () => {
            const current = store.get(audit.id)!;
            if (current.annotations.length >= 200) return failure("This report has reached the 200 annotation limit.");
            const frame = current.capture?.frames.find(frame => frame.id === data.frameId);
            const box = data.bbox;
            if (!frame || !box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.x < 0 || box.y < 0 || box.width < 1 || box.height < 1 || box.x + box.width > frame.width + 0.01 || box.y + box.height > frame.height + 0.01) return failure("Annotation must fit inside a captured frame.");
            if (typeof data.note !== "string" || data.note.length > 500) return failure("Annotation note must be at most 500 characters.");
            const annotation: Annotation = { id: crypto.randomUUID(), frameId: frame.id,
              bbox: { x: box.x, y: box.y, width: box.width, height: box.height }, note: data.note };
            const updated = structuredClone(current);
            updated.annotations.push(annotation);
            await store.save(updated);
            return json(annotation, 201);
          });
        }
        if (request.method === "DELETE" && parts.length === 5) {
          return await serializeAnnotations(audit.id, async () => {
            const current = store.get(audit.id)!;
            const index = current.annotations.findIndex(annotation => annotation.id === parts[4]);
            if (index < 0) return failure("Annotation not found", 404);
            const updated = structuredClone(current);
            updated.annotations.splice(index, 1);
            await store.save(updated);
            return new Response(null, { status: 204 });
          });
        }
      }
      return failure("Not found", 404);
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Request failed");
    }
  };
}
