/**
 * Gym exercise vocabulary (F33, docs/design/F33.md). Pure and import-free.
 *
 * The vision labeller (packages/research vision-ai.ts) picks one id from `EXERCISES` per frame (or nothing), so every
 * exercise name that reaches an edit's label comes from this fixed list: short, generic, never a place. Each exercise
 * maps to its primary muscle (what the split breakdown's tally and pill count), a few secondary muscles, and a group
 * (push / pull / legs / core / arms) that drives the inferred day name ("Push", "Leg", "Back & Biceps", ...).
 *
 * The creator's own split (settings `gym_split`, packages/media template-settings.ts) names the days when it is set;
 * `matchSplitDay` finds the configured day a session's muscles fit best.
 */

export const MUSCLES = ["Chest", "Back", "Shoulders", "Biceps", "Triceps", "Forearms", "Quads", "Hamstrings", "Glutes", "Calves", "Abs"] as const;
export type Muscle = (typeof MUSCLES)[number];
export const isMuscle = (v: unknown): v is Muscle => typeof v === "string" && (MUSCLES as readonly string[]).includes(v);

export const EXERCISE_GROUPS = ["push", "pull", "legs", "core", "arms"] as const;
export type ExerciseGroup = (typeof EXERCISE_GROUPS)[number];

export interface Exercise {
  /** Stable id (lower-case, hyphens): what the vision labels cache. */
  id: string;
  /** Title case, as it is drawn on a label ("Incline Dumbbell Press"). */
  name: string;
  /** The muscle a set of it counts for (tally, pill, day name). */
  primary: Muscle;
  secondary: readonly Muscle[];
  group: ExerciseGroup;
  /** Other ways people write it (matched on clip names and loose labels). */
  aliases?: readonly string[];
}

const E = (id: string, name: string, primary: Muscle, secondary: Muscle[], group: ExerciseGroup, aliases: string[] = []): Exercise => ({ id, name, primary, secondary, group, aliases });

