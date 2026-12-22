/**
 * Redo with feedback (F31, docs/design/F30-F32.md), the pure side: the quick chips, the per-type EditorRules the
 * planner follows (settings `editor_rules.workout|physique`), the keyword/chip fallback interpretation, and the plain
 * sentences the Styles page shows. zod + style.ts only (no node:*), so the web reaches it through auto-edit-store.
 *
 * The AI interpretation (Haiku, packages/research feedback-ai.ts) returns the same shape and falls back to these
 * functions: no key → keywords + chips; any failure → chips only. Nothing here can approve, schedule or post: the
 * result only shapes the next edit, which lands in Review like every other.
 */
import { z } from "zod";
import { DEFAULT_MIN_REP_WINDOW_S } from "./periodicity.js";
import { parseStyle, STYLE_BOUNDS, styleDiff, type EditStyle, type StyleType } from "./style.js";

/** A dictated note runs long (2 minutes of talking is about 1,800 characters). auto_edits.feedback keeps the first 500. */
export const FEEDBACK_MAX_CHARS = 2000;

export const FEEDBACK_CHIPS = [
  { id: "reps", label: "Show actual reps" },
  { id: "less-walking", label: "Less walking between machines" },
  { id: "faster", label: "Faster cuts" },
  { id: "slower", label: "Slower cuts" },
  { id: "no-text", label: "No text" },
  { id: "different-song", label: "Different song" },
  { id: "shorter", label: "Shorter" },
  { id: "longer", label: "Longer" },
] as const;
export type FeedbackChipId = (typeof FEEDBACK_CHIPS)[number]["id"];
const CHIP_IDS = new Set<string>(FEEDBACK_CHIPS.map((c) => c.id));
export const isFeedbackChip = (v: unknown): v is FeedbackChipId => typeof v === "string" && CHIP_IDS.has(v);
export const chipLabel = (id: FeedbackChipId): string => FEEDBACK_CHIPS.find((c) => c.id === id)!.label;

/** One-tap reasons on Discard. */
export const DISCARD_CHIPS = [
  { id: "lighting", label: "Bad lighting" },
  { id: "sound", label: "Wrong sound" },
  { id: "text", label: "Text is off" },
  { id: "cuts", label: "Bad cuts" },
  { id: "clips", label: "Wrong clips" },
  { id: "boring", label: "Boring" },
  { id: "style", label: "Not my style" },
] as const;
export type DiscardChipId = (typeof DISCARD_CHIPS)[number]["id"];
/** The reasons' plain words, unknown ones left out. */
export const discardLabels = (ids: unknown): string[] => (Array.isArray(ids) ? DISCARD_CHIPS.filter((c) => ids.includes(c.id)).map((c) => c.label) : []);

// ---------- Editor rules ----------

export const EDITOR_RULE_BOUNDS = {
  minRepWindowS: { min: 1, max: 6 },
  avoidSourceIds: 200,
  notes: 20,
  noteChars: 200,
} as const;

/** What the editor has learned for a type. The planner gets these on every edit (auto_edits.rules snapshot). */
export interface EditorRules {
  /** Only windows that look like reps (periodic motion; with vision labels, no walking/setup frame). */
  requireReps: boolean;
  /** Drop windows whose motion is aperiodic and high (walking between machines, panning). */
  avoidTransitions: boolean;
  /** A rep stretch must last this long to be used (1–6 s). */
  minRepWindowS: number;
  /** Clips never to use (≤ 200, newest kept). */
  avoidSourceIds: string[];
  /** The creator's last 20 notes (place-linted before they are stored). */
  notes: string[];
}

export const DEFAULT_EDITOR_RULES: EditorRules = { requireReps: false, avoidTransitions: false, minRepWindowS: DEFAULT_MIN_REP_WINDOW_S, avoidSourceIds: [], notes: [] };

