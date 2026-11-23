import { emptyRecord, parseAnnotation, type Annotation, type ReviewSheet } from "./annotation.ts";
import { polygonArea, simplifyStroke, type PaintPoint } from "./regions.ts";
const el = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const input = (id: string) => el<HTMLInputElement>(id);
const sheet: ReviewSheet = JSON.parse(el("corpus").textContent!);
const initial: Annotation[] = JSON.parse(el("initial-annotations").textContent ?? "[]").map((r: unknown) =>
  parseAnnotation(r, sheet),
);
const prefix = "pivoi-paint-" + sheet.id;
const notice = (text: string) => {
  el("notice").textContent = text;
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
let stroke: { pointer: number; target: SVGSVGElement; points: PaintPoint[] } | null = null;
const histories = new Map<string, Annotation[]>();
const sample = () => sheet.samples[current]!;
const record = () => (answers[sample().id] ??= emptyRecord(sheet.id, sample(), reviewer));
const userKey = () => prefix + ":reviewer:" + encodeURIComponent(reviewer);
const rowKey = (id: string) => userKey() + ":sample:" + encodeURIComponent(id);
function readStored(key: string): unknown {
  try {
    const text = localStorage.getItem(key);
    return text ? JSON.parse(text) : null;
  } catch {
    notice("無法讀取瀏覽器暫存，可匯入 JSONL 續標。");
    return null;
  }
}
let storageFailed = false;
function storeRecord(a: Annotation) {
  try {
    localStorage.setItem(rowKey(a.sampleId), JSON.stringify(a));
  } catch {
    storageFailed = true;
    notice("瀏覽器無法暫存，答案仍在本頁，請匯出 JSONL 保留進度。");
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
    notice("瀏覽器無法暫存，請匯出 JSONL 保留進度。");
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
    notice("有一筆草稿無法套用到這組截圖。");
  }
}
function switchReviewer(name: string) {
  clock();
  persist();
  reviewer = name.trim() || reviewer || "本機-" + crypto.randomUUID().slice(0, 8);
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
  el("mode").textContent = mode === "side" ? "原位閃切" : "左右並排";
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
    if (stroke) polygon(target, stroke.points, true);
    if (a.attentionShift) marker(target, a.attentionShift.to, "終點");
  } else if (a.attentionShift || shiftFrom) marker(target, a.attentionShift?.from ?? shiftFrom!, "起點");
}
function paintAll() {
  paint(el("before-paint"), "before");
  paint(el("after-paint"), "after");
  paint(el("zoom-paint"), "after");
}
function sync() {
  const a = record(),
    completed = Object.values(answers).filter((r) => r.reviewedAt).length;
  el("progress").textContent = `已審 ${completed} / ${sheet.samples.length}`;
  const valid = Object.values(answers).filter((r) => r.reviewedAt && r.focusType !== "invalid_sample").length;
  el("valid-count").textContent = `有效 ${valid} · 無法判讀 ${completed - valid}（至少需要 30 題有效答案）`;
  el("answer-status").textContent = a.reviewedAt
    ? `本題已完成 · ${a.focusType === "regions" ? a.regions.length + " 個圈選區域" : a.focusType === "no_clear_focus" ? "畫面無明確焦點" : "無法判讀"}`
    : a.regions.length
      ? `已圈 ${a.regions.length} 個區域，確認後按「完成本題」。`
      : "尚未完成";
  el("drawing-hint").textContent =
    tool === "shift-from"
      ? "請點轉場前的視線起點。"
      : tool === "shift-to"
        ? "再點轉場後的視線終點。"
        : "按住畫筆圈選；B 回到畫筆、Z 復原。";
  el("draw-tool").setAttribute("aria-pressed", String(tool === "paint"));
  el("shift-tool").setAttribute("aria-pressed", String(tool !== "paint"));
  el<HTMLButtonElement>("shift-tool").disabled = sample().beforeIsBlank || a.regions.length === 0;
  el<HTMLButtonElement>("clear-shift").hidden = !a.attentionShift;
  el("shift-status").textContent = sample().beforeIsBlank
    ? "前幀空白 · 轉移不適用"
    : a.attentionShift
      ? "已標記轉移起點與終點"
      : a.regions.length
        ? "未標記視線轉移"
        : "先圈選後幀的焦點，再標記轉移";
  el<HTMLButtonElement>("undo").disabled = !histories.get(sample().id)?.length;
  el<HTMLButtonElement>("complete").disabled = !a.focusType || tool !== "paint";
  el<HTMLButtonElement>("clear").disabled = !a.regions.length;
  for (const [i, option] of [...el<HTMLSelectElement>("sample").options].entries()) {
    const s = sheet.samples[i]!;
    option.textContent = `${s.id} · ${s.site} · ${answers[s.id]?.reviewedAt ? "已完成" : "待審"}`;
  }
  el<HTMLButtonElement>("next-unreviewed").disabled = completed === sheet.samples.length;
  el<SVGSVGElement>("before-paint").classList.toggle("readonly", tool === "paint");
  paintAll();
}
function draw() {
  const s = sample(),
    a = record(),
    dt = Math.round(s.after.ms - s.before.ms);
  el<HTMLSelectElement>("sample").value = String(current);
  el("title").textContent = `${s.id} · ${s.site}`;
  el("source").textContent = s.url;
  el("context").textContent =
    `Δt = +${dt} ms · ${s.device} · ${s.viewport.width} × ${s.viewport.height} · ${s.before.id} → ${s.after.id}`;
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
    el(which + "-caption").textContent =
      (which === "before" ? "轉場前" : "轉場後 · 在此圈選") + ` · ${Math.round(s[which].ms)} ms`;
  }
  el<HTMLImageElement>("zoom-img").src = s.after.image;
  el("replay").textContent = `慢速重播（${Math.max(300, Math.min(3000, dt))} ms）`;
  el<HTMLTextAreaElement>("note").disabled = !reviewer;
  el<HTMLTextAreaElement>("note").value = a.note;
  el<HTMLButtonElement>("prev").disabled = current === 0;
  el<HTMLButtonElement>("next").disabled = current === sheet.samples.length - 1;
  sync();
  updateMode();
  void difference();
}
function position(event: PointerEvent, target: SVGSVGElement): PaintPoint {
  const box = target.getBoundingClientRect();
  const clamp = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 100000) / 100000;
  return {
    x: clamp((event.clientX - box.left) / box.width),
    y: clamp((event.clientY - box.top) / box.height),
  };
}
function attachCanvas(id: string, which: "before" | "after") {
  const target = el<SVGSVGElement>(id);
  target.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !needName()) return;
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
      notice("請先點前幀的視線起點，再點後幀終點。");
      return;
    }
    if (tool !== "paint" || which !== "after" || stroke) return;
    if (record().regions.length >= 12) {
      notice("每題最多圈選 12 個區域，可先復原或清除。");
      return;
    }
    stopPlayback();
    stroke = { pointer: event.pointerId, target, points: [p] };
    target.setPointerCapture(event.pointerId);
    paintAll();
  });
  target.addEventListener("pointermove", (event) => {
    if (!stroke || stroke.pointer !== event.pointerId || stroke.target !== target) return;
    const p = position(event, target),
      last = stroke.points.at(-1)!;
    if (Math.hypot(p.x - last.x, p.y - last.y) < 0.001) return;
    stroke.points.push(p);
    if (stroke.points.length > 2048) stroke.points = simplifyStroke(stroke.points, 1024);
    paintAll();
  });
  target.addEventListener("pointerup", (event) => {
    if (!stroke || stroke.pointer !== event.pointerId || stroke.target !== target) return;
    const points = simplifyStroke([...stroke.points, position(event, target)]);
    stroke = null;
    target.releasePointerCapture(event.pointerId);
    if (points.length < 3 || polygonArea(points) < 0.00001) {
      notice("請按住拖曳圈出區域，單點不會儲存成答案。");
      paintAll();
      return;
    }
    remember();
    record().focusType = "regions";
    record().regions.push({ id: crypto.randomUUID(), points });
    edited();
  });
  target.addEventListener("pointercancel", cancelStroke);
  target.addEventListener("lostpointercapture", () => {
    if (stroke?.target === target) cancelStroke();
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
  if (!needName() || !record().focusType || tool !== "paint") return;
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
    notice("本題已儲存，可繼續下一題。");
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
    if (generation === diffGeneration) notice("無法顯示差異圖 · " + String(error));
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
    notice("請先完成一題；未完成的圈選已儲存為草稿。");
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
    `已匯出 ${rows.length} / ${sheet.samples.length} 題。` +
      (rows.length < sheet.samples.length
        ? `尚有 ${sheet.samples.length - rows.length} 題待審。`
        : "全部完成。"),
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
      throw Error("需為同一位審核者，且不可有重複題號。");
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
      `已匯入 ${rows.length} 筆圈選答案。` + (storageFailed ? "瀏覽器無法暫存，請立即匯出保留進度。" : ""),
    );
  } catch (error) {
    notice("匯入失敗 · " + String(error));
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
    (event.target instanceof HTMLElement &&
      event.target.matches("input,textarea,select,[contenteditable=true]"))
  )
    return;
  const key = event.key.toLowerCase();
  if (key === " ") {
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
const active = readStored(prefix + ":active");
switchReviewer(typeof active === "string" ? active : initial[0]?.reviewer ?? "");
