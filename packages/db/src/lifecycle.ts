import {
  NOT_EXAMPLE_SQL,
  applyLifecycleEvent,
  isLifecycle,
  isMediaRole,
  type ClipFacts,
  type Lifecycle,
  type LifecycleEvent,
  type MediaRole,
} from "@autopilot/core";
import type { Queryable } from "./auth-admin.js";

/**
 * Clip lifecycle, the db side (migration 0019). The calendar side (scheduled / posted / used) is kept by triggers;
 * this file is for reads (SQL fragments every picker uses) and the creator's own taps (File away, Undo, Approve),
 * which go through the pure rules in packages/core/src/lifecycle.ts.
 */

/**
 * A finished clip that may get a new pending post (same rule as the database guards and isSchedulable). F33: never a
 * style example (another creator's video; NOT_EXAMPLE_SQL, guard 0023).
 */
export const SCHEDULABLE_SQL = (alias = "m") => `(${alias}.role = 'final' and ${alias}.lifecycle in ('new','ready','scheduled') and ${NOT_EXAMPLE_SQL(alias)})`;

/** Automatic pickers: only clips the creator marked ready (isAutoPickable), never a style example. */
export const AUTO_PICKABLE_SQL = (alias = "m") => `(${alias}.role = 'final' and ${alias}.lifecycle = 'ready' and ${NOT_EXAMPLE_SQL(alias)})`;

export { NOT_EXAMPLE_SQL };

/** The database guard refused a pending post for a posted / used / archived / raw clip (SQLSTATE AP001). */
export function isClipLockedError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "AP001";
}

export const CLIP_LOCKED_MESSAGE = "That clip is already posted, archived, a raw take or a style example, so it can't go on the calendar.";

/** Pending / went-out facts per clip, from its calendar items (same predicates as media_lifecycle_sync). */
export const CLIP_FACTS_SQL = `select m.id, m.role, m.lifecycle, (m.lifecycle = 'archived' and m.r2_key is null and ${NOT_EXAMPLE_SQL("m")}) as removed,
       exists (select 1 from batch_items bi where bi.media_id = m.id and bi.status in ('draft','approved','queued','publishing','unknown','failed')) as pending,
       exists (select 1 from batch_items bi where bi.media_id = m.id and (bi.status = 'published' or (bi.status = 'rejected' and
         (select e.detail->>'reason' from batch_item_events e where e.batch_item_id = bi.id and e.kind = 'reject' order by e.at desc, e.id desc limit 1) = 'already-posted'))) as went_out
  from media m`;

export async function loadClipFacts(db: Queryable, mediaIds: readonly string[]): Promise<Map<string, ClipFacts>> {
  const out = new Map<string, ClipFacts>();
  if (mediaIds.length === 0) return out;
  const { rows } = await db.query(`${CLIP_FACTS_SQL} where m.id = any($1::uuid[])`, [[...new Set(mediaIds)]]);
  for (const r of rows as Array<Record<string, unknown>>) {
    const role = isMediaRole(r.role) ? r.role : "final";
    const lifecycle = isLifecycle(r.lifecycle) ? r.lifecycle : "new";
    out.set(String(r.id), { role, lifecycle, pending: r.pending === true, wentOut: r.went_out === true, ...(r.removed === true ? { removed: true } : {}) });
  }
  return out;
}

export type LifecycleChange =
  | { mediaId: string; ok: true; from: Lifecycle; to: Lifecycle; changed: boolean }
  | { mediaId: string; ok: false; reason: string };

/**
 * The creator's tap on one or more clips (Sort your library, bulk select, Review's Approve). Each clip is checked
 * with the pure rules against fresh facts and updated only if it still has the lifecycle it was checked at (no
 * lost update against a concurrent calendar change). Returns one result per requested id, in order.
 */
export async function applyCreatorLifecycle(db: Queryable, mediaIds: readonly string[], event: LifecycleEvent, now: Date = new Date()): Promise<LifecycleChange[]> {
  const facts = await loadClipFacts(db, mediaIds);
  const out: LifecycleChange[] = [];
  for (const mediaId of mediaIds) {
    const f = facts.get(mediaId);
    if (!f) {
      out.push({ mediaId, ok: false, reason: "That clip isn't in the library." });
      continue;
    }
    const r = applyLifecycleEvent(f, event);
    if (!r.ok) {
      out.push({ mediaId, ok: false, reason: r.reason });
      continue;
    }
    if (r.changed) {
      const upd = await db.query(
        `update media set lifecycle = $2, lifecycle_at = $4, updated_at = $4 where id = $1 and lifecycle = $3 and ($3 <> 'archived' or r2_key is not null or example_for is not null)
            and not exists (select 1 from batch_items bi where bi.media_id = media.id and bi.status in ('draft','approved','queued','publishing','unknown','failed'))
          returning id`,
        [mediaId, r.lifecycle, f.lifecycle, now.toISOString()],
      );
      if (upd.rows.length !== 1) {
        out.push({ mediaId, ok: false, reason: "It changed meanwhile (it may have just gone on the calendar). Reload and try again." });
        continue;
      }
    }
    out.push({ mediaId, ok: true, from: f.lifecycle, to: r.lifecycle, changed: r.changed });
  }
  return out;
}

/** Role and lifecycle of one clip (null when it doesn't exist). */
export async function clipLifecycle(db: Queryable, mediaId: string): Promise<{ role: MediaRole; lifecycle: Lifecycle } | null> {
  const f = (await loadClipFacts(db, [mediaId])).get(mediaId);
  return f ? { role: f.role, lifecycle: f.lifecycle } : null;
}
