import { describe, expect, it } from "vitest";
import { DEFAULT_TALKING_STYLE, DEFAULT_TEMPLATE_OPTIONS } from "@autopilot/media/src/template-settings.js";
import { EXAMPLE_TARGETS, markedNote, unmarkedNote } from "../examples.js";
import { parseGymSplit } from "@autopilot/media/src/template-settings.js";
import { addDay, bedDbText, bedHelper, DAILY_TOGGLES, draftFromImport, exercisesNote, moveDay, musicChoiceOf, removeDay, renameDay, setExercises, setWeekday, splitDraftOf, splitPayload, splitProblems, tabFromParam, talkingFrom, TEMPLATE_TOGGLES, toggleMuscle, withMusic } from "../templates.js";

describe("styles tabs", () => {
  it("reads ?type= with a Workout default", () => {
    expect(tabFromParam("yap")).toBe("yap");
    expect(tabFromParam(["trading"])).toBe("trading");
    expect(tabFromParam("physique")).toBe("physique");
    expect(tabFromParam("junk")).toBe("workout");
    expect(tabFromParam(undefined)).toBe("workout");
  });
});

describe("template toggles", () => {
  it("each template shows only the options its planner reads", () => {
    expect(TEMPLATE_TOGGLES["split-breakdown"].map((t) => t.key)).toEqual(["tally", "grade", "tiktokDraft"]);
    expect(TEMPLATE_TOGGLES["day-breakdown"].map((t) => t.key)).toEqual(["setsReps", "outro", "subtitle", "grade", "tiktokDraft"]);
    expect(TEMPLATE_TOGGLES["gym-edit"].map((t) => t.key)).toEqual(["lowerThird", "grade", "tiktokDraft"]);
  });
  it("music choices keep the saved volume", () => {
    const o = DEFAULT_TEMPLATE_OPTIONS["gym-edit"];
    expect(musicChoiceOf(o)).toBe("library");
    expect(withMusic(o, "none", "").music).toEqual({ mode: "none" });
    expect(withMusic(o, "library", "s1").music).toEqual({ mode: "library", soundId: "s1", volume: 0.8 });
    expect(withMusic(o, "in-app", "x").music).toEqual({ mode: "in-app" });
  });
});

