import type { ChoiceOption } from "../ui/ChoiceChips.js";
export type Use = "gym" | "talk" | "any";
export const USE_OPTIONS: ChoiceOption<Use>[] = [
  { value: "gym", label: "Gym" },
  { value: "talk", label: "Talking", hint: "Trading and yaps" },
  { value: "any", label: "Both" },
];
export const USE_LABEL: Record<Use, string> = { gym: "Gym", talk: "Talking", any: "Gym and talking" };
