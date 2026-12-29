/**
 * What there is to know about each sound: the creator says what it's for (and which part to use), a session listens to
 * it once and writes a line, so the next one doesn't have to. Length, tempo and drop live in the `sounds` table, which
 * the app's own editor reads too; the rest is one settings row. No migration.
 */
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

/** Goes up when drop.ts changes what it finds: drops kept by an older one are then measured again. Here, because the web reads this file and must not load drop.ts (ffmpeg). */
export const DROP_V = 2;

export const CLOUD_SOUNDS_KEY = "cloud_editor_sounds";
/** Gym videos, talking videos (trading and yaps), or both. Nothing said = both. */
export const SOUND_USES = ["gym", "talk", "any"] as const;
export type SoundUse = (typeof SOUND_USES)[number];
export const isSoundUse = (v: unknown): v is SoundUse => (SOUND_USES as readonly unknown[]).includes(v);
export const SOUND_NOTE_LIMITS = { his: 500, line: 160, count: 400, perCall: 50 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const fits = (v: unknown, a: number, b: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= a && v <= b;

export interface SoundNote {
  use: SoundUse;
  /** The creator's own words: which part to use, what it suits. */
  his: string;
  /** A session's line after listening. */
  line: string;
  /** How loud it is (LUFS), and words a minute (a speech, a song with lyrics, or neither). */
  lufs: number | null;
  wpm: number | null;
}
const EMPTY: SoundNote = { use: "any", his: "", line: "", lufs: null, wpm: null };

const asNotes = (v: unknown): Record<string, SoundNote> => {
  const o = (v as { sounds?: unknown } | null)?.sounds;
  const out: Record<string, SoundNote> = {};
  if (o && typeof o === "object")
    for (const [id, n] of Object.entries(o as Record<string, any>))
      if (UUID.test(id) && n && typeof n === "object")
        out[id] = {
          use: isSoundUse(n.use) ? n.use : "any",
          his: typeof n.his === "string" ? n.his : "",
          line: typeof n.line === "string" ? n.line : "",
          lufs: fits(n.lufs, -100, 10) ? n.lufs : null,
          wpm: fits(n.wpm, 0, 1000) ? n.wpm : null,
        };
  return out;
};
export async function getSoundNotes(db: AutoEditDb): Promise<Record<string, SoundNote>> {
  return asNotes(await readSettingRow(db, CLOUD_SOUNDS_KEY));
}

/** The last changed go last, so over the limit the oldest leave. */
async function change(db: AutoEditDb, next: Record<string, Partial<SoundNote>>): Promise<void> {
  await changeSettingRow(db, CLOUD_SOUNDS_KEY, (cur) => {
    const all = asNotes(cur);
    const kept = Object.entries(all).filter(([id]) => !next[id]);
    const changed = Object.entries(next).map(([id, n]) => [id, { ...(all[id] ?? EMPTY), ...n }] as const);
    return { value: { sounds: Object.fromEntries([...kept, ...changed].slice(-SOUND_NOTE_LIMITS.count)) }, out: true };
  });
}

/** The creator's side (Sounds page): what it's for, and his own note. */
export async function setSoundUse(db: AutoEditDb, id: string, v: { use?: SoundUse; his?: string }): Promise<void> {
  if (!UUID.test(id)) return;
  const his = v.his === undefined ? {} : { his: [...clean(v.his)].slice(0, SOUND_NOTE_LIMITS.his).join("") };
  await change(db, { [id.toLowerCase()]: { ...(v.use ? { use: v.use } : {}), ...his } });
}

/** What listening measures (`editor listen`). */
export interface HeardSound {
  durationS: number;
  bpm: number | null;
  /** Second of the drop and how big the step is (dB); null = none. */
  dropS: number | null;
  stepDb: number;
  lufs: number | null;
  wpm: number | null;
}
const asHeard = (v: unknown): HeardSound | null => {
  const m = (v ?? {}) as Record<string, unknown>;
  const { durationS, bpm = null, dropS = null, stepDb = 0, lufs = null, wpm = null } = m;
  if (!fits(durationS, 0.1, 24 * 3600) || !fits(stepDb, 0, 200)) return null;
  if (bpm !== null && !fits(bpm, 30, 300)) return null;
  if (dropS !== null && !fits(dropS, 0, durationS)) return null;
  if (lufs !== null && !fits(lufs, -100, 10)) return null;
  if (wpm !== null && !fits(wpm, 0, 1000)) return null;
  return { durationS, bpm, dropS, stepDb, lufs, wpm };
};

/**
 * The session's side: a line and the measured numbers, all or none. What a sound is for, and his note, are his alone.
 * `lint` returns the privacy problems of a line.
 */
export async function saveHeardSounds(db: AutoEditDb, raw: unknown, lint: (t: string) => string[] = () => []): Promise<{ ok: true; saved: number } | { ok: false; errors: string[] }> {
  const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown> | null>) : [];
  if (!list.length || list.length > SOUND_NOTE_LIMITS.perCall) return { ok: false, errors: [`Give 1 to ${SOUND_NOTE_LIMITS.perCall} sounds.`] };
  const errors: string[] = [];
  const notes: Record<string, Partial<SoundNote>> = {};
  const measured: Array<[string, HeardSound]> = [];
  for (const n of list) {
    const id = String(n?.id ?? "").toLowerCase();
    const tag = id.slice(0, 8) || "?";
    if (!UUID.test(id)) {
      errors.push(`${tag}: that isn't a sound id.`);
      continue;
    }
    const line = n!.text === undefined ? undefined : clean(n!.text);
    if (line === undefined && n!.measured === undefined) errors.push(`${tag}: give text or measured.`);
    if (line !== undefined && (!line || [...line].length > SOUND_NOTE_LIMITS.line)) errors.push(`${tag}: one line, up to ${SOUND_NOTE_LIMITS.line} characters.`);
    for (const p of line ? lint(line) : []) errors.push(`${tag}: ${p}.`);
    const m = n!.measured === undefined ? null : asHeard(n!.measured);
    if (n!.measured !== undefined && !m) errors.push(`${tag}: those measurements don't add up.`);
    if (m) measured.push([id, m]);
    notes[id] = { ...(line !== undefined ? { line } : {}), ...(m ? { lufs: m.lufs, wpm: m.wpm } : {}) };
  }
  const ids = Object.keys(notes);
  const { rows } = await db.query(`select id from sounds where id = any($1::uuid[])`, [ids]);
  const have = new Set((rows as Array<{ id: string }>).map((r) => String(r.id)));
  for (const id of ids) if (!have.has(id)) errors.push(`${id.slice(0, 8)}: no such sound.`);
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  // The app's own editor keeps its measurements in the same columns (beats.ts, drop.ts).
  for (const [id, m] of measured) await db.query(`update sounds set duration_s = $2, bpm = $3, beat_drop = $4::jsonb where id = $1`, [id, m.durationS, m.bpm, JSON.stringify({ v: DROP_V, t: m.dropS, stepDb: m.stepDb })]);
  await change(db, notes);
  return { ok: true, saved: ids.length };
}

/** Why a sound doesn't go with this kind of video, or null. */
export function soundMisfit(use: SoundUse | undefined, talking: boolean): string | null {
  if (!use || use === "any" || (use === "talk") === talking) return null;
  return `He put that sound down for ${use === "talk" ? "talking" : "gym"} videos. Pick another one.`;
}
