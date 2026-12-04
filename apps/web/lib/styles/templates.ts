/** Pure helpers for the template parts of /styles (F33): tabs, per-template toggles, My split draft, talking style, daily. No DB, no React. */
import { MUSCLES, type Muscle } from "@autopilot/core";
import {
  GYM_SPLIT_BOUNDS,
  TALKING_BOUNDS,
  type AutoEditDaily,
  type GymSplit,
  type GymTemplate,
  type TalkingStyle,
  type TemplateOptions,
} from "@autopilot/media/src/template-settings.js";
import { STYLE_TYPES, type StyleType } from "@autopilot/media/src/style.js";

// ---------- Tabs ----------

export const STYLE_TABS = ["workout", "physique", "yap", "trading"] as const;
export type StyleTab = (typeof STYLE_TABS)[number];
export const TAB_LABEL: Record<StyleTab, string> = { workout: "Workout", physique: "Physique", yap: "Yap", trading: "Trading" };

/** ?type=… → a tab (default workout). */
export function tabFromParam(v: string | string[] | undefined): StyleTab {
  const t = Array.isArray(v) ? v[0] : v;
  return (STYLE_TABS as readonly string[]).includes(t ?? "") ? (t as StyleTab) : "workout";
}
export const isTalkingTab = (t: StyleTab): t is "yap" | "trading" => t === "yap" || t === "trading";
export const isStyleTab = (t: StyleTab): t is StyleType => (STYLE_TYPES as readonly string[]).includes(t);

// ---------- Per-template toggles ----------

export interface OptionToggle {
  key: "grade" | "outro" | "setsReps" | "subtitle" | "tally" | "lowerThird" | "tiktokDraft";
  label: string;
  description: string;
}

const GRADE: OptionToggle = { key: "grade", label: "Moody colour grade", description: "A mild contrast and colour curve over the whole video." };
const TIKTOK: OptionToggle = { key: "tiktokDraft", label: "TikTok goes to my inbox", description: "So you can add a trending sound in TikTok before it goes out." };

/** The toggles each template reads (the planners ignore the others), in the order the form shows them. */
export const TEMPLATE_TOGGLES: Record<GymTemplate, readonly OptionToggle[]> = {
  "split-breakdown": [
    { key: "tally", label: "Running muscle tally", description: "Lines like “4 – CHEST” that add up as the days go by. Left out when set counts are unknown." },
    GRADE,
    TIKTOK,
  ],
  "day-breakdown": [
    { key: "setsReps", label: "Sets × reps under each exercise", description: "Shown only when both are known. You can edit any label in Studio." },
    { key: "outro", label: "Closing pose", description: "A 3 to 5 second pose at the end, with no text." },
    { key: "subtitle", label: "“Full Workout” under the title", description: "A small second line under the day name." },
    GRADE,
    TIKTOK,
  ],
  "gym-edit": [
    { key: "lowerThird", label: "Exercise name, small", description: "One small line near the bottom. Off by default: the lift speaks for itself." },
    GRADE,
    TIKTOK,
  ],
};

export const TEMPLATE_BLURB: Record<GymTemplate, string> = {
  "split-breakdown": "3 to 6 training days in 25 to 32 seconds: a title, a “Day N” header with its muscles, then quick flashes.",
  "day-breakdown": "One workout day, 35 to 60 seconds: a title, then one clean set per exercise with its name on screen.",
  "gym-edit": "One clean set, 8 to 12 seconds, uncut, with the music's drop on a rep.",
};

/** Sound choices for a template: any of my sounds / one sound / none / add it in TikTok. */
export type TemplateMusicChoice = "library" | "none" | "in-app";
export const musicChoiceOf = (o: TemplateOptions): TemplateMusicChoice => o.music.mode;
export const soundIdOf = (o: TemplateOptions): string => (o.music.mode === "library" ? (o.music.soundId ?? "") : "");

/** The form's choices → the options to save (keeps the saved volume). */
export function withMusic(o: TemplateOptions, choice: TemplateMusicChoice, soundId: string): TemplateOptions {
  const volume = o.music.mode === "library" ? o.music.volume : 0.8;
  return { ...o, music: choice === "library" ? { mode: "library", soundId: soundId || null, volume } : { mode: choice } };
}

// ---------- My split ----------

export interface SplitDayDraft {
  name: string;
  muscles: Muscle[];
}

