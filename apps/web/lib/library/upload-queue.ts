/**
 * Pure logic behind the Library uploader (F23 U2): which picked files count, folder labels, splitting a file
 * into parts, retry with backoff and the 2-files-at-a-time pool. No DOM, no network: tested in __tests__/upload-queue.test.ts.
 */

import { isVideoType, MAX_UPLOAD_BYTES, VIDEO_TYPE_LABELS, type MediaRole, type VideoType } from "@autopilot/core";

export const VIDEO_EXT =["mp4", "mov", "m4v"] as const;
export const MAX_FILES = 200;
export const FILE_CONCURRENCY = 2;
export const TOPIC_MAX = 120;
export const PART_RETRIES = 3;

export interface PickedFile {
  name: string;
  size: number;
  type: string;
  /** `webkitRelativePath` of a folder pick ("Upper body/day1/clip.mp4"); empty for a plain file pick. */
  relPath?: string;
}

const extOf = (name: string): string => {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
};

/** A dotfile anywhere in the path (".DS_Store", "._clip.mp4", ".hidden/clip.mp4"). */
export function isHidden(file: Pick<PickedFile, "name" | "relPath">): boolean {
  const segs = (file.relPath || file.name).split("/").filter(Boolean);
  return segs.some((s) => s.startsWith("."));
}

export function isVideo(file: Pick<PickedFile, "name" | "type">): boolean {
  return (VIDEO_EXT as readonly string[]).includes(extOf(file.name)) || (file.type.startsWith("video/") && extOf(file.name) !== "");
}

export interface Classified {
  accepted: PickedFile[];
  /** Not videos, hidden files or over the size limit. */
  ignored: number;
  /** Videos left out because of the 200-file cap. */
  overLimit: number;
}

/** Keep video files (not dotfiles, ≤ MAX_UPLOAD_BYTES), at most `room` of them. */
export function classifyFiles(files: readonly PickedFile[], room: number = MAX_FILES): Classified {
  const ok: PickedFile[] = [];
  let ignored = 0;
  for (const f of files) {
    if (isHidden(f) || !isVideo(f) || f.size <= 0 || f.size > MAX_UPLOAD_BYTES) ignored++;
    else ok.push(f);
  }
  const keep = Math.max(0, room);
  return { accepted: ok.slice(0, keep), ignored, overLimit: Math.max(0, ok.length - keep) };
}

/** The parent directory name of a folder pick ("A/B/clip.mp4" → "B"); null for a plain file or a file at the picked root's top. */
export function folderLabel(relPath: string | undefined): string | null {
  if (!relPath) return null;
  const segs = relPath.split("/").filter(Boolean);
  return segs.length >= 2 ? segs[segs.length - 2]! : null;
}

export interface Part {
  /** 1-based. */
  n: number;
  start: number;
  /** Exclusive. */
  end: number;
}

/** Split `size` bytes into parts of `partSize`; the last one holds the rest. A 0-byte file has no parts. */
export function splitParts(size: number, partSize: number): Part[] {
  if (!(partSize > 0)) throw new Error("partSize must be positive");
  const out: Part[] = [];
  for (let start = 0, n = 1; start < size; start += partSize, n++) out.push({ n, start, end: Math.min(size, start + partSize) });
  return out;
}

/** 0 for nothing sent yet, else the share of bytes in finished parts plus the current part's loaded bytes, 0..1. */
export function progressOf(size: number, doneBytes: number, inPartBytes = 0): number {
  if (size <= 0) return 0;
  return Math.max(0, Math.min(1, (doneBytes + inPartBytes) / size));
}

/** Wait before retry number `attempt` (1, 2, 3): 1 s, 2 s, 4 s, capped at 8 s. */
export function backoffMs(attempt: number): number {
  return Math.min(8000, 1000 * 2 ** Math.max(0, attempt - 1));
}

/** Run `fn`; on a throw retry up to `retries` more times, waiting `backoffMs` between. `shouldStop` ends early (pause/cancel). */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  o: { retries?: number; sleep?: (ms: number) => Promise<void>; shouldStop?: () => boolean } = {},
): Promise<T> {
  const retries = o.retries ?? PART_RETRIES;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || o.shouldStop?.()) throw err;
      await sleep(backoffMs(attempt + 1));
    }
  }
}

/** Run `worker` over `items` with at most `limit` in flight, starting in order. Resolves when all finished (workers handle their own errors). */
export async function runPool<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>, shouldStop: () => boolean = () => false): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (!shouldStop()) {
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
}

export const sameFile = (a: { name: string; size: number }, b: { name: string; size: number }): boolean => a.name === b.name && a.size === b.size;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export type RowStatus = "checking" | "ready" | "already" | "skipped" | "waiting" | "shrinking" | "uploading" | "paused" | "processing" | "done" | "duplicate" | "failed" | "cancelled";

export interface RowView {
  status: RowStatus;
  /** 0..1 while it is made smaller, then 0..1 while uploading. */
  progress: number;
  videoType?: VideoType | null;
  role?: MediaRole;
  /** F33: set when the file is a style example (never posted); the row says so when done. */
  exampleFor?: string | null;
}

