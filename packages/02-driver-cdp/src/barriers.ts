import type { CDPSession } from "playwright-core";
import { isLoopbackHost, timestampMs, type Count, type TimestampMs } from "@pivoi/contracts";

const sceneAsset = /\.(?:glb|gltf|bin|wasm|ktx2|hdr|exr|drc|basis|f32|gz|data)$/iu;
const loadBlockers = new Set(["Document", "Stylesheet", "Script", "Font"]);
const trackingHost = /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net)$/u;
const devServerHmrPath =
  /^\/(?:__vite_ping|@vite\/ping|__webpack_hmr|_next\/webpack-hmr|__hmr|__hot|__livereload|__parcel_hmr|_nuxt\/hmr|sockjs-node(?:\/|$)|browser-sync(?:\/|$)|esbuild$)/iu;

export type RequestKind = "request" | "load" | "scene" | "ignore";

export function isDevServerBackgroundRequest(type: string | undefined, requestUrl: string): boolean {
  if (type === "Document" || !URL.canParse(requestUrl)) return false;
  const url = new URL(requestUrl);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    isLoopbackHost(url.hostname) &&
    (type === "EventSource" || devServerHmrPath.test(url.pathname))
  );
}

export function classifyRequest(type: string | undefined, requestUrl: string): RequestKind {
  if (type === "Ping" || type === "WebSocket" || !URL.canParse(requestUrl)) return "ignore";
  const url = new URL(requestUrl);
  if (!["http:", "https:"].includes(url.protocol)) return "ignore";
  if (isDevServerBackgroundRequest(type, requestUrl)) return "ignore";
  if (sceneAsset.test(url.pathname)) return "scene";
  if (type !== "Document" && trackingHost.test(url.hostname)) return "ignore";
  return type && loadBlockers.has(type) ? "load" : "request";
}

export function waitForFrameAck(session: CDPSession, id: Count, signal: AbortSignal): Promise<unknown> {
  return session.send("Page.screencastFrameAck", { sessionId: id }, { signal, timeout: 250 });
}

export function networkQuiet() {
  const inflight = new Map<string, { kind: Exclude<RequestKind, "ignore">; loader: string }>();
  let scenes = 0, blocksLoad = 0;
  let quietSince: TimestampMs | undefined = timestampMs(0);
  let fallbackSince: TimestampMs | undefined = quietSince;
  let streamQuietSince: TimestampMs | undefined = quietSince;

  function change(kind: RequestKind | undefined, delta: 1 | -1) {
    if (kind === "scene") scenes += delta;
    if (kind === "load") blocksLoad += delta;
  }
  function update(at: TimestampMs) {
    quietSince = inflight.size <= 2 && scenes === 0 ? quietSince ?? at : undefined;
    fallbackSince = quietSince !== undefined && blocksLoad === 0 ? fallbackSince ?? at : undefined;
    streamQuietSince = inflight.size <= 2 && blocksLoad === 0 ? streamQuietSince ?? at : undefined;
  }
  return {
    get scenes() { return scenes; },
    get quietSince() { return quietSince; },
    get fallbackSince() { return fallbackSince; },
    get streamQuietSince() { return streamQuietSince; },
    request(id: string, kind: RequestKind, loader: string, at: TimestampMs) {
      change(inflight.get(id)?.kind, -1);
      if (kind === "ignore") inflight.delete(id);
      else {
        inflight.set(id, { kind, loader });
        change(kind, 1);
      }
      update(at);
    },
    reset(loader: string, at: TimestampMs) {
      for (const [id, entry] of inflight) {
        if (entry.loader === loader) continue;
        change(entry.kind, -1);
        inflight.delete(id);
      }
      quietSince = fallbackSince = streamQuietSince = undefined;
      update(at);
    },
  };
}