export const editorRulesKey = (type: StyleType): string => `editor_rules.${type}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B = EDITOR_RULE_BOUNDS;

export const EditorRulesSchema = z.object({
  requireReps: z.boolean().default(false),
  avoidTransitions: z.boolean().default(false),
  minRepWindowS: z.number().finite().min(B.minRepWindowS.min).max(B.minRepWindowS.max).default(DEFAULT_MIN_REP_WINDOW_S),
  avoidSourceIds: z
    .array(z.string().regex(UUID).transform((s) => s.toLowerCase()))
    .max(B.avoidSourceIds)
    .default([]),
  notes: z.array(z.string().trim().min(1).max(B.noteChars)).max(B.notes).default([]),
});

/** Validates stored or edited rules (an object or its JSON text). Never throws. */
export function parseEditorRules(raw: unknown): { ok: true; rules: EditorRules } | { ok: false; error: string } {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The editor's rules couldn't be read." };
    }
  }
  const r = EditorRulesSchema.safeParse(v ?? {});
  if (!r.success) {
    const path = r.error.issues[0]?.path.join(".") ?? "";
    if (path.startsWith("minRepWindowS")) return { ok: false, error: `A rep stretch must be ${B.minRepWindowS.min} to ${B.minRepWindowS.max} seconds.` };
    if (path.startsWith("notes")) return { ok: false, error: `Notes are kept to ${B.notes}, each up to ${B.noteChars} characters.` };
    if (path.startsWith("avoidSourceIds")) return { ok: false, error: `At most ${B.avoidSourceIds} clips can be left out.` };
    return { ok: false, error: "The editor's rules couldn't be read." };
  }
  return { ok: true, rules: r.data };
}

/** Stored rules, else the defaults (anything malformed falls back too). */
export function rulesOrDefault(raw: unknown): EditorRules {
  if (raw == null) return structuredClone(DEFAULT_EDITOR_RULES);
  const p = parseEditorRules(raw);
  return p.ok ? p.rules : structuredClone(DEFAULT_EDITOR_RULES);
}

/** True when the rules change how windows are picked (the planner and the vision labeller check this). */
export const rulesNeedWindows = (r: Pick<EditorRules, "requireReps" | "avoidTransitions">): boolean => r.requireReps || r.avoidTransitions;
export const rulesActive = (r: Pick<EditorRules, "requireReps" | "avoidTransitions" | "avoidSourceIds">): boolean => rulesNeedWindows(r) || r.avoidSourceIds.length > 0;

const normNote = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, B.noteChars);

/**
 * Rules + a change (pure): booleans and the window replace, left-out clips are added (newest 200 kept), the note is
 * appended unless it's already there (newest 20 kept). The result always passes parseEditorRules.
 */
export function mergeRules(base: EditorRules, patch: Partial<EditorRules>, note?: string | null): EditorRules {
  const minRep = Number(patch.minRepWindowS ?? base.minRepWindowS);
  const ids = [...base.avoidSourceIds, ...(patch.avoidSourceIds ?? [])].map((s) => String(s).toLowerCase()).filter((s) => UUID.test(s));
  const uniqIds: string[] = [];
  for (const id of ids.reverse()) if (!uniqIds.includes(id)) uniqIds.unshift(id);
  const notes = base.notes.map(normNote).filter(Boolean);
  const n = normNote(note ?? "");
  if (n && !notes.some((x) => x.toLowerCase() === n.toLowerCase())) notes.push(n);
  return {
    requireReps: typeof patch.requireReps === "boolean" ? patch.requireReps : base.requireReps,
    avoidTransitions: typeof patch.avoidTransitions === "boolean" ? patch.avoidTransitions : base.avoidTransitions,
    minRepWindowS: Number.isFinite(minRep) ? Math.min(B.minRepWindowS.max, Math.max(B.minRepWindowS.min, Math.round(minRep * 10) / 10)) : base.minRepWindowS,
    avoidSourceIds: uniqIds.slice(-B.avoidSourceIds),
    notes: notes.slice(-B.notes),
  };
}

/** One learned rule in plain words (Styles page "What the editor has learned"); `key` removes it. */
export interface RuleSentence {
  key: string;
  text: string;
}

/** The rules as plain sentences plus the notes (pure). Empty = nothing learned yet. */
export function rulesSentences(r: EditorRules): RuleSentence[] {
  const out: RuleSentence[] = [];
  if (r.requireReps) out.push({ key: "requireReps", text: "Only uses moments where you're doing reps." });
  if (r.avoidTransitions) out.push({ key: "avoidTransitions", text: "Leaves out walking between machines and moving the camera around." });
  if (r.requireReps && r.minRepWindowS !== DEFAULT_MIN_REP_WINDOW_S)
    out.push({ key: "minRepWindowS", text: `A stretch of reps has to last at least ${r.minRepWindowS} seconds to be used.` });
  if (r.avoidSourceIds.length) out.push({ key: "avoidSourceIds", text: r.avoidSourceIds.length === 1 ? "Leaves out 1 clip you didn't want in edits." : `Leaves out ${r.avoidSourceIds.length} clips you didn't want in edits.` });
  r.notes.forEach((n, i) => out.push({ key: `note:${i}`, text: `Your note: “${n}”` }));
  return out;
}

