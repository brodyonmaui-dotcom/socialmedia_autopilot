/**
 * What Claude remembers about the creator's taste (Edit styles → "What Claude remembers"), the db side. Two parts:
 *
 * - notes: the creator's own words from a Redo (Remember on), a Discard or "Tell Claude something". They wait here
 *   until an editing session has read them;
 * - rules: the short pieces that session made of them ("Words on screen stay in the upper half."). They are what the
 *   page shows and what every session follows.
 *
 * The words themselves stay with the edit they were about (auto_edits.feedback_parsed), so sorting a note loses nothing.
 * Settings rows only; no migration.
 */
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow as change, readSettingRow as read } from "./settings-row.js";

export const CLOUD_NOTES_KEY = "cloud_editor_notes";
export const CLOUD_NOTES_MAX = 60;
export const CLOUD_RULES_KEY = "cloud_editor_rules";
export const CLOUD_RULE_LIMITS = { count: 40, chars: 120, words: 18, removed: 60 } as const;

export const RULE_SCOPES = ["all", "gym", "talking"] as const;
/** Which videos a rule is about. Gym = everything that isn't talking. */
export type RuleScope = (typeof RULE_SCOPES)[number];
export const isRuleScope = (v: unknown): v is RuleScope => (RULE_SCOPES as readonly unknown[]).includes(v);

export type CloudNoteKind = "redo" | "discard" | "told";
export interface CloudNote {
  /** The Redo's id, the discarded edit's id, or a new one. */
  id: string;
  text: string;
  at: string;
  videoType: string | null;
  kind: CloudNoteKind;
  /** The video it was about (its title). */
  about: string | null;
}
export interface CloudRule {
  id: string;
  text: string;
  scope: RuleScope;
  at: string;
  /** The notes it came from. */
  from: string[];
}
export interface CloudRules {
  rules: CloudRule[];
  /** What the creator took off the list: a session never adds these again. */
  removed: Array<{ text: string; at: string }>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

// ---------- Notes: the creator's words, not sorted yet ----------

const asNotes = (v: unknown): CloudNote[] => {
  const list = (v as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(list)) return [];
  return list.flatMap((n) =>
    n && typeof n.id === "string" && typeof n.text === "string"
      ? [{ id: n.id, text: n.text, at: String(n.at ?? ""), videoType: str(n.videoType), kind: n.kind === "discard" || n.kind === "told" ? n.kind : ("redo" as const), about: str(n.about) }]
      : [],
  );
};
/** What the creator said that no session has sorted into rules yet, oldest first. */
export async function getCloudNotes(db: AutoEditDb): Promise<CloudNote[]> {
  return asNotes(await read(db, CLOUD_NOTES_KEY));
}

/** Keeps the creator's words for the next session. The same words twice are kept once. */
export async function addCloudNote(db: AutoEditDb, note: Omit<CloudNote, "at"> & { at?: string }): Promise<void> {
  const text = note.text.trim();
  if (!text) return;
  await change(db, CLOUD_NOTES_KEY, (cur) => {
    const notes = asNotes(cur);
    if (notes.some((n) => n.text.toLowerCase() === text.toLowerCase())) return null;
    return { value: { notes: [...notes, { ...note, text, at: note.at ?? new Date().toISOString() }].slice(-CLOUD_NOTES_MAX) }, out: true };
  });
}

/** "Remove" next to a note on Edit styles. */
export async function removeCloudNote(db: AutoEditDb, id: string): Promise<boolean> {
  return (
    (await change(db, CLOUD_NOTES_KEY, (cur) => {
      const notes = asNotes(cur);
      const left = notes.filter((n) => n.id !== id);
      return left.length === notes.length ? null : { value: { notes: left }, out: true };
    })) === true
  );
}

// ---------- Rules: the short pieces ----------

const asRules = (v: unknown): CloudRules => {
  const o = v as { rules?: unknown; removed?: unknown } | null;
  return {
    rules: (Array.isArray(o?.rules) ? o.rules : []).flatMap((r) =>
      r && typeof r.id === "string" && typeof r.text === "string" ? [{ id: r.id, text: r.text, scope: isRuleScope(r.scope) ? r.scope : ("all" as const), at: String(r.at ?? ""), from: Array.isArray(r.from) ? r.from.map(String) : [] }] : [],
    ),
    removed: (Array.isArray(o?.removed) ? o.removed : []).flatMap((r) => (r && typeof r.text === "string" ? [{ text: r.text, at: String(r.at ?? "") }] : [])),
  };
};
export async function getCloudRules(db: AutoEditDb): Promise<CloudRules> {
  return asRules(await read(db, CLOUD_RULES_KEY));
}

/** The creator takes a rule off the list. It is remembered as removed, so no session writes it again. */
export async function removeCloudRule(db: AutoEditDb, id: string): Promise<boolean> {
  return (
    (await change(db, CLOUD_RULES_KEY, (cur) => {
      const { rules, removed } = asRules(cur);
      const gone = rules.find((r) => r.id === id);
      if (!gone) return null;
      return { value: { rules: rules.filter((r) => r !== gone), removed: [...removed, { text: gone.text, at: new Date().toISOString() }].slice(-CLOUD_RULE_LIMITS.removed) }, out: true };
    })) === true
  );
}

/** Same words, whatever the case, spacing or punctuation. */
const sameText = (a: string, b: string) => {
  const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, " ").trim();
  return flat(a) === flat(b);
};

