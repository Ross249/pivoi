import type { Page } from "playwright-core";

export async function captureFavicon(page: Page, capturedUrl: string, signal: AbortSignal): Promise<string | undefined> {
  let preview: Page | undefined;
  try {
    const urls = await page.evaluate(expected => {
      if (location.href !== expected) return [];
      const links = Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel][href]")).reverse()
        .filter(link => !link.media || matchMedia(link.media).matches);
      const regular = links.filter(link => link.rel.toLowerCase().split(/\s+/u).includes("icon"));
      const touch = links.filter(link => /^apple-touch-icon(?:-precomposed)?$/iu.test(link.rel));
      const preferred = regular.filter(link => link.type === "image/svg+xml" || link.sizes.contains("any"));
      const urls = [...preferred, ...regular, ...touch].map(link => link.href)
        .filter(href => /^https?:\/\//iu.test(href) || (/^data:image\//iu.test(href) && href.length <= 524288));
      if (!regular.some(link => link.href === "data:,")) urls.push(new URL("/favicon.ico", location.href).href);
      return Array.from(new Set(urls)).slice(0, 5);
    }, capturedUrl);
    if (!urls.length || signal.aborted) return undefined;
    preview = await page.context().newPage();
    await preview.setContent('<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\';img-src https: http: data:;style-src \'unsafe-inline\'">' +
      '<style>*{margin:0}img{display:block;width:64px;height:64px;object-fit:contain}</style><img alt="">');
    const image = preview.locator("img");
    const deadline = performance.now() + 3500;
    for (const url of urls) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0 || signal.aborted) break;
      await image.evaluate((img: HTMLImageElement, src: string) => { img.src = src; }, url);
      const loaded = await preview.waitForFunction(() => document.images[0]?.complete, undefined,
        { timeout: Math.min(remaining, 1750) }).then(() => true, () => false);
      if (!loaded || !await image.evaluate((img: HTMLImageElement) => img.naturalWidth > 0)) continue;
      const png = await image.screenshot({ omitBackground: true, scale: "css", timeout: 750 });
      return "data:image/png;base64," + png.toString("base64");
    }
    return undefined;
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  } finally {
    if (preview && !preview.isClosed()) await preview.close();
  }
}
