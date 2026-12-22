/** Studio editor state: one pure reducer + timeline maths (output time <-> clip/source time). No React, no DOM. */
import type { Edl, EdlText, Speed } from "./edl-types.js";
import { EDL_LIMITS, SPEEDS } from "./edl-types.js";
import { clamp01, r3, SIZE_MAX, SIZE_MIN } from "./text-geometry.js";

/** maxClips follows the EDL's own limit (40): an auto edit has one piece per shot, and Studio opens those. */
export const LIMITS = { minS: 3, maxS: 90, maxClips: EDL_LIMITS.maxClips, maxTexts: 10, maxTextLen: 80, minClipS: 0.3, maxVolume: 1.5 } as const;

/**
 * F33: a new project keeps 10 texts and 90 s. An opened EDL that is `long` (a kept take: overlay mode, talking) allows 180 s
 * and 60 texts; an opened EDL with more than 10 texts (a split breakdown's tallies) allows up to 60 texts so none are lost.
 */
export const LONG_LIMITS = { maxS: EDL_LIMITS.maxLongDurationS, maxTexts: EDL_LIMITS.maxTexts } as const;
export const maxTextsOf = (s: Pick<EditorState, "long" | "maxTexts">): number => (s.long ? LONG_LIMITS.maxTexts : (s.maxTexts ?? LIMITS.maxTexts));
export const maxSecondsOf = (s: Pick<EditorState, "long">): number => (s.long ? LONG_LIMITS.maxS : LIMITS.maxS);

export interface EClip { uid: string; mediaId: string; name: string; durationS: number; inS: number; outS: number; speed: Speed }
/** An EDL text plus an editor id. Every F25 field is optional so old saved projects load (missing = defaults). */
export type EText = { uid: string } & EdlText;
export interface ESound { soundId: string; name: string; durationS: number | null; offsetS: number; volume: number }
export interface EditorState {
  clips: EClip[];
  texts: EText[];
  sound: ESound | null;
  originalVolume: number;
  fit: "fill" | "fit";
  coverS: number | null;
  seq: number;
  /** F33 EDL fields Studio does not edit but must hand back untouched (missing = as before F33). */
  grade?: Edl["grade"];
  long?: true;
  audio?: Edl["audio"];
  /** An opened EDL with more than 10 texts keeps room for all of them (up to 60). */
  maxTexts?: number;
}
export const initialState = (): EditorState => ({ clips: [], texts: [], sound: null, originalVolume: 1, fit: "fill", coverS: null, seq: 0 });

export type Action =
  | { type: "addClip"; mediaId: string; name: string; durationS: number }
  | { type: "removeClip"; uid: string }
  | { type: "moveClip"; uid: string; to: number }
  | { type: "splitAt"; t: number }
  | { type: "trim"; uid: string; inS?: number; outS?: number }
  | { type: "speed"; uid: string; speed: Speed }
  | { type: "addText"; at: number }
  | { type: "editText"; uid: string; patch: Partial<Omit<EText, "uid">> }
  | { type: "duplicateText"; uid: string }
  | { type: "deleteText"; uid: string }
  | { type: "setSound"; sound: Omit<ESound, "offsetS" | "volume"> | null }
  | { type: "patchSound"; patch: { offsetS?: number; volume?: number } }
  | { type: "originalVolume"; volume: number }
  | { type: "cover"; t: number | null }
  | { type: "fit"; fit: "fill" | "fit" }
  | { type: "load"; state: EditorState };

const r2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));

export const clipLen = (c: Pick<EClip, "inS" | "outS" | "speed">) => (c.outS - c.inS) / c.speed;
export const totalDuration = (s: Pick<EditorState, "clips">): number => r2(s.clips.reduce((a, c) => a + clipLen(c), 0));

