import { describe, expect, it } from "vitest";
import { cardTemplateLines } from "../make.js";

describe("what a card says about an edit the app made (F33)", () => {
  it("review card lines per template", () => {
    expect(cardTemplateLines(null)).toEqual([]);
    expect(
      cardTemplateLines({ template: "day-breakdown", title: "Leg Day", exercises: [{ id: "sq", name: "Squat", sets: 4, reps: 8, label: "Squat" }, { id: "lp", name: "Leg Press", sets: 3, reps: 12, label: "Leg Press" }], durationS: 40 }),
    ).toEqual(["Leg Day", "2 exercises: Squat, Leg Press"]);
    expect(cardTemplateLines({ template: "split-breakdown", title: "My 3-Day Workout Split", days: [{ n: 1, day: "2026-11-01", name: "Push", muscles: [], exercises: [], tally: [] }, { n: 2, day: "2026-11-02", name: "Pull", muscles: [], exercises: [], tally: [] }], durationS: 28 })).toEqual(["My 3-Day Workout Split", "Days: Push, Pull"]);
    expect(cardTemplateLines({ template: "gym-edit", title: null, exercise: "Row", reps: 8, durationS: 10 })).toEqual(["Row · 8 reps"]);
    expect(cardTemplateLines({ template: "talking", title: null, trimmedS: [0.4, 1.25], durationS: 60 })).toEqual(["Your whole take, with the dead air trimmed", "Trimmed 0.4 s at the start and 1.3 s at the end"]);
  });
});
