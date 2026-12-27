/** What this device keeps of its uploads between visits. Tiny on purpose: every page asks it whether there's an upload to go on with. */
import type { KeptRow } from "./upload-engine.js";

const KEY = "ap.uploads";
/** Storage holds a broken-off upload for a day; after that it starts over anyway. */
const KEEP_MS = 23 * 3600_000;

export function parseKept(raw: string | null | undefined, now: number = Date.now()): KeptRow[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((r): r is KeptRow => typeof r?.name === "string" && r.from > 0 && typeof r.relPath === "string" && typeof r.sent === "boolean" && (!r.sent || typeof r.uploadId === "string") && now - r.at < KEEP_MS) : [];
  } catch {
    return [];
  }
}
export function readKept(): KeptRow[] {
  try {
    return parseKept(window.localStorage.getItem(KEY));
  } catch {
    return []; // storage blocked
  }
}
export function writeKept(rows: readonly KeptRow[]): void {
  try {
    if (rows.length) window.localStorage.setItem(KEY, JSON.stringify(rows));
    else window.localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: a reload asks for the files again */
  }
}