/** ~65 common gym exercises. Ids never change once shipped (cached labels refer to them). */
export const EXERCISES: readonly Exercise[] = [
  // Push: chest
  E("bench-press", "Bench Press", "Chest", ["Triceps", "Shoulders"], "push", ["barbell bench", "flat bench", "bench"]),
  E("incline-bench-press", "Incline Bench Press", "Chest", ["Shoulders", "Triceps"], "push", ["incline bench", "incline barbell press"]),
  E("decline-bench-press", "Decline Bench Press", "Chest", ["Triceps"], "push", ["decline bench"]),
  E("dumbbell-bench-press", "Dumbbell Bench Press", "Chest", ["Triceps", "Shoulders"], "push", ["dumbbell press", "db bench", "db press", "flat dumbbell press"]),
  E("incline-dumbbell-press", "Incline Dumbbell Press", "Chest", ["Shoulders", "Triceps"], "push", ["incline db press", "incline dumbbell bench"]),
  E("machine-chest-press", "Machine Chest Press", "Chest", ["Triceps"], "push", ["chest press", "chest press machine", "hammer strength press"]),
  E("cable-fly", "Cable Fly", "Chest", [], "push", ["cable flye", "cable crossover", "crossover", "cable chest fly"]),
  E("pec-deck", "Pec Deck", "Chest", [], "push", ["pec fly", "machine fly", "chest fly machine", "butterfly"]),
  E("dumbbell-fly", "Dumbbell Fly", "Chest", [], "push", ["db fly", "dumbbell flye", "chest fly"]),
  E("push-up", "Push-Ups", "Chest", ["Triceps", "Shoulders"], "push", ["pushup", "push up", "press up"]),
  E("dip", "Dips", "Chest", ["Triceps", "Shoulders"], "push", ["chest dip", "parallel bar dip", "weighted dip"]),
  // Push: shoulders, triceps compounds
  E("overhead-press", "Overhead Press", "Shoulders", ["Triceps"], "push", ["ohp", "military press", "barbell shoulder press", "standing press"]),
  E("dumbbell-shoulder-press", "Dumbbell Shoulder Press", "Shoulders", ["Triceps"], "push", ["db shoulder press", "seated dumbbell press", "shoulder press"]),
  E("machine-shoulder-press", "Machine Shoulder Press", "Shoulders", ["Triceps"], "push", ["shoulder press machine"]),
  E("arnold-press", "Arnold Press", "Shoulders", ["Triceps"], "push"),
  E("lateral-raise", "Lateral Raise", "Shoulders", [], "push", ["lateral raises", "side raise", "lat raise", "dumbbell lateral raise", "side lateral"]),
  E("cable-lateral-raise", "Cable Lateral Raise", "Shoulders", [], "push", ["cable side raise", "cable lat raise"]),
  E("front-raise", "Front Raise", "Shoulders", [], "push"),
  E("close-grip-bench-press", "Close-Grip Bench Press", "Triceps", ["Chest"], "push", ["close grip bench", "cgbp"]),
  // Pull
  E("deadlift", "Deadlift", "Back", ["Hamstrings", "Glutes", "Forearms"], "pull", ["conventional deadlift", "sumo deadlift", "deadlifts"]),
  E("pull-up", "Pull-Ups", "Back", ["Biceps"], "pull", ["pullup", "pull up", "weighted pull up"]),
  E("chin-up", "Chin-Ups", "Back", ["Biceps"], "pull", ["chinup", "chin up"]),
  E("lat-pulldown", "Lat Pulldown", "Back", ["Biceps"], "pull", ["pulldown", "pull down", "lat pull down", "wide grip pulldown", "close grip pulldown"]),
  E("straight-arm-pulldown", "Straight-Arm Pulldown", "Back", [], "pull", ["straight arm pulldown", "lat pullover", "cable pullover"]),
  E("barbell-row", "Barbell Row", "Back", ["Biceps"], "pull", ["bent over row", "bent-over row", "pendlay row", "bb row"]),
  E("dumbbell-row", "Dumbbell Row", "Back", ["Biceps"], "pull", ["db row", "one arm row", "single arm row"]),
  E("seated-cable-row", "Seated Cable Row", "Back", ["Biceps"], "pull", ["cable row", "seated row", "low row"]),
  E("t-bar-row", "T-Bar Row", "Back", ["Biceps"], "pull", ["t bar row", "tbar row"]),
  E("machine-row", "Machine Row", "Back", ["Biceps"], "pull", ["row machine", "hammer strength row"]),
  E("chest-supported-row", "Chest-Supported Row", "Back", ["Biceps"], "pull", ["chest supported row", "seal row", "incline dumbbell row"]),
  E("face-pull", "Face Pulls", "Shoulders", ["Back"], "pull", ["facepull", "face pull"]),
  E("rear-delt-fly", "Rear Delt Fly", "Shoulders", ["Back"], "pull", ["reverse fly", "reverse pec deck", "rear delt", "reverse flye"]),
  E("shrug", "Shrugs", "Back", ["Forearms"], "pull", ["shrugs", "barbell shrug", "dumbbell shrug", "trap shrug"]),
  E("back-extension", "Back Extension", "Back", ["Glutes", "Hamstrings"], "pull", ["hyperextension", "back extensions", "45 degree back extension"]),
  // Arms
  E("barbell-curl", "Barbell Curl", "Biceps", ["Forearms"], "arms", ["bb curl", "ez bar curl", "ez curl", "straight bar curl"]),
  E("dumbbell-curl", "Dumbbell Curl", "Biceps", ["Forearms"], "arms", ["db curl", "bicep curl", "biceps curl", "alternating curl", "curls"]),
  E("hammer-curl", "Hammer Curl", "Biceps", ["Forearms"], "arms", ["hammer curls", "rope hammer curl"]),
  E("preacher-curl", "Preacher Curl", "Biceps", [], "arms", ["preacher", "machine preacher curl"]),
  E("incline-dumbbell-curl", "Incline Curl", "Biceps", [], "arms", ["incline curl", "incline bicep curl"]),
  E("cable-curl", "Cable Curl", "Biceps", ["Forearms"], "arms", ["cable bicep curl", "bayesian curl"]),
  E("triceps-pushdown", "Triceps Pushdown", "Triceps", [], "arms", ["tricep pushdown", "pushdown", "rope pushdown", "cable pushdown", "tricep pressdown"]),
  E("overhead-triceps-extension", "Overhead Triceps Extension", "Triceps", [], "arms", ["overhead extension", "overhead tricep extension", "cable overhead extension", "french press"]),
  E("skull-crusher", "Skull Crushers", "Triceps", [], "arms", ["skullcrusher", "skull crusher", "lying triceps extension"]),
  E("triceps-dip", "Triceps Dips", "Triceps", ["Chest"], "arms", ["bench dip", "tricep dip", "dip machine"]),
  E("wrist-curl", "Wrist Curl", "Forearms", [], "arms", ["wrist curls", "forearm curl", "reverse wrist curl"]),
  // Legs
  E("squat", "Squat", "Quads", ["Glutes", "Hamstrings"], "legs", ["back squat", "barbell squat", "squats", "high bar squat", "low bar squat"]),
  E("front-squat", "Front Squat", "Quads", ["Glutes"], "legs", ["front squats"]),
  E("hack-squat", "Hack Squat", "Quads", ["Glutes"], "legs", ["hack squats", "machine squat"]),
  E("smith-squat", "Smith Machine Squat", "Quads", ["Glutes"], "legs", ["smith squat"]),
  E("goblet-squat", "Goblet Squat", "Quads", ["Glutes"], "legs"),
  E("leg-press", "Leg Press", "Quads", ["Glutes"], "legs", ["leg press machine", "sled press"]),
  E("bulgarian-split-squat", "Bulgarian Split Squat", "Quads", ["Glutes"], "legs", ["split squat", "bss", "bulgarian"]),
  E("lunge", "Lunges", "Quads", ["Glutes"], "legs", ["walking lunge", "walking lunges", "reverse lunge", "lunges"]),
  E("step-up", "Step-Ups", "Quads", ["Glutes"], "legs", ["step up", "box step up"]),
  E("leg-extension", "Leg Extension", "Quads", [], "legs", ["leg extensions", "quad extension"]),
  E("romanian-deadlift", "Romanian Deadlift", "Hamstrings", ["Glutes", "Back"], "legs", ["rdl", "rdls", "stiff leg deadlift", "stiff legged deadlift", "sldl"]),
  E("leg-curl", "Leg Curl", "Hamstrings", [], "legs", ["hamstring curl", "lying leg curl", "seated leg curl", "leg curls"]),
  E("hip-thrust", "Hip Thrust", "Glutes", ["Hamstrings"], "legs", ["hip thrusts", "barbell hip thrust", "glute bridge"]),
  E("glute-kickback", "Glute Kickback", "Glutes", [], "legs", ["cable kickback", "kickbacks"]),
  E("hip-abduction", "Hip Abduction", "Glutes", [], "legs", ["abductor", "abductor machine", "hip abductor"]),
  E("hip-adduction", "Hip Adduction", "Quads", [], "legs", ["adductor", "adductor machine", "hip adductor"]),
  E("calf-raise", "Calf Raise", "Calves", [], "legs", ["calf raises", "standing calf raise", "calves"]),
  E("seated-calf-raise", "Seated Calf Raise", "Calves", [], "legs", ["seated calf"]),
  // Core
  E("crunch", "Crunches", "Abs", [], "core", ["crunches", "sit up", "situp"]),
  E("cable-crunch", "Cable Crunch", "Abs", [], "core", ["kneeling cable crunch", "rope crunch"]),
  E("hanging-leg-raise", "Hanging Leg Raise", "Abs", [], "core", ["leg raise", "leg raises", "hanging knee raise", "knee raise"]),
  E("plank", "Plank", "Abs", [], "core", ["planks"]),
  E("ab-wheel", "Ab Wheel Rollout", "Abs", [], "core", ["ab wheel", "ab rollout", "rollout"]),
  E("russian-twist", "Russian Twist", "Abs", [], "core", ["russian twists"]),
];

