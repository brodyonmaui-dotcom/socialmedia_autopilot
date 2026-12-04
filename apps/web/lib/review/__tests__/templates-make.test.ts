import { describe, expect, it } from "vitest";
import type { AutoPickPreview } from "@autopilot/media/src/auto-edit-store.js";
import { cardTemplateLines, DEFAULT_MAKE_TEMPLATE, isMakeTemplate, libraryTypeFor, MAKE_TEMPLATES, nothingText, previewRow } from "../make.js";

const clip = { mediaId: "c1", name: "a.mp4", durationS: 8, posterUrl: null };
const base = { sessionKey: "s", day: "2026-11-30", folder: null, videoType: "workout", clips: [clip, clip] };

describe("template picker (F33)", () => {
  it("lists the five templates in order, day breakdown is the default", () => {
    expect(MAKE_TEMPLATES.map((t) => t.label)).toEqual(["Split breakdown", "Day breakdown", "Gym edit", "Talking (Yap/Trading)", "Beat montage (old)"]);
    expect(DEFAULT_MAKE_TEMPLATE).toBe("day-breakdown");
    expect(isMakeTemplate("gym-edit")).toBe(true);
    expect(isMakeTemplate("nope")).toBe(false);
  });

  it("library type follows the template", () => {
    expect(libraryTypeFor("day-breakdown", "physique")).toBe("workout");
    expect(libraryTypeFor("talking", "trading")).toBe("trading");
    expect(libraryTypeFor("talking", "junk")).toBe("yap");
    expect(libraryTypeFor("montage", "physique")).toBe("physique");
    expect(libraryTypeFor("montage", undefined)).toBe("workout");
  });

  it("previews a day breakdown with its exercises and labels", () => {
    const e = { ...base, template: "day-breakdown", title: "Push Day", exercises: [{ id: "bench", name: "Bench Press", sets: 4, reps: 10, label: "Bench Press\n4 × 10" }, { id: "fly", name: "Cable Fly", sets: 3, reps: null, label: "Cable Fly" }] } as unknown as AutoPickPreview;
    expect(previewRow(e)).toEqual({ heading: "Push Day · Mon 30 Nov", details: ["Bench Press · 4 × 10", "Cable Fly"], clips: 2 });
  });

  it("previews a split breakdown with its days, and a gym edit with its lift", () => {
    const split = { ...base, template: "split-breakdown", title: "My 2-Day Workout Split", days: [{ sessionKey: "a", day: "2026-11-28", name: "Push", muscles: ["Chest", "Triceps"], exercises: [] }, { sessionKey: "b", day: "2026-11-30", name: "Pull", muscles: [], exercises: [] }] } as unknown as AutoPickPreview;
    const r = previewRow(split);
    expect(r.heading).toBe("My 2-Day Workout Split");
    expect(r.details).toEqual(["Day 1 · Push · Sat 28 Nov · Chest / Triceps", "Day 2 · Pull · Mon 30 Nov"]);
    const gym = { ...base, template: "gym-edit", title: null, exercises: [{ id: "row", name: "Row", sets: 1, reps: 8, label: "Row" }] } as unknown as AutoPickPreview;
    expect(previewRow(gym).details).toEqual(["Row"]);
    expect(previewRow({ ...base, template: "talking", videoType: "trading", clips: [clip] } as unknown as AutoPickPreview).heading).toBe("Trading take · Mon 30 Nov");
  });

  it("says why nothing fits in plain words", () => {
    expect(nothingText("day-breakdown", 3, "Your newest day has 3 exercises; a day breakdown needs at least 4.")).toMatch(/needs at least 4/);
    expect(nothingText("gym-edit", 1)).toBe("Nothing fits this edit right now (1 unused clip). Upload or sort more clips first.");
    expect(nothingText("talking", 0)).toMatch(/Yap or Trading/);
  });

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