/** "Waiting", "Uploading 45%", "Processing", "Done", "Duplicate", "Failed", "Already in your library"… */
export function statusLabel(r: RowView): string {
  switch (r.status) {
    case "checking":
      return "Checking…";
    case "ready":
      return "Ready";
    case "already":
      return "Already in your library";
    case "skipped":
      return "Skipped";
    case "waiting":
      return "Waiting";
    case "shrinking":
      return `Making it smaller ${Math.round(r.progress * 100)}%`;
    case "uploading":
      return `Uploading ${Math.round(r.progress * 100)}%`;
    case "paused":
      return `Paused at ${Math.round(r.progress * 100)}%`;
    case "processing":
      return "Processing";
    case "done":
      return "Done";
    case "duplicate":
      return "Duplicate";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

/** Server status (from the status route) → row status; unknown/uploaded/processing → processing. */
/** Uploads that broke off when the page went away; "" = none. */
export function brokenOffText(files: ReadonlyArray<{ name: string; size: number }>): string {
  if (files.length === 0) return "";
  const names = files.slice(0, 3).map((f) => `${f.name} (${formatBytes(f.size)})`);
  const all = files.length > 3 ? `${names.join(", ")} and ${files.length - 3} more` : names.join(", ");
  return files.length === 1 ? `${all} wasn't finished. Choose it again and it goes on where it stopped.` : `Not finished: ${all}. Choose them again and they go on where they stopped.`;
}
/** Seconds until a broken-off upload is tried again by itself; after the last one it waits for a tap or the connection. */
export const RESUME_AFTER_S = [10, 30, 60, 120, 300] as const;

export function rowStatusFromServer(s: string): RowStatus {
  if (s === "done") return "done";
  if (s === "duplicate") return "duplicate";
  if (s === "failed") return "failed";
  if (s === "aborted") return "cancelled";
  return "processing";
}

/** Rows to check on the 5-second poll: the ones the worker is processing. */
export const needsPolling = (rows: ReadonlyArray<{ status: RowStatus; uploadId?: string }>): string[] => rows.filter((r) => r.status === "processing" && r.uploadId).map((r) => r.uploadId!);

// ---- "New video" choices (S1.3 UI) ----------------------------------------------------------------------------

export interface UploadChoices {
  videoType: VideoType | null;
  role: MediaRole;
  topic: string;
  /** F33 "Style example (never posted)": what the file teaches, or null for a normal upload. Never remembered on the device. */
  exampleFor?: string | null;
}

export const DEFAULT_CHOICES: UploadChoices = { videoType: null, role: "final", topic: "", exampleFor: null };
export const EXAMPLE_HELPER = "Another creator's video that shows the look you want. It is never posted or used as footage: it's archived and only used to learn.";
export const CHOICES_KEY = "ap.upload.choices";
export const PICK_TYPE_HINT = "Pick a type first";
export const RAW_HELPER = "Kept as footage for your edits. It won't be scheduled as is.";
export const KEEP_OPEN_HINT = "Keep this screen open until it says Done";
export const PROXY_NOTICE = "Direct upload isn't set up yet, so this goes through the server (slower)";

/** One line of at most TOPIC_MAX characters (line breaks become spaces). */
export const cleanTopic = (t: string): string => t.replace(/[\r\n]+/g, " ").slice(0, TOPIC_MAX);

/** What the device remembers: type and role only (never the topic). Bad or missing data gives the defaults. */
export function parseSavedChoices(raw: string | null | undefined): UploadChoices {
  try {
    const v = JSON.parse(raw ?? "null") as { videoType?: unknown; role?: unknown } | null;
    return { ...DEFAULT_CHOICES, videoType: v && isVideoType(v.videoType) ? v.videoType : null, role: v?.role === "raw" ? "raw" : "final" };
  } catch {
    return DEFAULT_CHOICES;
  }
}
export const serializeChoices = (c: UploadChoices): string => JSON.stringify({ videoType: c.videoType, role: c.role });

/** Whether Upload may start, and the hint to show while the type is missing. */
export function startState(c: UploadChoices, selectedCount: number): { canStart: boolean; hint: string | null } {
  if (!c.videoType && !c.exampleFor) return { canStart: false, hint: PICK_TYPE_HINT };
  return { canStart: selectedCount > 0, hint: null };
}

/** Direct = one file at a time (the engine runs 4 parts in parallel); proxy keeps the 2-file pool. */
export const concurrencyFor = (proxy: boolean): number => (proxy ? FILE_CONCURRENCY : 1);

/** "In your library as Workout" (+ " · raw take"); null until the row is Done. */
export function doneNote(r: RowView): string | null {
  if (r.status !== "done") return null;
  if (r.exampleFor) return "In your library as a style example · never posted";
  const t = r.videoType ? VIDEO_TYPE_LABELS[r.videoType] : null;
  if (!t) return r.role === "raw" ? "In your library · raw take" : "In your library";
  return `In your library as ${t}${r.role === "raw" ? " · raw take" : ""}`;
}

const HAS_CLIP: ReadonlySet<RowStatus> = new Set(["done", "duplicate", "already"]);

/**
 * "Show it": the Library clip this upload is (done) or matched (Already in your library / Duplicate: the older
 * clip, which may carry another file name, be a style example or be archived). Opens in the All chip, so it shows
 * whatever chip it's filed under. null while there is no clip.
 */
export function uploadClipHref(r: { status: RowStatus; mediaId?: string }): string | null {
  if (!HAS_CLIP.has(r.status) || !r.mediaId || !/^[0-9a-f-]{36}$/i.test(r.mediaId)) return null;
  return `/library?clip=${r.mediaId}&status=all`;
}

export interface OverallRow {
  status: RowStatus;
  size: number;
  progress: number;
  /** Part of the current upload round. */
  queued?: boolean;
}

const FINISHED_UPLOAD: ReadonlySet<RowStatus> = new Set(["processing", "done", "duplicate"]);

/** "2 of 5 · 340 MB of 1.2 GB": files whose bytes are all sent, over the round's files and bytes. null when no round. */
export function overallProgress(rows: readonly OverallRow[]): { done: number; total: number; fraction: number; left: number; text: string } | null {
  const round = rows.filter((r) => r.queued);
  if (round.length === 0) return null;
  const total = round.reduce((n, r) => n + r.size, 0);
  const sent = round.reduce((n, r) => n + (FINISHED_UPLOAD.has(r.status) ? r.size : r.status === "uploading" || r.status === "paused" ? r.size * r.progress : 0), 0);
  const done = round.filter((r) => FINISHED_UPLOAD.has(r.status)).length;
  return { done, total: round.length, left: Math.max(0, total - sent), fraction: total > 0 ? Math.min(1, sent / total) : 0, text: `${done} of ${round.length} · ${formatBytes(Math.round(sent))} of ${formatBytes(total)}` };
}

// ---- speed and time left ----------------------------------------------------------------------------------------

/** How far back the speed looks. */
const RATE_WINDOW_MS = 20_000;

/** Upload speed over the last 20 s, from the bytes each file has sent so far. A file that starts over doesn't count as speed. */
export class UploadRate {
  private samples: Array<{ at: number; bytes: number }> = [];
  private sent = 0;
  private last = new Map<string, number>();

  add(key: string, bytes: number, now: number): void {
    const before = this.last.get(key) ?? bytes; // what storage already held isn't speed either
    this.last.set(key, bytes);
    this.sent += Math.max(0, bytes - before);
    this.samples.push({ at: now, bytes: this.sent });
    while (this.samples.length > 2 && now - this.samples[0]!.at > RATE_WINDOW_MS) this.samples.shift();
  }

  /** Bytes a second; null = too early to say, or nothing moved lately. */
  bps(now: number): number | null {
    const recent = this.samples.filter((s) => now - s.at <= RATE_WINDOW_MS);
    const first = recent[0];
    const end = recent[recent.length - 1];
    if (!first || !end || now - first.at < 3000 || end.bytes <= first.bytes) return null;
    return ((end.bytes - first.bytes) * 1000) / (now - first.at);
  }
}

/** "2.4 MB/s · about 3 min left"; "" while it can't be said. */
export function speedText(bps: number | null, leftBytes: number): string {
  if (!bps || leftBytes <= 0) return "";
  const s = leftBytes / bps;
  const left = s < 50 ? "less than a minute left" : s < 3600 ? `about ${Math.max(1, Math.round(s / 60))} min left` : `about ${(s / 3600).toFixed(1)} h left`;
  return `${(bps / 1e6).toFixed(bps < 1e6 ? 2 : 1)} MB/s · ${left}`;
}

// ---- the phone's own picker -------------------------------------------------------------------------------------

/** Safari on an iPhone or iPad converts every picked video, one after another, before the page hears of any of them. */
export const isApplePhone = (n: { userAgent: string; maxTouchPoints?: number }): boolean => /iPhone|iPad|iPod/.test(n.userAgent) || (/Macintosh/.test(n.userAgent) && (n.maxTouchPoints ?? 0) > 1);

/** Shown from the tap on Choose files until the videos (or nothing) arrive. */
export function pickingText(waitedS: number): string {
  if (waitedS < 20) return "After you tap Add, your iPhone gets each video ready before it shows up here. Long ones take a few minutes.";
  return `Still getting them ready (${Math.floor(waitedS / 60)}:${String(Math.floor(waitedS % 60)).padStart(2, "0")}). Keep this page open.`;
}
/** Nothing came: a quick close is just a close, a long wait means the phone gave up. */
export const PICK_GAVE_UP_AFTER_S = 25;
export const PICK_GAVE_UP = "Your iPhone didn't hand over the videos. Try one or two at a time, or save them to Files first: in Photos tap Share, then Save to Files, then pick them here under Choose File.";