const BY_ID = new Map(EXERCISES.map((e) => [e.id, e]));
export const EXERCISE_IDS: readonly string[] = EXERCISES.map((e) => e.id);

/** The exercise with this id, or null. */
export function exerciseById(id: string | null | undefined): Exercise | null {
  return (id && BY_ID.get(id)) || null;
}

/** Lower case, letters/digits only, one space between words, a trailing plural "s" dropped per word. */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[_\-./]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");
}

/** Every phrase (name, id, aliases) → exercise, longest phrase first (so "incline dumbbell press" beats "dumbbell press"). */
const PHRASES: Array<{ p: string; e: Exercise }> = EXERCISES.flatMap((e) => [e.name, e.id, ...(e.aliases ?? [])].map((p) => ({ p: norm(p), e })))
  .filter((x) => x.p.length >= 3)
  .sort((a, b) => b.p.length - a.p.length || a.e.id.localeCompare(b.e.id));

/**
 * The exercise a free text names (a vision label, a clip or folder name like "incline db press 2.MOV"), or null.
 * Whole-word phrase match, the longest phrase wins. Pure.
 */
export function matchExercise(text: string | null | undefined): Exercise | null {
  if (!text) return null;
  const direct = BY_ID.get(text.trim().toLowerCase());
  if (direct) return direct;
  const t = ` ${norm(text)} `;
  if (t.trim().length < 3) return null;
  for (const { p, e } of PHRASES) if (t.includes(` ${p} `)) return e;
  return null;
}

