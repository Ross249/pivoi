import { createServer } from "node:http";
import { readFile, mkdir, writeFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { publicSheet, readCorpus } from "./corpus.ts";
import { parseAnnotation } from "./annotation.ts";

export async function reviewAssets(
  root: string,
  clientFile: string,
  bundle: boolean,
  templateRoot: string,
  reviewedFile?: string
) {
  const sheet = publicSheet(await readCorpus(root));
  let plan: unknown;
  try {
    plan = JSON.parse(await readFile(join(root, "review-plan.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (plan !== undefined) {
    if (!Array.isArray(plan) || !plan.length) throw new Error("Review plan must contain case slots.");
    sheet.plannedCases = plan.map((item: unknown) => {
      if (!item || typeof item !== "object") throw new Error("Invalid review plan case.");
      const row = item as Record<string, unknown>;
      for (const key of ["id", "site", "url", "device"])
        if (typeof row[key] !== "string" || !(row[key] as string).trim())
          throw new Error("Missing review plan field: " + key);
      return { id: row.id as string, site: row.site as string, url: row.url as string, device: row.device as string };
    });
    const ids = new Set(sheet.plannedCases.map((s) => s.id));
    if (ids.size !== sheet.plannedCases.length || sheet.samples.some((s) => !ids.has(s.id)))
      throw new Error("Review plan must contain every ready sample exactly once.");
  }
  const annotations = reviewedFile
    ? (await readFile(reviewedFile, "utf8"))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => parseAnnotation(JSON.parse(line), sheet))
    : [];
  if (new Set(annotations.map((a) => a.sampleId)).size !== annotations.length)
    throw new Error("Duplicate annotated sample.");
  if (new Set(annotations.map((a) => a.reviewer)).size > 1) throw new Error("Use one reviewer per continuation page.");
  const names = new Set(sheet.samples.flatMap((s) => [s.before.image, s.after.image]));
  if (bundle) {
    const urls = new Map(
      await Promise.all(
        [...names].map(
          async (name) =>
            [name, "data:image/webp;base64," + (await readFile(join(root, name))).toString("base64")] as const
        )
      )
    );
    for (const sample of sheet.samples)
      for (const frame of [sample.before, sample.after]) frame.image = urls.get(frame.image)!;
  }
  const [template, client] = await Promise.all([
    readFile(join(templateRoot, "review.template.html"), "utf8"),
    readFile(clientFile, "utf8"),
  ]);
  const script = bundle
    ? "<script>" + client.replace(/<\/script/giu, "<\\/script") + "</script>"
    : '<script src="/review-client.js"></script>';
  const html = template
    .replace(
      "<!--CORPUS-->",
      () =>
        '<script type="application/json" id="corpus">' +
        JSON.stringify(sheet).replaceAll("<", "\\u003c") +
        '</script><script type="application/json" id="initial-annotations">' +
        JSON.stringify(annotations).replaceAll("<", "\\u003c") +
        "</script>"
    )
    .replace("<!--CLIENT-->", () => script);
  return { html, client, names };
}
export async function writeBundle(
  root: string,
  client: string,
  file: string,
  templateRoot = root,
  reviewedFile?: string
) {
  const { html } = await reviewAssets(root, client, true, templateRoot, reviewedFile);
  const target = resolve(file);
  await mkdir(dirname(target), { recursive: true });
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, html, { flag: "wx" });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  return target;
}
export async function serveReview(
  root: string,
  clientFile: string,
  port: number,
  templateRoot = root,
  reviewedFile?: string
) {
  const { html, client, names } = await reviewAssets(root, clientFile, false, templateRoot, reviewedFile);
  const server = createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-cache");
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405).end();
        return;
      }
      let content: string | Buffer, type: string;
      if (path === "/" || path === "/review.html") {
        content = html;
        type = "text/html; charset=utf-8";
      } else if (path === "/review-client.js") {
        content = client;
        type = "text/javascript; charset=utf-8";
      } else if (names.has(path.slice(1))) {
        content = await readFile(join(root, path.slice(1)));
        type = "image/webp";
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": type });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch {
      res.writeHead(500).end("Review asset unavailable");
    }
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", fail);
      ok();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local review server did not bind.");
  return { server, url: "http://127.0.0.1:" + address.port + "/" };
}