/** The rules without one learned item (pure). Unknown keys change nothing. */
export function removeRule(r: EditorRules, key: string): EditorRules {
  const next = structuredClone(r);
  if (key === "requireReps") next.requireReps = false;
  else if (key === "avoidTransitions") next.avoidTransitions = false;
  else if (key === "minRepWindowS") next.minRepWindowS = DEFAULT_MIN_REP_WINDOW_S;
  else if (key === "avoidSourceIds") next.avoidSourceIds = [];
  else if (/^note:\d+$/.test(key)) next.notes = r.notes.filter((_, i) => i !== Number(key.slice(5)));
  return next;
}

// ---------- Interpretation ----------

/** What the redo knows about the edit being redone (all optional; the fallback degrades gracefully). */
export interface FeedbackContext {
  /** Active sounds in Sounds order (created_at, id): "Different song" takes the next one. */
  soundIds?: string[];
  /** The sound of the edit being redone. */
  currentSoundId?: string | null;
  /** Its length (seconds): "Shorter"/"Longer" are relative to it. */
  durationS?: number | null;
  /** Its shots' source clips, in timeline order (the AI may name "the second shot"). */
  shotSources?: string[];
}

export interface FeedbackInput {
  feedback: string;
  chips: readonly string[];
  style: EditStyle;
  rules: EditorRules;
  type: StyleType;
  context?: FeedbackContext;
}

export interface FeedbackInterpretation {
  /** Changed fields only, each inside STYLE_BOUNDS (applyStyleChanges re-checks). */
  styleChanges: Partial<EditStyle>;
  /** Changed rule fields only (mergeRules adds them). */
  rules: Partial<EditorRules>;
  /** A short note to remember ("" = none). Callers place-lint it before storing (feedback-ai.ts). */
  note: string;
  /** Asked-for changes that couldn't be made, in plain words ("There's only one sound in Sounds…"). */
  skipped?: string[];
}

const r05 = (n: number) => Math.round(n * 2) / 2;
const r2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Shot range scaled (faster < 1 < slower), inside the bounds, low ≤ high. */
function scaleShots(s: [number, number], f: number): [number, number] {
  const { min, max } = STYLE_BOUNDS.shotS;
  const lo = r2(clamp(s[0] * f, min, max));
  const hi = r2(clamp(s[1] * f, min, max));
  return [Math.min(lo, hi), Math.max(lo, hi)];
}

/** "Shorter"/"Longer": relative to the edit's own length when known (pure). */
function lengthFor(style: EditStyle, dir: "shorter" | "longer", durationS?: number | null): [number, number] {
  const { min, max } = STYLE_BOUNDS.lengthS;
  const [lo, hi] = style.lengthS;
  const cur = durationS && durationS > 0 ? durationS : (lo + hi) / 2;
  if (dir === "shorter") {
    const h = clamp(r05(Math.min(hi, cur) * 0.75), min, max);
    const l = clamp(Math.min(lo, r05(h * 0.7)), min, h);
    return [l, h];
  }
  const l = clamp(r05(Math.max(lo, cur) * 1.3), min, max);
  const h = clamp(Math.max(hi, r05(l * 1.4)), l, max);
  return [l, h];
}

