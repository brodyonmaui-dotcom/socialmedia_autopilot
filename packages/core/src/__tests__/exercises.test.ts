import { describe, expect, it } from "vitest";
import { composeTemplateCaption, templateCaptionLeads, templateCaptionPrefix } from "../caption-compose.js";
import { dayMuscles, dayTitle, EXERCISE_GROUPS, EXERCISE_IDS, EXERCISES, exerciseById, inferDay, matchExercise, matchSplitDay, MUSCLES, muscleSets, splitDayExerciseIds, splitExerciseNames, tallyLine, type SplitDay } from "../exercises.js";

const sets = (...xs: Array<[string, number]>) => xs.map(([id, n]) => ({ id, sets: n }));

describe("EXERCISES vocabulary (F33)", () => {
  it("about 90 exercises, unique ids, every one mapped to known muscles and a group", () => {
    expect(EXERCISES.length).toBeGreaterThanOrEqual(85);
    expect(EXERCISES.length).toBeLessThanOrEqual(100);
    expect(new Set(EXERCISE_IDS).size).toBe(EXERCISES.length);
    for (const e of EXERCISES) {
      expect(e.id, e.id).toMatch(/^[a-z][a-z-]*[a-z]$/);
      expect(e.id.length).toBeLessThanOrEqual(40);
      expect(MUSCLES).toContain(e.primary);
      for (const m of e.secondary) expect(MUSCLES).toContain(m);
      expect(EXERCISE_GROUPS).toContain(e.group);
      // Labels are drawn as is: short, title case, no digits, nothing that could read as a place.
      expect(e.name, e.name).toMatch(/^[A-Z][A-Za-z -]+$/);
      expect(e.name.length).toBeLessThanOrEqual(28);
    }
    // Every group and every muscle is covered.
    for (const g of EXERCISE_GROUPS) expect(EXERCISES.some((e) => e.group === g), g).toBe(true);
    for (const m of MUSCLES) expect(EXERCISES.some((e) => e.primary === m), m).toBe(true);
  });

  it("maps ids, names, aliases and clip names; the longest phrase wins; unknown text is null", () => {
    expect(matchExercise("lat-pulldown")?.id).toBe("lat-pulldown");
    expect(matchExercise("Lat Pulldown")?.id).toBe("lat-pulldown");
    expect(matchExercise("incline db press 2.MOV")?.id).toBe("incline-dumbbell-press");
    expect(matchExercise("dumbbell press")?.id).toBe("dumbbell-bench-press");
    expect(matchExercise("RDLs")?.id).toBe("romanian-deadlift");
    expect(matchExercise("leg curls")?.id).toBe("leg-curl");
    expect(matchExercise("curls")?.id).toBe("dumbbell-curl");
    expect(matchExercise("Bench_dip")?.id).toBe("triceps-dip");
    expect(matchExercise("Squats")?.id).toBe("squat");
    expect(matchExercise("hack squat set 3")?.id).toBe("hack-squat");
    expect(matchExercise("OHP")?.id).toBe("overhead-press");
    expect(matchExercise("IMG_4821.MOV")).toBeNull();
    expect(matchExercise("Leg day")).toBeNull();
    expect(matchExercise("")).toBeNull();
    expect(matchExercise(null)).toBeNull();
    expect(exerciseById("squat")?.name).toBe("Squat");
    expect(exerciseById("nope")).toBeNull();
  });

  it("muscle sets count the primary muscle; the pill lists the top three", () => {
    const push = sets(["bench-press", 4], ["overhead-press", 3], ["lateral-raise", 3], ["triceps-pushdown", 3]);
    expect(muscleSets(push)).toEqual([
      { muscle: "Shoulders", sets: 6 },
      { muscle: "Chest", sets: 4 },
      { muscle: "Triceps", sets: 3 },
    ]);
    expect(dayMuscles(push)).toEqual(["Shoulders", "Chest", "Triceps"]);
    expect(tallyLine(4, "Chest")).toBe("4 – CHEST");
  });

  it("infers the day: push / pull / leg / arm / pairs / upper / lower / full / abs", () => {
    expect(inferDay(sets(["bench-press", 3], ["incline-dumbbell-press", 3], ["overhead-press", 3], ["lateral-raise", 3], ["triceps-pushdown", 3]))).toEqual({ category: "push", name: "Push" });
    expect(inferDay(sets(["lat-pulldown", 3], ["barbell-row", 3], ["face-pull", 3], ["dumbbell-curl", 3]))).toEqual({ category: "pull", name: "Pull" });
    expect(inferDay(sets(["lat-pulldown", 3], ["seated-cable-row", 3], ["dumbbell-curl", 3], ["hammer-curl", 3]))).toEqual({ category: "pull", name: "Back & Biceps" });
    expect(inferDay(sets(["squat", 4], ["leg-press", 3], ["romanian-deadlift", 3], ["calf-raise", 3], ["crunch", 3]))).toEqual({ category: "legs", name: "Leg" });
    expect(inferDay(sets(["barbell-curl", 3], ["skull-crusher", 3], ["hammer-curl", 3], ["triceps-pushdown", 3]))).toEqual({ category: "arms", name: "Arm" });
    expect(inferDay(sets(["bench-press", 3], ["skull-crusher", 3], ["dip", 3], ["triceps-pushdown", 3]))).toEqual({ category: "push", name: "Chest & Triceps" });
    expect(inferDay(sets(["bench-press", 3], ["barbell-row", 3], ["overhead-press", 3], ["lat-pulldown", 3]))).toEqual({ category: "upper", name: "Upper Body" });
    expect(inferDay(sets(["squat", 3], ["romanian-deadlift", 3], ["bench-press", 2], ["lat-pulldown", 1]))).toEqual({ category: "lower", name: "Lower Body" });
    expect(inferDay(sets(["squat", 3], ["bench-press", 3], ["lat-pulldown", 3], ["leg-curl", 1]))).toEqual({ category: "full", name: "Full Body" });
    expect(inferDay(sets(["crunch", 3], ["plank", 2]))).toEqual({ category: "core", name: "Abs" });
    expect(inferDay(sets(["unknown", 3]))).toBeNull();
    expect(dayTitle("Push")).toBe("Push Day");
    expect(dayTitle("back & biceps")).toBe("Back & Biceps Day");
    expect(dayTitle("Leg day")).toBe("Leg Day");
  });

  it("matches a session to the creator's split day by muscles (or none)", () => {
    const split = [
      { name: "Push", muscles: ["Chest", "Shoulders", "Triceps"] as const },
      { name: "Pull", muscles: ["Back", "Biceps"] as const },
      { name: "Legs", muscles: ["Quads", "Hamstrings", "Glutes", "Calves"] as const },
    ];
    expect(matchSplitDay(split, sets(["bench-press", 3], ["lateral-raise", 3], ["triceps-pushdown", 2]))).toBe(0);
    expect(matchSplitDay(split, sets(["lat-pulldown", 3], ["dumbbell-curl", 2]))).toBe(1);
    expect(matchSplitDay(split, sets(["squat", 3], ["leg-curl", 2], ["calf-raise", 2]))).toBe(2);
    expect(matchSplitDay(split, sets(["crunch", 3]))).toBe(-1);
    expect(matchSplitDay([], sets(["squat", 3]))).toBe(-1);
  });

  it("2026-12-07 additions: athletic and shoulder-health work is named, the longest phrase still wins", () => {
    const id = (t: string) => matchExercise(t)?.id ?? null;
    expect(id("Single-Arm Landmine Press")).toBe("landmine-press");
    expect(id("Rear Delt Rows")).toBe("rear-delt-row"); // not Rear Delt Fly
    expect(id("Goal-Post Wall Angels")).toBe("wall-angel");
    expect(id("Sidelying External Rotations")).toBe("external-rotation");
    expect(id("Single-Leg Glute Bridge")).toBe("glute-bridge"); // no longer Hip Thrust
    expect(id("Barbell hip thrust")).toBe("hip-thrust");
    expect(id("Single-Leg RDL Reach")).toBe("single-leg-rdl"); // not Romanian Deadlift
    expect(id("Weighted Romanian Deadlift")).toBe("romanian-deadlift");
    expect(id("Trap Bar Jump Squat")).toBe("jump-squat"); // not Squat
    expect(id("Single-Leg Box Jump")).toBe("box-jump");
    expect(id("Lateral Bound / Skater Jump")).toBe("skater-jump");
    expect(id("5-10-5 Pro Agility Shuttle")).toBe("agility-shuttle");
    expect(id("Lateral Sled Drags")).toBe("sled-drag");
    expect(id("Banded Lateral Walks")).toBe("lateral-band-walk");
    expect(id("Pallof Press progressing to Chop")).toBe("pallof-press");
    expect(id("Half-Kneeling Chop")).toBe("woodchop");
    expect(id("Med Ball Rotational Throws")).toBe("med-ball-throw");
    expect(id("Side Plank")).toBe("side-plank");
    expect(id("Bird Dog")).toBe("bird-dog");
    expect(id("Single-Leg Leg Press")).toBe("leg-press");
    expect(id("Arm Circles")).toBeNull();
  });

  // A made-up five-day split with two leg days and shoulder work on both upper days (not anyone's real program).
  const five: SplitDay[] = [
    { name: "Push", weekday: "mon", muscles: ["Chest", "Shoulders", "Triceps"], exercises: ["Bench Press", "Landmine Press", "Face Pulls", "Triceps Pushdown"] },
    { name: "Legs", weekday: "tue", muscles: ["Quads", "Hamstrings", "Glutes"], exercises: ["Back Squat", "RDL", "Split Squat", "Leg Curl"] },
    { name: "Pull", weekday: "wed", muscles: ["Back", "Shoulders", "Biceps"], exercises: ["Pull-Ups or Lat Pulldown", "Barbell Row", "Face Pulls", "Hammer Curl"] },
    { name: "Core", weekday: "thu", muscles: ["Abs"], exercises: ["Pallof Press", "Bird Dog", "Dead Bug"] },
    { name: "Jump Legs", weekday: "fri", muscles: ["Quads", "Glutes"], exercises: ["Box Jump", "Skater Jump", "Broad Jump", "Sled Drag"] },
  ];

  it("the split's own exercises tell two leg days apart; weekday and a clip name's day word break ties", () => {
    expect(matchSplitDay(five, sets(["squat", 3], ["romanian-deadlift", 3], ["leg-curl", 3]))).toBe(1);
    expect(matchSplitDay(five, sets(["box-jump", 3], ["skater-jump", 3], ["broad-jump", 3]))).toBe(4);
    expect(matchSplitDay(five, sets(["bench-press", 3], ["landmine-press", 3], ["triceps-pushdown", 3]))).toBe(0);
    expect(matchSplitDay(five, sets(["lat-pulldown", 3], ["barbell-row", 3], ["hammer-curl", 2]))).toBe(2); // "or" alternatives count
    // Shoulder work only (on both upper days): the weekday decides, else the clip name.
    const cuff = sets(["face-pull", 3]);
    expect(matchSplitDay(five, cuff, { weekday: "wed" })).toBe(2);
    expect(matchSplitDay(five, cuff, { weekday: "mon" })).toBe(0);
    expect(matchSplitDay(five, cuff, { dayWord: "Pull" })).toBe(2);
    // A weekday never outvotes the exercises.
    expect(matchSplitDay(five, sets(["box-jump", 3], ["skater-jump", 3]), { weekday: "tue" })).toBe(4);
    // Nothing recognised and nothing else known: no day.
    expect(matchSplitDay(five, [], {})).toBe(-1);
  });

  it("splitDayExerciseIds / splitExerciseNames: the creator's names map to vocabulary ids; the matched day's names win", () => {
    expect([...splitDayExerciseIds(five[2]!)].sort()).toEqual(["barbell-row", "face-pull", "hammer-curl", "lat-pulldown", "pull-up"]);
    expect(splitDayExerciseIds({ exercises: ["Arm Circles", "Foam Roll"] }).size).toBe(0);
    const days: SplitDay[] = [
      { name: "A", muscles: ["Quads"], exercises: ["Weighted Back Squat", "Lateral Bound / Skater Jump"] },
      { name: "B", muscles: ["Quads"], exercises: ["Box Squat", "A Very Long Exercise Name For Leg Press Day"] },
    ];
    expect(splitExerciseNames(days).get("squat")).toBe("Weighted Back Squat");
    expect(splitExerciseNames(days, 1).get("squat")).toBe("Box Squat");
    expect(splitExerciseNames(days).get("skater-jump")).toBe("Lateral Bound"); // the part that names it
    expect(splitExerciseNames(days).has("leg-press")).toBe(false); // too long for a label
  });
});

