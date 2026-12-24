/**
 * Making a video smaller on the phone before it goes up (pure rules; the work is in worker.ts, the page's side in client.ts).
 * A phone's 4K video is 5 to 10 times the size of the 1080p one everything here is cut and posted in, and the
 * connection, not the server, is what an upload waits for.
 */
import type { MediaRole } from "@autopilot/core";

export interface VideoFacts {
  size: number;
  durationS: number;
  /** As it plays (the phone's turn flag applied). */
  width: number;
  height: number;
  fps: number;
  hdr: boolean;
  canDecode: boolean;
  hasAudio: boolean;
  /** The sound can go over as it is. */
  audioCopies: boolean;
}

export type ShrinkPlan = { go: true; width: number; height: number; fps: number | null; bitrate: number; estBytes: number } | { go: false; why: string };

/** The short side everything is posted in. */
export const SHORT_SIDE = 1080;
/** Below this an upload is quick enough as it is. */
export const MIN_BYTES = 60_000_000;
/** Only when it leaves at most this much of the file: otherwise the wait and the re-encode aren't worth it. */
export const MAX_SHARE = 0.65;
/** Bits per second for 1080p at 30: footage gets cut and encoded again, a finished video is posted as it is. */
export const BITRATE: Record<MediaRole, number> = { raw: 10_000_000, final: 14_000_000 };
const AUDIO_BPS = 200_000;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function shrinkPlan(f: VideoFacts, role: MediaRole): ShrinkPlan {
  if (!(f.durationS > 0 && f.width > 0 && f.height > 0)) return { go: false, why: "unreadable" };
  if (f.size < MIN_BYTES) return { go: false, why: "small" };
  if (!f.canDecode) return { go: false, why: "codec" };
  // The browser would flatten the colours in its own way, and nobody would have looked at the result.
  if (f.hdr) return { go: false, why: "hdr" };
  if (f.hasAudio && !f.audioCopies) return { go: false, why: "sound" };
  const scale = Math.min(1, SHORT_SIDE / Math.min(f.width, f.height));
  if (role === "final" && scale === 1) return { go: false, why: "finished" }; // posted as it is: only the extra pixels go
  const width = even(f.width * scale);
  const height = even(f.height * scale);
  // Edits are made at 30 a second. A finished video keeps its own.
  const cap = role === "raw" ? 30 : 60;
  const fps = f.fps > cap + 1 ? cap : null;
  const pixels = Math.max(0.5, (width * height) / (1080 * 1920));
  const bitrate = Math.round(BITRATE[role] * pixels * ((fps ?? f.fps) > 40 ? 1.5 : 1));
  const estBytes = Math.round(((bitrate + (f.hasAudio ? AUDIO_BPS : 0)) * f.durationS) / 8);
  if (estBytes > f.size * MAX_SHARE) return { go: false, why: "saves too little" };
  return { go: true, width, height, fps, bitrate, estBytes };
}

/** What a phone on an ordinary connection sends, until this one has been measured (bytes a second). */
export const ASSUMED_UPLOAD_BPS = 2_000_000;
/** How long a phone gets before its speed is judged. */
export const JUDGE_AFTER_MS = 12_000;

/** False = this phone is so slow at it that sending the original is quicker. */
export function worthGoingOn(o: { elapsedMs: number; progress: number; size: number; estBytes: number; uploadBps: number | null }): boolean {
  if (o.elapsedMs < JUDGE_AFTER_MS) return true;
  if (!(o.progress > 0)) return false;
  const leftMs = (o.elapsedMs / o.progress) * (1 - o.progress);
  const savedMs = ((o.size - o.estBytes) / Math.max(50_000, o.uploadBps ?? ASSUMED_UPLOAD_BPS)) * 1000;
  return leftMs < savedMs;
}

/** The smaller file is only used when it's the whole video: same length, same shape, sound still there. */
export function shrunkIsWhole(before: VideoFacts, after: { durationS: number; width: number; height: number; hasAudio: boolean; size: number }, plan: { width: number; height: number }): boolean {
  return (
    after.size > 0 &&
    after.size < before.size &&
    Math.abs(after.durationS - before.durationS) <= Math.max(0.3, before.durationS * 0.002) &&
    Math.abs(after.width - plan.width) <= 2 &&
    Math.abs(after.height - plan.height) <= 2 &&
    after.hasAudio === before.hasAudio
  );
}

/** What this device remembers of the videos it made smaller: picking the original again finds the same upload. */
export interface SmallCopy {
  name: string;
  /** The original's size. */
  from: number;
  /** What was sent instead. */
  size: number;
  at: number;
}
export const SMALL_KEY = "ap.upload.small";
const KEEP = 200;

export function parseSmall(raw: string | null | undefined): SmallCopy[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((c): c is SmallCopy => typeof c?.name === "string" && c.from > 0 && c.size > 0 && Number.isFinite(c.at)) : [];
  } catch {
    return [];
  }
}
export const withSmall = (all: readonly SmallCopy[], c: SmallCopy): SmallCopy[] => [...all.filter((x) => !(x.name === c.name && x.from === c.from)), c].slice(-KEEP);
export const smallFor = (all: readonly SmallCopy[], f: { name: string; size: number }): SmallCopy | undefined => all.find((x) => x.name === f.name && x.from === f.size);