/** The sound after the current one (wraps); null when there's no other sound. */
function nextSound(style: EditStyle, ctx: FeedbackContext | undefined): string | null {
  const ids = (ctx?.soundIds ?? []).map((s) => s.toLowerCase());
  if (ids.length < 2) return null;
  const cur = (ctx?.currentSoundId ?? (style.music.mode === "library" ? style.music.soundId : null))?.toLowerCase() ?? null;
  const i = cur ? ids.indexOf(cur) : -1;
  return ids[(i + 1) % ids.length]!;
}

/** Chips → changes (pure). Opposites cancel out (faster + slower, shorter + longer) and are reported as skipped. */
export function interpretChips(input: FeedbackInput): FeedbackInterpretation {
  const chips = new Set(input.chips.filter(isFeedbackChip));
  const { style } = input;
  const styleChanges: Partial<EditStyle> = {};
  const rules: Partial<EditorRules> = {};
  const skipped: string[] = [];
  if (chips.has("reps")) rules.requireReps = true;
  if (chips.has("less-walking")) rules.avoidTransitions = true;
  if (chips.has("faster") && chips.has("slower")) skipped.push("Faster and slower cuts cancel out, so the cut pace stays the same.");
  else if (chips.has("faster")) styleChanges.shotS = scaleShots(style.shotS, 0.7);
  else if (chips.has("slower")) styleChanges.shotS = scaleShots(style.shotS, 1.4);
  if (chips.has("shorter") && chips.has("longer")) skipped.push("Shorter and longer cancel out, so the length stays the same.");
  else if (chips.has("shorter")) styleChanges.lengthS = lengthFor(style, "shorter", input.context?.durationS);
  else if (chips.has("longer")) styleChanges.lengthS = lengthFor(style, "longer", input.context?.durationS);
  if (chips.has("no-text")) styleChanges.hookText = { ...style.hookText, on: false };
  if (chips.has("different-song")) {
    if (style.music.mode !== "library") skipped.push(style.music.mode === "in-app" ? "The song is added in TikTok for this style, so pick a different one there." : "This style has no music, so there's no song to change.");
    else {
      const next = nextSound(style, input.context);
      if (next) styleChanges.music = { mode: "library", soundId: next, volume: style.music.volume };
      else skipped.push("There's only one sound in Sounds. Add another one to switch songs.");
    }
  }
  // Only what actually changes.
  if (styleChanges.shotS && styleChanges.shotS[0] === style.shotS[0] && styleChanges.shotS[1] === style.shotS[1]) delete styleChanges.shotS;
  if (styleChanges.lengthS && styleChanges.lengthS[0] === style.lengthS[0] && styleChanges.lengthS[1] === style.lengthS[1]) delete styleChanges.lengthS;
  if (styleChanges.hookText && !style.hookText.on) delete styleChanges.hookText;
  if (rules.requireReps === input.rules.requireReps) delete rules.requireReps;
  if (rules.avoidTransitions === input.rules.avoidTransitions) delete rules.avoidTransitions;
  return { styleChanges, rules, note: "", ...(skipped.length ? { skipped } : {}) };
}