export const SPLIT_MUSCLES: readonly Muscle[] = MUSCLES;
export const splitDraftOf = (s: GymSplit): SplitDayDraft[] => s.split.map((d) => ({ name: d.name, muscles: [...d.muscles] }));

export function addDay(d: readonly SplitDayDraft[]): SplitDayDraft[] {
  return d.length >= GYM_SPLIT_BOUNDS.days ? [...d] : [...d, { name: "", muscles: [] }];
}
export const removeDay = (d: readonly SplitDayDraft[], i: number): SplitDayDraft[] => d.filter((_, j) => j !== i);
export function moveDay(d: readonly SplitDayDraft[], i: number, dir: -1 | 1): SplitDayDraft[] {
  const j = i + dir;
  if (j < 0 || j >= d.length) return [...d];
  const out = [...d];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}
export const renameDay = (d: readonly SplitDayDraft[], i: number, name: string): SplitDayDraft[] =>
  d.map((x, j) => (j === i ? { ...x, name: name.slice(0, GYM_SPLIT_BOUNDS.nameChars) } : x));

/** Ticks or unticks a muscle (kept in the vocabulary's order; at most 6 per day). */
export function toggleMuscle(d: readonly SplitDayDraft[], i: number, m: Muscle): SplitDayDraft[] {
  return d.map((x, j) => {
    if (j !== i) return x;
    const has = x.muscles.includes(m);
    if (!has && x.muscles.length >= GYM_SPLIT_BOUNDS.muscles) return x;
    const next = has ? x.muscles.filter((y) => y !== m) : [...x.muscles, m];
    return { ...x, muscles: SPLIT_MUSCLES.filter((y) => next.includes(y)) };
  });
}

/** Plain-words problems with a draft (the server re-checks everything, including places). Empty = fine. */
export function splitProblems(d: readonly SplitDayDraft[]): string[] {
  const out: string[] = [];
  d.forEach((x, i) => {
    if (!x.name.trim()) out.push(`Day ${i + 1}: give it a name, like “Push”.`);
    if (x.muscles.length === 0) out.push(`Day ${i + 1}: pick at least one muscle.`);
  });
  return out;
}

/** The draft as the store's input (names trimmed). */
export const splitPayload = (d: readonly SplitDayDraft[]): { split: SplitDayDraft[] } => ({ split: d.map((x) => ({ name: x.name.trim(), muscles: x.muscles })) });

// ---------- Talking ----------

export const BED_STEP_DB = 3;
export const bedDbText = (db: number): string => `${db < 0 ? "−" : ""}${Math.abs(db)} dB`;
export const bedHelper = (db: number): string =>
  db <= -36 ? "Barely there: you will mostly feel it in the pauses." : db <= -27 ? "Very quiet under your voice (the default is −30 dB)." : "Easy to notice: it can compete with your voice.";

export type BedChoice = "none" | "library";
export const bedChoiceOf = (s: TalkingStyle): BedChoice => s.bed.mode;
export const bedSoundOf = (s: TalkingStyle): string => (s.bed.mode === "library" ? (s.bed.soundId ?? "") : "");

/** The form's choices → the talking style to save. */
export function talkingFrom(base: TalkingStyle, p: { bed: BedChoice; soundId: string; bedDb: number; trim: boolean; hookText: boolean }): TalkingStyle {
  const db = Math.min(TALKING_BOUNDS.bedDb.max, Math.max(TALKING_BOUNDS.bedDb.min, Math.round(p.bedDb)));
  return { ...base, bed: p.bed === "library" ? { mode: "library", soundId: p.soundId || null } : { mode: "none" }, bedDb: db, trim: p.trim, hookText: p.hookText };
}

// ---------- Daily ----------

export const DAILY_TOGGLES: ReadonlyArray<{ key: keyof AutoEditDaily; label: string; description: string }> = [
  { key: "dayBreakdown", label: "A day breakdown every day", description: "From your newest workout day with enough exercises." },
  { key: "gymEdit", label: "A gym edit every day", description: "From your best clean set." },
  { key: "splitWeekly", label: "A split breakdown once a week", description: "From the last 10 days of training." },
  { key: "talking", label: "A talking edit when a take is waiting", description: "Yap or Trading takes you haven't used yet." },
  { key: "montage", label: "Beat montages to fill the queue", description: "The old quick-cut edit. Off by default." },
];
