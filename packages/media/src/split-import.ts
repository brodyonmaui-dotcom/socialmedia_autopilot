/**
 * "Paste your program" (Styles → My split): turns a written training program into a draft split, all in the browser.
 * Pure (core + template-settings only), so the pasted text never leaves the phone; only what the creator then saves
 * (day names, weekdays, muscles, exercise names) is stored.
 *
 * What it reads:
 *  - day headers: a weekday at the start of a line ("MONDAY — Push", "Tuesday: Lower #1", "Mon\tPush") or "Day 2 — Pull".
 *    A weekday seen twice (an overview table, then the day's own section) is one day.
 *  - exercises: bullet lines ("● Flat Bench Press  3x5-6", "- Face Pulls 3x15") or plain lines with sets × reps, under
 *    a day, outside warm-up / cooldown / mobility / stretching / activation sections.
 * What it drops: sets, reps, tempo, everything after a dash, colon or comma, anything in brackets (except "(or Lat
 * Pulldown)", an alternative), "with …" qualifiers, exercises the editor can't spot in a video (listed once, not
 * saved), and days without exercises (rest days). Notes never reach the split.
 */

import { inferDay, matchExercise, muscleSets, MUSCLES, splitDayExerciseIds, type Muscle, type Weekday } from "@autopilot/core";
import { GYM_SPLIT_BOUNDS, splitExerciseName } from "./template-settings.js";

export interface ImportedDay {
  name: string;
  weekday?: Weekday;
  muscles: Muscle[];
  exercises: string[];
}

export interface ProgramImport {
  days: ImportedDay[];
  /** Day headers that had no exercises (rest or optional days), as written ("Saturday"). */
  leftOut: string[];
  /** Exercise names the editor can't recognise in videos: left out of the split (shown once, never saved). */
  unknown: string[];
}

const WEEKDAY_RE: Array<[RegExp, Weekday, string]> = [
  [/^(mon(?:day)?)\b/i, "mon", "Monday"],
  [/^(tue(?:s(?:day)?)?|tuesday)\b/i, "tue", "Tuesday"],
  [/^(wed(?:s|nesday)?)\b/i, "wed", "Wednesday"],
  [/^(thu(?:r(?:s(?:day)?)?)?|thursday)\b/i, "thu", "Thursday"],
  [/^(fri(?:day)?)\b/i, "fri", "Friday"],
  [/^(sat(?:urday)?)\b/i, "sat", "Saturday"],
  [/^(sun(?:day)?)\b/i, "sun", "Sunday"],
];

const BULLET = /^(?:[●•▪◦·○■□*>]|[-–—](?=\s)|\d{1,2}[.)](?=\s)|[A-Z]\d?[.)](?=\s))\s*/u;
const SETS_REPS = /\b(\d{1,2})\s*[x×]\s*\d/i;
const SKIP_SECTION = /\b(warm[\s-]?ups?|cool[\s-]?downs?|mobility|stretch(?:es|ing)?|activation|prehab|foam roll(?:ing)?)\b/i;
const MAIN_SECTION = /^[A-Z]\d?(?:\s*[/&+,]\s*[A-Z]\d?)*$|\b(?:main|strength|workout|supersets?|circuits?|accessor(?:y|ies)|finishers?|conditioning|blocks?|lifts?|power|hypertrophy|volume)\b/i;
/** An ALL-CAPS heading that is no day and no block ("CORE PROGRESSION", "NOTES"): the day before it has ended. */
const isCapsHeading = (l: string): boolean => /\p{Lu}{3}/u.test(l) && l === l.toUpperCase() && !SETS_REPS.test(l);

/** Only the characters a split name may hold; runs of anything else become one space. */
const tidy = (s: string): string =>
  s
    .replace(/[^\p{L}\p{N} &/+'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s&/+'-]+|[\s&/+'-]+$/g, "")
    .trim();

/** Cut at a word boundary to `max` characters. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1).replace(/\s+\S*$/, "");
  return (cut.length >= 3 ? cut : s.slice(0, max)).trim();
}

/** The name part of a written line: before the prescription, a note, a comma or a bracket. */
function namePart(line: string): string {
  let t = line.split(/\t| {2,}/)[0] ?? "";
  t = t.split(/\s[—–-]\s|:|,/)[0] ?? "";
  t = t.replace(/\(\s*or\s+([^)]*)\)/gi, " or $1 "); // "Pull-Ups (or Lat Pulldown)": an alternative
  t = t.replace(/\([^)]*\)?|\[[^\]]*\]?/g, " ");
  t = t.split(/\s+\d+\s*(?:[x×]|sets?\b|reps?\b|min\b|mins\b|minutes?\b|sec\b|secs\b|seconds?\b|s\b|yards?\b|m\b)/i)[0] ?? "";
  t = t.split(/\s+(?:with|w\/|progressing|then)\s+/i)[0] ?? "";
  return t.replace(/#/g, "");
}

