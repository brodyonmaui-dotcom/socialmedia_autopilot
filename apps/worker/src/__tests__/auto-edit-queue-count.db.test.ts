import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoEditQueueCount, runAutoEditPlanOnce } from "../jobs/auto-edit.js";

/**
 * What the 03:30 top-up counts as "waiting" (2026-12-09). On the VPS 150 Ready videos that no editor made (imported
 * or uploaded finished videos) kept the count above auto_edit_min_queue, so the top-up skipped every night. Now only
 * Review, Ready videos an editor made and edits in the queue count. Each test runs in a rolled-back transaction, scoped
 * to its own rows, so other db test files never change its numbers.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("autoEditQueueCount (db)", () => {
  let pool: pg.Pool;
  const run = randomUUID().slice(0, 8);
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });

  async function inTx<T>(f: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("begin");
      return await f(db);
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
  let n = 0;
  async function video(db: pg.PoolClient, o: { role?: string; lifecycle: string; status?: string; edited?: "auto" | "reel" }): Promise<string> {
    const tag = `dbt-qc-${run}-${n++}`;
    const id = String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
           values ($1, $2, $3, 12, $4, $5, $6, 'workout', '2033-03-01T10:00:00Z') returning id`,
          [tag, `${tag}.MOV`, `library/${tag}.mp4`, o.status ?? "ready", o.role ?? "final", o.lifecycle],
        )
      ).rows[0].id,
    );
    if (o.edited) {
      const src = String(
        (
          await db.query(
            `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
             values ($1, $2, $3, 12, 'ready', 'raw', 'used', 'workout', '2033-03-01T09:00:00Z') returning id`,
            [`${tag}-src`, `${tag}-src.MOV`, `library/${tag}-src.mp4`],
          )
        ).rows[0].id,
      );
      await db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ($1, $2, '{}'::jsonb, 'done', $3)`, [o.edited, src, id]);
    }
    return id;
  }

  it("counts Review, editor-made Ready and queued edits; not uploaded/imported Ready videos, archived ones or raw clips", async () => {
    await inTx(async (db) => {
      const imported = await Promise.all(Array.from({ length: 5 }, () => video(db, { lifecycle: "ready" })));
      const review = await video(db, { lifecycle: "review", edited: "auto" });
      const readyAuto = await video(db, { lifecycle: "ready", edited: "auto" });
      const readyStudio = await video(db, { lifecycle: "ready", edited: "reel" });
      const gone = await video(db, { lifecycle: "review", status: "archived", edited: "auto" });
      const raw = await video(db, { role: "raw", lifecycle: "new" });
      const scope = [...imported, review, readyAuto, readyStudio, gone, raw];
      expect(await autoEditQueueCount(db, imported)).toBe(0);
      expect(await autoEditQueueCount(db, scope)).toBe(3);
      await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, origin) values ('workout', $1::uuid[], '{}'::jsonb, 1, 'queued', 'top-up')`, [[raw]]);
      await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, origin) values ('workout', $1::uuid[], '{}'::jsonb, 2, 'failed', 'top-up')`, [[raw]]);
      expect(await autoEditQueueCount(db, scope)).toBe(4);
    });
  });

  it("the top-up skips on that count: 150 imported Ready videos no longer stop it", async () => {
    await inTx(async (db) => {
      await db.query(`insert into settings (key, value) values ('auto_edit_min_queue', '6'::jsonb) on conflict (key) do update set value = excluded.value`);
      const imported = await Promise.all(Array.from({ length: 150 }, () => video(db, { lifecycle: "ready" })));
      const have = await autoEditQueueCount(db, imported);
      expect(have).toBe(0);
      // The same gate the job applies, with this file's own count (the job reads the whole table, shared with other files).
      expect(await runAutoEditPlanOnce(db, { onlyIds: imported, timeZone: "UTC", have })).not.toMatchObject({ skipped: "enough" });
      expect(await runAutoEditPlanOnce(db, { onlyIds: imported, timeZone: "UTC", have: 6 })).toMatchObject({ skipped: "enough" });
    });
  });
});
