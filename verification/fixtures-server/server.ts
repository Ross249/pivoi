import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fixtures } from "./scenes.ts";

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const requestedDelay = Number(url.searchParams.get("delayMs") ?? 0);
  if (Number.isFinite(requestedDelay) && requestedDelay > 0) await delay(Math.min(3000, requestedDelay));
  const name = url.pathname.replace(/^\/fixtures\//u, "");
  const scene = Object.hasOwn(fixtures, name) ? fixtures[name] : undefined;
  response.setHeader("Cache-Control", "no-store");

  if (scene && url.pathname.startsWith("/fixtures/")) {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(scene());
    return;
  }
  if (url.pathname === "/asset/reserved.svg") {
    response.writeHead(200, { "Content-Type": "image/svg+xml" })
      .end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 130"><rect width="260" height="130" fill="#edf0f7"/></svg>');
    return;
  }
  if (url.pathname === "/asset/stalled.png") return;
  if (url.pathname === "/asset/delayed.css") {
    await delay(8500);
    response.writeHead(200, { "Content-Type": "text/css" }).end("#slow-hero{color:#2a418a}");
    return;
  }
  if (url.pathname === "/asset/fixture.ttf") {
    const font = await readFile(new URL("./fixture.ttf", import.meta.url));
    response.writeHead(200, { "Content-Type": "font/ttf" }).end(font);
    return;
  }
  if (url.pathname === "/asset/block.js") {
    response.writeHead(200, { "Content-Type": "application/javascript" })
      .end('const end = performance.now() + 900; while (performance.now() < end) {} document.querySelector("#buy-now").addEventListener("click", () => {});');
    return;
  }
  if (url.pathname === "/jev") {
    if (url.searchParams.get("ok") === "1") {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const { model, questions } = JSON.parse(body);
      const keys = Object.keys(questions.focus.criteria);
      const probabilities = Object.fromEntries(keys.map(key => [key, key === "c0" ? 0.75 : 0.25 / (keys.length - 1)]));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        model, answers: { focus: { type: "choice", choice: "c0", probabilities }, hijack: { type: "noul", noul: 0 } },
      }));
      return;
    }
    request.resume();
    if (url.searchParams.get("hang") === "1") return;
    response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"fixture unavailable"}');
    return;
  }
  const requestedCode = Number(url.searchParams.get("status") ?? 404);
  response.writeHead([404, 410, 500, 503].includes(requestedCode) ? requestedCode : 404).end("Fixture resource unavailable");
}

export async function startFixtures() {
  const server = createServer((request, response) => {
    void serve(request, response).catch(error => {
      if (response.headersSent) response.destroy(error instanceof Error ? error : new Error(String(error)));
      else response.writeHead(500).end("Fixture server error");
      process.stderr.write(`${String(error)}\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an IPv4 fixture address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
