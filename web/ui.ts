import type { Audit, SampleFrame } from "../src/types";
const palette = ["#d96b3b", "#718f5a", "#627ca3", "#a27d38", "#9b7397"];
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function seconds(value: number | undefined): string {
  return value === undefined ? "—" : `${(value / 1000).toFixed(2)}s`;
}

export function domain(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

export function color(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const body: { error?: string } = await response.json();
      if (body.error) message = body.error;
    } catch { /* A proxy or interrupted server may return a non-JSON error. */ }
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function screenshot(audit: Audit, frame: SampleFrame): string {
  return `/api/audits/${encodeURIComponent(audit.id)}/frames/${encodeURIComponent(frame.screenshot)}`;
}

