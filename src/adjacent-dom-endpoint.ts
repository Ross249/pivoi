import type { BrowserSnapshot } from "./capture-observer";

interface Endpoint {
  snapshot: BrowserSnapshot;
  frameId: string;
  navigationGeneration: number;
  documentGeneration: number;
}

/** One actual post-image observation may also precede the immediately next
 * image. This holds raw evidence, never a prior frame's filtered geometry. */
export class AdjacentDomEndpoint {
  private endpoint?: Endpoint;

  clear(): void { this.endpoint = undefined; }

  save(snapshot: BrowserSnapshot, frameId: string, navigationGeneration: number, documentGeneration: number): void {
    this.clear();
    if (!Number.isFinite(snapshot.epochMs) || !Number.isFinite(snapshot.documentTimeOrigin)) return;
    // Publishing the frame lets local analysis mutate its regions. Preserve
    // an independent observation before handing anything to that consumer.
    this.endpoint = { snapshot: structuredClone(snapshot), frameId, navigationGeneration, documentGeneration };
  }

  take(now: number, intervalMs: number, immediate: boolean, navigationGeneration: number, documentGeneration: number): Endpoint | undefined {
    const endpoint = this.endpoint;
    this.clear();
    if (!endpoint || !immediate || endpoint.navigationGeneration !== navigationGeneration || endpoint.documentGeneration !== documentGeneration) return;
    const age = now - endpoint.snapshot.epochMs;
    return Number.isFinite(age) && age >= 0 && age <= intervalMs ? endpoint : undefined;
  }
}