/** One written exercise line → its exercise names (a "Box Squat or Goblet Squat" line gives both). */
export function exerciseNamesOf(line: string): string[] {
  const base = namePart(line);
  const parts = base.split(/\s+or\s+/i).map((p) => tidy(p));
  const out: string[] = [];
  parts.forEach((p, i) => {
    if (!p) return;
    if (i > 0 && p.split(" ").length < 2 && !matchExercise(p)) return; // "… or Lift": too vague alone
    let name = p;
    if (name.length > GYM_SPLIT_BOUNDS.exerciseChars && name.includes(" / ")) name = name.split(" / ")[0]!.trim();
    name = clip(name, GYM_SPLIT_BOUNDS.exerciseChars);
    if (splitExerciseName.safeParse(name).success) out.push(name);
  });
  return out;
}

/** A day header's title ("— Upper #1: Strength" → "Upper 1"); "" when there is none. */
function titleOf(rest: string): string {
  let t = rest.replace(/^[\s—–\-:|.]+/, "");
  t = t.split(/\t| {2,}|\s[—–-]\s|:/)[0] ?? "";
  t = t.replace(/\([^)]*\)?/g, " ").replace(/#/g, "");
  return clip(tidy(t), GYM_SPLIT_BOUNDS.nameChars);
}

interface Draft {
  key: string;
  label: string;
  weekday?: Weekday;
  title: string;
  lines: Array<{ name: string; sets: number }>;
}

/** The day's muscles from its exercises: those with at least 10 % of the sets, at most 3, in the usual order. */
function musclesOf(lines: Draft["lines"]): Muscle[] {
  const sets = lines.flatMap((l) => {
    const e = matchExercise(l.name);
    return e ? [{ id: e.id, sets: l.sets }] : [];
  });
  const ms = muscleSets(sets);
  const total = ms.reduce((n, m) => n + m.sets, 0);
  return ms
    .filter((m) => m.sets / Math.max(1, total) >= 0.1)
    .slice(0, 3)
    .map((m) => m.muscle)
    .sort((a, b) => MUSCLES.indexOf(a) - MUSCLES.indexOf(b));
}

/** A pasted program → a draft split (at most 7 days, each with up to 20 exercises). Never throws. Pure. */
export function parseProgramText(text: string): ProgramImport {
  const drafts: Draft[] = [];
  let cur: Draft | null = null;
  let skipping = false;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/ /g, " ").trim();
    if (!line) continue;
    const bullet = BULLET.exec(line);
    const body = bullet ? line.slice(bullet[0].length).trim() : line;
    if (!bullet) {
      const wd = WEEKDAY_RE.find(([re]) => re.test(line));
      const dayN = /^day\s*(\d{1,2})\b(.*)$/i.exec(line);
      if (wd || dayN) {
        const rest = wd ? line.replace(wd[0], "") : dayN![2]!;
        // "SATURDAY & SUNDAY", "Mon/Wed/Fri": a line about several days names no one day.
        if (wd && /^\s*(?:&|and|\/|,|-|–|to)\s*[a-z]{3}/i.test(rest) && WEEKDAY_RE.some(([re]) => re.test(rest.replace(/^\s*(?:&|and|\/|,|-|–|to)\s*/i, "")))) {
          cur = null;
          continue;
        }
        const key = wd ? wd[1] : `day${dayN![1]}`;
        const title = titleOf(rest);
        cur = drafts.find((d) => d.key === key) ?? null;
        if (!cur) {
          cur = { key, label: wd ? wd[2] : `Day ${dayN![1]}`, ...(wd ? { weekday: wd[1] } : {}), title, lines: [] };
          drafts.push(cur);
        } else if (title) cur.title = title;
        skipping = false;
        continue;
      }
      if (SKIP_SECTION.test(line) && !SETS_REPS.test(line)) {
        skipping = true;
        continue;
      }
      if (MAIN_SECTION.test(line)) {
        skipping = false;
        continue;
      }
      if (isCapsHeading(line)) {
        cur = null;
        continue;
      }
      if (!SETS_REPS.test(line)) continue; // a heading, a note or a table row
    }
    if (!cur || skipping) continue;
    const sets = Number(SETS_REPS.exec(body)?.[1] ?? 2) || 2;
    for (const name of exerciseNamesOf(body)) if (!cur.lines.some((l) => l.name.toLowerCase() === name.toLowerCase())) cur.lines.push({ name, sets });
  }

  const leftOut: string[] = [];
  const days: ImportedDay[] = [];
  const unknown: string[] = [];
  for (const d of drafts) {
    if (!d.lines.length || days.length >= GYM_SPLIT_BOUNDS.days) {
      leftOut.push(d.label);
      continue;
    }
    const known = d.lines.filter((l) => splitDayExerciseIds({ exercises: [l.name] }).size > 0);
    for (const l of d.lines) if (!known.includes(l) && !unknown.includes(l.name)) unknown.push(l.name);
    const lines = known.slice(0, GYM_SPLIT_BOUNDS.exercises);
    const inferred = inferDay(lines.flatMap((l) => (matchExercise(l.name) ? [{ id: matchExercise(l.name)!.id, sets: l.sets }] : [])))?.name ?? null;
    const name = d.title || inferred || d.label;
    days.push({ name: clip(tidy(name), GYM_SPLIT_BOUNDS.nameChars), ...(d.weekday ? { weekday: d.weekday } : {}), muscles: musclesOf(lines), exercises: lines.map((l) => l.name) });
  }
  return { days, leftOut, unknown };
}