export interface RulesChange {
  add?: Array<{ text: string; scope: RuleScope; from?: string[] }>;
  /** Reword a rule or move it to other videos. */
  change?: Array<{ id: string; text?: string; scope?: RuleScope; from?: string[] }>;
  /** Rules the creator's newer words overrule. */
  drop?: string[];
  /** Notes that are sorted now (also the ones with nothing lasting in them). */
  read?: string[];
}
export type RulesResult = { ok: true; rules: CloudRule[]; notesLeft: number } | { ok: false; errors: string[] };

/** Checks one rule's text: short, one line, one thing. Null = fine. `lint` returns the privacy problems (no places). */
function ruleProblem(text: string, lint: (t: string) => string[]): string | null {
  const L = CLOUD_RULE_LIMITS;
  if (!text) return "it's empty";
  if (/[\r\n]/.test(text)) return "one line each";
  if ([...text].length > L.chars || text.split(/\s+/).length > L.words) return `at most ${L.words} words (split it, or say it shorter)`;
  const bad = lint(text);
  return bad.length ? bad.join("; ") : null;
}

/**
 * A session's change to the rules, all of it or none: new pieces, reworded ones, overruled ones, and which notes are
 * sorted now. The creator's own removals always win.
 */
export async function changeCloudRules(db: AutoEditDb, raw: unknown, lint: (t: string) => string[] = () => [], newId: () => string = () => globalThis.crypto.randomUUID().slice(0, 8)): Promise<RulesResult> {
  const o = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const list = (k: string): unknown[] => (Array.isArray(o[k]) ? (o[k] as unknown[]) : []);
  const known = ["add", "change", "drop", "read"];
  const errors = Object.keys(o).filter((k) => !known.includes(k)).map((k) => `"${k}" isn't one of ${known.join(", ")}.`);
  if (!known.some((k) => list(k).length)) errors.push("Nothing to change: give add, change, drop or read.");
  if (errors.length) return { ok: false, errors };
  const ids = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 20) : []);
  const now = new Date().toISOString();
  const notes = await getCloudNotes(db);
  const readIds = new Set(list("read").map(String));
  for (const id of readIds) if (!notes.some((n) => n.id === id)) errors.push(`read: there is no note ${id}.`);

  const needsRules = list("add").length + list("change").length + list("drop").length > 0;
  let rules = (await getCloudRules(db)).rules;
  if (needsRules && !errors.length) {
    const done = await change<CloudRule[]>(db, CLOUD_RULES_KEY, (cur) => {
      errors.length = 0; // a second try starts over
      const { rules: before, removed } = asRules(cur);
      const drop = new Set(list("drop").map(String));
      for (const id of drop) if (!before.some((r) => r.id === id)) errors.push(`drop: there is no rule ${id}.`);
      const next = before.filter((r) => !drop.has(r.id)).map((r) => ({ ...r }));
      const check = (text: string, what: string, self?: CloudRule) => {
        const p = ruleProblem(text, lint);
        if (p) errors.push(`${what}: ${p}.`);
        if (removed.some((r) => sameText(r.text, text))) errors.push(`${what}: the creator took this off the list. Leave it out.`);
        if (next.some((r) => r !== self && sameText(r.text, text))) errors.push(`${what}: it's already on the list.`);
      };
      for (const c of list("change") as Array<Record<string, unknown> | null>) {
        const r = next.find((x) => x.id === String(c?.id ?? ""));
        if (!c || !r) {
          errors.push(`change: there is no rule ${String(c?.id ?? "?")}.`);
          continue;
        }
        if (c.text !== undefined) {
          const text = String(c.text).trim();
          check(text, `change ${r.id}`, r);
          r.text = text;
        }
        if (c.scope !== undefined) {
          if (isRuleScope(c.scope)) r.scope = c.scope;
          else errors.push(`change ${r.id}: scope is ${RULE_SCOPES.join(", ")}.`);
        }
        r.from = [...new Set([...r.from, ...ids(c.from)])].slice(-20);
        r.at = now;
      }
      for (const a of list("add") as Array<Record<string, unknown> | null>) {
        const text = String(a?.text ?? "").trim();
        check(text, `add “${text.slice(0, 40)}”`);
        if (!isRuleScope(a?.scope)) errors.push(`add “${text.slice(0, 40)}”: scope is ${RULE_SCOPES.join(", ")}.`);
        else next.push({ id: newId(), text, scope: a.scope, at: now, from: ids(a.from) });
      }
      if (next.length > CLOUD_RULE_LIMITS.count) errors.push(`That's ${next.length} rules; ${CLOUD_RULE_LIMITS.count} is the most. Merge the ones that say the same.`);
      return errors.length ? null : { value: { rules: next, removed }, out: next };
    });
    if (done) rules = done;
  }
  if (errors.length) return { ok: false, errors };
  if (readIds.size)
    await change(db, CLOUD_NOTES_KEY, (cur) => {
      const left = asNotes(cur).filter((n) => !readIds.has(n.id));
      return { value: { notes: left }, out: true };
    });
  return { ok: true, rules, notesLeft: (await getCloudNotes(db)).length };
}
