/**
 * Studio preview playback as one pure state machine (no React, no DOM). PreviewPlayer only makes the single
 * <video> and the <audio> follow it, so play / pause / seek can't get out of step with what the screen shows:
 * - `playing` is the user's intent; `t` is the output-time playhead.
 * - `target` is what the <video> must show (clip + source second); `seq` bumps whenever it has to move there
 *   (a seek, a clip change, an edit), so a stale position is never re-applied.
 * - Ticks report the <video>'s own time; a tick from a clip we already left (uid mismatch) is ignored.
 */
import { clipLen, clipStart, locate, outputTimeOf, reducer, type EClip, type EditorState } from "./editor-state.js";

/** How close to a clip's out point counts as "reached it" (about one frame). */
export const END_EPS = 0.04;
/** Seeks smaller than this are skipped (the video is already there; avoids a stutter at split points). */
export const SEEK_SKIP_S = 0.08;

export interface PlayerTarget { uid: string; mediaId: string; sourceS: number; speed: number }
export interface PlayerState {
  playing: boolean;
  t: number;
  /** Clip under the playhead, -1 when the edit is empty. */
  index: number;
  target: PlayerTarget | null;
  seq: number;
  scrubbing: boolean;
  /** Play again when the scrub ends (it was playing when the finger went down). */
  resume: boolean;
  error: string | null;
}

export type PlayerAction =
  | { type: "play"; clips: EClip[] }
  | { type: "pause" }
  | { type: "toggle"; clips: EClip[] }
  | { type: "seek"; t: number; clips: EClip[] }
  | { type: "scrubStart" }
  | { type: "scrubEnd"; clips: EClip[] }
  | { type: "sync"; clips: EClip[] }
  | { type: "tick"; uid: string; sourceS: number; clips: EClip[] }
  | { type: "ended"; uid: string; clips: EClip[] }
  | { type: "blocked" }
  | { type: "error"; message: string }
  | { type: "clearError" };

export const initialPlayer = (): PlayerState => ({ playing: false, t: 0, index: -1, target: null, seq: 0, scrubbing: false, resume: false, error: null });

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));
/** Exact edit length (totalDuration rounds to 0.01 s for display; the player needs the real end). */
export const editLength = (clips: EClip[]): number => clips.reduce((a, c) => a + clipLen(c), 0);
const atEnd = (t: number, clips: EClip[]) => t >= editLength(clips) - END_EPS;

const targetOf = (c: EClip, sourceS: number): PlayerTarget => ({
  uid: c.uid,
  mediaId: c.mediaId,
  sourceS: r3(clamp(sourceS, c.inS, Math.max(c.inS, c.outS - END_EPS))),
  speed: c.speed,
});

/** Put the playhead at output time `t` (clamped) and ask the video to go there. */
function place(s: PlayerState, clips: EClip[], t: number): PlayerState {
  if (clips.length === 0) return { ...s, playing: false, resume: false, t: 0, index: -1, target: null, seq: s.seq + 1, error: null };
  const tt = clamp(t, 0, editLength(clips));
  const loc = locate(clips, tt)!;
  // A new position is a new attempt: the video reloads if it failed, so an old load error no longer applies.
  return { ...s, t: tt, index: loc.index, target: targetOf(clips[loc.index]!, loc.sourceS), seq: s.seq + 1, error: null };
}

/** The shown clip reached its out point: on to the next clip, or stop at the end (the last frame stays). */
function advance(s: PlayerState, clips: EClip[]): PlayerState {
  const next = s.index + 1;
  if (next >= clips.length) return { ...s, playing: false, resume: false, t: editLength(clips) };
  const c = clips[next]!;
  return { ...s, index: next, t: clipStart(clips, next), target: targetOf(c, c.inS), seq: s.seq + 1 };
}

const current = (s: PlayerState, clips: EClip[], uid: string): EClip | null => {
  const c = s.index >= 0 ? clips[s.index] : undefined;
  return c && c.uid === uid ? c : null;
};

