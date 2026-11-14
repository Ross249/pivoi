import { basename, join } from "node:path";
import { defaultConfig, parseConfig } from "./config";
import { assertTargetUrl } from "./security";
import { AuditStore } from "./store";
import { runAudit, type AuditPipeline } from "./audit-runner";
import type { Annotation, Audit, AuditPair } from "./types";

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

export function createApi(store: AuditStore, pipeline: AuditPipeline, options: { blockedLoopbackPorts?: readonly number[] } = {}) {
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
  type LiveMessage = () => { bytes: Uint8Array; terminal: boolean };
  const encoder = new TextEncoder();
  const message = (audit: Audit): LiveMessage => {
    let encoded: ReturnType<LiveMessage> | undefined;
    // Fast readers share one immutable wire version. If all readers are slow,
    // retain only their latest pending message without serializing discarded
    // updates; the first reader to resume materializes that latest state.
    return () => encoded ??= { bytes: encoder.encode(`data: ${JSON.stringify(audit)}\n\n`), terminal: ["complete", "failed"].includes(audit.status) };
  };
  const listeners = new Map<string, Set<(message: LiveMessage) => void>>();
  const notify = (audit: Audit) => {
    const subscribers = listeners.get(audit.id);
    if (!subscribers?.size) return;
    const current = message(audit);
    for (const fn of subscribers) fn(current);
  };

  const run = (audit: Audit) => runAudit(audit, store, pipeline, notify);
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
        let cleanup = () => {};
        let pump = () => {};
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            let pending: LiveMessage | undefined;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            const finish = () => {
              if (closed) return;
              closed = true;
              pending = undefined;
              clearInterval(heartbeat);
              listeners.get(audit.id)?.delete(send);
              request.signal.removeEventListener("abort", finish);
              try { controller.close(); } catch { /* Already canceled. */ }
            };
            pump = () => {
              if (closed || !pending || (controller.desiredSize ?? 0) <= 0) return;
              const current = pending;
              pending = undefined;
              try {
                const snapshot = current();
                controller.enqueue(snapshot.bytes);
                if (snapshot.terminal) finish();
              } catch { finish(); }
            };
            // A slow viewer needs the latest snapshot, not an unbounded queue
            // of increasingly large historical copies of the same capture.
            const send = (current: LiveMessage) => { if (!closed) { pending = current; pump(); } };
            cleanup = finish;
            if (!listeners.has(audit.id)) listeners.set(audit.id, new Set());
            listeners.get(audit.id)!.add(send);
            request.signal.addEventListener("abort", finish, { once: true });
            heartbeat = setInterval(() => {
              if (closed || pending || (controller.desiredSize ?? 0) <= 0) return;
              try { controller.enqueue(encoder.encode(": heartbeat\n\n")); } catch { finish(); }
            }, 10000);
            send(message(audit));
          },
          pull() { pump(); },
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
