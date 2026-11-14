/** Reconstruct the logical request for provider stubs in either wire format. */
export async function readJevRequest(init: RequestInit) {
  if (!(init.body instanceof FormData)) return JSON.parse(String(init.body));
  const part = init.body.get("request");
  if (!(part instanceof Blob)) throw new Error("Missing Jev JSON request part.");
  const payload = JSON.parse(await part.text());
  for (const asset of Object.values(payload.assets) as { part?: string; data_base64?: string }[]) {
    const image = init.body.get(asset.part!);
    if (!(image instanceof Blob)) throw new Error("Missing Jev image part.");
    asset.data_base64 = Buffer.from(await image.arrayBuffer()).toString("base64");
    delete asset.part;
  }
  return payload;
}
