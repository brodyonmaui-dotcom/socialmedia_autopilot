import { describe, expect, it } from "vitest";
import { exerciseNamesOf, parseProgramText } from "../split-import.js";
import { parseGymSplit } from "../template-settings.js";

/**
 * A made-up program in the shapes people paste from Word or Notes (an overview table, then one section per day with
 * warm-up / main blocks / cooldown, bullets, sets × reps and notes). Not anyone's real program.
 */
const PROGRAM = `SAMPLE PROGRAM — DRAFT
Four days a week, about an hour each.
WEEKLY OVERVIEW
Day\tFocus\tTime
Monday\tUpper #1 — Strength\t~60 min
Tuesday\tLower — Squat Focus (heavy)\t~60 min
Thursday\tUpper #2 — Volume\t~60 min
Saturday\tAthletic — Jumps & Sprints\t~45 min
Sunday\tRest\t—

CORE PROGRESSION
Phase\tWork
1 — Basics\tDead Bug 3x8
Plank 3x30s

MONDAY — Upper #1: Strength
Warm-Up
●\tBand Pull-Aparts  2x15
●\tArm Circles  1 min
A1 / A2
●\tBench Press  4x5 — pause the first rep
●\tWeighted Pull-Ups (or Lat Pulldown)  4x6
B1 / B2
●\tSeated Dumbbell Shoulder Press, Neutral Grip  3x10
●\tChest-Supported Row (slow)  3x12
C
●\tCable Fly with a Squeeze  3x15
Cooldown
●\tDoorway Stretch  2x30 sec
TUESDAY — Lower: Squat Focus
Warm-Up
●\tBike  5 min
Main
- Back Squat  5x5
- Romanian Deadlift  3x8 — hinge, don't squat it
- Bulgarian Split Squats  3x10/leg
- Leg Curl or Nordic Curl  3x10
- Ankle Circles  2x10
THURSDAY — Upper #2
● Incline Dumbbell Press 3x10
● Box Squat or Lift  3x5
● Face Pulls 3x15
SATURDAY & SUNDAY
●\tSaturday: easy walk
●\tSunday: rest
`;

describe("parseProgramText (Styles → My split, paste your program)", () => {
  it("one day per weekday (the overview and the day's own section merge), titles cleaned, only the main blocks' exercises", () => {
    const r = parseProgramText(PROGRAM);
    expect(r.days.map((d) => [d.name, d.weekday])).toEqual([
      ["Upper 1", "mon"],
      ["Lower", "tue"],
      ["Upper 2", "thu"],
    ]);
    expect(r.days[0]!.exercises).toEqual(["Bench Press", "Weighted Pull-Ups", "Lat Pulldown", "Seated Dumbbell Shoulder Press", "Chest-Supported Row", "Cable Fly"]);
    expect(r.days[1]!.exercises).toEqual(["Back Squat", "Romanian Deadlift", "Bulgarian Split Squats", "Leg Curl", "Nordic Curl"]);
    expect(r.days[2]!.exercises).toEqual(["Incline Dumbbell Press", "Box Squat", "Face Pulls"]); // "or Lift": too vague alone
    // Saturday's overview row had no exercises; Sunday is rest; "SATURDAY & SUNDAY" names no one day.
    expect(r.leftOut).toEqual(["Saturday", "Sunday"]);
    // Kept out: warm-up, cooldown, the progression table, and names the editor can't spot in a video.
    expect(r.unknown).toEqual(["Ankle Circles"]);
    expect(JSON.stringify(r)).not.toMatch(/pause|hinge|Band Pull|Doorway|Dead Bug|heavy|Neutral|Squeeze|slow/i);
  });

  it("muscles come from the exercises (10 %+ of the sets, at most 3, usual order); the result saves as is", () => {
    const r = parseProgramText(PROGRAM);
    expect(r.days[0]!.muscles).toEqual(["Chest", "Back", "Shoulders"]);
    expect(r.days[1]!.muscles).toEqual(["Quads", "Hamstrings"]);
    expect(parseGymSplit({ split: r.days })).toMatchObject({ ok: true });
  });

  it("'Day N' headers without weekdays; a day without a title is named from its exercises", () => {
    const r = parseProgramText("Day 1\n- Bench Press 3x5\n- Overhead Press 3x8\n- Triceps Pushdown 3x12\nDay 2 — Legs\n- Squat 3x5\n- Leg Press 3x10");
    expect(r.days).toEqual([
      { name: "Push", muscles: ["Chest", "Shoulders", "Triceps"], exercises: ["Bench Press", "Overhead Press", "Triceps Pushdown"] },
      { name: "Legs", muscles: ["Quads"], exercises: ["Squat", "Leg Press"] },
    ]);
  });

  it("exerciseNamesOf: notes, brackets, prescriptions and qualifiers go; alternatives split", () => {
    expect(exerciseNamesOf("Single-Leg Box Jump, Low Box, Stick the Landing  3x5/leg")).toEqual(["Single-Leg Box Jump"]);
    expect(exerciseNamesOf("Weighted Squat (Goblet/Front/Back — progress load)  3x8 — brace")).toEqual(["Weighted Squat"]);
    expect(exerciseNamesOf("Pallof Press progressing to Chop with Resistance  3x10/side")).toEqual(["Pallof Press"]);
    expect(exerciseNamesOf("Side Plank with Reach-Through 2x8")).toEqual(["Side Plank"]);
    expect(exerciseNamesOf("Single-Leg RDL Reach or Single-Leg Leg Press  3x10/leg")).toEqual(["Single-Leg RDL Reach", "Single-Leg Leg Press"]);
    expect(exerciseNamesOf("Lateral Bound / Skater Jump, Single-Leg  3x5/side")).toEqual(["Lateral Bound / Skater Jump"]);
    expect(exerciseNamesOf("5-10-5 Pro Agility Shuttle  3x, easy early weeks")).toEqual(["5-10-5 Pro Agility Shuttle"]);
    expect(exerciseNamesOf("Foam Roller Work — upper back  2 min")).toEqual(["Foam Roller Work"]);
    expect(exerciseNamesOf("Squats at the park 3x5")).toEqual([]); // a place: never
  });

  it("never throws on junk; nothing recognisable gives no days", () => {
    expect(parseProgramText("")).toEqual({ days: [], leftOut: [], unknown: [] });
    expect(parseProgramText("just some notes\nmore notes")).toEqual({ days: [], leftOut: [], unknown: [] });
  });
});
