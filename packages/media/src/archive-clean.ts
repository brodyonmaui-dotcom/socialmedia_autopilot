/**
 * Archived videos leave storage: the creator keeps his own copies, so a clip he archived only takes up room here.
 * The library row stays (its hash, fingerprint, numbers and small poster), so a repeat is still recognised, but it has no
 * file any more: r2_key null is what every picker, editor and post already reads as "nothing to use".
 * No node:* imports: the web's button and the worker's daily tick share it.
 *
 * Never removed: a style example, a clip with a post that still has to go out, a clip Claude was asked to use, and the
 * footage of an edit that is still being made, waiting in Review, ready or on the calendar (it can be sent back).
 */
import { NOT_EXAMPLE_SQL, PENDING_ITEM_STATUSES } from "@autopilot/core";
import { getCloudQueue } from "./cloud-queue.js";
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

/** Long enough to notice a mistaken Archive. */
export const KEEP_ARCHIVED_DAYS = 7;
/** Set by the creator's first "Remove them now": from then on it happens by itself. */
export const AUTO_REMOVE_KEY = "library_auto_remove";

const PENDING = PENDING_ITEM_STATUSES.map((s) => `'${s}'`).join(",");
const OPEN_EDIT = `('queued','running')`;
/** Clip `m` may lose its file. $1 = clips Claude was asked to use. */
const REMOVABLE_SQL = `m.lifecycle = 'archived' and m.r2_key like 'library/%' and ${NOT_EXAMPLE_SQL("m")} and m.id <> all($1::uuid[])
  and not exists (select 1 from batch_items bi where bi.media_id = m.id and bi.status in (${PENDING}))
  and not exists (select 1 from media_edits me where me.status in ${OPEN_EDIT} and (me.source_media_id = m.id or me.result_media_id = m.id))
  and not exists (select 1 from auto_edits a left join media r on r.id = a.result_media_id
                   where a.source_ids @> array[m.id] and (a.status in ${OPEN_EDIT} or r.lifecycle in ('review','ready','scheduled')))
  and not exists (select 1 from auto_edits a join auto_edits x on x.replaces = a.id where a.result_media_id = m.id and x.status in ${OPEN_EDIT})`;

export interface ArchivedFile {
  id: string;
  key: string;
}

async function askedFor(db: AutoEditDb): Promise<string[]> {
  const q = await getCloudQueue(db);
  return q.asks.filter((a) => !a.gone && a.editIds.length === 0).flatMap((a) => [...a.clipIds, ...(a.part ? [a.part.mediaId] : [])]);
}

/** The archived clips whose file can go, oldest first. `olderThanDays` = archived at least that long. */
export async function archivedFiles(db: AutoEditDb, o: { olderThanDays?: number; limit?: number } = {}): Promise<ArchivedFile[]> {
  const { rows } = await db.query(
    `select m.id, m.r2_key from media m where ${REMOVABLE_SQL} and coalesce(m.lifecycle_at, m.updated_at) <= now() - make_interval(days => $2::int)
      order by coalesce(m.lifecycle_at, m.updated_at), m.id limit $3`,
    [await askedFor(db), o.olderThanDays ?? 0, o.limit ?? 5000],
  );
  return (rows as Array<{ id: string; r2_key: string }>).map((r) => ({ id: String(r.id), key: r.r2_key }));
}

/** Removed at once: storage takes these side by side. */
const AT_ONCE = 6;

/**
 * Takes the files out of storage. Each clip is checked again in the statement that lets go of its file, so one that was
 * brought back or asked for a moment ago stays. The row lets go first: it never points at a file that isn't there. When
 * storage refuses, the row gets its file back and the next round tries again.
 */
export async function removeArchivedFiles(
  db: AutoEditDb,
  storage: { deleteObject(key: string): Promise<void> },
  o: { olderThanDays?: number; limit?: number } = {},
): Promise<{ removed: number; failed: number }> {
  const files = await archivedFiles(db, o);
  const out = { removed: 0, failed: 0 };
  let next = 0;
  const lane = async () => {
    for (let f = files[next++]; f; f = files[next++]) {
      const letGo = await db.query(`update media m set r2_key = null, updated_at = now() where m.id = $2 and m.r2_key = $3 and ${REMOVABLE_SQL} returning m.id`, [await askedFor(db), f.id, f.key]);
      if (letGo.rows.length === 0) continue;
      try {
        await storage.deleteObject(f.key);
        out.removed++;
      } catch {
        await db.query(`update media set r2_key = $2 where id = $1 and r2_key is null`, [f.id, f.key]);
        out.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, files.length) }, lane));
  return out;
}

export const autoRemoveOn = async (db: AutoEditDb): Promise<boolean> => (await readSettingRow(db, AUTO_REMOVE_KEY)) === true;
export const setAutoRemove = (db: AutoEditDb, on: boolean) => changeSettingRow(db, AUTO_REMOVE_KEY, () => ({ value: on, out: true }));