/** Keyword → chip (the no-AI fallback reads plain words; "shorter shots" is about cuts, "shorter" alone about length). */
const KEYWORDS: Array<[RegExp, FeedbackChipId]> = [
  [/\breps?\b|\brepetitions?\b|\bactual (?:lifts?|lifting|sets?)\b|\bthe (?:lifts?|lifting|sets?) (?:itself|themselves)\b/i, "reps"],
  [/\bwalk(?:s|ing|ed)?\b(?! lunges?)|\btransitions?\b|\bbetween (?:machines|sets|exercises|stations)\b|\bmoving around\b|\bpanning\b|\bsetting up\b/i, "less-walking"],
  [/\bfaster\b|\bquicker\b|\bsnappier\b|\bmore cuts\b|\bshorter (?:shots|cuts|clips)\b|\bcut (?:it )?faster\b/i, "faster"],
  [/\bslower (?:cuts|pace|editing)\b|\bfewer cuts\b|\blonger (?:shots|cuts|clips)\b|\bless choppy\b|\btoo choppy\b|\btoo fast\b/i, "slower"],
  [/\bno (?:text|words|hook|caption on (?:the )?video)\b|\b(?:remove|drop|lose|without) (?:the )?(?:text|hook|words)\b/i, "no-text"],
  [/\b(?:different|another|new|other|change the|hate the|don't like the|dont like the) (?:song|music|sound|track|audio)\b/i, "different-song"],
  [/\bshorter\b(?! (?:shots|cuts|clips))|\btoo long\b|\bcut it down\b/i, "shorter"],
  [/\blonger\b(?! (?:shots|cuts|clips))|\btoo short\b/i, "longer"],
];

/** Chip ids the plain words ask for (pure). */
export function keywordChips(text: string): FeedbackChipId[] {
  const t = text.replace(/\s+/g, " ");
  const out: FeedbackChipId[] = [];
  for (const [re, id] of KEYWORDS) if (re.test(t) && !out.includes(id)) out.push(id);
  return out;
}

/** The no-AI interpretation: keywords in the text + the chips, and the text itself as the note (pure). */
export function interpretFeedbackFallback(input: FeedbackInput): FeedbackInterpretation {
  const text = (input.feedback ?? "").slice(0, FEEDBACK_MAX_CHARS);
  const chips = [...new Set([...input.chips.filter(isFeedbackChip), ...keywordChips(text)])];
  const r = interpretChips({ ...input, chips });
  return { ...r, note: normNote(text) };
}

/**
 * The style after the interpreted changes (pure). Any change outside the bounds or of the wrong shape leaves the
 * style exactly as it was (never a half-applied style).
 */
export function applyStyleChanges(style: EditStyle, changes: Partial<EditStyle>): EditStyle {
  if (!changes || !Object.keys(changes).length) return style;
  const p = parseStyle({ ...style, ...changes, v: 1, type: style.type });
  return p.ok ? p.style : style;
}

/**
 * What "Remember" saves as the type's style (pure): the redo's style, except that a song switch on a style set to
 * "any of my sounds" stays "any" (the next edits already vary the song; pinning one would be a surprise).
 */
export function styleToRemember(saved: EditStyle, redo: EditStyle): EditStyle {
  if (saved.music.mode === "library" && saved.music.soundId === null && redo.music.mode === "library" && redo.music.soundId !== null)
    return { ...redo, music: { mode: "library", soundId: null, volume: redo.music.volume } };
  return redo;
}

/** The interpretation in plain words for the Review card ("Shot length 1–2.2 s → 0.7–1.54 s", "Only rep footage"). Pure. */
export function interpretationSummary(style: EditStyle, rules: EditorRules, i: FeedbackInterpretation): string[] {
  const out = styleDiff(style, applyStyleChanges(style, i.styleChanges)).map((c) => `${c.label}: ${c.from} → ${c.to}`);
  const next = mergeRules(rules, i.rules);
  if (next.requireReps && !rules.requireReps) out.push("Only moments where you're doing reps");
  if (!next.requireReps && rules.requireReps) out.push("Reps are no longer required");
  if (next.avoidTransitions && !rules.avoidTransitions) out.push("Less walking between machines");
  if (!next.avoidTransitions && rules.avoidTransitions) out.push("Walking between machines is allowed again");
  if (next.minRepWindowS !== rules.minRepWindowS) out.push(`Rep stretches of at least ${next.minRepWindowS} seconds`);
  const added = next.avoidSourceIds.length - rules.avoidSourceIds.length;
  if (added > 0) out.push(added === 1 ? "Leaves out 1 clip" : `Leaves out ${added} clips`);
  return out;
}

/** The Redo sheet's input, checked (pure): text ≤ FEEDBACK_MAX_CHARS, known chips only. */
export function parseFeedbackInput(raw: { feedback?: unknown; chips?: unknown }): { ok: true; feedback: string; chips: FeedbackChipId[] } | { ok: false; error: string } {
  const feedback = typeof raw.feedback === "string" ? raw.feedback.replace(/\r\n?/g, "\n").trim() : "";
  if ([...feedback].length > FEEDBACK_MAX_CHARS) return { ok: false, error: `Keep it under ${FEEDBACK_MAX_CHARS} characters.` };
  const chips = Array.isArray(raw.chips) ? [...new Set(raw.chips.filter(isFeedbackChip))] : [];
  return { ok: true, feedback, chips };
}
