/**
 * Studio sounds data layer (server only). List, add (bytes go to R2 `sounds/<sha256>.<ext>` through an injected
 * put, so tests need no storage), archive (sets archived_at; nothing is ever deleted). Nothing here publishes.
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";

export type Db = Pick<Pool, "query">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);

// ---------- Sounds ----------

export const SOUND_MAX_BYTES = 15 * 1024 * 1024;
export const SOUND_EXTS = ["mp3", "m4a", "wav"] as const;
export type SoundExt = (typeof SOUND_EXTS)[number];
export const SOUND_CONTENT_TYPE: Record<SoundExt, string> = { mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav" };
export const SOUND_RIGHTS_NOTE = "Only use audio you own or that's royalty-free: Instagram labels it as original audio.";

export interface SoundRow {
  id: string;
  name: string;
  durationS: number | null;
  createdAt: string;
  archived: boolean;
}

export async function listSounds(pool: Db, opts: { includeArchived?: boolean } = {}): Promise<SoundRow[]> {
  const { rows } = await pool.query(
    `select id, name, duration_s, created_at, archived_at from sounds ${opts.includeArchived ? "" : "where archived_at is null"} order by archived_at nulls first, created_at desc, id desc limit 200`,
  );
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    durationS: r.duration_s == null ? null : Number(r.duration_s),
    createdAt: new Date(r.created_at).toISOString(),
    archived: r.archived_at != null,
  }));
}

/** The file's own bytes must match its extension (a renamed file is refused). */
export function sniffSound(bytes: Uint8Array): SoundExt | null {
  const at = (i: number, s: string) => [...s].every((c, k) => bytes[i + k] === c.charCodeAt(0));
  if (bytes.length >= 12 && at(0, "RIFF") && at(8, "WAVE")) return "wav";
  if (bytes.length >= 12 && at(4, "ftyp")) return "m4a";
  if (bytes.length >= 3 && at(0, "ID3")) return "mp3";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return "mp3";
  return null;
}

export type AddSoundResult = { ok: true; id: string; already: boolean } | { ok: false; reason: string };

/**
 * Validates (mp3/m4a/wav by extension AND content, 1 byte–15 MB), uploads to `sounds/<sha256>.<ext>` and
 * inserts the row. The same file twice is one row (r2_key is unique); re-adding an archived one un-archives it.
 */
export async function addSound(
  pool: Db,
  input: { fileName: string; bytes: Uint8Array; name?: string | null },
  put: ((key: string, body: Uint8Array, contentType: string) => Promise<void>) | null,
): Promise<AddSoundResult> {
  const ext = (/\.([a-z0-9]+)$/i.exec(input.fileName.trim())?.[1] ?? "").toLowerCase();
  if (!(SOUND_EXTS as readonly string[]).includes(ext)) return { ok: false, reason: "Pick an mp3, m4a or wav file." };
  if (input.bytes.byteLength === 0) return { ok: false, reason: "That file is empty." };
  if (input.bytes.byteLength > SOUND_MAX_BYTES) return { ok: false, reason: "That file is over 15 MB." };
  if (sniffSound(input.bytes) !== ext) return { ok: false, reason: `That file isn't a real ${ext} file.` };
  if (!put) return { ok: false, reason: "Storage (R2) isn't set up on the dashboard, so sounds can't be uploaded yet." };
  const hash = createHash("sha256").update(input.bytes).digest("hex");
  const key = `sounds/${hash}.${ext}`;
  const stem = input.fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
  const name = (input.name?.trim() || stem || "Sound").replace(/\s+/g, " ").slice(0, 80);
  const prior = (await pool.query(`select id from sounds where r2_key = $1`, [key])).rows[0];
  if (prior) {
    await pool.query(`update sounds set archived_at = null where id = $1`, [prior.id]);
    return { ok: true, id: String(prior.id), already: true };
  }
  await put(key, input.bytes, SOUND_CONTENT_TYPE[ext as SoundExt]);
  const ins = await pool.query(
    `insert into sounds (name, r2_key) values ($1, $2) on conflict (r2_key) do update set archived_at = null returning id`,
    [name, key],
  );
  return { ok: true, id: String(ins.rows[0].id), already: false };
}

/** Archive hides a sound from the picker. The file stays in storage; exports already made keep working. */
export async function archiveSound(pool: Db, id: string): Promise<{ ok: boolean }> {
  if (!isUuid(id)) return { ok: false };
  const r = await pool.query(`update sounds set archived_at = now() where id = $1 and archived_at is null returning id`, [id]);
  return { ok: (r.rows?.length ?? 0) === 1 };
}