describe("template caption leads (F33)", () => {
  it("split: 'My current N-day split…' with N spelled out; day: '<Day> day, full workout…'; gym edit: none", () => {
    expect(templateCaptionLeads({ kind: "split-breakdown", days: 4 })[0]).toBe("My current four-day split…");
    expect(templateCaptionPrefix({ kind: "split-breakdown", days: 6 })).toBe("My current six-day split");
    expect(templateCaptionLeads({ kind: "day-breakdown", dayName: "Back & Biceps" })[0]).toBe("Back & biceps day, full workout…");
    expect(templateCaptionPrefix({ kind: "day-breakdown", dayName: "Push" })).toBe("Push day, full workout");
    expect(templateCaptionLeads({ kind: "gym-edit" })).toEqual([]);
    expect(templateCaptionLeads({ kind: "split-breakdown", days: 99 })).toEqual([]);
    expect(templateCaptionLeads({ kind: "day-breakdown", dayName: "Day 3 #gym" })).toEqual([]);
    for (const n of [3, 4, 5, 6])
      for (const l of templateCaptionLeads({ kind: "split-breakdown", days: n })) expect(l, l).not.toMatch(/!|#|\d|follow for|link in bio|\bat the\b|right now/i);
  });

  it("composeTemplateCaption leads with the pattern on every platform and keeps the hashtag tail", () => {
    for (const platform of ["instagram", "tiktok", "youtube"] as const) {
      const c = composeTemplateCaption({ group: "gym", platform, template: { kind: "split-breakdown", days: 5 }, seed: "s1" })!;
      expect(c.startsWith("My current five-day split"), c).toBe(true);
      expect(c).toMatch(/\n\n#/);
      const d = composeTemplateCaption({ group: "gym", platform, template: { kind: "day-breakdown", dayName: "Leg" }, seed: "s2" })!;
      expect(d.startsWith("Leg day, full workout"), d).toBe(true);
    }
    // A gym edit gets an ordinary hook line from the bank.
    const g = composeTemplateCaption({ group: "gym", platform: "instagram", template: { kind: "gym-edit" }, seed: "s3" })!;
    expect(g).toBe(composeTemplateCaption({ group: "gym", platform: "instagram", seed: "s3" }));
  });
});

describe("style examples and day words (F33 additions)", () => {
  it("the shared predicate and the pure mirrors: an example is never schedulable or auto-pickable", async () => {
    const { NOT_EXAMPLE_SQL, isSchedulable, isAutoPickable, isStyleExample } = await import("../lifecycle.js");
    expect(NOT_EXAMPLE_SQL("x")).toBe("x.example_for is null");
    expect(NOT_EXAMPLE_SQL()).toBe("m.example_for is null");
    expect(isSchedulable("final", "ready")).toBe(true);
    expect(isSchedulable("final", "ready", "gym-edit")).toBe(false);
    expect(isAutoPickable("final", "ready", null)).toBe(true);
    expect(isAutoPickable("final", "ready", "workout")).toBe(false);
    expect(isStyleExample("")).toBe(false);
  });

  it("a day name from a clip or folder name, training words only", async () => {
    const { dayNameFromText } = await import("../exercises.js");
    expect(dayNameFromText("leg day full log.mp4")).toBe("Leg");
    expect(dayNameFromText("PUSH_DAY_v2.mov")).toBe("Push");
    expect(dayNameFromText("back and biceps")).toBe("Back & Biceps");
    expect(dayNameFromText("Upper body 3")).toBe("Upper Body");
    expect(dayNameFromText("IMG_2201.MOV")).toBeNull();
    expect(dayNameFromText(null)).toBeNull();
  });
});
