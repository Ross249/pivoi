import { resolveDomSource, type DomSourceTarget } from "../src/dom-source";
import type { Diagnostic, DomSource, DomSourceMatch, SampleFrame } from "../src/types";
import { element, seconds } from "./ui";

function targetIn(frame: SampleFrame, id: string): DomSourceTarget | undefined {
  const region = frame.regions.find(candidate => candidate.id === id);
  if (region) return region;
  const change = frame.changes?.find(candidate => candidate.id === id);
  if (change) return change;
  const label = frame.labels.find(candidate => candidate.regionId === id);
  if (label) return { id, bbox: label.bbox };
  const source = frame.domSources?.find(candidate => candidate.id === id);
  if (source) return { id, bbox: source.bbox };
  const child = frame.regions.find(candidate => candidate.parentId === id);
  if (child) return { id, bbox: child.bbox };
}

function sourceBlock(source: DomSource, evidence: DomSourceMatch["evidence"], frame: SampleFrame): HTMLElement {
  const labels = { direct: "DOM", "hit-test": "Sampled DOM", parent: "Parent DOM", overlap: "Overlapping DOM" };
  const block = element("div", "dom-source");
  block.dataset.domEvidence = evidence;
  const heading = element("div", "source-heading");
  heading.dataset.domSource = source.id;
  heading.append(element("span", "source-evidence", labels[evidence]));
  if (source.tag) heading.append(element("code", "source-tag", `<${source.tag}>`));
  heading.title = frame.domTimestampMs === undefined ? `Frame ${seconds(frame.timestampMs)}; DOM sample time unavailable` : `DOM sampled at ${seconds(frame.domTimestampMs)}; frame ${seconds(frame.timestampMs)}`;
  block.append(heading);
  if (source.selector) {
    const selector = element("code", "source-selector", source.selector);
    selector.title = source.name;
    block.append(selector);
  }
  if (source.snippet) {
    const pre = element("pre", "diagnostic-code");
    pre.setAttribute("aria-label", "Captured DOM HTML, sanitized");
    pre.append(element("code", "", source.snippet));
    block.append(pre);
    if (source.snippetTruncated) block.append(element("small", "snippet-note", "HTML truncated"));
  }
  return block;
}

export function renderDiagnosticSources(holder: HTMLElement, frames: SampleFrame[], diagnostic: Diagnostic): void {
  // An appearance cannot borrow an element from a later screenshot. A vanished
  // region may use its last captured occurrence, but never a future frame.
  const preceding = frames.filter(frame => frame.timestampMs <= diagnostic.timestampMs).sort((a, b) => b.timestampMs - a.timestampMs);
  for (const id of diagnostic.regionIds) {
    let frame: SampleFrame | undefined = preceding[0];
    let target = frame ? targetIn(frame, id) : undefined;
    if (!target && diagnostic.type === "disappearance") {
      frame = preceding.find(candidate => Boolean(targetIn(candidate, id)));
      target = frame ? targetIn(frame, id) : undefined;
    }
    const resolution = frame && target ? resolveDomSource(frame, target) : undefined;
    const matches = resolution?.status === "matched" ? [resolution] : resolution?.matches ?? [];
    if (matches.length && frame) {
      if (matches.length > 1) holder.append(element("span", "source-status", "Multiple DOM matches"));
      for (const match of matches) holder.append(sourceBlock(match.source, match.evidence, frame));
      continue;
    }
    const unavailable = element("span", "source-status", "DOM unavailable");
    unavailable.title = resolution?.status === "unmatched" ? resolution.reason : "No captured region at this time";
    holder.append(unavailable);
    if (frame && target) {
      const coordinates = element("details", "source-coordinates");
      const pre = element("pre", "diagnostic-code");
      pre.append(element("code", "", JSON.stringify({ regionId: id, frameId: frame.id, timestampMs: frame.timestampMs, bounds: target.bbox }, null, 2)));
      coordinates.append(element("summary", "", "Coordinates"), pre);
      holder.append(coordinates);
    }
  }
}
