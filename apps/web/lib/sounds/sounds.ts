/**
 * Sounds data layer (server only). List, add (bytes go to R2 `sounds/<sha256>.<ext>` through an injected
 * put, so tests need no storage), change (name, what it's for, his note), archive (sets archived_at; nothing is ever
 * deleted). Nothing here publishes.
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { getSoundNotes, isSoundUse, setSoundUse, type SoundUse } from "@autopilot/media/src/cloud-sounds.js";
import { SOUND_MAX_BYTES, TOO_BIG } from "./limits.js";

export type Db = Pick<Pool, "query">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);

// ---------- Sounds ----------

/** mp4 and mov: a saved video or screen recording; an edit only takes its sound. */
export const SOUND_EXTS = ["mp3", "m4a", "wav", "aac", "mp4", "mov"] as const;
export type SoundExt = (typeof SOUND_EXTS)[number];
export const SOUND_CONTENT_TYPE: Record<SoundExt, string> = { mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", aac: "audio/aac", mp4: "video/mp4", mov: "video/quicktime" };

export interface SoundRow {
  id: string;
  name: string;
  durationS: number | null;
  createdAt: string;
  archived: boolean;
  use: SoundUse;
  /** His own words about it. */
  his: string;
}

export async function listSounds(pool: Db, opts: { includeArchived?: boolean } = {}): Promise<SoundRow[]> {
  const { rows } = await pool.query(
    `select id, name, duration_s, created_at, archived_at from sounds ${opts.includeArchived ? "" : "where archived_at is null"} order by archived_at nulls first, created_at desc, id desc limit 200`,
  );
  const notes = await getSoundNotes(pool);
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    durationS: r.duration_s == null ? null : Number(r.duration_s),
    createdAt: new Date(r.created_at).toISOString(),
    archived: r.archived_at != null,
    use: notes[String(r.id)]?.use ?? "any",
    his: notes[String(r.id)]?.his ?? "",
  }));
}

/** What the file really is, by its own bytes. Converter sites often name an m4a "song.mp3", so the name doesn't decide. */
export function sniffSound(bytes: Uint8Array): SoundExt | null {
  const at = (i: number, s: string) => [...s].every((c, k) => bytes[i + k] === c.charCodeAt(0));
  if (bytes.length >= 12 && at(0, "RIFF") && at(8, "WAVE")) return "wav";
  if (bytes.length >= 12 && at(4, "ftyp")) return at(8, "M4A") || at(8, "M4B") ? "m4a" : at(8, "qt") ? "mov" : "mp4";
  if (bytes.length >= 3 && at(0, "ID3")) return "mp3";
  // Both start with eleven or twelve set bits; the two layer bits are empty only in AAC.
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return "aac";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0) return "mp3";
  return null;
}

export type AddSoundResult = { ok: true; id: string; already: boolean } | { ok: false; reason: string };

const soundName = (v: string) => v.replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * Checks the file by its content, uploads it to `sounds/<sha256>.<ext>` and inserts the row. The same file twice is one
 * row (r2_key is unique); re-adding an archived one un-archives it. `use` = what he picked for it. A `session` (Claude,
 * through the editor API) may add new ones only: one he already has stays exactly as he left it, archived included.
 */
export async function addSound(
  pool: Db,
  input: { fileName: string; bytes: Uint8Array; name?: string | null; use?: SoundUse; session?: boolean },
  put: ((key: string, body: Uint8Array, contentType: string) => Promise<void>) | null,
): Promise<AddSoundResult> {
  if (input.bytes.byteLength === 0) return { ok: false, reason: "That file is empty." };
  if (input.bytes.byteLength > SOUND_MAX_BYTES) return { ok: false, reason: TOO_BIG };
  const real = sniffSound(input.bytes);
  if (!real) return { ok: false, reason: "That isn't a sound file I can use. Try mp3, m4a, wav or a video." };
  if (!put) return { ok: false, reason: "Storage (R2) isn't set up on the dashboard, so sounds can't be uploaded yet." };
  // An audio-only file under a general mp4 mark keeps the m4a its name says, so the phone plays it as a sound.
  const ext = real === "mp4" && /\.m4a$/i.test(input.fileName.trim()) ? "m4a" : real;
  const key = `sounds/${createHash("sha256").update(input.bytes).digest("hex")}.${ext}`;
  const stem = input.fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
  const name = soundName(input.name ?? "") || soundName(stem) || "Sound";
  const prior = (await pool.query(`select id, archived_at from sounds where r2_key = $1`, [key])).rows[0];
  if (prior && input.session) return prior.archived_at ? { ok: false, reason: "He archived that sound. It stays off." } : { ok: true, id: String(prior.id), already: true };
  let id: string;
  if (prior) {
    id = String(prior.id);
    await pool.query(`update sounds set archived_at = null where id = $1`, [id]);
  } else {
    await put(key, input.bytes, SOUND_CONTENT_TYPE[ext]);
    const ins = await pool.query(`insert into sounds (name, r2_key) values ($1, $2) on conflict (r2_key) do update set archived_at = null returning id`, [name, key]);
    id = String(ins.rows[0].id);
  }
  if (input.use) await setSoundUse(pool, id, { use: input.use });
  return { ok: true, id, already: !!prior };
}

/** His changes to one sound: its name, what it's for, and a note about it. */
export async function changeSound(pool: Db, id: string, v: { name: string; use: string; his: string }): Promise<{ ok: boolean }> {
  if (!isUuid(id) || !isSoundUse(v.use)) return { ok: false };
  const r = await pool.query(`update sounds set name = coalesce(nullif($2, ''), name) where id = $1 and archived_at is null returning id`, [id, soundName(v.name)]);
  if (r.rows.length !== 1) return { ok: false };
  await setSoundUse(pool, id, { use: v.use, his: v.his });
  return { ok: true };
}

/** Archive hides a sound from the picker. The file stays in storage; exports already made keep working. */
export async function archiveSound(pool: Db, id: string): Promise<{ ok: boolean }> {
  if (!isUuid(id)) return { ok: false };
  const r = await pool.query(`update sounds set archived_at = now() where id = $1 and archived_at is null returning id`, [id]);
  return { ok: (r.rows?.length ?? 0) === 1 };
}
