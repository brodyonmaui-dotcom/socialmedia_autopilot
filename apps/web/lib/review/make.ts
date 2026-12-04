/** Pure labels for the "Make edits" sheet. */
import type { AutoPickPreview, TemplateInfo } from "@autopilot/media/src/auto-edit-store.js";
import type { EditTemplate } from "@autopilot/media/src/template-settings.js";
import { dayLabel } from "../batches/view-model.js";

/** "Make 3 edits" / "Make 1 edit" / "Make edits" (nothing to make). */
export function editsButtonLabel(n: number): string {
  return n <= 0 ? "Make edits" : n === 1 ? "Make 1 edit" : `Make ${n} edits`;
}

/** "Mon 30 Nov" style label for a creator-local YYYY-MM-DD. */
export function dayLabelOf(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? dayLabel(day) : day;
}

// ---------- F33: the template picker ----------

export interface TemplateChoice {
  value: EditTemplate;
  label: string;
  hint: string;
}

/** The picker's order and plain words (Make edits sheet; Library "Make an edit…"). */
export const MAKE_TEMPLATES: readonly TemplateChoice[] = [
  { value: "split-breakdown", label: "Split breakdown", hint: "3 to 6 training days in one short video" },
  { value: "day-breakdown", label: "Day breakdown", hint: "One workout day, exercise by exercise" },
  { value: "gym-edit", label: "Gym edit", hint: "One clean set, uncut" },
  { value: "talking", label: "Talking (Yap/Trading)", hint: "Your whole take, tidied up" },
  { value: "montage", label: "Beat montage (old)", hint: "The original quick-cut edit" },
];

export const isMakeTemplate = (v: unknown): v is EditTemplate => MAKE_TEMPLATES.some((t) => t.value === v);
export const DEFAULT_MAKE_TEMPLATE: EditTemplate = "day-breakdown";

export const templateChoice = (t: EditTemplate): TemplateChoice => MAKE_TEMPLATES.find((x) => x.value === t) ?? MAKE_TEMPLATES[4]!;

/** Library "Make an edit…": which clip types a template takes (the gym templates take Workout clips). */
export function libraryTypeFor(template: EditTemplate, picked: string | null | undefined): "workout" | "physique" | "yap" | "trading" {
  if (template === "talking") return picked === "trading" ? "trading" : "yap";
  if (template === "montage") return picked === "physique" ? "physique" : "workout";
  return "workout";
}

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " · ");

/** One row of the sheet's preview: a heading and the lines under it (days, exercises with their labels). Pure. */
export function previewRow(e: AutoPickPreview): { heading: string; details: string[]; clips: number } {
  const clips = e.clips.length;
  const day = dayLabelOf(e.day);
  if (e.template === "split-breakdown") {
    const days = e.days ?? [];
    return {
      heading: e.title ?? `My ${days.length}-Day Workout Split`,
      details: days.map((d, i) => `Day ${i + 1} · ${d.name} · ${dayLabelOf(d.day)}${d.muscles.length ? ` · ${d.muscles.join(" / ")}` : ""}`),
      clips,
    };
  }
  if (e.template === "day-breakdown") return { heading: `${e.title ?? "Day breakdown"} · ${day}`, details: (e.exercises ?? []).map((x) => oneLine(x.label || x.name)), clips };
  if (e.template === "gym-edit") return { heading: `Gym edit · ${day}`, details: (e.exercises ?? []).slice(0, 1).map((x) => oneLine(x.label || x.name)), clips };
  if (e.template === "talking") return { heading: `${(e.videoType as string) === "trading" ? "Trading" : "Yap"} take · ${day}`, details: [], clips };
  return { heading: `${e.videoType === "physique" ? "Physique" : "Workout"} · ${day}${e.folder ? ` · ${e.folder}` : ""}`, details: [], clips };
}

/** What to tell the creator when a template would make nothing: the engine's plain reason, else a fallback. */
export function nothingText(template: EditTemplate, poolSize: number, reason?: string | null): string {
  if (reason) return reason;
  const clips = poolSize === 1 ? "1 unused clip" : `${poolSize} unused clips`;
  if (template === "talking") return "No Yap or Trading takes are waiting to be edited. Upload one and mark it Yap or Trading.";
  return `Nothing fits this edit right now (${clips}). Upload or sort more clips first.`;
}

/** The lines a Review card shows for a template edit (title, days, exercises, the gym edit's set, a kept take). Pure. */
export function cardTemplateLines(info: TemplateInfo | null | undefined): string[] {
  if (!info) return [];
  const out: string[] = [];
  if (info.template === "split-breakdown") {
    const days = info.days ?? [];
    if (info.title) out.push(info.title);
    if (days.length) out.push(`Days: ${days.map((d) => d.name).join(", ")}`);
  } else if (info.template === "day-breakdown") {
    if (info.title) out.push(info.title);
    const ex = info.exercises ?? [];
    if (ex.length) out.push(`${ex.length} exercises: ${ex.map((x) => x.name).join(", ")}`);
    if (info.mode === "overlay") out.push("Your finished log, kept whole, with labels laid over it");
  } else if (info.template === "gym-edit") {
    const bits = [info.exercise, info.reps ? `${info.reps} reps` : null].filter(Boolean);
    if (bits.length) out.push(bits.join(" · "));
  } else if (info.template === "talking") {
    out.push("Your whole take, with the dead air trimmed");
    if (info.trimmedS && (info.trimmedS[0] > 0 || info.trimmedS[1] > 0)) out.push(`Trimmed ${info.trimmedS[0].toFixed(1)} s at the start and ${info.trimmedS[1].toFixed(1)} s at the end`);
  }
  return out;
}
