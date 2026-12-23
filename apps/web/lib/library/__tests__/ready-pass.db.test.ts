import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countReadyOpen, keepReady, loadClipExtras, loadReadyPass, looksLikePiece, toRawTake, toReady } from "../ready.js";

describe("what looks like a piece of a video", () => {
  it("single sets, angles and dated lifts do; finished logs and plain names don't; Claude's own look counts more", () => {
    for (const n of ["set-slow-curl-fixed.mp4", "weighted-dips-set1-0921-fixed.mp4", "row-angle2.mp4", "face-pull-1007.mp4", "a/b/split-squat-side2.MP4"]) expect(looksLikePiece(n), n).toBe(true);
    for (const n of ["log-11.17-leg-day-fixed.mp4", "Pull Day w Voiceover.mp4", "sunset.mp4", "offset-3.mp4", "7EF71FE2-F68E.MP4", null]) expect(looksLikePiece(n), String(n)).toBe(false);
    expect(looksLikePiece("set-1.mp4", { kind: "finished" })).toBe(false);
    expect(looksLikePiece("whatever.mp4", { kind: "footage" })).toBe(true);
  });
});

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("going through Ready (db, rolled back)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const media = async (o: { name?: string; role?: string; lifecycle?: string; example?: string } = {}) =>
    (
      await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, example_for) values ($1, $2, $3, 20, 'ready', $4, $5, $6) returning id`, [
        `ready-${randomUUID()}`,
        o.name ?? `clip-${randomUUID().slice(0, 6)}.mp4`,
        `library/${randomUUID()}.mp4`,
        o.role ?? "final",
        o.lifecycle ?? "ready",
        o.example ?? null,
      ])
    ).rows[0].id as string;
  const at = async (id: string) => (await db.query(`select role, lifecycle from media where id = $1`, [id])).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from settings where key in ('library_ready_kept', 'cloud_editor_clips')");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("lists what's in Ready until he has decided; finished edits and examples are left out", async () => {
    const before = await countReadyOpen(db);
    const set = await media({ name: "curl-set2.mp4" });
    const log = await media({ name: "log-leg-day.mp4" });
    const made = await media();
    await db.query(`insert into auto_edits (video_type, status, origin, template, source_ids, style, seed, result_media_id) values ('workout', 'done', 'cloud', 'gym-edit', array[$1::uuid], '{}'::jsonb, 1, $2)`, [set, made]);
    await media({ lifecycle: "new" });
    const p = await loadReadyPass(db);
    const ids = p.cards.map((c) => c.mediaId);
    expect(ids).toEqual(expect.arrayContaining([set, log]));
    expect(ids).not.toContain(made);
    expect(p.pieces.map((x) => x.id)).toContain(set);
    expect(p.pieces.map((x) => x.id)).not.toContain(log);
    expect(await countReadyOpen(db)).toBe(before + 2);
    await keepReady(db, [log]);
    expect((await loadReadyPass(db)).cards.map((c) => c.mediaId)).not.toContain(log);
    expect(await countReadyOpen(db)).toBe(before + 1);
    await keepReady(db, [log], false);
    expect(await countReadyOpen(db)).toBe(before + 2);
    expect(await loadClipExtras(db, made)).toEqual({ made: true, note: null });
  });

  it("a raw take leaves Ready and comes back; examples, archived clips and ones on the calendar stay where they are", async () => {
    const [a, fresh, gone, example] = [await media(), await media({ lifecycle: "new" }), await media({ lifecycle: "archived" }), await media({ example: "gym-edit" })];
    const planned = await media();
    const batch = (await db.query(`insert into batches (week_start, status) values ('2019-01-07', 'draft') returning id`)).rows[0].id;
    await db.query(`insert into batch_items (batch_id, media_id, platform, status, idempotency_key) values ($1, $2, 'instagram', 'draft', $3)`, [batch, planned, randomUUID()]);
    await db.query(`update media set lifecycle = 'ready' where id = $1`, [planned]); // even if its place were out of step
    expect((await toRawTake(db, [a, fresh, gone, example, planned])).sort()).toEqual([a, fresh].sort());
    expect(await at(a)).toEqual({ role: "raw", lifecycle: "new" });
    expect(await toReady(db, [a, gone])).toEqual([a]);
    expect(await at(a)).toEqual({ role: "final", lifecycle: "ready" });
    expect(await toRawTake(db, [await media({ lifecycle: "new" })], { onlyReady: true })).toEqual([]);
  });
});
