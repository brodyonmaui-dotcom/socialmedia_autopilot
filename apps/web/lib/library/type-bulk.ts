/** Pure words for the bulk "Set type…" control (Sort and Library select bars). */
import { VIDEO_TYPE_LABELS, type VideoType } from "@autopilot/core";

/** The menu, in the order the creator asked for: Workout · Physique · Yap · Trading · Clear. */
export const TYPE_MENU: ReadonlyArray<{ value: VideoType | ""; label: string }> = [
  { value: "workout", label: "Workout" },
  { value: "physique", label: "Physique" },
  { value: "yap", label: "Yap" },
  { value: "trading", label: "Trading" },
  { value: "", label: "Clear type" },
];

export const AUTO_EDIT_TYPE_HINT = "Auto-edit uses unsorted clips you've typed Workout or Physique — set types in Sort your library";

const clips = (n: number) => (n === 1 ? "1 clip" : `${n} clips`);

/** "Set Workout on 12 clips" / "Cleared the type on 3 clips" / "Those clips already have that type". */
export function typeDoneText(changed: number, type: VideoType | ""): string {
  if (changed === 0) return "Nothing to change: those clips already have that type.";
  return type === "" ? `Cleared the type on ${clips(changed)}` : `Set ${VIDEO_TYPE_LABELS[type]} on ${clips(changed)}`;
}
