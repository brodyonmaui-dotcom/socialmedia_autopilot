/**
 * Auto-edit templates (F33, docs/design/F33.md): the template ids, their per-template options (Styles toggles and
 * the sound), the creator's training split (settings `gym_split`) and what the daily top-up makes
 * (settings `auto_edit_daily`). Pure (zod + core only, no node:*), so the web may deep-import
 * `@autopilot/media/src/template-settings.js` for the Styles page and validate with the exact worker rules.
 */
import { MUSCLES, WEEKDAYS, type Muscle, type SplitDay, type Weekday } from "@autopilot/core";
import { z } from "zod";
import type { StyleMusic } from "./style.js";

export const EDIT_TEMPLATES = ["montage", "gym-edit", "day-breakdown", "split-breakdown", "talking"] as const;
export type EditTemplate = (typeof EDIT_TEMPLATES)[number];
/** The three F33 gym templates (montage is the F27 beat montage; talking is for yap/trading takes). */
export type GymTemplate = Exclude<EditTemplate, "montage" | "talking">;
export const GYM_TEMPLATES: readonly GymTemplate[] = ["split-breakdown", "day-breakdown", "gym-edit"];
export const isEditTemplate = (v: unknown): v is EditTemplate => typeof v === "string" && (EDIT_TEMPLATES as readonly string[]).includes(v);
export const isGymTemplate = (v: unknown): v is GymTemplate => isEditTemplate(v) && v !== "montage" && v !== "talking";
/** Templates whose parameters can be learned from examples (settings template_params.<id>). */
export type LearnableTemplate = GymTemplate | "talking";
export const LEARNABLE_TEMPLATES: readonly LearnableTemplate[] = ["split-breakdown", "day-breakdown", "gym-edit", "talking"];
export const isLearnableTemplate = (v: unknown): v is LearnableTemplate => isGymTemplate(v) || v === "talking";

/** The talking template's video types (F33): mindset/psychology talk and trading recaps. */
export const TALKING_TYPES = ["yap", "trading"] as const;
export type TalkingType = (typeof TALKING_TYPES)[number];
export const isTalkingType = (v: unknown): v is TalkingType => v === "yap" || v === "trading";

/** Plain names (Make edits, Review cards), in the order the picker shows them. */
export const TEMPLATE_LABELS: Record<EditTemplate, string> = {
  "split-breakdown": "Split breakdown",
  "day-breakdown": "Day breakdown",
  "gym-edit": "Gym edit",
  montage: "Beat montage (old)",
  talking: "Talking (whole take)",
};

// ---------- Per-template options (settings template.<id>) ----------

/**
 * One template's options. Every template carries every toggle so the Styles page can use one form; each planner
 * reads only its own (gym edit: grade, lowerThird; day breakdown: subtitle, setsReps, outro, grade; split breakdown:
 * tally, grade).
 */
export interface TemplateOptions {
  v: 1;
  /** The bed for Instagram/YouTube: a sound from Sounds (null = any, the job picks per edit), none, or in-app only. */
  music: StyleMusic;
  /** TikTok goes to the creator's inbox as a draft so he can add a trending sound there (default on). */
  tiktokDraft: boolean;
  /** EDL grade "moody" (mild contrast/saturation curve). */
  grade: boolean;
  /** Day breakdown: a 3–5 s pose at the end, no text. */
  outro: boolean;
  /** Day breakdown: "S × R" under each exercise name. */
  setsReps: boolean;
  /** Day breakdown: "Full Workout" under the title. */
  subtitle: boolean;
  /** Split breakdown: the running "N – CHEST" tally. */
  tally: boolean;
  /** Gym edit: one small caps line (the exercise) in the lower third. */
  lowerThird: boolean;
}

const BASE: Omit<TemplateOptions, "grade"> = {
  v: 1,
  music: { mode: "library", soundId: null, volume: 0.8 },
  tiktokDraft: true,
  outro: true,
  setsReps: true,
  subtitle: false,
  tally: true,
  lowerThird: false,
};

export const DEFAULT_TEMPLATE_OPTIONS: Record<GymTemplate, TemplateOptions> = {
  "gym-edit": { ...BASE, grade: true },
  "day-breakdown": { ...BASE, grade: false },
  "split-breakdown": { ...BASE, grade: false },
};