export function playerReducer(s: PlayerState, a: PlayerAction): PlayerState {
  switch (a.type) {
    case "play": {
      if (a.clips.length === 0) return s;
      // From the end (or before anything was placed) a play starts over at 0.
      const base = s.target == null || s.index < 0 || atEnd(s.t, a.clips) ? place(s, a.clips, 0) : s;
      return { ...base, playing: true, scrubbing: false, resume: false, error: null };
    }
    case "pause":
      return s.playing || s.resume ? { ...s, playing: false, resume: false } : s;
    case "toggle":
      return s.playing ? playerReducer(s, { type: "pause" }) : playerReducer(s, { type: "play", clips: a.clips });
    case "seek":
      return place(s, a.clips, a.t);
    case "scrubStart":
      return s.scrubbing ? s : { ...s, scrubbing: true, resume: s.playing, playing: false };
    case "scrubEnd": {
      if (!s.scrubbing) return s;
      const again = s.resume && a.clips.length > 0 && !atEnd(s.t, a.clips);
      return { ...s, scrubbing: false, resume: false, playing: again };
    }
    case "sync":
      // The edit changed under the playhead (trim, speed, add, remove, reorder): same time, new layout.
      return place(s, a.clips, s.t);
    case "tick": {
      if (!s.playing || s.scrubbing) return s;
      const c = current(s, a.clips, a.uid);
      if (!c) return s;
      if (a.sourceS >= c.outS - END_EPS) return advance(s, a.clips);
      const t = outputTimeOf(a.clips, s.index, a.sourceS);
      return Math.abs(t - s.t) < 0.001 ? s : { ...s, t };
    }
    case "ended":
      return s.playing && !s.scrubbing && current(s, a.clips, a.uid) ? advance(s, a.clips) : s;
    case "blocked":
      return { ...s, playing: false, resume: false };
    case "error":
      return { ...s, playing: false, resume: false, error: a.message };
    case "clearError":
      return s.error ? { ...s, error: null } : s;
  }
}

/** What a rejected play() means. AbortError = a newer load/pause replaced it (harmless; the next sync retries). */
export function playFailure(name: string | undefined): "ignore" | "blocked" | "error" {
  if (name === "AbortError") return "ignore";
  if (name === "NotAllowedError") return "blocked";
  return "error";
}

/** Where the sound should be at output time `t`: read from offsetS, looped when shorter than the edit (as the export does). */
export function soundPos(offsetS: number, t: number, durationS: number | null | undefined): number {
  const raw = Math.max(0, offsetS) + Math.max(0, t);
  if (!durationS || !Number.isFinite(durationS) || durationS <= 0) return raw;
  return raw % durationS;
}

/** Signed loop-aware distance between where the sound is and where it should be (wrap-around counts as close). */
export function soundDrift(at: number, want: number, durationS: number | null | undefined): number {
  const d = Math.abs(at - want);
  return durationS && Number.isFinite(durationS) && durationS > 0 ? Math.min(d, durationS - d) : d;
}

/** Only clip identity, cut and speed move the playhead; texts, sound and look don't. */
export const clipsKey = (clips: EClip[]): string => clips.map((c) => `${c.uid}:${c.mediaId}:${c.inS}:${c.outS}:${c.speed}`).join("|");

/** Timeline track maths: pointer x -> output seconds, and segment boxes in percent. */
export function trackTime(x: number, left: number, width: number, total: number): number {
  if (!(width > 0) || !(total > 0)) return 0;
  return r3(clamp((x - left) / width, 0, 1) * total);
}

export interface Segment { uid: string; index: number; startPct: number; widthPct: number }
export function segments(clips: EClip[]): Segment[] {
  const total = editLength(clips);
  if (!(total > 0)) return [];
  let at = 0;
  return clips.map((c, index) => {
    const len = clipLen(c);
    const seg = { uid: c.uid, index, startPct: (at / total) * 100, widthPct: (len / total) * 100 };
    at += len;
    return seg;
  });
}

/** Timeline keyboard: arrows ±0.1 s (Shift ±1 s), Home/End; null for other keys. */
export function keySeek(key: string, shift: boolean, t: number, total: number): number | null {
  const step = shift ? 1 : 0.1;
  if (key === "ArrowLeft" || key === "ArrowDown") return r3(clamp(t - step, 0, total));
  if (key === "ArrowRight" || key === "ArrowUp") return r3(clamp(t + step, 0, total));
  if (key === "Home") return 0;
  if (key === "End") return r3(total);
  return null;
}

/** The clip under output time `t` (its uid), for "tap the track to select". */
export function clipAt(clips: EClip[], t: number): string | null {
  const loc = locate(clips, clamp(t, 0, editLength(clips)));
  return loc ? clips[loc.index]!.uid : null;
}

/** "Split at playhead" for clip `uid`: only when the playhead is inside that clip and both halves stay long enough. */
export function canSplit(s: EditorState, t: number, uid: string): boolean {
  const loc = locate(s.clips, t);
  return !!loc && s.clips[loc.index]!.uid === uid && reducer(s, { type: "splitAt", t }) !== s;
}
