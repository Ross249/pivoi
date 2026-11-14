import type { Frame, Page } from "playwright";

/** Commit a non-network replacement before HTTP recovery. A failed initial
 * navigation may still commit Chromium's error document after goto rejects. */
export async function commitNavigationReset(page: Page, deadline: number): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Navigation recovery exceeded the observation deadline.");
  let committed!: () => void, failed!: (error: Error) => void;
  const commit = new Promise<void>(resolve => { committed = resolve; });
  const interruption = new Promise<never>((_resolve, reject) => { failed = reject; });
  // A previously blank URL is not evidence: observe this new commit, with the
  // listener armed before dispatch, even if an intermediate error page arrives.
  const onNavigation = (frame: Frame) => { if (frame === page.mainFrame() && frame.url() === "about:blank") committed(); };
  const onClose = () => failed(new Error("The capture target closed during navigation recovery."));
  const onCrash = () => failed(new Error("The capture target crashed during navigation recovery."));
  page.on("framenavigated", onNavigation);
  page.on("close", onClose);
  page.on("crash", onCrash);
  const timer = setTimeout(() => failed(new Error("Navigation recovery exceeded the observation deadline.")), remaining);
  try {
    await Promise.race([interruption, Promise.all([commit, page.goto("about:blank", { waitUntil: "commit", timeout: remaining }).catch(error => {
      // Playwright may report the preceding error loader before this reset's
      // commit. Suppress only that precise intermediate result, never a failed
      // reset, an arbitrary target URL, or an HTTP fallback navigation error.
      const firstLine = error instanceof Error ? error.message.split("\n")[0] : "";
      if (!/^(?:(?:page\.)?goto: )?Navigation to "about:blank" is interrupted by another navigation to "chrome-error:\/\/chromewebdata\/"$/.test(firstLine)) throw error;
    })])]);
  } finally {
    clearTimeout(timer);
    page.off("framenavigated", onNavigation);
    page.off("close", onClose);
    page.off("crash", onCrash);
  }
}
