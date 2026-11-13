import { expect, test } from "bun:test";
import { connect } from "node:net";
import { startEgressProxy } from "../src/egress-proxy";

function handshake(proxyUrl: string, targetUrl: string, finishText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl), target = new URL(targetUrl);
    const socket = connect({ host: proxy.hostname, port: Number(proxy.port) });
    let received = "";
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("WebSocket handshake timed out.")); });
    socket.on("error", reject);
    socket.on("data", data => {
      received += data.toString("utf8");
      if (received.includes(finishText)) { socket.destroy(); resolve(received); }
    });
    socket.once("connect", () => socket.write(`GET ${target.href} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: dev-v1\r\n\r\n`));
  });
}

test("WebSocket proxy preserves the handshake and buffered first message while enforcing destination policy", async () => {
  let upgrades = 0;
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      upgrades++;
      if (server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": "dev-v1", "X-Dev-Handshake": "retained" } })) return;
      return new Response("Upgrade required", { status: 400 });
    },
    websocket: { open(socket) { socket.send("first-live-message"); }, message() {} },
  });
  const allowed = await startEgressProxy(undefined, { network: "local" });
  const blocked = await startEgressProxy(undefined, { network: "local", blockedLoopbackPorts: [site.port!] });
  const publicOnly = await startEgressProxy();
  try {
    const response = await handshake(allowed.url, site.url.href, "first-live-message");
    expect(response).toContain("101 Switching Protocols");
    expect(response.toLowerCase()).toContain("sec-websocket-protocol: dev-v1");
    expect(response.toLowerCase()).toContain("x-dev-handshake: retained");
    expect(upgrades).toBe(1);
    expect(await handshake(blocked.url, site.url.href, "403 Forbidden")).toContain("403 Forbidden");
    expect(await handshake(publicOnly.url, site.url.href, "403 Forbidden")).toContain("403 Forbidden");
    expect(upgrades).toBe(1);
  } finally {
    await Promise.all([allowed.close(), blocked.close(), publicOnly.close()]);
    site.stop(true);
  }
});
