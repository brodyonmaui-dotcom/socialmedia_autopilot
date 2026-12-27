/**
 * Pure logic and words behind the Upload page: which picked files count, folder labels, splitting a file into parts,
 * progress, speed, and what each state is called. No DOM, no network: tested in __tests__/upload-queue.test.ts. The queue
 * itself is upload-engine.ts.
 */

import { isVideoType, MAX_UPLOAD_BYTES, VIDEO_TYPE_LABELS, type MediaRole, type VideoType } from "@autopilot/core";

export const VIDEO_EXT = ["mp4", "mov", "m4v"] as const;
export const MAX_FILES = 200;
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

/** Wait before retry number `attempt` (1, 2, 3): 1 s, 2 s, 4 s, capped at 8 s. */
export function backoffMs(attempt: number): number {
  return Math.min(8000, 1000 * 2 ** Math.max(0, attempt - 1));
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export type RowStatus = "checking" | "already" | "waiting" | "shrinking" | "uploading" | "paused" | "processing" | "done" | "duplicate" | "failed" | "cancelled";

export interface RowView {
  status: RowStatus;
  /** 0..1 while it is made smaller, then 0..1 while uploading. */
  progress: number;
  /** Seconds until it's made smaller, once that can be told. */
  leftS?: number;
  /** The phone doesn't have the file for us any more. */
  needsFile?: boolean;
  videoType?: VideoType | null;
  role?: MediaRole;
  /** F33: set when the file is a style example (never posted); the row says so when done. */
  exampleFor?: string | null;
}

/** "Waiting", "Uploading 45%", "Uploaded, getting it ready", "Done", "Already in your library"… */
export function statusLabel(r: RowView): string {
  const pct = `${Math.min(99, Math.round(r.progress * 100))}%`;
  switch (r.status) {
    case "checking":
      return "Checking…";
    case "already":
      return "Already in your library";
    case "waiting":
      return "Waiting";
    case "shrinking":
      return `Making it smaller ${pct}${r.leftS === undefined ? "" : ` · ${leftText(r.leftS)}`}`;
    case "uploading":
      return r.progress > 0.99 ? "Almost done" : `Uploading ${pct}`; // the last bytes leave the phone before storage has them
    case "paused":
      return r.needsFile ? "Needs the video again" : `Paused at ${pct}`;
    case "processing":
      return "Uploaded, getting it ready";
    case "done":
      return "Done";
    case "duplicate":
      return "Already in your library";
    case "failed":
      return "Didn't work";
    case "cancelled":
      return "Cancelled";
  }
}

/** Uploads that broke off when the page went away; "" = none. */
export function brokenOffText(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} didn't make it all the way. Choose it again to finish it.`;
  return `Not finished: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}. Choose them again to finish them.`;
}
/** Seconds until an upload that broke off is tried again by itself; the last one goes on for as long as it takes. */
export const RESUME_AFTER_S = [10, 30, 60, 120, 300] as const;

/** Server status (from the status route) → row status; unknown/uploaded/processing → processing. */
export function rowStatusFromServer(s: string): RowStatus {
  if (s === "done") return "done";
  if (s === "duplicate") return "duplicate";
  if (s === "failed") return "failed";
  if (s === "aborted") return "cancelled";
  return "processing";
}

// ---- "New video" choices (S1.3 UI) ----------------------------------------------------------------------------

export interface UploadChoices {
  videoType: VideoType | null;
  role: MediaRole;
  topic: string;
  /** F33 "Style example (never posted)": what the file teaches, or null for a normal upload. Never remembered on the device. */
  exampleFor?: string | null;
}

export const DEFAULT_CHOICES: UploadChoices = { videoType: null, role: "raw", topic: "", exampleFor: null };
export const EXAMPLE_HELPER = "Another creator's video that shows the look you want. It is never posted or used as footage: it's archived and only used to learn.";
/** "2": the first version remembered "Finished" for everyone who had never chosen. */
export const CHOICES_KEY = "ap.upload.choices2";
export const PICK_TYPE_HINT = "Say what it is first";
export const RAW_HELPER = "Once you've picked it you can tell Claude what to make. Say nothing, and Claude goes through a long talk and shows you its best moments in Review.";
export const FINAL_HELPER = "Lands in your Library, ready for a caption.";
export const KEEP_OPEN_HINT = "You can look around the app meanwhile. Keep it open and the screen on: a locked phone pauses it.";
export const PROXY_NOTICE = "Direct upload isn't set up yet, so this goes through the server (slower)";

