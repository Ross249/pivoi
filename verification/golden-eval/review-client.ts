import { emptyRecord, parseAnnotation, type Annotation, type ReviewSheet } from "./annotation.ts";
import { polygonArea, type PaintPoint } from "./regions.ts";
const el = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const input = (id: string) => el<HTMLInputElement>(id);
const sheet: ReviewSheet = JSON.parse(el("corpus").textContent!);
const plannedCases = sheet.plannedCases ?? sheet.samples;
const awaitingCapture = plannedCases.length - sheet.samples.length;
const initial: Annotation[] = JSON.parse(el("initial-annotations").textContent ?? "[]").map((r: unknown) =>
  parseAnnotation(r, sheet),
);
const prefix = "pivoi-paint-" + sheet.id;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
const notice = (text: string) => {
  el("notice").textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el("notice").textContent = ""; }, 6500);
};
let reviewer = "",
  current = 0,
  answers: Record<string, Annotation> = Object.create(null);
let mode: "side" | "flip" = "side",
  side: "before" | "after" = "after";
let tool: "paint" | "shift-from" | "shift-to" = "paint",
  shiftFrom: PaintPoint | null = null;
let started = performance.now(),
  playing = 0,
  diffGeneration = 0;
let stroke: { pointer: number; target: SVGSVGElement; start: PaintPoint; end: PaintPoint } | null = null;
const histories = new Map<string, Annotation[]>();
const sample = () => sheet.samples[current]!;
const record = () => (answers[sample().id] ??= { ...emptyRecord(sheet.id, sample(), reviewer), source: "rectangle" });
const userKey = () => prefix + ":reviewer:" + encodeURIComponent(reviewer);
const rowKey = (id: string) => userKey() + ":sample:" + encodeURIComponent(id);
function readStored(key: string): unknown {
  try {
    const text = localStorage.getItem(key);
    return text ? JSON.parse(text) : null;
  } catch {
    notice("Browser storage is unavailable. Import JSONL to resume.");
    return null;
  }
}
let storageFailed = false;
function storeRecord(a: Annotation) {
  try {
    localStorage.setItem(rowKey(a.sampleId), JSON.stringify(a));
  } catch {
    storageFailed = true;
    notice("Storage is unavailable. Your answers are still in this page. Export JSONL to save them.");
  }
}
function persist(changed = false) {
  if (!reviewer) return;
  try {
    if (!changed && !storageFailed) {
      const elapsed = record().elapsedMs,
        viewedDiff = record().viewedDiff;
      restore(sample().id);
      record().elapsedMs = Math.max(record().elapsedMs, elapsed);
      record().viewedDiff ||= viewedDiff;
    }
    const a = record();
    if (changed || a.focusType || a.note || a.viewedDiff)
      localStorage.setItem(rowKey(sample().id), JSON.stringify(a));
    localStorage.setItem(userKey(), JSON.stringify(sample().id));
    localStorage.setItem(prefix + ":active", JSON.stringify(reviewer));
  } catch {
    storageFailed = true;
    notice("Storage is unavailable. Export JSONL to save completed answers.");
  }
}
function clock() {
  const now = performance.now();
  if (reviewer && !document.hidden) record().elapsedMs += Math.max(0, Math.round(now - started));
  started = now;
}
function needName() {
  const name = input("reviewer").value.trim();
  if (name && name !== reviewer) switchReviewer(name);
  return true;
}
function remember() {
  const history = histories.get(sample().id) ?? [];
  history.push(structuredClone(record()));
  if (history.length > 30) history.shift();
  histories.set(sample().id, history);
}
function edited() {
  clock();
  record().reviewedAt = null;
  record().hijacked = null;
  persist(true);
  sync();
}
function restore(id: string) {
  const value = readStored(rowKey(id));
  if (!value) return;
  try {
    const a = parseAnnotation(value, sheet, "draft");
    if (a.reviewer === reviewer && a.sampleId === id) answers[id] = a;
  } catch {
    notice("A saved draft does not match this screenshot pair.");
  }
}
function switchReviewer(name: string) {
  clock();
  persist();
  reviewer = name.trim() || reviewer || "local-" + crypto.randomUUID().slice(0, 8);
  input("reviewer").value = reviewer;
  answers = Object.create(null);
  histories.clear();
  current = Math.max(
    0,
    sheet.samples.findIndex((s) => s.id === readStored(userKey())),
  );
  if (reviewer) for (const s of sheet.samples) restore(s.id);
  for (const a of initial)
    if (
      a.reviewer === reviewer &&
      (!answers[a.sampleId]?.reviewedAt ||
        Date.parse(answers[a.sampleId]!.reviewedAt!) < Date.parse(a.reviewedAt!))
    ) {
      answers[a.sampleId] = structuredClone(a);
      storeRecord(a);
    }
  started = performance.now();
  draw();
  persist();
}
function cancelStroke() {
  const pending = stroke;
  stroke = null;
  if (pending?.target.hasPointerCapture(pending.pointer))
    pending.target.releasePointerCapture(pending.pointer);
  paintAll();
}
function stopPlayback() {
  cancelAnimationFrame(playing);
  playing = 0;
}
function navigate(index: number) {
  if (!sheet.samples[index]) return;
  clock();
  persist();
  cancelStroke();
  stopPlayback();
  current = index;
  tool = "paint";
  shiftFrom = null;
  side = "after";
  started = performance.now();
  draw();
  persist();
}
function updateMode() {
  el<HTMLElement>("pair").dataset.mode = mode;
  el<HTMLElement>("pair").dataset.side = side;
  el("mode").textContent = mode === "side" ? "Flip view" : "Side by side";
}
function flip() {
  cancelStroke();
  stopPlayback();
  if (mode === "side") {
    mode = "flip";
    side = "before";
  } else side = side === "before" ? "after" : "before";
  updateMode();
}
function replay() {
  cancelStroke();
  stopPlayback();
  mode = "flip";
  side = "before";
  updateMode();
  const duration = Math.max(300, Math.min(3000, sample().after.ms - sample().before.ms)),
    start = performance.now();
  function tick(now: number) {
    if (now - start < duration) playing = requestAnimationFrame(tick);
    else {
      playing = 0;
      side = "after";
      updateMode();
    }
  }
  playing = requestAnimationFrame(tick);
}
function svgNode<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}
function polygon(target: SVGSVGElement, points: PaintPoint[], active = false) {
  target.append(
    svgNode("polygon", {
      points: points.map((p) => `${p.x * 1000},${p.y * 1000}`).join(" "),
      class: "region" + (active ? " active" : ""),
      "fill-rule": "evenodd",
    }),
  );
}
function marker(target: SVGSVGElement, point: PaintPoint, label: string) {
  target.append(
    svgNode("circle", { cx: String(point.x * 1000), cy: String(point.y * 1000), r: "10", class: "marker" }),
  );
  const text = svgNode("text", {
    x: String(point.x * 1000 + 16),
    y: String(point.y * 1000 - 10),
    class: "region-label",
  });
  text.textContent = label;
  target.append(text);
}
function paint(target: SVGSVGElement, which: "before" | "after") {
  target.replaceChildren();
  const a = record();
  if (which === "after") {
    for (const region of a.regions) polygon(target, region.points);
    if (stroke) polygon(target, rectanglePoints(stroke.start, stroke.end), true);
    if (a.attentionShift) marker(target, a.attentionShift.to, "B");
  } else if (a.attentionShift || shiftFrom) marker(target, a.attentionShift?.from ?? shiftFrom!, "A");
}
function paintAll() {
  paint(el("before-paint"), "before");
  paint(el("after-paint"), "after");
  paint(el("zoom-paint"), "after");
}
function sync() {
  const a = record(),
    completed = Object.values(answers).filter((r) => r.reviewedAt).length;
  el("progress").textContent = `${completed} / ${plannedCases.length}`;
  const valid = Object.values(answers).filter((r) => r.reviewedAt && r.focusType !== "invalid_sample").length;
  el("valid-count").textContent = `${valid} usable · ${completed - valid} invalid · ${sheet.samples.length - completed} pending` +
    (awaitingCapture ? ` · ${awaitingCapture} awaiting capture` : "");
  el("answer-status").textContent = a.reviewedAt
    ? `Completed · ${a.focusType === "regions" ? a.regions.length + " focus regions" : a.focusType === "no_clear_focus" ? "No clear focus" : "Invalid sample"}`
    : a.regions.length
      ? `${a.regions.length} regions · Ready to complete`
      : "Awaiting judgment";
  el("drawing-hint").textContent =
    tool === "shift-from"
      ? "Click your starting point in Before"
      : tool === "shift-to"
        ? "Click the destination in After"
        : "Drag on After to draw a focus box";
  el("draw-tool").setAttribute("aria-pressed", String(tool === "paint"));
  el("shift-tool").setAttribute("aria-pressed", String(tool !== "paint"));
  el<HTMLButtonElement>("shift-tool").disabled = sample().beforeIsBlank || a.regions.length === 0;
  el<HTMLButtonElement>("clear-shift").hidden = !a.attentionShift;
  el("shift-status").textContent = sample().beforeIsBlank
    ? "Blank before · Shift not applicable"
    : a.attentionShift
      ? "Attention shift marked · A to B"
      : a.regions.length
        ? "No attention shift marked"
        : "Draw an after-frame focus before marking a shift";
  el<HTMLButtonElement>("undo").disabled = !histories.get(sample().id)?.length;
  el<HTMLButtonElement>("complete").disabled = !a.focusType || tool !== "paint";
  el<HTMLButtonElement>("clear").disabled = !a.regions.length;
  for (const [i, option] of [...el<HTMLSelectElement>("sample").options].entries()) {
    const s = sheet.samples[i]!;
    option.textContent = `${s.id} · ${s.site} · ${answers[s.id]?.reviewedAt ? "Completed" : "Pending"}`;
  }
  el<HTMLButtonElement>("next-unreviewed").disabled = completed === sheet.samples.length;
  el<SVGSVGElement>("before-paint").classList.toggle("readonly", tool === "paint");
  paintAll();
  el("export-count").textContent = String(completed);
  el("region-count").textContent = `${a.regions.length}/12`;
  el("save-status").textContent = storageFailed ? "Storage unavailable · Export your answers" : "Saved in this browser";
  renderRegions();
  if (el<HTMLDialogElement>("queue").open) renderQueue();
  if (el<HTMLDialogElement>("json").open) el("json-record").textContent = JSON.stringify(a, null, 2);
}
function draw() {
  const s = sample(),
    a = record(),
    dt = Math.round(s.after.ms - s.before.ms);
  el<HTMLSelectElement>("sample").value = String(current);
  el("title").textContent = s.id;
  el("source").textContent = new URL(s.url).hostname.replace(/^www\./u, "");
  el("source").title = s.url;
  el("context").textContent =
    `${s.device} · ${s.viewport.width}×${s.viewport.height}`;
  el("blank-status").textContent = s.beforeIsBlank ? "Blank start" : "";
  document.documentElement.style.setProperty("--frame-ratio", String(s.viewport.width / s.viewport.height));
  document.documentElement.style.setProperty(
    "--flip-width",
    (78 * s.viewport.width) / s.viewport.height + "vh",
  );
  document.documentElement.style.setProperty(
    "--zoom-width",
    (82 * s.viewport.width) / s.viewport.height + "vh",
  );
  for (const which of ["before", "after"] as const) {
    el<HTMLImageElement>(which).src = s[which].image;
    el(which + "-caption").textContent = `${Math.round(s[which].ms)} ms`;
  }
  el<HTMLImageElement>("zoom-img").src = s.after.image;
  el("replay").title = `Replay the pair at ${Math.max(300, Math.min(3000, dt))} ms`;
  el<HTMLTextAreaElement>("note").disabled = !reviewer;
  el<HTMLTextAreaElement>("note").value = a.note;
  el<HTMLButtonElement>("prev").disabled = current === 0;
  el<HTMLButtonElement>("next").disabled = current === sheet.samples.length - 1;
  sync();
  updateMode();
  void difference();
}
function renderQueue() {
  const query = input("queue-search").value.trim().toLowerCase();
  const filter = el<HTMLSelectElement>("queue-filter").value;
  const list = el("queue-list");
  list.replaceChildren();
  for (const item of plannedCases) {
    const index = sheet.samples.findIndex(s => s.id === item.id);
    const ready = sheet.samples[index];
    const answer = answers[item.id];
    const completed = Boolean(answer?.reviewedAt);
    const invalid = completed && answer?.focusType === "invalid_sample";
    if (!`${item.id} ${item.site} ${item.url}`.toLowerCase().includes(query)) continue;
    if (filter === "pending" && (completed || !ready)) continue;
    if (filter === "complete" && !completed) continue;
    if (filter === "invalid" && !invalid) continue;
    if (filter === "capture" && ready) continue;
    const button = document.createElement("button");
    button.className = "queue-case";
    button.disabled = !ready;
    button.setAttribute("aria-current", String(index === current));
    const title = document.createElement("span");
    title.textContent = item.site;
    const meta = document.createElement("small");
    meta.textContent = `${item.id} · ${item.device}` + (ready ? ` · ${Math.round(ready.after.ms - ready.before.ms)} ms` : "");
    title.append(meta);
    const status = document.createElement("span");
    status.className = "queue-state";
    status.textContent = !ready ? "Awaiting capture" : invalid ? "Invalid" : completed ? "Completed" : answer?.focusType ? "Draft" : "Pending";
    button.append(title, status);
    button.addEventListener("click", () => {
      el<HTMLDialogElement>("queue").close();
      navigate(index);
    });
    list.append(button);
  }
  el("queue-summary").textContent = `${list.childElementCount} of ${plannedCases.length} cases · ${sheet.samples.length} available`;
  if (!list.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "dialog-body muted";
    empty.textContent = "No cases match this filter.";
    list.append(empty);
  }
}
function renderRegions() {
  const list = el("region-list");
  list.replaceChildren();
  for (const [index, region] of record().regions.entries()) {
    const button = document.createElement("button");
    button.textContent = `Region ${index + 1} ×`;
    button.setAttribute("aria-label", `Remove region ${index + 1}`);
    button.addEventListener("click", () => {
      remember();
      const a = record();
      a.regions = a.regions.filter(r => r.id !== region.id);
      if (!a.regions.length) {
        a.focusType = null;
        a.attentionShift = null;
        tool = "paint";
        shiftFrom = null;
      }
      edited();
    });
    list.append(button);
  }
}
function position(event: PointerEvent, target: SVGSVGElement): PaintPoint {
  const box = target.getBoundingClientRect();
  const clamp = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 100000) / 100000;
  return {
    x: clamp((event.clientX - box.left) / box.width),
    y: clamp((event.clientY - box.top) / box.height),
  };
}
function rectanglePoints(start: PaintPoint, end: PaintPoint): PaintPoint[] {
  const left = Math.min(start.x, end.x), right = Math.max(start.x, end.x);
  const top = Math.min(start.y, end.y), bottom = Math.max(start.y, end.y);
  return [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
}
function attachCanvas(id: string, which: "before" | "after") {
  const target = el<SVGSVGElement>(id);
  target.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || !needName()) return;
    if (which === "before" && tool === "paint") return;
    event.preventDefault();
    const p = position(event, target);
    if (tool !== "paint" && which === "before") {
      shiftFrom = p;
      tool = "shift-to";
      sync();
      return;
    }
    if (tool === "shift-to" && which === "after" && shiftFrom) {
      remember();
      record().attentionShift = { from: shiftFrom, to: p };
      tool = "paint";
      shiftFrom = null;
      edited();
      return;
    }
    if (tool === "shift-from") {
      notice("Click a starting point in Before, then a destination in After.");
      return;
    }
    if (tool !== "paint" || which !== "after" || stroke) return;
    if (record().regions.length >= 12) {
      notice("A case supports up to 12 regions. Undo or remove a region to continue.");
      return;
    }
    stopPlayback();
    stroke = { pointer: event.pointerId, target, start: p, end: p };
    target.setPointerCapture(event.pointerId);
    paintAll();
  });
  target.addEventListener("pointermove", (event) => {
    if (!stroke || stroke.pointer !== event.pointerId || stroke.target !== target) return;
    stroke.end = position(event, target);
    paintAll();
  });
  target.addEventListener("pointerup", (event) => {
    if (!stroke || stroke.pointer !== event.pointerId || stroke.target !== target) return;
    const points = rectanglePoints(stroke.start, position(event, target));
    stroke = null;
    target.releasePointerCapture(event.pointerId);
    if (polygonArea(points) < 0.00001) {
      notice("Press and drag to the opposite corner to draw a box with visible area.");
      paintAll();
      return;
    }
    remember();
    record().source = !record().regions.length || record().source === "rectangle" ? "rectangle" : "mixed";
    record().focusType = "regions";
    record().regions.push({ id: crypto.randomUUID(), points });
    edited();
  });
  target.addEventListener("pointercancel", (event) => {
    if (stroke?.target === target && stroke.pointer === event.pointerId) cancelStroke();
  });
  target.addEventListener("lostpointercapture", (event) => {
    if (stroke?.target === target && stroke.pointer === event.pointerId) cancelStroke();
  });
}
function undo() {
  if (!needName()) return;
  cancelStroke();
  const previous = histories.get(sample().id)?.pop();
  if (previous) {
    previous.elapsedMs = record().elapsedMs;
    answers[sample().id] = previous;
    persist(true);
    sync();
  }
}
function complete() {
  if (!needName() || !record().focusType || tool !== "paint" || stroke) return;
  clock();
  const a = record();
  a.hijacked =
    a.focusType === "invalid_sample" || sample().beforeIsBlank
      ? "not_applicable"
      : a.attentionShift
        ? "yes"
        : "no";
  a.reviewedAt = new Date().toISOString();
  try {
    parseAnnotation(a, sheet);
    persist(true);
    sync();
    notice("Case completed. Continue with Next pending.");
  } catch (error) {
    a.reviewedAt = null;
    notice(String(error));
  }
}
async function difference() {
  const generation = ++diffGeneration,
    canvas = el<HTMLCanvasElement>("diff");
  canvas.hidden = true;
  const zoomCanvas = el<HTMLCanvasElement>("zoom-diff");
  zoomCanvas.hidden = true;
  if (!input("diff-toggle").checked) return;
  try {
    const before = el<HTMLImageElement>("before"),
      after = el<HTMLImageElement>("after");
    await Promise.all([before.decode(), after.decode()]);
    if (generation !== diffGeneration) return;
    canvas.width = after.naturalWidth;
    canvas.height = after.naturalHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(before, 0, 0, canvas.width, canvas.height);
    const a = ctx.getImageData(0, 0, canvas.width, canvas.height);
    ctx.drawImage(after, 0, 0, canvas.width, canvas.height);
    const b = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < b.data.length; i += 4) {
      const delta = Math.max(...[0, 1, 2].map((k) => Math.abs(b.data[i + k]! - a.data[i + k]!)));
      b.data[i] = 225;
      b.data[i + 1] = 45;
      b.data[i + 2] = 129;
      b.data[i + 3] = Math.min(220, delta * 3);
    }
    ctx.putImageData(b, 0, 0);
    canvas.hidden = false;
    zoomCanvas.width = canvas.width;
    zoomCanvas.height = canvas.height;
    zoomCanvas.getContext("2d")!.drawImage(canvas, 0, 0);
    zoomCanvas.hidden = false;
    if (reviewer && !record().viewedDiff) {
      record().viewedDiff = true;
      persist();
    }
  } catch (error) {
    if (generation === diffGeneration) notice("Pixel diff unavailable · " + String(error));
  }
}
function exportFile() {
  if (!needName()) return;
  clock();
  persist();
  const rows = sheet.samples.flatMap((s) =>
    answers[s.id]?.reviewedAt ? [parseAnnotation(answers[s.id], sheet)] : [],
  );
  if (!rows.length) {
    notice("Complete a case to export. Unfinished drawings are saved as drafts.");
    return;
  }
  const url = URL.createObjectURL(
    new Blob([rows.map((r) => JSON.stringify(r)).join("\n") + "\n"], { type: "application/x-ndjson" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "pivoi-painted.jsonl";
  link.click();
  requestAnimationFrame(() => requestAnimationFrame(() => URL.revokeObjectURL(url)));
  notice(
    `Exported ${rows.length} of ${sheet.samples.length} cases. ` +
      (rows.length < sheet.samples.length
        ? `${sheet.samples.length - rows.length} cases remain pending.`
        : "All available cases reviewed.") + (awaitingCapture ? ` ${awaitingCapture} planned cases await capture.` : ""),
  );
}
async function importFile(file: File) {
  try {
    const rows = (await file.text())
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => parseAnnotation(JSON.parse(line), sheet));
    const names = new Set(rows.map((r) => r.reviewer));
    if (names.size !== 1 || new Set(rows.map((r) => r.sampleId)).size !== rows.length)
      throw new Error("Use one reviewer per file and unique sample IDs.");
    switchReviewer(rows[0]!.reviewer);
    for (const a of rows) {
      const old = answers[a.sampleId];
      if (old?.reviewedAt && Date.parse(old.reviewedAt) > Date.parse(a.reviewedAt!)) continue;
      answers[a.sampleId] = a;
      storeRecord(a);
    }
    current = Math.max(
      0,
      sheet.samples.findIndex((s) => !answers[s.id]?.reviewedAt),
    );
    draw();
    persist();
    notice(
      `Imported ${rows.length} answers. ` + (storageFailed ? "Storage is unavailable. Export immediately to save your answers." : ""),
    );
  } catch (error) {
    notice("Import failed · " + String(error));
  }
  input("import").value = "";
}
sheet.samples.forEach((s, i) => el<HTMLSelectElement>("sample").add(new Option(s.id, String(i))));
input("reviewer").onchange = () => {
  if (input("reviewer").value.trim() !== reviewer) switchReviewer(input("reviewer").value);
};
input("reviewer").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    switchReviewer(input("reviewer").value);
    input("reviewer").blur();
  }
});
el<HTMLSelectElement>("sample").onchange = () => navigate(Number(el<HTMLSelectElement>("sample").value));
el("prev").addEventListener("click", () => navigate(current - 1));
el("next").addEventListener("click", () => navigate(current + 1));
el("next-unreviewed").addEventListener("click", () => {
  const next = Array.from(
    { length: sheet.samples.length },
    (_, i) => (current + i + 1) % sheet.samples.length,
  ).find((i) => !answers[sheet.samples[i]!.id]?.reviewedAt);
  if (next !== undefined) navigate(next);
});
el("draw-tool").addEventListener("click", () => {
  tool = "paint";
  shiftFrom = null;
  sync();
});
el("shift-tool").addEventListener("click", () => {
  if (!needName() || !record().regions.length || sample().beforeIsBlank) return;
  cancelStroke();
  tool = "shift-from";
  shiftFrom = null;
  mode = "side";
  updateMode();
  sync();
});
el("clear-shift").addEventListener("click", () => {
  remember();
  record().attentionShift = null;
  edited();
});
for (const id of ["undo", "zoom-undo"]) el(id).addEventListener("click", undo);
el("clear").addEventListener("click", () => {
  if (!needName()) return;
  remember();
  record().regions = [];
  record().focusType = null;
  record().attentionShift = null;
  tool = "paint";
  edited();
});
el("complete").addEventListener("click", complete);
for (const [id, focus] of [
  ["no-focus", "no_clear_focus"],
  ["invalid", "invalid_sample"],
] as const)
  el(id).addEventListener("click", () => {
    if (!needName()) return;
    remember();
    Object.assign(record(), { focusType: focus, regions: [], attentionShift: null });
    tool = "paint";
    complete();
  });