describe("My split draft", () => {
  it("adds up to 7 days, moves, renames and removes", () => {
    let d = addDay([]);
    expect(d).toEqual([{ name: "", muscles: [] }]);
    for (let i = 0; i < 9; i++) d = addDay(d);
    expect(d).toHaveLength(7);
    d = renameDay(d, 0, "Push");
    d = moveDay(d, 0, 1);
    expect(d[1]!.name).toBe("Push");
    expect(moveDay(d, 0, -1)).toEqual(d);
    expect(removeDay(d, 1)).toHaveLength(6);
  });
  it("muscles keep the vocabulary order and stop at 6", () => {
    let d = addDay([]);
    for (const m of ["Triceps", "Chest", "Shoulders"] as const) d = toggleMuscle(d, 0, m);
    expect(d[0]!.muscles).toEqual(["Chest", "Shoulders", "Triceps"]);
    d = toggleMuscle(d, 0, "Chest");
    expect(d[0]!.muscles).toEqual(["Shoulders", "Triceps"]);
    for (const m of ["Back", "Biceps", "Forearms", "Quads", "Glutes"] as const) d = toggleMuscle(d, 0, m);
    expect(d[0]!.muscles).toHaveLength(6);
  });
  it("names the problems and builds the payload", () => {
    expect(splitProblems([{ name: " ", muscles: [] }])).toEqual(["Day 1: give it a name, like “Push”.", "Day 1: pick at least one muscle."]);
    expect(splitProblems([])).toEqual([]);
    expect(splitPayload([{ name: " Push ", muscles: ["Chest"] }])).toEqual({ split: [{ name: "Push", muscles: ["Chest"] }] });
  });

  it("2026-12-07: weekday and exercise lines round-trip; the payload carries them only when set and saves as is", () => {
    let d = addDay([]);
    d = renameDay(d, 0, "Push");
    d = toggleMuscle(d, 0, "Chest");
    d = setWeekday(d, 0, "mon");
    d = setExercises(d, 0, " Flat Bench Press \n\nRope Tricep Pushdowns\nArm Circles");
    expect(splitPayload(d)).toEqual({ split: [{ name: "Push", muscles: ["Chest"], weekday: "mon", exercises: ["Flat Bench Press", "Rope Tricep Pushdowns", "Arm Circles"] }] });
    expect(parseGymSplit(splitPayload(d))).toMatchObject({ ok: true });
    expect(splitPayload(setWeekday(d, 0, "someday")).split[0]!.weekday).toBeUndefined();
    expect(exercisesNote(d[0]!.exercises)).toBe("2 of 3 can be spotted in videos.");
    expect(exercisesNote("Face Pulls")).toBe("All 1 can be spotted in videos.");
    expect(exercisesNote("  ")).toBeNull();
    expect(splitDraftOf({ split: [{ name: "Push", muscles: ["Chest"], weekday: "mon", exercises: ["A b", "C d"] }] })).toEqual([{ name: "Push", muscles: ["Chest"], weekday: "mon", exercises: "A b\nC d" }]);
    expect(splitProblems(setExercises(d, 0, "Bench: heavy"))).toEqual(["Day 1: “Bench: heavy” — use letters, numbers, & or / only (no sets, reps or notes)."]);
    expect(splitProblems(setExercises(d, 0, "x".repeat(41)))).toHaveLength(1);
  });

  it("draftFromImport: the parsed days as a draft and one plain note on what was left out", () => {
    const r = draftFromImport({ days: [{ name: "Push", weekday: "mon", muscles: ["Chest"], exercises: ["Bench Press", "Face Pulls"] }], leftOut: ["Sunday"], unknown: ["Arm Circles"] });
    expect(r.days).toEqual([{ name: "Push", muscles: ["Chest"], weekday: "mon", exercises: "Bench Press\nFace Pulls" }]);
    expect(r.note).toBe("Filled in 1 day from your program. Check them, then Save. Left out (no exercises): Sunday. Not kept, the editor can't spot them in a video yet: Arm Circles.");
    expect(draftFromImport({ days: [], leftOut: [], unknown: [] }).note).toMatch(/^No training days found/);
  });
});

describe("talking style", () => {
  it("builds a valid style: library or none, dB held to −45..−18", () => {
    const s = talkingFrom(DEFAULT_TALKING_STYLE, { bed: "library", soundId: "", bedDb: -90, trim: false, hookText: true });
    expect(s).toEqual({ v: 1, bed: { mode: "library", soundId: null }, bedDb: -45, trim: false, hookText: true });
    expect(talkingFrom(DEFAULT_TALKING_STYLE, { bed: "none", soundId: "x", bedDb: -10, trim: true, hookText: false }).bed).toEqual({ mode: "none" });
    expect(talkingFrom(DEFAULT_TALKING_STYLE, { bed: "none", soundId: "", bedDb: -10, trim: true, hookText: false }).bedDb).toBe(-18);
  });
  it("words the level", () => {
    expect(bedDbText(-30)).toBe("−30 dB");
    expect(bedHelper(-30)).toMatch(/default/);
    expect(bedHelper(-20)).toMatch(/compete/);
  });
});

describe("daily and examples", () => {
  it("one toggle per daily switch", () => {
    expect(DAILY_TOGGLES.map((t) => t.key)).toEqual(["dayBreakdown", "gymEdit", "splitWeekly", "talking", "montage"]);
  });
  it("example targets and notes", () => {
    expect(EXAMPLE_TARGETS.slice(0, 4).map((t) => t.value)).toEqual(["split-breakdown", "day-breakdown", "gym-edit", "talking"]);
    expect(markedNote(2, "day-breakdown")).toBe("Marked 2 videos as Day breakdown examples. They are archived and never posted.");
    expect(markedNote(1, "talking")).toMatch(/^Marked 1 video as Talking \(Yap\/Trading\) example\. It is archived/);
    expect(unmarkedNote(0)).toBe("Nothing changed.");
    expect(unmarkedNote(1)).toMatch(/^1 video is no longer a style example/);
  });
});
