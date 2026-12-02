// Small helpers shared by the worker's media jobs (media-ingest, media-fingerprint, studio-render).
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export type { MediaStorage } from "@autopilot/media";

/** One open 'config' alert per message (same not-exists dedupe as the outbox's config alert). */
export async function raiseMediaConfigAlert(db: Queryable, message: string, now: Date = new Date()): Promise<boolean> {
  const { rows } = await db.query(
    `insert into alerts (kind, batch_item_id, platform, message, created_at)
     select 'config', null, 'all', $1, $2
      where not exists (select 1 from alerts where kind = 'config' and acknowledged_at is null and message = $1)
     returning id`,
    [message, now.toISOString()],
  );
  return rows.length === 1;
}
