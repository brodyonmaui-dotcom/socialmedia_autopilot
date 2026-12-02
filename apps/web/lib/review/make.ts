/** Pure labels for the "Make edits" sheet. */
import { dayLabel } from "../batches/view-model.js";

/** "Make 3 edits" / "Make 1 edit" / "Make edits" (nothing to make). */
export function editsButtonLabel(n: number): string {
  return n <= 0 ? "Make edits" : n === 1 ? "Make 1 edit" : `Make ${n} edits`;
}

/** "Mon 30 Nov" style label for a creator-local YYYY-MM-DD. */
export function dayLabelOf(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? dayLabel(day) : day;
}
