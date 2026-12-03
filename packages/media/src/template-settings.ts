/**
 * Auto-edit templates (F33, docs/design/F33.md): the template ids, their per-template options (Styles toggles and
 * the sound), the creator's training split (settings `gym_split`) and what the daily top-up makes
 * (settings `auto_edit_daily`). Pure (zod + core only, no node:*), so the web may deep-import
 * `@autopilot/media/src/template-settings.js` for the Styles page and validate with the exact worker rules.
 */
import { MUSCLES, type Muscle, type SplitDay } from "@autopilot/core";
import { z } from "zod";
import type { StyleMusic } from "./style.js";

export const EDIT_TEMPLATES = ["montage", "gym-edit", "day-breakdown", "split-breakdown"] as const;
export type EditTemplate = (typeof EDIT_TEMPLATES)[number];
/** The three F33 templates (montage is the F27 beat montage). */
export type GymTemplate = Exclude<EditTemplate, "montage">;
export const GYM_TEMPLATES: readonly GymTemplate[] = ["split-breakdown", "day-breakdown", "gym-edit"];
export const isEditTemplate = (v: unknown): v is EditTemplate => typeof v === "string" && (EDIT_TEMPLATES as readonly string[]).includes(v);
export const isGymTemplate = (v: unknown): v is GymTemplate => isEditTemplate(v) && v !== "montage";

/** Plain names (Make edits, Review cards), in the order the picker shows them. */
export const TEMPLATE_LABELS: Record<EditTemplate, string> = {
  "split-breakdown": "Split breakdown",
  "day-breakdown": "Day breakdown",
  "gym-edit": "Gym edit",
  montage: "Beat montage (old)",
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
export const GYM_SPLIT_BOUNDS = { days: 7, nameChars: 24, muscles: 6 } as const;

export interface GymSplitDay extends SplitDay {
  name: string;
  muscles: Muscle[];
}
/** `split: [{ name: "Push", muscles: ["Chest","Shoulders","Triceps"] }, …]` in training order. */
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

export const GymSplitSchema = z.object({
  split: z
    .array(
      z.object({
        name: dayName,
        muscles: z
          .array(z.enum(MUSCLES))
          .min(1)
          .max(GYM_SPLIT_BOUNDS.muscles)
          .transform((ms) => [...new Set(ms)]),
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

/** F33 defaults: 1 day breakdown + 1 gym edit per day when there is footage, a split breakdown once a week; no montage. */
export interface AutoEditDaily {
  dayBreakdown: boolean;
  gymEdit: boolean;
  splitWeekly: boolean;
  /** The F27 beat montage fill (up to auto_edit_min_queue), off by default since F33. */
  montage: boolean;
}
export const DEFAULT_AUTO_EDIT_DAILY: AutoEditDaily = { dayBreakdown: true, gymEdit: true, splitWeekly: true, montage: false };

export const AutoEditDailySchema = z.object({
  dayBreakdown: z.boolean().default(true),
  gymEdit: z.boolean().default(true),
  splitWeekly: z.boolean().default(true),
  montage: z.boolean().default(false),
});

export function autoEditDailyOrDefault(raw: unknown): AutoEditDaily {
  const r = AutoEditDailySchema.safeParse(raw ?? {});
  return r.success ? r.data : { ...DEFAULT_AUTO_EDIT_DAILY };
}
