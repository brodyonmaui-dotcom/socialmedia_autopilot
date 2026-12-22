/** Pure words for style examples (F33): what an example can teach, and the notes after marking. No DB, no React. */
import type { ExampleFor } from "@autopilot/media/src/auto-edit-store.js";

export interface ExampleTarget {
  value: ExampleFor;
  label: string;
}

/** What "Use as style example…" can teach, in the picker's order. */
export const EXAMPLE_TARGETS: readonly ExampleTarget[] = [
  { value: "split-breakdown", label: "Split breakdown" },
  { value: "day-breakdown", label: "Day breakdown" },
  { value: "gym-edit", label: "Gym edit" },
  { value: "talking", label: "Talking (Yap/Trading)" },
  { value: "workout", label: "Workout beat montage (old)" },
  { value: "physique", label: "Physique beat montage (old)" },
];

export const EXAMPLE_PROMISE = "Style examples are never posted or used as footage. They're archived and only used to learn how the edit should look.";

export const exampleLabel = (v: string | null | undefined): string => EXAMPLE_TARGETS.find((t) => t.value === v)?.label ?? "Style example";

/** "Marked 2 videos as Day breakdown examples." */
export function markedNote(n: number, exampleFor: string): string {
  return `Marked ${n === 1 ? "1 video" : `${n} videos`} as ${exampleLabel(exampleFor)} ${n === 1 ? "example" : "examples"}. ${n === 1 ? "It is" : "They are"} archived and never posted.`;
}

/** "1 video is no longer a style example." */
export function unmarkedNote(n: number): string {
  return n === 0 ? "Nothing changed." : `${n === 1 ? "1 video is" : `${n} videos are`} no longer a style example. ${n === 1 ? "It's" : "They're"} back in your Library under New, and can be edited again. If ${n === 1 ? "it's" : "one is"} another creator's video, archive it.`;
}