export const templateKey = (t: GymTemplate): string => `template.${t}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const vol = z
  .number()
  .finite()
  .min(0)
  .max(1.5)
  .transform((n) => Math.round(n * 1000) / 1000);

export const TemplateOptionsSchema = z.object({
  v: z.literal(1).default(1),
  music: z
    .discriminatedUnion("mode", [
      z.object({
        mode: z.literal("library"),
        soundId: z
          .string()
          .regex(UUID)
          .transform((s) => s.toLowerCase())
          .nullable(),
        volume: vol,
      }),
      z.object({ mode: z.literal("in-app") }),
      z.object({ mode: z.literal("none") }),
    ])
    .default({ mode: "library", soundId: null, volume: 0.8 }),
  tiktokDraft: z.boolean().default(true),
  grade: z.boolean().default(false),
  outro: z.boolean().default(true),
  setsReps: z.boolean().default(true),
  subtitle: z.boolean().default(false),
  tally: z.boolean().default(true),
  lowerThird: z.boolean().default(false),
});

/** Validates options (an object or its JSON text); missing toggles take the template's defaults. Never throws. */
export function parseTemplateOptions(template: GymTemplate, raw: unknown): { ok: true; options: TemplateOptions } | { ok: false; error: string } {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The template settings couldn't be read." };
    }
  }
  if (!isGymTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  const base = DEFAULT_TEMPLATE_OPTIONS[template];
  const obj = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const r = TemplateOptionsSchema.safeParse({ ...base, ...obj });
  if (!r.success) {
    const path = r.error.issues[0]?.path.join(".") ?? "";
    if (path.startsWith("music.volume")) return { ok: false, error: "Volumes go from 0 to 1.5." };
    if (path.startsWith("music")) return { ok: false, error: "Pick a sound from Sounds, Add sound in TikTok instead, or no music." };
    return { ok: false, error: "The template settings couldn't be read." };
  }
  return { ok: true, options: r.data as TemplateOptions };
}

/** Stored options, else the template's defaults (anything malformed falls back too). */
export function templateOptionsOrDefault(template: GymTemplate, raw: unknown): TemplateOptions {
  if (raw == null) return structuredClone(DEFAULT_TEMPLATE_OPTIONS[template]);
  const p = parseTemplateOptions(template, raw);
  return p.ok ? p.options : structuredClone(DEFAULT_TEMPLATE_OPTIONS[template]);
}

// ---------- The creator's split (settings gym_split) ----------

export const GYM_SPLIT_KEY = "gym_split";
export const GYM_SPLIT_BOUNDS = { days: 7, nameChars: 24, muscles: 6, exercises: 20, exerciseChars: 40 } as const;

export interface GymSplitDay extends SplitDay {
  name: string;
  muscles: Muscle[];
  weekday?: Weekday;
  exercises?: string[];
}
/**
 * `split: [{ name: "Push", muscles: ["Chest","Shoulders","Triceps"], weekday?: "mon", exercises?: ["Flat Bench Press", …] }, …]`
 * in training order. The weekday and the exercises help tell days apart (two leg days); the exercise names also become
 * the labels when a clip shows that exercise. Only names: never sets, reps or notes.
 */
export interface GymSplit {
  split: GymSplitDay[];
}

/** Words that belong to places, never to a training day (the location boundary; the web also runs the caption lint). */
const PLACE_WORDS = /\b(street|st|avenue|ave|road|rd|boulevard|blvd|park|university|college|campus|school|hotel|mall|downtown|city|fitness|club|center|centre)\b/i;

const dayName = z
  .string()
  .transform((s) => s.replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(GYM_SPLIT_BOUNDS.nameChars)
      .regex(/^[\p{L}\p{N} &/+'-]+$/u)
      .refine((s) => !PLACE_WORDS.test(s)),
  );

/** One written exercise name: the day name's characters, up to 40, no places. */
export const splitExerciseName = z
  .string()
  .transform((s) => s.replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(GYM_SPLIT_BOUNDS.exerciseChars)
      .regex(/^[\p{L}\p{N} &/+'-]+$/u)
      .refine((s) => !PLACE_WORDS.test(s)),
  );

export const GymSplitSchema = z.object({
  split: z
    .array(
      z
        .object({
          name: dayName,
          muscles: z
            .array(z.enum(MUSCLES))
            .min(1)
            .max(GYM_SPLIT_BOUNDS.muscles)
            .transform((ms) => [...new Set(ms)]),
          weekday: z.enum(WEEKDAYS).nullish(),
          exercises: z.array(splitExerciseName).max(GYM_SPLIT_BOUNDS.exercises).nullish(),
        })
        .transform(({ name, muscles, weekday, exercises }) => {
          const seen = new Set<string>();
          const ex = (exercises ?? []).filter((x) => !seen.has(x.toLowerCase()) && !!seen.add(x.toLowerCase()));
          return { name, muscles, ...(weekday ? { weekday } : {}), ...(ex.length ? { exercises: ex } : {}) };
        }),
    )
    .max(GYM_SPLIT_BOUNDS.days),
});

/** Validates a split (an object or its JSON text). Never throws; the error is in plain words for the Styles page. */
export function parseGymSplit(raw: unknown): { ok: true; split: GymSplit } | { ok: false; error: string } {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The split couldn't be read." };
    }
  }
  const r = GymSplitSchema.safeParse(v ?? { split: [] });
  if (!r.success) {
    const issue = r.error.issues[0];
    const path = issue?.path ?? [];
    const n = typeof path[1] === "number" ? path[1] + 1 : null;
    const day = n ? `Day ${n}` : "A day";
    if (path[0] === "split" && path.length === 1) return { ok: false, error: `Keep the split to ${GYM_SPLIT_BOUNDS.days} days or fewer.` };
    if (path[2] === "name") return { ok: false, error: `${day}: give it a short name (letters, numbers, & or /, up to ${GYM_SPLIT_BOUNDS.nameChars} characters, no places).` };
    if (path[2] === "muscles") return { ok: false, error: `${day}: pick 1 to ${GYM_SPLIT_BOUNDS.muscles} muscle groups from the list.` };
    if (path[2] === "weekday") return { ok: false, error: `${day}: pick a weekday from the list.` };
    if (path[2] === "exercises")
      return { ok: false, error: `${day}: list up to ${GYM_SPLIT_BOUNDS.exercises} exercises, one per line (letters, numbers, & or /, up to ${GYM_SPLIT_BOUNDS.exerciseChars} characters each, no places).` };
    return { ok: false, error: "The split couldn't be read." };
  }
  return { ok: true, split: r.data as GymSplit };
}

/** Stored split, else none ({ split: [] }: day names are inferred from the exercises). */
export function gymSplitOrEmpty(raw: unknown): GymSplit {
  if (raw == null) return { split: [] };
  const p = parseGymSplit(raw);
  return p.ok ? p.split : { split: [] };
}

// ---------- What the daily top-up makes (settings auto_edit_daily) ----------

export const AUTO_EDIT_DAILY_KEY = "auto_edit_daily";

/**
 * F33 defaults: 1 day breakdown + 1 gym edit per day when there is footage, a split breakdown once a week, 1 talking
 * edit per day when a yap/trading take waits; no montage.
 */
export interface AutoEditDaily {
  dayBreakdown: boolean;
  gymEdit: boolean;
  splitWeekly: boolean;
  /** One talking edit (yap/trading) a day when a take is waiting. */
  talking: boolean;
  /** The F27 beat montage fill (up to auto_edit_min_queue), off by default since F33. */
  montage: boolean;
}
export const DEFAULT_AUTO_EDIT_DAILY: AutoEditDaily = { dayBreakdown: true, gymEdit: true, splitWeekly: true, talking: true, montage: false };

export const AutoEditDailySchema = z.object({
  dayBreakdown: z.boolean().default(true),
  gymEdit: z.boolean().default(true),
  splitWeekly: z.boolean().default(true),
  talking: z.boolean().default(true),
  montage: z.boolean().default(false),
});

export function autoEditDailyOrDefault(raw: unknown): AutoEditDaily {
  const r = AutoEditDailySchema.safeParse(raw ?? {});
  return r.success ? r.data : { ...DEFAULT_AUTO_EDIT_DAILY };
}

// ---------- The talking style (settings talking_style.yap / talking_style.trading) ----------

/**
 * How a talking take is finished (Styles → Yap / Trading tabs). The whole take is kept; only the dead air at the
 * head and tail goes, the voice is polished (highpass, gentle compression, −14 LUFS) and an optional very quiet
 * ambient bed from Sounds plays under it, ducked.
 */
export interface TalkingStyle {
  v: 1;
  /** The ambient bed: a sound from Sounds (null = any of them), or none (the default). */
  bed: { mode: "library"; soundId: string | null } | { mode: "none" };
  /** How far under the voice the bed sits, −45..−18 dB (default −30). */
  bedDb: number;
  /** Trim dead air at the head and tail (keeps ≤ 0.3 s). */
  trim: boolean;
  /** A hook line at the top for the first seconds (off by default). */
  hookText: boolean;
}
export const TALKING_BOUNDS = { bedDb: { min: -45, max: -18 } } as const;
export const DEFAULT_TALKING_STYLE: TalkingStyle = { v: 1, bed: { mode: "none" }, bedDb: -30, trim: true, hookText: false };
export const talkingStyleKey = (t: TalkingType): string => `talking_style.${t}`;

export const TalkingStyleSchema = z.object({
  v: z.literal(1).default(1),
  bed: z
    .discriminatedUnion("mode", [
      z.object({
        mode: z.literal("library"),
        soundId: z
          .string()
          .regex(UUID)
          .transform((x) => x.toLowerCase())
          .nullable(),
      }),
      z.object({ mode: z.literal("none") }),
    ])
    .default({ mode: "none" }),
  bedDb: z.number().finite().min(TALKING_BOUNDS.bedDb.min).max(TALKING_BOUNDS.bedDb.max).default(-30),
  trim: z.boolean().default(true),
  hookText: z.boolean().default(false),
});

export function parseTalkingStyle(raw: unknown): { ok: true; style: TalkingStyle } | { ok: false; error: string } {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The talking style couldn't be read." };
    }
  }
  const r = TalkingStyleSchema.safeParse(v ?? {});
  if (!r.success) {
    const path = r.error.issues[0]?.path.join(".") ?? "";
    if (path.startsWith("bedDb")) return { ok: false, error: `The bed sits ${-TALKING_BOUNDS.bedDb.max} to ${-TALKING_BOUNDS.bedDb.min} dB under the voice.` };
    if (path.startsWith("bed")) return { ok: false, error: "Pick an ambient sound from Sounds, or none." };
    return { ok: false, error: "The talking style couldn't be read." };
  }
  return { ok: true, style: r.data as TalkingStyle };
}
export function talkingStyleOrDefault(raw: unknown): TalkingStyle {
  if (raw == null) return structuredClone(DEFAULT_TALKING_STYLE);
  const p = parseTalkingStyle(raw);
  return p.ok ? p.style : structuredClone(DEFAULT_TALKING_STYLE);
}
/** The bed's linear volume for the EDL (−30 dB ≈ 0.032). */
export const bedVolume = (db: number): number => Math.round(10 ** (db / 20) * 10000) / 10000;

// ---------- Template parameters (settings template_params.<id>), learnable from examples ----------

/** The numbers each planner follows. Defaults are the F33 spec's; "Learn from examples" proposes new ones (bounded). */
export interface TemplateParamsMap {
  "gym-edit": { lengthS: [number, number]; capS: number; minReps: number; maxReps: number; dropAt: number };
  "day-breakdown": {
    shotS: [number, number];
    minShotS: number;
    hookS: number;
    outroS: number;
    lengthS: [number, number];
    labelDelayS: number;
    titleY: number;
    labelY: number;
    /** Overlay mode (a finished full log): the title stays at most this long. */
    overlayTitleMaxS: number;
  };
  "split-breakdown": { flashS: [number, number]; hookShotS: number; perDayS: number; lastS: number; capS: number; titleY: number; headerY: number; tallyY0: number };
  talking: { keepSilenceS: number };
}
export type TemplateParams<T extends LearnableTemplate = LearnableTemplate> = TemplateParamsMap[T];

export const DEFAULT_TEMPLATE_PARAMS: { [T in LearnableTemplate]: TemplateParamsMap[T] } = {
  "gym-edit": { lengthS: [8, 12], capS: 20, minReps: 4, maxReps: 10, dropAt: 0.35 },
  "day-breakdown": { shotS: [6, 8], minShotS: 4.5, hookS: 3.5, outroS: 4, lengthS: [35, 60], labelDelayS: 0.3, titleY: 0.47, labelY: 0.8, overlayTitleMaxS: 5 },
  "split-breakdown": { flashS: [1.2, 2], hookShotS: 1.3, perDayS: 4.4, lastS: 1.5, capS: 35, titleY: 0.2, headerY: 0.18, tallyY0: 0.72 },
  talking: { keepSilenceS: 0.3 },
};

/** [min, max] per parameter (ranges: both ends inside, low ≤ high). */
export const TEMPLATE_PARAM_BOUNDS: { [T in LearnableTemplate]: Record<keyof TemplateParamsMap[T], [number, number]> } = {
  // lengthS from 8: the planner's floor (GYM_EDIT.minS in templates.ts), so Styles never shows a length it won't make.
  "gym-edit": { lengthS: [8, 20], capS: [8, 30], minReps: [2, 8], maxReps: [4, 16], dropAt: [0.2, 0.5] },
  "day-breakdown": { shotS: [3, 10], minShotS: [3, 6], hookS: [2, 5], outroS: [2, 6], lengthS: [20, 90], labelDelayS: [0, 1], titleY: [0.15, 0.6], labelY: [0.6, 0.85], overlayTitleMaxS: [2, 8] },
  "split-breakdown": { flashS: [0.6, 3], hookShotS: [0.8, 2.5], perDayS: [2.5, 8], lastS: [1, 3], capS: [15, 60], titleY: [0.12, 0.4], headerY: [0.12, 0.35], tallyY0: [0.6, 0.8] },
  talking: { keepSilenceS: [0, 0.3] },
};

/** Plain names (the "what changed" list). */
export const TEMPLATE_PARAM_LABELS: Record<string, string> = {
  lengthS: "Length",
  capS: "Longest allowed",
  minReps: "Fewest reps",
  maxReps: "Most reps",
  dropAt: "Where the drop lands",
  shotS: "Shot length",
  minShotS: "Shortest exercise shot",
  hookS: "Hook length",
  outroS: "Outro length",
  labelDelayS: "Label delay after the cut",
  titleY: "Title height",
  labelY: "Label height",
  overlayTitleMaxS: "Title on a finished log",
  flashS: "Flash length",
  hookShotS: "Hook shot length",
  perDayS: "Time per day",
  lastS: "Last shot held",
  headerY: "Day header height",
  tallyY0: "Tally height",
  keepSilenceS: "Silence kept at the ends",
};

export const templateParamsKey = (t: LearnableTemplate): string => `template_params.${t}`;

const r3p = (n: number) => Math.round(n * 1000) / 1000;
const clampP = (n: number, [lo, hi]: [number, number]) => r3p(Math.min(hi, Math.max(lo, n)));

/**
 * Bounded parameters (pure): every known field forced inside its bounds (ranges sorted), unknown or invalid fields
 * take the current value, else the default. Always returns a full, valid set.
 */
export function clampTemplateParams<T extends LearnableTemplate>(template: T, raw: unknown, base: TemplateParamsMap[T] = DEFAULT_TEMPLATE_PARAMS[template]): TemplateParamsMap[T] {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const bounds = TEMPLATE_PARAM_BOUNDS[template] as Record<string, [number, number]>;
  const out: Record<string, unknown> = {};
  for (const [k, b] of Object.entries(bounds)) {
    const cur = (base as Record<string, unknown>)[k];
    const v = o[k];
    if (Array.isArray(cur)) {
      const pair = Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? (v as number[]) : (cur as number[]);
      const lo = clampP(Math.min(pair[0]!, pair[1]!), b);
      const hi = clampP(Math.max(pair[0]!, pair[1]!), b);
      out[k] = [lo, hi];
    } else {
      const n = typeof v === "number" && Number.isFinite(v) ? v : (cur as number);
      out[k] = k === "minReps" || k === "maxReps" ? Math.round(clampP(n, b)) : clampP(n, b);
    }
  }
  if (template === "gym-edit" && (out.maxReps as number) < (out.minReps as number)) out.maxReps = out.minReps;
  return out as TemplateParamsMap[T];
}

/** Stored parameters, else the spec's defaults (bounded either way). */
export function templateParamsOrDefault<T extends LearnableTemplate>(template: T, raw: unknown): TemplateParamsMap[T] {
  return clampTemplateParams(template, raw ?? {});
}

const fmtParam = (v: unknown) => (Array.isArray(v) ? `${v[0]}–${v[1]}` : String(v));
/** What changed between two parameter sets, in plain words (pure). */
export function templateParamsDiff<T extends LearnableTemplate>(template: T, a: TemplateParamsMap[T], b: TemplateParamsMap[T]): Array<{ field: string; label: string; from: string; to: string }> {
  const out: Array<{ field: string; label: string; from: string; to: string }> = [];
  for (const k of Object.keys(TEMPLATE_PARAM_BOUNDS[template])) {
    const from = fmtParam((a as Record<string, unknown>)[k]);
    const to = fmtParam((b as Record<string, unknown>)[k]);
    if (from !== to) out.push({ field: k, label: TEMPLATE_PARAM_LABELS[k] ?? k, from, to });
  }
  return out;
}