/** One line of at most TOPIC_MAX characters (line breaks become spaces). */
export const cleanTopic = (t: string): string => t.replace(/[\r\n]+/g, " ").slice(0, TOPIC_MAX);

/** What the device remembers: type and role only (never the topic). Bad or missing data gives the defaults. */
export function parseSavedChoices(raw: string | null | undefined): UploadChoices {
  try {
    const v = JSON.parse(raw ?? "null") as { videoType?: unknown; role?: unknown } | null;
    return { ...DEFAULT_CHOICES, videoType: v && isVideoType(v.videoType) ? v.videoType : null, role: v?.role === "final" ? "final" : "raw" };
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

export const leftText = (s: number): string => (s < 50 ? "less than a minute left" : s < 3600 ? `about ${Math.max(1, Math.round(s / 60))} min left` : `about ${(s / 3600).toFixed(1)} h left`);

/** "2.4 MB/s · about 3 min left"; "" while it can't be said. */
export const speedText = (bps: number | null, leftBytes: number): string => (!bps || leftBytes <= 0 ? "" : `${(bps / 1e6).toFixed(bps < 1e6 ? 2 : 1)} MB/s · ${leftText(leftBytes / bps)}`);

// ---- the phone's own picker -------------------------------------------------------------------------------------

/** Safari on an iPhone or iPad converts every video picked from Photos, one after another, before the page hears of any of them. */
export const isApplePhone = (n: { userAgent: string; maxTouchPoints?: number }): boolean => /iPhone|iPad|iPod/.test(n.userAgent) || (/Macintosh/.test(n.userAgent) && (n.maxTouchPoints ?? 0) > 1);

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
/** Shown from the tap on the button until the videos (or nothing) arrive. */
export function pickingText(via: "files" | "photos" | "folder" | "drop", waitedS: number): string {
  if (via !== "photos") return "Pick your videos. They show up here right away.";
  if (waitedS < 20) return "After you tap Add, your iPhone converts each video before it shows up here. A long one takes a few minutes.";
  return `Your iPhone is still converting (${mmss(waitedS)}). Keep this page open. Too slow? Go through Files instead: nothing to convert there.`;
}
/** Nothing came: a quick close is just a close, a long wait means the phone gave up. */
export const PICK_GAVE_UP_AFTER_S = 25;
export const PICK_GAVE_UP = "Your iPhone didn't hand over the videos. Save them to Files first and tap Choose from Files: that skips the converting. The steps are below.";

/** Getting a video out of Photos and into Files, one tap after another. */
export const INTO_FILES: readonly string[] = [
  "Open the Photos app and tap the video.",
  "Tap the share button, bottom left: a square with an arrow up.",
  "Scroll down and tap Save to Files.",
  "Pick On My iPhone, then tap Save.",
  "Come back here and tap Choose from Files.",
  "Tap your video, then Open. It's under Recents; if not, tap Browse, then On My iPhone.",
];
export const INTO_FILES_MANY = "Several at once: in Photos tap Select, tap each video, then the same share button.";

export const CAMERA_TIP = "This one is 4K at 60 frames a second, about 7 times the size of 1080p. For talking videos set your iPhone to 1080p: Settings, Camera, Record Video, 1080p HD at 30 fps. Your edits come out in 1080p either way.";

/** One line for the bar on every other page: what's going on with the uploads. null = nothing to say. */
export function barText(s: { rows: ReadonlyArray<OverallRow & { needsFile?: boolean }>; paused: boolean; waitingFor: "connection" | "sign-in" | null }): string | null {
  const round = s.rows.filter((r) => r.queued);
  const left = round.filter((r) => !FINISHED_UPLOAD.has(r.status) && !r.needsFile);
  if (left.length === 0) return round.some((r) => r.needsFile) ? "An upload needs its video again" : null;
  if (s.paused) return "Upload paused";
  if (s.waitingFor) return s.waitingFor === "sign-in" ? "Sign in again to finish your upload" : "Upload is waiting for the connection";
  const what = left.length === 1 ? "1 video" : `${left.length} videos`;
  const small = left.length === left.filter((r) => r.status === "shrinking" || r.status === "waiting").length;
  return small ? `Getting ${what} ready to upload` : `Uploading ${what} · ${Math.min(99, Math.round((overallProgress(s.rows)?.fraction ?? 0) * 100))}%`;
}
