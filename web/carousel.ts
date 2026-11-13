/** Native scrolling and buttons remain available alongside mouse panning. */
export function createCarousel(strip: HTMLElement, back: HTMLButtonElement, forward: HTMLButtonElement) {
  let drag: { pointerId: number; x: number; scrollLeft: number; moved: boolean } | undefined;
  let suppressClick = false;
  const refresh = () => {
    back.disabled = strip.scrollLeft <= 1;
    forward.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  };
  const cancel = () => {
    const finished = drag;
    drag = undefined;
    if (finished?.moved) suppressClick = true;
    if (finished && strip.hasPointerCapture(finished.pointerId)) strip.releasePointerCapture(finished.pointerId);
    strip.classList.remove("is-dragging");
    refresh();
  };
  const down = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    cancel();
    suppressClick = false;
    drag = { pointerId: event.pointerId, x: event.clientX, scrollLeft: strip.scrollLeft, moved: false };
  };
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const distance = event.clientX - drag.x;
    if (!drag.moved && Math.abs(distance) < 5) return;
    if (!drag.moved) {
      drag.moved = true;
      strip.classList.add("is-dragging");
      strip.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    strip.scrollLeft = drag.scrollLeft - distance;
  };
  const up = (event: PointerEvent) => { if (drag?.pointerId === event.pointerId) cancel(); };
  const click = (event: MouseEvent) => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const preventNativeDrag = (event: DragEvent) => event.preventDefault();
  const pan = (direction: number) => {
    cancel();
    strip.scrollBy({ left: direction * Math.max(104, strip.clientWidth * 0.8), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };
  const previous = () => pan(-1);
  const next = () => pan(1);
  const keyboard = (event: KeyboardEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const frame = target.closest<HTMLButtonElement>(".film-frame");
    if (!frame) return;
    const frames = [...strip.querySelectorAll<HTMLButtonElement>(".film-frame")];
    const index = frames.indexOf(frame);
    const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? frames.length - 1 : event.key === "ArrowLeft" ? Math.max(0, index - 1) : event.key === "ArrowRight" ? Math.min(frames.length - 1, index + 1) : undefined;
    if (nextIndex === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    frames[nextIndex]?.focus();
  };
  strip.addEventListener("pointerdown", down);
  window.addEventListener("pointermove", move, { passive: false });
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  window.addEventListener("blur", cancel);
  strip.addEventListener("lostpointercapture", cancel);
  strip.addEventListener("click", click, true);
  strip.addEventListener("dragstart", preventNativeDrag);
  strip.addEventListener("keydown", keyboard);
  strip.addEventListener("scroll", refresh, { passive: true });
  back.addEventListener("click", previous);
  forward.addEventListener("click", next);
  const observer = new ResizeObserver(refresh);
  observer.observe(strip);
  refresh();
  return { refresh, cancel, destroy() {
    cancel();
    observer.disconnect();
    strip.removeEventListener("pointerdown", down);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("blur", cancel);
    strip.removeEventListener("lostpointercapture", cancel);
    strip.removeEventListener("click", click, true);
    strip.removeEventListener("dragstart", preventNativeDrag);
    strip.removeEventListener("keydown", keyboard);
    strip.removeEventListener("scroll", refresh);
    back.removeEventListener("click", previous);
    forward.removeEventListener("click", next);
  } };
}
