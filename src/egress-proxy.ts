import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { resolveTarget, type TargetPolicy } from "./security";

/** Browser-level routing skips redirect hops. This proxy validates and pins each
 * network destination while preserving HTTP streams and encrypted TLS tunnels. */
export async function startEgressProxy(onBlocked: () => void = () => {}, policy: TargetPolicy = {}) {
  const sockets = new Set<Duplex>();
  const track = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const forward = async (incoming: IncomingMessage, response: ServerResponse) => {
    let target: Awaited<ReturnType<typeof resolveTarget>>;
    try {
      target = await resolveTarget(incoming.url ?? "", policy);
      if (target.url.protocol !== "http:") throw new Error("HTTP proxy requests require HTTP URLs.");
    } catch {
      onBlocked();
      response.writeHead(403).end("Destination blocked");
      return;
    }
    if (incoming.destroyed || response.destroyed) return;
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: target.url.host, connection: "close" };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = request({ hostname: target.address, port: Number(target.url.port) || 80,
      path: target.url.pathname + target.url.search, method: incoming.method, headers, timeout: 20_000 }, remote => {
      response.writeHead(remote.statusCode ?? 502, remote.headers);
      remote.pipe(response);
      remote.on("error", () => response.destroy());
    });
    upstream.on("socket", track);
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502).end("Upstream connection failed");
      else response.destroy();
    });
    incoming.on("error", () => upstream.destroy());
    response.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  };
  const tunnel = async (incoming: IncomingMessage, client: Duplex, head: Buffer) => {
    let target: Awaited<ReturnType<typeof resolveTarget>>;
    try { target = await resolveTarget(`https://${incoming.url ?? ""}`, policy); }
    catch { onBlocked(); client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    if (client.destroyed) return;
    const remote = track(connect({ host: target.address, port: Number(target.url.port) || 443 }));
    remote.setTimeout(20_000, () => remote.destroy());
    remote.once("connect", () => {
      if (client.destroyed) { remote.destroy(); return; }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) remote.write(head);
      client.pipe(remote);
      remote.pipe(client);
    });
    remote.once("error", () => client.destroy());
    remote.once("close", () => client.destroy());
    client.once("close", () => remote.destroy());
  };
  const upgrade = async (incoming: IncomingMessage, client: Duplex, clientHead: Buffer) => {
    let target: Awaited<ReturnType<typeof resolveTarget>>;
    try {
      if (incoming.method !== "GET" || incoming.headers.upgrade?.toLowerCase() !== "websocket") throw new Error("Only WebSocket upgrades are supported.");
      target = await resolveTarget((incoming.url ?? "").replace(/^ws:/, "http:"), policy);
      if (target.url.protocol !== "http:") throw new Error("Encrypted sockets must use CONNECT.");
    } catch { onBlocked(); client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    if (client.destroyed) return;
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: target.url.host, connection: "Upgrade", upgrade: "websocket" };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = request({ hostname: target.address, port: Number(target.url.port) || 80,
      path: target.url.pathname + target.url.search, method: "GET", headers, timeout: 20_000 });
    upstream.on("socket", track);
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.once("upgrade", (response, socket, serverHead) => {
      const remote = track(socket);
      if (client.destroyed) { remote.destroy(); return; }
      // Preserve all handshake headers, including negotiated subprotocols and
      // extensions, rather than constructing a partial WebSocket handshake.
      const responseHeaders: string[] = [];
      for (let index = 0; index < response.rawHeaders.length; index += 2) responseHeaders.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
      client.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage ?? "Switching Protocols"}\r\n${responseHeaders.join("\r\n")}\r\n\r\n`);
      if (serverHead.length) client.write(serverHead);
      if (clientHead.length) remote.write(clientHead);
      remote.pipe(client);
      client.pipe(remote);
      remote.once("error", () => client.destroy());
      remote.once("close", () => client.destroy());
      client.once("close", () => remote.destroy());
    });
    upstream.once("response", response => {
      // A rejected upgrade does not create a tunnel. In particular, this path
      // never follows an upstream redirect outside the destination policy.
      response.resume();
      client.end(`HTTP/1.1 ${response.statusCode ?? 502} WebSocket upgrade rejected\r\nConnection: close\r\n\r\n`);
    });
    client.once("close", () => upstream.destroy());
    upstream.end();
  };
  const server = createServer((incoming, response) => {
    void forward(incoming, response).catch(() => response.destroy());
  });
  server.maxConnections = 256;
  server.on("connection", socket => {
    track(socket);
    (socket as Socket).setTimeout(20_000, () => socket.destroy());
  });
  server.on("connect", (incoming, client, head) => {
    void tunnel(incoming, client, head).catch(() => client.destroy());
  });
  server.on("upgrade", (incoming, socket, head) => { void upgrade(incoming, socket, head).catch(() => socket.destroy()); });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to start the capture egress proxy.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