export interface Located { index: number; startT: number; localT: number; sourceS: number }
/** Output time -> clip index, the clip's start on the timeline and the source second to show. t at/after the end maps to the last frame. */
export function locate(clips: EClip[], t: number): Located | null {
  if (clips.length === 0) return null;
  let start = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i]!;
    const len = clipLen(c);
    if (t < start + len || i === clips.length - 1) {
      const local = clamp(t - start, 0, len);
      return { index: i, startT: start, localT: local, sourceS: c.inS + local * c.speed };
    }
    start += len;
  }
  return null;
}
/** Start of clip `index` on the output timeline. */
export function clipStart(clips: EClip[], index: number): number {
  let s = 0;
  for (let i = 0; i < index && i < clips.length; i++) s += clipLen(clips[i]!);
  return s;
}
/** Inverse of locate: source second inside clip `index` -> output time. */
export function outputTimeOf(clips: EClip[], index: number, sourceS: number): number {
  const c = clips[index];
  if (!c) return 0;
  return clipStart(clips, index) + clamp((sourceS - c.inS) / c.speed, 0, clipLen(c));
}

const uid = (s: EditorState, p: string) => `${p}${s.seq + 1}`;
/** The uid the next addClip / addText / duplicateText will create (so the UI can select it). */
export const nextUid = (s: Pick<EditorState, "seq">, p: "c" | "t") => `${p}${s.seq + 1}`;

export function reducer(s: EditorState, a: Action): EditorState {
  switch (a.type) {
    case "addClip": {
      if (s.clips.length >= LIMITS.maxClips || !(a.durationS > 0)) return s;
      const c: EClip = { uid: uid(s, "c"), mediaId: a.mediaId, name: a.name, durationS: r2(a.durationS), inS: 0, outS: r2(a.durationS), speed: 1 };
      return { ...s, clips: [...s.clips, c], seq: s.seq + 1 };
    }
    case "removeClip":
      return { ...s, clips: s.clips.filter((c) => c.uid !== a.uid) };
    case "moveClip": {
      const from = s.clips.findIndex((c) => c.uid === a.uid);
      if (from < 0) return s;
      const to = clamp(Math.round(a.to), 0, s.clips.length - 1);
      if (to === from) return s;
      const next = [...s.clips];
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it!);
      return { ...s, clips: next };
    }
    case "splitAt": {
      const loc = locate(s.clips, a.t);
      if (!loc || s.clips.length >= LIMITS.maxClips) return s;
      const c = s.clips[loc.index]!;
      const at = r2(loc.sourceS);
      if (at - c.inS < LIMITS.minClipS || c.outS - at < LIMITS.minClipS) return s;
      const left: EClip = { ...c, outS: at };
      const right: EClip = { ...c, uid: uid(s, "c"), inS: at };
      const next = [...s.clips];
      next.splice(loc.index, 1, left, right);
      return { ...s, clips: next, seq: s.seq + 1 };
    }
    case "trim":
      return {
        ...s,
        clips: s.clips.map((c) => {
          if (c.uid !== a.uid) return c;
          let inS = a.inS == null ? c.inS : clamp(a.inS, 0, c.durationS);
          let outS = a.outS == null ? c.outS : clamp(a.outS, 0, c.durationS);
          if (a.inS != null && outS - inS < LIMITS.minClipS) inS = Math.max(0, outS - LIMITS.minClipS);
          if (a.outS != null && outS - inS < LIMITS.minClipS) outS = Math.min(c.durationS, inS + LIMITS.minClipS);
          return { ...c, inS: r2(inS), outS: r2(outS) };
        }),
      };
    case "speed":
      return SPEEDS.includes(a.speed) ? { ...s, clips: s.clips.map((c) => (c.uid === a.uid ? { ...c, speed: a.speed } : c)) } : s;
    case "addText": {
      if (s.texts.length >= maxTextsOf(s)) return s;
      const start = r2(Math.max(0, a.at));
      return { ...s, texts: [...s.texts, { uid: uid(s, "t"), text: "", startS: start, endS: r2(start + 3), position: "center", style: "bold", x: 0.5, y: 0.5 }], seq: s.seq + 1 };
    }
    case "editText":
      return {
        ...s,
        texts: s.texts.map((t) => {
          if (t.uid !== a.uid) return t;
          const n = { ...t, ...a.patch };
          n.text = n.text.slice(0, LIMITS.maxTextLen);
          n.startS = r2(Math.max(0, n.startS));
          n.endS = r2(Math.max(n.endS, n.startS + 0.5));
          if (n.x != null) n.x = clamp01(n.x);
          if (n.y != null) n.y = clamp01(n.y);
          if (n.size != null) n.size = r3(clamp(n.size, SIZE_MIN, SIZE_MAX));
          return n;
        }),
      };
    case "duplicateText": {
      const src = s.texts.find((t) => t.uid === a.uid);
      if (!src || s.texts.length >= maxTextsOf(s)) return s;
      const copy: EText = { ...src, uid: uid(s, "t") };
      if (copy.y != null) copy.y = r3(clamp(copy.y + 0.06, 0, 1));
      const at = s.texts.indexOf(src);
      const next = [...s.texts];
      next.splice(at + 1, 0, copy);
      return { ...s, texts: next, seq: s.seq + 1 };
    }
    case "deleteText":
      return { ...s, texts: s.texts.filter((t) => t.uid !== a.uid) };
    case "setSound":
      return { ...s, sound: a.sound ? { ...a.sound, offsetS: 0, volume: 0.8 } : null };
    case "patchSound":
      return s.sound
        ? { ...s, sound: { ...s.sound, offsetS: a.patch.offsetS == null ? s.sound.offsetS : r2(Math.max(0, a.patch.offsetS)), volume: a.patch.volume == null ? s.sound.volume : r2(clamp(a.patch.volume, 0, LIMITS.maxVolume)) } }
        : s;
    case "originalVolume":
      return { ...s, originalVolume: r2(clamp(a.volume, 0, LIMITS.maxVolume)) };
    case "cover":
      return { ...s, coverS: a.t == null ? null : r2(Math.max(0, a.t)) };
    case "fit":
      return { ...s, fit: a.fit };
    case "load":
      return a.state;
  }
}