/** Sets per exercise → sets per primary muscle, most first (ties in MUSCLES order). Pure. */
export function muscleSets(sets: ReadonlyArray<{ id: string; sets: number }>): Array<{ muscle: Muscle; sets: number }> {
  const by = new Map<Muscle, number>();
  for (const s of sets) {
    const e = exerciseById(s.id);
    if (!e || !(s.sets > 0)) continue;
    by.set(e.primary, (by.get(e.primary) ?? 0) + s.sets);
  }
  return [...by.entries()].map(([muscle, n]) => ({ muscle, sets: n })).sort((a, b) => b.sets - a.sets || MUSCLES.indexOf(a.muscle) - MUSCLES.indexOf(b.muscle));
}

/** A day's muscle groups for the pill ("Chest / Shoulders / Triceps"): the trained primaries, most sets first, at most `max`. */
export function dayMuscles(sets: ReadonlyArray<{ id: string; sets: number }>, max = 3): Muscle[] {
  return muscleSets(sets)
    .slice(0, max)
    .map((x) => x.muscle);
}

export type DayCategory = "push" | "pull" | "legs" | "arms" | "upper" | "lower" | "full" | "core";
export interface DayLabel {
  category: DayCategory;
  /** "Push", "Pull", "Leg", "Arm", "Upper Body", "Lower Body", "Full Body", "Abs", or a pair ("Back & Biceps"). */
  name: string;
}

/** Two-muscle days that read better by their muscles than by push/pull. */
const PAIRS: ReadonlyArray<{ a: Muscle; b: Muscle; category: DayCategory }> = [
  { a: "Back", b: "Biceps", category: "pull" },
  { a: "Chest", b: "Triceps", category: "push" },
  { a: "Chest", b: "Back", category: "upper" },
  { a: "Glutes", b: "Hamstrings", category: "legs" },
];
const DAY_NAMES: Record<DayCategory, string> = { push: "Push", pull: "Pull", legs: "Leg", arms: "Arm", upper: "Upper Body", lower: "Lower Body", full: "Full Body", core: "Abs" };

/**
 * The day's label from what was trained (pure): sets per exercise id. Abs work never decides the day unless it's all
 * there was. Legs ≥ 70 % → Leg; arms ≥ 70 % → Arm; two muscles that cover ≥ 80 % and form a known pair → "Back &
 * Biceps"; push side (push + triceps) ≥ 75 % → Push; pull side (pull + biceps/forearms) ≥ 75 % → Pull; legs ≤ 20 % →
 * Upper Body; legs ≥ 50 % → Lower Body; else Full Body. null = nothing known.
 */
