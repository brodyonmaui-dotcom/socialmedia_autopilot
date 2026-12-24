import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { archivedFiles, autoRemoveOn, removeArchivedFiles, setAutoRemove } from "@autopilot/media/src/archive-clean.js";
import { addAsk, CLOUD_QUEUE_KEY } from "@autopilot/media/src/cloud-queue.js";

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("archived videos leave storage (db, rolled back)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const media = async (o: { lifecycle?: string; days?: number; example?: string; key?: string } = {}) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, lifecycle_at, example_for)
           values ($1, 'a.mp4', $2, 20, 'ready', 'final', $3, now() - make_interval(days => $4::int), $5) returning id`,
          [`arch-${randomUUID()}`, o.key ?? `library/${randomUUID()}.mp4`, o.lifecycle ?? "archived", o.days ?? 30, o.example ?? null],
        )
      ).rows[0].id,
    );
  const edit = async (sources: string[], o: { status?: string; result?: string; replaces?: string } = {}) =>
    String(
      (
        await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, replaces) values ('workout', $1, '{}', 1, $2, $3, $4) returning id`, [
          sources,
          o.status ?? "done",
          o.result ?? null,
          o.replaces ?? null,
        ])
      ).rows[0].id,
    );
  const key = async (id: string) => (await db.query(`select r2_key from media where id = $1`, [id])).rows[0].r2_key as string | null;
  const ids = async (o?: Parameters<typeof archivedFiles>[1]) => (await archivedFiles(db, o)).map((f) => f.id);
  const gone: string[] = [];
  const storage = { deleteObject: async (k: string) => void gone.push(k) };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
  });
  beforeEach(async () => {
    await db.query("rollback").catch(() => {});
    await db.query("begin");
    // Only this file's clips count.
    await db.query(`update media set lifecycle_at = now() + interval '1 year' where lifecycle = 'archived'`);
    await db.query(`delete from settings where key = any($1)`, [[CLOUD_QUEUE_KEY, "library_auto_remove"]]);
    gone.length = 0;
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("takes the archived ones, and only their files: the row stays", async () => {
    const a = await media();
    const ready = await media({ lifecycle: "ready" });
    const posted = await media({ lifecycle: "posted" });
    const k = await key(a);
    expect(await removeArchivedFiles(db, storage)).toEqual({ removed: 1, failed: 0 });
    expect(gone).toEqual([k]);
    expect(await key(a)).toBeNull();
    expect(await key(ready)).not.toBeNull();
    expect(await key(posted)).not.toBeNull();
    expect(await removeArchivedFiles(db, storage)).toEqual({ removed: 0, failed: 0 });
  });

  it("leaves style examples, and anything stored elsewhere", async () => {
    await media({ example: "gym-edit" });
    await media({ key: "sounds/x.mp4" });
    expect(await ids()).toEqual([]);
  });

  it("by itself only after a week", async () => {
    await media({ days: 6 });
    const old = await media({ days: 8 });
    expect(await ids({ olderThanDays: 7 })).toEqual([old]);
    expect(await ids()).toHaveLength(2);
  });

  it.each(["review", "ready", "scheduled"])("keeps the footage of an edit that is %s, until it's posted", async (at) => {
    const src = await media();
    const made = await media({ lifecycle: at });
    await edit([src], { result: made });
    expect(await ids()).toEqual([]);
    await db.query(`update media set lifecycle = 'posted' where id = $1`, [made]);
    expect(await ids()).toEqual([src]);
  });

  it("keeps the footage of an edit in the making, and a video that's being redone", async () => {
    const src = await media();
    await edit([src], { status: "running" });
    const old = await media();
    const first = await edit([await media({ lifecycle: "used" })], { result: old });
    await edit([await media({ lifecycle: "used" })], { status: "queued", replaces: first });
    expect(await ids()).toEqual([]);
  });

  it("keeps a clip Claude was asked to use", async () => {
    const asked = await media({ lifecycle: "ready" });
    const r = await addAsk(db, { style: "gym-edit", words: "this one", clipIds: [asked] });
    expect(r.ok).toBe(true);
    await db.query(`update media set lifecycle = 'archived', lifecycle_at = now() where id = $1`, [asked]);
    expect(await ids()).toEqual([]);
  });

  it("storage says no: the clip keeps its file for the next round", async () => {
    const a = await media();
    const k = await key(a);
    expect(await removeArchivedFiles(db, { deleteObject: async () => Promise.reject(new Error("no")) })).toEqual({ removed: 0, failed: 1 });
    expect(await key(a)).toBe(k);
    expect(await ids()).toEqual([a]);
  });

  it("one brought back while it works stays", async () => {
    const [a, b] = [await media({ days: 40 }), await media({ days: 30 })];
    const bring = { deleteObject: async (k: string) => void gone.push(k) };
    const spy = {
      query: async (sql: string, p?: unknown[]) => {
        if (sql.startsWith("update media m set r2_key = null") && p?.[1] === b) await db.query(`update media set lifecycle = 'new' where id = $1`, [b]);
        return db.query(sql, p);
      },
    };
    expect(await removeArchivedFiles(spy, bring)).toEqual({ removed: 1, failed: 0 });
    expect(await key(a)).toBeNull();
    expect(await key(b)).not.toBeNull();
  });

  it("happens by itself only once he has said so", async () => {
    expect(await autoRemoveOn(db)).toBe(false);
    await setAutoRemove(db, true);
    expect(await autoRemoveOn(db)).toBe(true);
  });
});