/** The EDL to send: texts clipped to the output length (and dropped when entirely past it or empty), cover clamped. */
export function toEdl(s: EditorState): Edl {
  const total = totalDuration(s);
  return {
    v: 1,
    fit: s.fit,
    clips: s.clips.map((c) => ({ mediaId: c.mediaId, inS: c.inS, outS: c.outS, speed: c.speed })),
    texts: s.texts
      .filter((t) => t.text.trim() && t.startS < total)
      .map(({ uid: _uid, ...t }) => ({ ...t, text: t.text.trim(), endS: r2(Math.min(t.endS, total)) })),
    sound: s.sound ? { soundId: s.sound.soundId, offsetS: s.sound.offsetS, volume: s.sound.volume } : null,
    originalVolume: s.originalVolume,
    coverS: s.coverS == null ? null : r2(Math.min(s.coverS, Math.max(0, total - 0.1))),
    ...(s.grade ? { grade: s.grade } : {}),
    ...(s.long ? { long: true as const } : {}),
    ...(s.audio ? { audio: s.audio } : {}),
  };
}

/** Why the project can't be exported yet (empty = fine). */
export function problems(s: Pick<EditorState, "clips" | "long">): string[] {
  const out: string[] = [];
  const total = totalDuration(s);
  if (s.clips.length === 0) out.push("Add at least one clip.");
  else if (total < LIMITS.minS) out.push(`Make it at least ${LIMITS.minS} seconds (now ${total.toFixed(1)}).`);
  else if (total > maxSecondsOf(s)) out.push(`Trim it to ${maxSecondsOf(s)} seconds or less (now ${total.toFixed(1)}).`);
  return out;
}

