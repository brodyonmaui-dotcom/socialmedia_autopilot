/**
 * Pure helpers for the Redo sheet on /review (F31): the chips, the counter and the note after a tap. No DB, no React.
 * The chip list comes from packages/media feedback.ts (pure zod, so safe in the browser; auto-edit-store pulls
 * ffmpeg code since F33 and is server-only), so the sheet and the interpretation always agree.
 */
import { DISCARD_CHIPS, FEEDBACK_CHIPS, FEEDBACK_MAX_CHARS, type DiscardChipId, type FeedbackChipId } from "@autopilot/media/src/feedback.js";

export const REDO_CHIPS: ReadonlyArray<{ id: FeedbackChipId; label: string }> = FEEDBACK_CHIPS;
export const REDO_MAX_CHARS = FEEDBACK_MAX_CHARS;
export const REDO_PLACEHOLDER = "For example: show the actual sets, skip me walking to the next machine.";

export const DISCARD_REASONS: ReadonlyArray<{ id: DiscardChipId; label: string }> = DISCARD_CHIPS;
export const DISCARD_PLACEHOLDER = "For example: the lighting is bad and nothing happens for ten seconds.";

/** Toggles one chip, keeping the sheet's order (pure). */
export function toggleChip<T extends string>(list: readonly T[], id: T, order: ReadonlyArray<{ id: T }>): T[] {
  const on = !list.includes(id);
  return order.map((c) => c.id).filter((c) => (c === id ? on : list.includes(c)));
}

/** "120/2000" under the box; null until something is typed. */
export function charCount(text: string): string | null {
  const n = [...text].length;
  return n ? `${n}/${REDO_MAX_CHARS}` : null;
}

/** The line shown on the card after Redo (pure). */
export function redoNote(r: { existing: boolean; remembered: boolean; summary: readonly string[]; notes?: readonly string[] }): string {
  if (r.existing) return "A new version is already being made. It shows up here when it's done.";
  const what = r.summary.length ? ` Changes: ${r.summary.join(" · ")}.` : "";
  const kept = r.remembered ? " Future edits will remember this." : "";
  const extra = r.notes?.length ? ` ${r.notes.join(" ")}` : "";
  return `Making a new version. It shows up here when it's done.${what}${kept}${extra}`;
}

/** The same line for a video Claude made: it's redone in Claude's next editing session (`now` = one is at work or starting). */
export function cloudRedoNote(r: { existing: boolean; remembered: boolean; now?: boolean }): string {
  if (r.existing) return "Claude already has your note for this one. The new version shows up here after its next session.";
  return `Sent to Claude. ${r.now ? "It gets to it in a few minutes, and the new version shows up here." : "The new version shows up here after its next session."}${r.remembered ? " Future edits will remember this." : ""}`;
}
