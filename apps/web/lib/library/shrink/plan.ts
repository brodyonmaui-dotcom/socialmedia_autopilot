/**
 * Making a video smaller on the phone before it goes up (pure rules; the work is in worker.ts, the page's side in client.ts).
 * A phone's 4K video is 5 to 10 times the size of the 1080p one everything here is cut and posted in, and the
 * connection, not the server, is what an upload waits for.
 */
import type { MediaRole, VideoType } from "@autopilot/core";

/** How the file says its colours are written ("bt2020" / "hlg" for an iPhone's HDR); null = it doesn't say. */
export interface ColorTags {
  primaries: string | null;
  transfer: string | null;
}
export interface VideoFacts {
  size: number;
  durationS: number;
  /** As it plays (the phone's turn flag applied). */
  width: number;
  height: number;
  /** The turn flag itself. */
  turn: 0 | 90 | 180 | 270;
  fps: number;
  codec: string | null;
  hdr: boolean;
  color: ColorTags;
  canDecode: boolean;
  hasAudio: boolean;
  /** The sound can go over as it is. */
  audioCopies: boolean;
}

/**
 * `drawn`: every picture is drawn smaller, then encoded. `straight`: the pictures go from the decoder to the encoder as
 * they are and the phone's video chip does the scaling; drawing would flatten HDR colours.
 */
export type ShrinkPlan = { go: true; way: "drawn" | "straight"; width: number; height: number; fps: number | null; bitrate: number; estBytes: number } | { go: false; why: string };

/** The short side everything is posted in. */
export const SHORT_SIDE = 1080;
/** Below this an upload is quick enough as it is. */
export const MIN_BYTES = 60_000_000;
/** Only when it leaves at most this much of the file: otherwise the wait and the re-encode aren't worth it. */
export const MAX_SHARE = 0.65;
/** Bits per second for 1080p at 30 in H.264: footage gets cut and encoded again, a finished video is posted as it is. Someone talking hardly moves. */
export const bitrateFor = (role: MediaRole, videoType: VideoType | null): number => (role === "final" ? 14_000_000 : videoType === "yap" || videoType === "trading" ? 8_000_000 : 10_000_000);
/** HEVC looks the same with this much of it. */
export const HEVC_SHARE = 0.75;
const AUDIO_BPS = 200_000;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function shrinkPlan(f: VideoFacts, role: MediaRole, videoType: VideoType | null = null): ShrinkPlan {
  if (!(f.durationS > 0 && f.width > 0 && f.height > 0)) return { go: false, why: "unreadable" };
  if (f.size < MIN_BYTES) return { go: false, why: "small" };
  if (!f.canDecode) return { go: false, why: "codec" };
  if (f.hasAudio && !f.audioCopies) return { go: false, why: "sound" };
  const scale = Math.min(1, SHORT_SIDE / Math.min(f.width, f.height));
  if (role === "final" && scale === 1) return { go: false, why: "finished" }; // posted as it is: only the extra pixels go
  const width = even(f.width * scale);
  const height = even(f.height * scale);
  // Edits are made at 30 a second. A finished video keeps its own.
  const cap = role === "raw" ? 30 : 60;
  const fps = f.fps > cap + 1 ? cap : null;
  const pixels = Math.max(0.5, (width * height) / (1080 * 1920));
  const bitrate = Math.round(bitrateFor(role, videoType) * (f.hdr ? HEVC_SHARE : 1) * pixels * ((fps ?? f.fps) > 40 ? 1.5 : 1));
  const estBytes = Math.round(((bitrate + (f.hasAudio ? AUDIO_BPS : 0)) * f.durationS) / 8);
  if (estBytes > f.size * MAX_SHARE) return { go: false, why: "saves too little" };
  return { go: true, way: f.hdr ? "straight" : "drawn", width, height, fps, bitrate, estBytes };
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

export interface CopyFacts {
  durationS: number;
  width: number;
  height: number;
  hasAudio: boolean;
  size: number;
}
/** A copy far lighter than planned holds no picture to speak of. */
const MIN_WEIGHT = 0.08;

/** The smaller file is only used when it's the whole video: same length, same shape, sound still there. */
export function shrunkIsWhole(before: VideoFacts, after: CopyFacts, plan: { width: number; height: number; estBytes: number }): boolean {
  return (
    after.size > plan.estBytes * MIN_WEIGHT &&
    after.size < before.size &&
    Math.abs(after.durationS - before.durationS) <= Math.max(0.3, before.durationS * 0.002) &&
    Math.abs(after.width - plan.width) <= 2 &&
    Math.abs(after.height - plan.height) <= 2 &&
    after.hasAudio === before.hasAudio
  );
}

// ---- does the copy look like the original? ----------------------------------------------------------------------

/** The two pictures are drawn this wide and high (stretched) and compared field by field, so only light and colour count. */
export const LOOK_SIDE = 160;
const FIELD = 10;
/** 0 to 255. A right copy is 2 to 4 off; one whose HDR colours were flattened is 10 or more. */
export const MAX_APART = 6;

/** How far apart two drawn pictures (RGBA, LOOK_SIDE square) are; null = the original came out black, so there's nothing to compare. */
export function apartOf(original: ArrayLike<number>, copy: ArrayLike<number>): number | null {
  const n = LOOK_SIDE / FIELD;
  const sums = (px: ArrayLike<number>) => {
    const out = new Float64Array(n * n * 3);
    for (let y = 0; y < LOOK_SIDE; y++)
      for (let x = 0; x < LOOK_SIDE; x++)
        for (let c = 0; c < 3; c++) out[(Math.floor(y / FIELD) * n + Math.floor(x / FIELD)) * 3 + c]! += px[(y * LOOK_SIDE + x) * 4 + c]! / (FIELD * FIELD);
    return out;
  };
  const a = sums(original);
  const b = sums(copy);
  if (a.every((v) => v < 3)) return null;
  return a.reduce((s, v, i) => s + Math.abs(v - b[i]!), 0) / a.length;
}

export interface Look {
  /** What the copy itself says about its colours, next to the original. "none" = it says nothing; the file around it does. */
  tags: "same" | "none" | "other";
  /** The middle one of a few moments; null = this browser drew nothing to compare. */
  apart: number | null;
  /** Untouched pictures of the original that go along, so the server can put the label right. */
  samples: number;
  /** How the browser holds a picture of each, for the upload diary. */
  seen?: { original: string; copy: string };
}
export const middleOf = (all: ReadonlyArray<number | null>): number | null => {
  const v = all.filter((x): x is number => x !== null).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)]! : null;
};

