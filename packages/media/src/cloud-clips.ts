/**
 * What editing sessions know about each video in the library: one line per video, so the next session doesn't have to
 * look at it again. `kind` says what it is good for:
 * - footage: may be cut from;
 * - finished: a finished video of the creator's own. A style source for its format, never cut from;
 * - skip: no use (a duplicate, unusable light, someone else in the way).
 * Style examples get a line too: what there is to learn from them. One settings row; no migration.
 */
import { isCloudTemplate, type CloudTemplate } from "./cloud-rules.js";
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

export const CLOUD_CLIPS_KEY = "cloud_editor_clips";
export const CLIP_KINDS = ["footage", "finished", "skip"] as const;
export type ClipKind = (typeof CLIP_KINDS)[number];
export const isClipKind = (v: unknown): v is ClipKind => (CLIP_KINDS as readonly unknown[]).includes(v);
export const CLIP_NOTE_LIMITS = { count: 3000, chars: 160, perCall: 100 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClipNote {
  kind: ClipKind;
  /** The format a finished video (or an example) shows how to make. */
  format: CloudTemplate | null;
  text: string;
  at: string;
}

const asNotes = (v: unknown): Record<string, ClipNote> => {
  const o = (v as { clips?: unknown } | null)?.clips;
  const out: Record<string, ClipNote> = {};
  if (o && typeof o === "object")
    for (const [id, n] of Object.entries(o as Record<string, any>))
      if (UUID.test(id) && n && isClipKind(n.kind) && typeof n.text === "string") out[id] = { kind: n.kind, format: isCloudTemplate(n.format) ? n.format : null, text: n.text, at: String(n.at ?? "") };
  return out;
};
export async function getClipNotes(db: AutoEditDb): Promise<Record<string, ClipNote>> {
  return asNotes(await readSettingRow(db, CLOUD_CLIPS_KEY));
}

/** Saves one line per video, all or none. `lint` returns the privacy problems of a line (no places). */
export async function saveClipNotes(db: AutoEditDb, raw: unknown, lint: (t: string) => string[] = () => []): Promise<{ ok: true; saved: number } | { ok: false; errors: string[] }> {
  const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown> | null>) : [];
  if (!list.length || list.length > CLIP_NOTE_LIMITS.perCall) return { ok: false, errors: [`Give 1 to ${CLIP_NOTE_LIMITS.perCall} notes.`] };
  const errors: string[] = [];
  const at = new Date().toISOString();
  const next: Record<string, ClipNote> = {};
  for (const n of list) {
    const id = String(n?.id ?? "").toLowerCase();
    const tag = id.slice(0, 8) || "?";
    const text = String(n?.text ?? "").replace(/\s+/g, " ").trim();
    const kind = n?.kind ?? "footage";
    if (!UUID.test(id)) errors.push(`${tag}: that isn't a clip id.`);
    if (!isClipKind(kind)) errors.push(`${tag}: kind is ${CLIP_KINDS.join(", ")}.`);
    if (n?.format != null && !isCloudTemplate(n.format)) errors.push(`${tag}: that format doesn't exist.`);
    if (kind === "finished" && n?.format == null) errors.push(`${tag}: say which format a finished video shows.`);
    if (!text || [...text].length > CLIP_NOTE_LIMITS.chars) errors.push(`${tag}: one line, up to ${CLIP_NOTE_LIMITS.chars} characters.`);
    for (const m of lint(text)) errors.push(`${tag}: ${m}.`);
    if (isClipKind(kind)) next[id] = { kind, format: isCloudTemplate(n?.format) ? n.format : null, text, at };
  }
  const ids = Object.keys(next);
  const found = await db.query(`select id from media where id = any($1::uuid[])`, [ids.filter((i) => UUID.test(i))]);
  const have = new Set((found.rows as Array<{ id: string }>).map((r) => String(r.id)));
  for (const id of ids) if (UUID.test(id) && !have.has(id)) errors.push(`${id.slice(0, 8)}: no such video in the library.`);
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  await changeSettingRow(db, CLOUD_CLIPS_KEY, (cur) => {
    const all = Object.entries({ ...asNotes(cur), ...next });
    // Over the limit: the oldest lines go, never the finished ones (they are the style sources).
    const extra = all.length - CLIP_NOTE_LIMITS.count;
    const old = extra > 0 ? new Set(all.filter(([, n]) => n.kind !== "finished").sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(0, extra).map(([id]) => id)) : new Set<string>();
    return { value: { clips: Object.fromEntries(all.filter(([id]) => !old.has(id))) }, out: true };
  });
  return { ok: true, saved: ids.length };
}

/** A video a session studies before it edits: the creator's own finished one, or an example he picked. */
export interface StyleSource {
  id: string;
  format: string;
  /** His own finished video (it counts more than anyone else's). */
  mine: boolean;
  durationS: number | null;
  /** What there is to learn from it; null = no session has looked at it yet. */
  text: string | null;
}
export async function styleSources(db: AutoEditDb): Promise<StyleSource[]> {
  const notes = await getClipNotes(db);
  const finished = Object.keys(notes).filter((id) => notes[id]!.kind === "finished");
  const { rows } = await db.query(
    `select id, example_for, duration_s from media
      where coalesce(r2_key, '') <> '' and (example_for is not null or (id = any($1::uuid[]) and lifecycle <> 'archived' and status <> 'archived'))
      order by (example_for is null) desc, coalesce(captured_at, created_at) desc, id limit 120`,
    [finished],
  );
  return (rows as Array<{ id: string; example_for: string | null; duration_s: unknown }>).map((r) => {
    const n = notes[String(r.id)];
    const d = Number(r.duration_s);
    return { id: String(r.id), format: r.example_for ?? n!.format!, mine: r.example_for == null, durationS: r.duration_s != null && Number.isFinite(d) ? Math.round(d * 10) / 10 : null, text: n?.text ?? null };
  });
}
