/** Official multipart contract: https://docs.typesafe.ai/api/system-one.md.
 * State and questions stay intact; only inline image transport changes. */
export function prepareJevRequest(payload: unknown): { body: string | FormData; contentType?: string } {
  const json = () => ({ body: JSON.stringify(payload), contentType: "application/json" });
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json();
  const request = payload as Record<string, unknown>, assets = request.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) return json();
  const entries = Object.entries(assets);
  if (!entries.length) return json();
  const images: { key: string; asset: Record<string, unknown>; bytes: Buffer<ArrayBuffer>; part: string; mime: string }[] = [];
  for (const [key, value] of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return json();
    const asset = value as Record<string, unknown>;
    if (asset.type !== "image" || !["png", "jpg", "jpeg"].includes(String(asset.format))
      || typeof asset.data_base64 !== "string" || !asset.data_base64 || Object.hasOwn(asset, "part")) return json();
    const bytes = Buffer.from(asset.data_base64, "base64");
    // Do not silently repair malformed or noncanonical caller payloads.
    if (bytes.toString("base64") !== asset.data_base64) return json();
    images.push({ key, asset, bytes, part: `image_${images.length}`, mime: asset.format === "png" ? "image/png" : "image/jpeg" });
  }
  const references = Object.fromEntries(images.map(({ key, asset, part }) => {
    const { data_base64: _data, ...metadata } = asset;
    return [key, { ...metadata, part }];
  }));
  const body = new FormData();
  body.append("request", new Blob([JSON.stringify({ ...request, assets: references })], { type: "application/json" }), "request.json");
  for (const image of images) body.append(image.part, new Blob([image.bytes], { type: image.mime }), image.part);
  // fetch supplies the boundary-bearing Content-Type for FormData.
  return { body };
}
