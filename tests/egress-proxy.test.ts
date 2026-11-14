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
    const target = new URL(site.url); target.hostname = "localhost";
    const response = await handshake(allowed.url, target.href, "first-live-message");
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

test("CONNECT and HTTP reach localhost listeners on either address family without re-resolving", async () => {
  const failed: string[] = [];
  const proxy = await startEgressProxy(undefined, { network: "local" }, { onConnectionFailed: origin => failed.push(origin) });
  try {
    for (const hostname of ["127.0.0.1", "::1"]) {
      const site = Bun.serve({ hostname, port: 0, fetch() { return new Response(`reached-${hostname}`); } });
      try {
        const result = await new Promise<string>((resolve, reject) => {
          const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
          let received = "", tunneled = false;
          socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("CONNECT fallback timed out.")); });
          socket.on("error", reject);
          socket.once("connect", () => socket.write(`CONNECT localhost:${site.port} HTTP/1.1\r\nHost: localhost:${site.port}\r\n\r\n`));
          socket.on("data", data => {
            received += data.toString();
            if (!tunneled && received.includes("200 Connection Established\r\n\r\n")) {
              tunneled = true;
              socket.write(`GET / HTTP/1.1\r\nHost: localhost:${site.port}\r\nConnection: close\r\n\r\n`);
            }
            if (received.includes(`reached-${hostname}`)) { socket.destroy(); resolve(received); }
          });
        });
        expect(result).toContain(`reached-${hostname}`);
        // A refused sibling address cannot authorize HTTP downgrade when the
        // same validated DNS set contains a reachable destination.
        expect(failed).toEqual([]);
      } finally { site.stop(true); }
    }
  } finally { await proxy.close(); }
});

test("only exhausted approved connection refusals produce target-specific fallback evidence", async () => {
  const site = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("temporary listener")});
  const port = site.port!; await site.stop(true);
  const failed: string[] = [], rejected: string[] = [];
  const allowed = await startEgressProxy(undefined,{network:"local"},{onConnectionFailed:origin=>failed.push(origin)});
  const blocked = await startEgressProxy(undefined,{network:"local",blockedLoopbackPorts:[port]},{onConnectionFailed:origin=>rejected.push(origin)});
  const attempt = (proxyUrl: string) => new Promise<void>((resolve,reject)=>{
    const socket=connect({host:"127.0.0.1",port:Number(new URL(proxyUrl).port)});
    socket.setTimeout(3000,()=>{socket.destroy();reject(new Error("CONNECT did not terminate"));});
    socket.on("data",()=>{}); socket.on("error",()=>{}); socket.once("close",()=>resolve());
    socket.once("connect",()=>socket.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`));
  });
  try {
    await attempt(allowed.url); expect(failed).toEqual([`https://localhost:${port}`]);
    await attempt(blocked.url); expect(rejected).toEqual([]);
  } finally { await Promise.all([allowed.close(),blocked.close()]); }
});