/**
 * Wrong colours, a black picture or one that's turned the wrong way never goes up: the original does. What counts is how
 * it looks. An iPhone labels every copy as ordinary colour, HDR or not: with the original's pictures along that's fine.
 */
export function looksRight(l: Look, way: "drawn" | "straight"): boolean {
  if (way === "drawn") return l.apart !== null && l.apart <= MAX_APART; // black when drawn = black in the copy too
  if (l.apart === null) return l.tags === "same";
  return l.apart <= MAX_APART && (l.tags !== "other" || l.samples > 0);
}

export const colorTagsMatch = (original: ColorTags, copy: ColorTags): Look["tags"] =>
  copy.transfer === null || copy.primaries === null ? "none" : copy.transfer === original.transfer && copy.primaries === original.primaries ? "same" : "other";

// ---- what the device remembers ----------------------------------------------------------------------------------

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

// ---- a phone that shuts the page down on it ---------------------------------------------------------------------

/** Why no copy was made: see tooRisky. */
export const SHUT_DOWN = "the phone shut the page down on it";
export const AT_WORK_KEY = "ap.shrinking";
/** `at` = the last sign of life of a page making a video smaller, 0 = none is; `n` = how often it ended without a word, `last` = when. */
export interface AtWork {
  at: number;
  n: number;
  last: number;
}
export const NOT_AT_WORK: AtWork = { at: 0, n: 0, last: 0 };
/** Another tab may be at it right now. */
const ALIVE_MS = 6000;
const RISKY_MS = 12 * 3600_000;

export function parseAtWork(raw: string | null | undefined): AtWork {
  try {
    const v = JSON.parse(raw ?? "null") as Partial<AtWork> | null;
    return v && [v.at, v.n, v.last].every((x) => typeof x === "number" && x >= 0) ? { at: v.at!, n: v.n!, last: v.last! } : NOT_AT_WORK;
  } catch {
    return NOT_AT_WORK;
  }
}
/** A phone short of memory closes a page in plain sight, without a word: the sign of life is still there at the next visit. */
export const shutDowns = (w: AtWork, now: number): AtWork => (w.at > 0 && now - w.at > ALIVE_MS ? { at: 0, n: (now - w.last < RISKY_MS ? w.n : 0) + 1, last: w.at } : w);
/** Once can be him closing the app. Twice, and for half a day videos go up as they are. */
export const tooRisky = (w: AtWork, now: number): boolean => w.n >= 2 && now - w.last < RISKY_MS;
