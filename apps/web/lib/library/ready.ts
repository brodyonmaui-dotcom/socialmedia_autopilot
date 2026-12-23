/**
 * What's really ready (server only + pure helpers). "Ready" means finished: it may go on the calendar. Single sets and
 * other pieces filed as Ready by mistake move to Raw takes: Claude can cut from them, and they never post as they are.
 * Nothing here deletes, schedules or posts.
 */
import { NOT_EXAMPLE_SQL, PENDING_ITEM_STATUSES } from "@autopilot/core";
import { getClipNotes, type ClipNote } from "@autopilot/media/src/cloud-clips.js";
import { changeSettingRow, readSettingRow } from "@autopilot/media/src/settings-row.js";
import { mediaLabel } from "../batches/pg-store.js";
import type { Db } from "./data.js";

/** Clips he looked at and kept in Ready. */
export const READY_KEPT_KEY = "library_ready_kept";
const MAX_KEPT = 2000;

const asIds = (v: unknown): string[] => (Array.isArray((v as { ids?: unknown } | null)?.ids) ? (v as { ids: unknown[] }).ids.filter((x): x is string => typeof x === "string") : []);

/** Finished edits (Claude's or the app's) are finished by definition. */
const MADE_SQL = `exists (select 1 from auto_edits x where x.result_media_id = m.id)`;
const VISIBLE_SQL = `m.status <> 'archived' and coalesce(m.r2_key, '') <> ''
  and not exists (select 1 from media_fixes hf where hf.fixed_media_id = m.id and hf.status in ('queued','running','done','discarded','failed'))
  and not exists (select 1 from media_fixes hk where hk.media_id = m.id and hk.status = 'kept')`;

/**
 * Looks like a piece of a video (one set, one angle), not a finished one. A session's own look at it counts most, then
 * the file name: "set-…", "…-set2", "…-angle1", or a lift with the day at the end ("face-pull-1007"). Pure.
 */
export function looksLikePiece(name: string | null, note?: Pick<ClipNote, "kind"> | null): boolean {
  if (note?.kind === "finished") return false;
  if (note?.kind === "footage") return true;
  const n = (name ?? "").replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "").replace(/[-_ ]fixed$/i, "");
  if (/^(log|vlog|edit|final)\b/i.test(n)) return false;
  return /(^|[-_ ])(set|angle|side)[-_ ]?\d/i.test(n) || /^set[-_ ]/i.test(n) || /^[a-z0-9]+([-_ ][a-z0-9]+)+[-_ ][01]\d[0-3]\d$/i.test(n);
}

export interface ReadyCard {
  mediaId: string;
  label: string;
  hasPoster: boolean;
  durationS: number | null;
  videoType: string | null;
  /** ISO; when it was filmed (or added). */
  at: string;
  /** What Claude saw in it, if it looked. */
  note: string | null;
}
export interface ReadyPass {
  /** Still to look at, oldest first. */
  cards: ReadyCard[];
  /** Everything in Ready that isn't a finished edit. */
  total: number;
  /** The ones that look like single sets, to move in one go. */
  pieces: Array<{ id: string; label: string }>;
}

export async function loadReadyPass(db: Db): Promise<ReadyPass> {
  const [{ rows }, keptRow, notes] = await Promise.all([
    db.query(
      `select m.id, m.source_path, m.duration_s, m.poster_key, m.video_type, coalesce(m.captured_at, m.created_at) as at
         from media m where m.role = 'final' and m.lifecycle = 'ready' and ${NOT_EXAMPLE_SQL("m")} and ${VISIBLE_SQL} and not ${MADE_SQL}
        order by at asc, m.id asc limit 1000`,
    ),
    readSettingRow(db as never, READY_KEPT_KEY),
    getClipNotes(db as never),
  ]);
  const kept = new Set(asIds(keptRow));
  const open = (rows as Array<Record<string, unknown>>).filter((r) => !kept.has(String(r.id)));
  const nameOf = (r: Record<string, unknown>) => (typeof r.source_path === "string" ? r.source_path : null);
  return {
    total: rows.length,
    cards: open.map((r) => {
      const d = Number(r.duration_s);
      return {
        mediaId: String(r.id),
        label: mediaLabel(nameOf(r), String(r.id)),
        hasPoster: !!r.poster_key,
        durationS: r.duration_s != null && Number.isFinite(d) ? d : null,
        videoType: typeof r.video_type === "string" ? r.video_type : null,
        at: new Date(r.at as string).toISOString(),
        note: notes[String(r.id)]?.text ?? null,
      };
    }),
    pieces: open.filter((r) => looksLikePiece(nameOf(r), notes[String(r.id)])).map((r) => ({ id: String(r.id), label: mediaLabel(nameOf(r), String(r.id)) })),
  };
}