/** "0:07.5" style counter. */
export function fmtTime(t: number): string {
  const x = Math.max(0, t);
  const m = Math.floor(x / 60);
  return `${m}:${(x - m * 60).toFixed(1).padStart(4, "0")}`;
}

export function activeTexts(texts: EText[], t: number): EText[] {
  return texts.filter((x) => x.text.trim() && t >= x.startS && t < x.endS);
}

/** Restore a saved project, dropping clips/sounds that are no longer available. Anything malformed -> null. */
export function restore(raw: unknown, clipIds: Set<string>, soundIds: Set<string>): EditorState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Partial<EditorState>;
  if (!Array.isArray(o.clips) || !Array.isArray(o.texts)) return null;
  const base = initialState();
  const clips = o.clips.filter((c) => c && clipIds.has(c.mediaId) && c.outS > c.inS);
  return {
    ...base,
    clips,
    texts: o.texts.filter((t) => t && typeof t.text === "string"),
    sound: o.sound && soundIds.has(o.sound.soundId) ? o.sound : null,
    originalVolume: typeof o.originalVolume === "number" ? o.originalVolume : 1,
    fit: o.fit === "fit" ? "fit" : "fill",
    coverS: typeof o.coverS === "number" ? o.coverS : null,
    seq: typeof o.seq === "number" ? o.seq : 1000,
    ...(o.grade === "moody" ? { grade: "moody" as const } : {}),
    ...(o.long === true ? { long: true as const } : {}),
    ...(o.audio === "voice" || o.audio === "gym" ? { audio: o.audio } : {}),
    ...(typeof o.maxTexts === "number" && o.maxTexts > LIMITS.maxTexts ? { maxTexts: Math.min(o.maxTexts, LONG_LIMITS.maxTexts) } : {}),
  };
}

/**
 * Open an EDL (an auto edit's) in the editor. Pieces whose source clip is no longer available are dropped and counted;
 * the in/out points are clamped to the clip. Sound is kept only when it still exists. Pure.
 */
export function stateFromEdl(
  edl: Edl,
  clips: ReadonlyArray<{ mediaId: string; name: string; durationS: number }>,
  sounds: ReadonlyArray<{ id: string; name: string; durationS: number | null }>,
): { state: EditorState; dropped: number } {
  const byId = new Map(clips.map((c) => [c.mediaId, c]));
  let seq = 0;
  const out: EClip[] = [];
  let dropped = 0;
  for (const c of edl.clips.slice(0, LIMITS.maxClips)) {
    const src = byId.get(c.mediaId);
    if (!src || !(src.durationS > 0)) {
      dropped++;
      continue;
    }
    const inS = r2(clamp(c.inS, 0, src.durationS));
    const outS = r2(clamp(c.outS, 0, src.durationS));
    if (outS - inS < 0.05) {
      dropped++;
      continue;
    }
    out.push({ uid: `c${++seq}`, mediaId: c.mediaId, name: src.name, durationS: r2(src.durationS), inS, outS, speed: c.speed });
  }
  const texts: EText[] = edl.texts.slice(0, EDL_LIMITS.maxTexts).map((t) => ({ ...t, uid: `t${++seq}` }));
  const snd = edl.sound ? sounds.find((x) => x.id === edl.sound!.soundId) : undefined;
  const state: EditorState = {
    ...initialState(),
    clips: out,
    texts,
    sound: edl.sound && snd ? { soundId: snd.id, name: snd.name, durationS: snd.durationS, offsetS: edl.sound.offsetS, volume: edl.sound.volume } : null,
    originalVolume: edl.originalVolume,
    fit: edl.fit,
    coverS: edl.coverS,
    seq,
    ...(edl.grade ? { grade: edl.grade } : {}),
    ...(edl.long ? { long: true as const } : {}),
    ...(edl.audio ? { audio: edl.audio } : {}),
    ...(texts.length > LIMITS.maxTexts ? { maxTexts: LONG_LIMITS.maxTexts } : {}),
  };
  return { state, dropped };
}
