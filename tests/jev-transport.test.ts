import { expect, test } from "bun:test";
import { prepareJevRequest } from "../src/jev-transport";
import { requestJev } from "../src/jev";
import { readJevRequest } from "./jev-request-helper";

const payload = () => ({ model: "jev-1.14.0", state: { current: "opaque-A", earlier: "opaque-B" },
  questions: { score: { type: "score", instructions: "Compare current and earlier", criteria: ["Absent", "Present"] } },
  assets: { "opaque-A": { type: "image", format: "png", data_base64: Buffer.from([0, 1, 127, 128, 255]).toString("base64") },
    "opaque-B": { type: "image", format: "jpeg", data_base64: Buffer.from([255, 216, 0, 1, 255, 217]).toString("base64") } } });

test("multipart serializes request first with unique exact-byte image parts and no payload mutation", async () => {
  const source = payload(), original = structuredClone(source), prepared = prepareJevRequest(source);
  expect(prepared.body).toBeInstanceOf(FormData); expect(prepared.contentType).toBeUndefined();
  const request = new Request("https://example.test/systemone", { method: "POST", body: prepared.body });
  expect(request.headers.get("content-type")).toStartWith("multipart/form-data; boundary=");
  const wire = await request.clone().text();
  expect(wire.indexOf('name="request"')).toBeLessThan(wire.indexOf('name="image_0"'));
  const decoded = await request.formData(), keys = [...decoded.keys()];
  expect(keys).toEqual(["request", "image_0", "image_1"]);
  const json = decoded.get("request") as File;
  expect(json.type.split(";")[0]).toBe("application/json");
  const document = JSON.parse(await json.text());
  expect(document.state).toEqual(source.state); expect(document.questions).toEqual(source.questions);
  expect(document.model).toBe(source.model);
  for (const [key, originalAsset] of Object.entries(source.assets)) {
    const asset = document.assets[key], image = decoded.get(asset.part) as File;
    expect(asset).not.toHaveProperty("data_base64");
    const mime = originalAsset.format === "png" ? "image/png" : "image/jpeg";
    expect((prepared.body as FormData).get(asset.part)).toBeInstanceOf(Blob);
    expect(((prepared.body as FormData).get(asset.part) as Blob).type).toBe(mime);
    // Bun's multipart parser infers File.type from the extension, so inspect
    // the actual wire header rather than its extensionless parsed File.type.
    expect(wire).toContain(`filename="${asset.part}"\r\nContent-Type: ${mime}`);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from(originalAsset.data_base64, "base64"));
  }
  expect(await readJevRequest({ body: decoded })).toEqual(original);
  expect(source).toEqual(original);
});

test("generic, mixed and malformed image payloads retain their JSON representation", () => {
  for (const source of [null, [], { state: "text", questions: {} }, { ...payload(), assets: {} },
    { ...payload(), assets: { a: { type: "image", format: "png", data_base64: "invalid!" } } },
    { ...payload(), assets: { ...payload().assets, other: { type: "audio", data_base64: "AA==" } } },
    { ...payload(), assets: { a: { type: "image", format: "png", data_base64: "AA==", part: "external" } } }]) {
    expect(prepareJevRequest(source)).toEqual({ body: JSON.stringify(source), contentType: "application/json" });
  }
});

test("bounded retries resend the same multipart evidence with fetch-managed boundaries", async () => {
  const source = payload(), seen: unknown[] = [], delays: number[] = [];
  const result = await requestJev(source, { apiKey: "test-only", sleep: async ms => { delays.push(ms); }, fetch: async (_url, init) => {
    const headers = new Headers(init.headers);
    expect(headers.get("content-type")).toBeNull();
    expect(headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
    expect(init.signal).toBeInstanceOf(AbortSignal); expect(init.redirect).toBe("error");
    // A real serialization on each attempt catches accidentally consumed bodies.
    const request = new Request("https://example.test/systemone", init);
    seen.push(await readJevRequest({ body: await request.formData() }));
    return seen.length < 3 ? new Response("", { status: 503 }) : Response.json({ model: "jev", answers: {} });
  } });
  expect(result).toEqual({ model: "jev", answers: {} });
  expect(seen).toEqual([source, source, source]); expect(delays).toEqual([500, 1000]);
});
