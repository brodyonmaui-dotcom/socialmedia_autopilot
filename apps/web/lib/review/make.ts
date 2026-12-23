/** What a Review card says about an edit the app itself made. Pure. */
import type { TemplateInfo } from "@autopilot/media/src/auto-edit-store.js";

/** The lines a Review card shows for a template edit (title, days, exercises, the gym edit's set, a kept take). */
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