/** "Keep in Ready" (or take that back): the clip isn't asked about again. */
export async function keepReady(db: Db, ids: readonly string[], keep = true): Promise<void> {
  await changeSettingRow(db as never, READY_KEPT_KEY, (cur) => {
    const rest = asIds(cur).filter((x) => !ids.includes(x));
    return { value: { ids: keep ? [...rest, ...ids].slice(-MAX_KEPT) : rest }, out: true };
  });
}

/** No post of it is waiting, and none went out. */
const FREE_SQL = `not exists (select 1 from batch_items bi where bi.media_id = m.id and (bi.status in (${PENDING_ITEM_STATUSES.map((s) => `'${s}'`).join(",")}) or bi.status = 'published'))`;

/** Finished → raw take, for clips that are in Ready or unsorted. Returns the ones that moved. A finished edit, an example or a clip on the calendar stays. */
export async function toRawTake(db: Db, ids: readonly string[], o: { onlyReady?: boolean } = {}): Promise<string[]> {
  const { rows } = await db.query(
    `update media m set role = 'raw', lifecycle = 'new', lifecycle_at = now(), updated_at = now()
      where m.id = any($1::uuid[]) and m.role = 'final' and m.lifecycle = any($2::text[]) and ${NOT_EXAMPLE_SQL("m")} and not ${MADE_SQL} and ${FREE_SQL} returning m.id`,
    [ids, o.onlyReady ? ["ready"] : ["ready", "new"]],
  );
  return (rows as Array<{ id: string }>).map((r) => String(r.id));
}

/** A raw take that is a finished video after all: into Ready (also Undo of the move above). */
export async function toReady(db: Db, ids: readonly string[]): Promise<string[]> {
  const { rows } = await db.query(
    `update media m set role = 'final', lifecycle = 'ready', lifecycle_at = now(), updated_at = now()
      where m.id = any($1::uuid[]) and m.role = 'raw' and m.lifecycle = 'new' and ${NOT_EXAMPLE_SQL("m")} and ${FREE_SQL} returning m.id`,
    [ids],
  );
  return (rows as Array<{ id: string }>).map((r) => String(r.id));
}

/** What the clip's own screen says beyond the library row. */
export interface ClipExtras {
  /** A finished edit (Claude's or the app's): there's nothing left to cut from it. */
  made: boolean;
  /** What Claude saw in it. */
  note: string | null;
}
export async function loadClipExtras(db: Db, id: string): Promise<ClipExtras> {
  const [made, notes] = await Promise.all([db.query(`select 1 from auto_edits where result_media_id = $1 limit 1`, [id]), getClipNotes(db as never)]);
  return { made: made.rows.length > 0, note: notes[id]?.text ?? null };
}

/** Clips in Ready he hasn't gone through yet. */
export async function countReadyOpen(db: Db): Promise<number> {
  const { rows } = await db.query(
    `select count(*)::int as n from media m where m.role = 'final' and m.lifecycle = 'ready' and ${NOT_EXAMPLE_SQL("m")} and ${VISIBLE_SQL} and not ${MADE_SQL} and not (m.id::text = any($1::text[]))`,
    [asIds(await readSettingRow(db as never, READY_KEPT_KEY))],
  );
  return Number(rows[0]?.n ?? 0);
}