export function inferDay(sets: ReadonlyArray<{ id: string; sets: number }>): DayLabel | null {
  const known = sets.map((s) => ({ e: exerciseById(s.id), n: s.sets })).filter((x): x is { e: Exercise; n: number } => !!x.e && x.n > 0);
  if (!known.length) return null;
  const body = known.filter((x) => x.e.group !== "core");
  if (!body.length) return { category: "core", name: DAY_NAMES.core };
  const total = body.reduce((s, x) => s + x.n, 0);
  const share = (f: (e: Exercise) => boolean) => body.filter((x) => f(x.e)).reduce((s, x) => s + x.n, 0) / total;
  const legs = share((e) => e.group === "legs");
  if (legs >= 0.7) return { category: "legs", name: DAY_NAMES.legs };
  if (share((e) => e.group === "arms") >= 0.7) return { category: "arms", name: DAY_NAMES.arms };
  const top = muscleSets(body.map((x) => ({ id: x.e.id, sets: x.n })));
  if (top.length >= 2 && (top[0]!.sets + top[1]!.sets) / total >= 0.8) {
    const two = new Set([top[0]!.muscle, top[1]!.muscle]);
    const pair = PAIRS.find((p) => two.has(p.a) && two.has(p.b));
    if (pair) return { category: pair.category, name: `${pair.a} & ${pair.b}` };
  }
  if (share((e) => e.group === "push" || (e.group === "arms" && e.primary === "Triceps")) >= 0.75) return { category: "push", name: DAY_NAMES.push };
  if (share((e) => e.group === "pull" || (e.group === "arms" && e.primary !== "Triceps")) >= 0.75) return { category: "pull", name: DAY_NAMES.pull };
  if (legs <= 0.2) return { category: "upper", name: DAY_NAMES.upper };
  if (legs >= 0.5) return { category: "lower", name: DAY_NAMES.lower };
  return { category: "full", name: DAY_NAMES.full };
}

/** Title case: each word's first letter up ("back & biceps" → "Back & Biceps"). */
export function titleCase(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/** "<Day> Day" ("Push" → "Push Day"; a name that already ends in "day" is kept). */
export function dayTitle(name: string): string {
  const t = titleCase(name);
  return /\bday$/i.test(t) ? t.replace(/day$/i, "Day") : `${t} Day`;
}

/** One configured split day (settings gym_split; schema in packages/media template-settings.ts). */
export interface SplitDay {
  name: string;
  muscles: readonly Muscle[];
}

/**
 * The configured split day a session fits best (pure): the share of the session's sets whose primary muscle is one
 * of the day's muscles, minus a little for configured muscles it didn't train. Index into `split`, or -1 when nothing
 * fits at least half.
 */
export function matchSplitDay(split: readonly SplitDay[], sets: ReadonlyArray<{ id: string; sets: number }>): number {
  const ms = muscleSets(sets);
  const total = ms.reduce((s, x) => s + x.sets, 0);
  if (!total || !split.length) return -1;
  let best = -1;
  let bestScore = 0.5 - 1e-9;
  split.forEach((d, i) => {
    const want = new Set(d.muscles);
    const hit = ms.filter((x) => want.has(x.muscle)).reduce((s, x) => s + x.sets, 0) / total;
    const missing = d.muscles.filter((m) => !ms.some((x) => x.muscle === m)).length / Math.max(1, d.muscles.length);
    const score = hit - 0.15 * missing;
    if (score > bestScore + 1e-9) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

/** "N – CHEST" (a split breakdown's tally line). */
export const tallyLine = (sets: number, muscle: Muscle): string => `${sets} – ${muscle.toUpperCase()}`;

const DAY_WORDS: Array<[RegExp, string]> = [
  [/\bback\s*(?:&|and|n)\s*bi(?:cep)?s?\b/i, "Back & Biceps"],
  [/\bchest\s*(?:&|and|n)\s*tri(?:cep)?s?\b/i, "Chest & Triceps"],
  [/\bfull[\s-]*body\b/i, "Full Body"],
  [/\bupper(?:[\s-]*body)?\b/i, "Upper Body"],
  [/\blower(?:[\s-]*body)?\b/i, "Lower Body"],
  [/\bpush\b/i, "Push"],
  [/\bpull\b/i, "Pull"],
  [/\blegs?\b/i, "Leg"],
  [/\barms?\b/i, "Arm"],
  [/\bchest\b/i, "Chest"],
  [/\bback\b/i, "Back"],
  [/\bshoulders?\b/i, "Shoulder"],
  [/\bglutes?\b/i, "Glute"],
];

/** A day name a clip or folder name says ("leg day full log.mp4" → "Leg"), or null. Only these training words. Pure. */
export function dayNameFromText(text: string | null | undefined): string | null {
  const t = (text ?? "").replace(/[_.]+/g, " ");
  for (const [re, name] of DAY_WORDS) if (re.test(t)) return name;
  return null;
}
