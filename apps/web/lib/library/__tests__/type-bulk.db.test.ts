import { randomUUID } from "node:crypto";
import { previewAutoPick } from "@autopilot/media/src/auto-edit-store.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { restoreVideoTypes, setVideoTypeBulk } from "../sort.js";

/** Real dev DB (DATABASE_URL, migrated through 0021) inside ONE rolled-back transaction. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("bulk Set type (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const ids: string[] = [];
  let usedId = "";
  const state = async () => (await db.query(`select id, video_type, lifecycle, role from media where id = any($1::uuid[]) order by source_path`, [ids])).rows as Array<{ id: string; video_type: string | null; lifecycle: string; role: string }>;
  const pooled = async () => (await previewAutoPick(db as never, { timeZone: "UTC", onlyIds: ids })).poolSize;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 2 });
    db = await pool.connect();
    await db.query("begin");
    for (const k of ["a", "b", "c"]) {
      ids.push((await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type) values ($1, $2, $3, 12, 'ready', 'final', 'new', null) returning id`, [`dbt-type-${run}-${k}`, `/clips/zz${run}-${k}.mp4`, `library/dbt-type-${run}-${k}.mp4`])).rows[0].id);
    }
    usedId = (await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type) values ($1, $2, $3, 12, 'ready', 'final', 'used', null) returning id`, [`dbt-type-${run}-u`, `/clips/zz${run}-u.mp4`, `library/dbt-type-${run}-u.mp4`])).rows[0].id;
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("untyped unsorted clips are not auto-edit sources; after a bulk Workout they are, and lifecycle/role never change", async () => {
    expect(await pooled()).toBe(0);
    const r = await setVideoTypeBulk(db as never, [...ids, usedId], "workout");
    expect(r.changed).toBe(3); // the 'used' clip is left alone
    expect(r.previous.map((p) => p.type)).toEqual([null, null, null]);
    expect((await state()).every((x) => x.video_type === "workout" && x.lifecycle === "new" && x.role === "final")).toBe(true);
    expect((await db.query(`select video_type from media where id = $1`, [usedId])).rows[0].video_type).toBeNull();
    expect(await pooled()).toBe(3);
  });

  it("setting the same type again changes nothing; Yap takes them out of the pool; Undo restores the earlier type", async () => {
    expect((await setVideoTypeBulk(db as never, ids, "workout")).changed).toBe(0);
    const yap = await setVideoTypeBulk(db as never, ids, "yap");
    expect(yap.changed).toBe(3);
    expect(yap.previous.map((p) => p.type)).toEqual(["workout", "workout", "workout"]);
    expect(await pooled()).toBe(0);
    expect(await restoreVideoTypes(db as never, yap.previous)).toBe(3);
    expect(await pooled()).toBe(3);
    const cleared = await setVideoTypeBulk(db as never, ids, null);
    expect(cleared.changed).toBe(3);
    expect(await restoreVideoTypes(db as never, cleared.previous)).toBe(3);
    expect((await state()).every((x) => x.video_type === "workout")).toBe(true);
  });

  it("the Library's No type filter finds exactly the untyped clips", async () => {
    await setVideoTypeBulk(db as never, [ids[0]!], null);
    const { loadLibrary } = await import("../data.js");
    const page = await loadLibrary(db as never, { noType: true, status: "unsorted", limit: 200 });
    const mine = page.clips.filter((c) => ids.includes(c.mediaId)).map((c) => c.mediaId);
    expect(mine).toEqual([ids[0]]);
  });
});