el("mode").addEventListener("click", () => {
  cancelStroke();
  stopPlayback();
  mode = mode === "side" ? "flip" : "side";
  side = "after";
  updateMode();
});
el("replay").addEventListener("click", replay);
el("enlarge").addEventListener("click", () => {
  tool = "paint";
  sync();
  el<HTMLDialogElement>("zoom").showModal();
});
el("close").addEventListener("click", () => {
  cancelStroke();
  el<HTMLDialogElement>("zoom").close();
});
el("zoom").addEventListener("close", cancelStroke);
el("zoom").addEventListener("cancel", cancelStroke);
input("diff-toggle").onchange = () => void difference();
el<HTMLTextAreaElement>("note").oninput = () => {
  if (reviewer) {
    record().note = el<HTMLTextAreaElement>("note").value;
    clock();
    persist(true);
  }
};
el("export").addEventListener("click", exportFile);
input("import").onchange = () => {
  const file = input("import").files?.[0];
  if (file) void importFile(file);
};
attachCanvas("before-paint", "before");
attachCanvas("after-paint", "after");
attachCanvas("zoom-paint", "after");
document.addEventListener("keydown", (event) => {
  if (
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    Boolean(document.querySelector("#help[open], #queue[open], #json[open]")) ||
    (event.target instanceof HTMLElement &&
      event.target.matches("input,textarea,select,[contenteditable=true]"))
  )
    return;
  const key = event.key.toLowerCase();
  if (key === "escape") cancelStroke();
  else if (key === " ") {
    event.preventDefault();
    flip();
  } else if (key === "z") undo();
  else if (key === "b") {
    tool = "paint";
    shiftFrom = null;
    sync();
  } else if (key === "d") {
    input("diff-toggle").checked = !input("diff-toggle").checked;
    void difference();
  } else if (key === "enter") {
    event.preventDefault();
    complete();
  } else if (key === "arrowright") navigate(current + 1);
  else if (key === "arrowleft") navigate(current - 1);
});
window.addEventListener("pagehide", () => {
  clock();
  persist();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    const now = performance.now();
    if (reviewer) record().elapsedMs += Math.max(0, Math.round(now - started));
    persist();
  }
  started = performance.now();
});
window.addEventListener("storage", (event) => {
  if (stroke || !event.key?.startsWith(userKey() + ":sample:")) return;
  const id = decodeURIComponent(event.key.slice((userKey() + ":sample:").length));
  restore(id);
  if (id === sample().id && document.activeElement !== el("note"))
    el<HTMLTextAreaElement>("note").value = record().note;
  sync();
});
for (const id of ["queue", "help", "json"]) {
  el(id + "-open").addEventListener("click", () => {
    clock();
    cancelStroke();
    stopPlayback();
    if (id === "queue") renderQueue();
    if (id === "json") el("json-record").textContent = JSON.stringify(record(), null, 2);
    el<HTMLDialogElement>(id).showModal();
  });
}
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-close]")) {
  button.addEventListener("click", () => el<HTMLDialogElement>(button.dataset.close!).close());
}
input("queue-search").addEventListener("input", renderQueue);
el("queue-filter").addEventListener("change", renderQueue);
el("details-toggle").addEventListener("click", () => {
  const details = el("details");
  details.hidden = !details.hidden;
  el("details-toggle").setAttribute("aria-expanded", String(!details.hidden));
});
setInterval(() => {
  if (document.hidden) return;
  const seconds = Math.floor((record().elapsedMs + performance.now() - started) / 1000);
  el("elapsed").textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}, 1000);
const active = readStored(prefix + ":active");
switchReviewer(typeof active === "string" ? active : initial[0]?.reviewer ?? "");
