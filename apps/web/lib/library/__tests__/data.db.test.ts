import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keptFixCopyOf, loadClipUses, loadLibrary, loadLibraryCounts } from "../data.js";

/**
 * Real dev DB (DATABASE_URL, migrated through 0014). Everything runs in ONE transaction that is rolled back,
 * so no fixture survives. Fixture clips carry a per-run tag in their source path; assertions only look at them.
 */
const url = process.env.DATABASE_URL;

const qaV2 = (issues: object[]) => ({ version: 2, issues, warnings: [], probe: { durationS: 12 } });
const FROZEN = { code: "frozen-tail", severity: "fix", fixable: true, detail: "The last 3 seconds are a frozen frame. Fix it trims them off.", segments: [{ start: 9, end: 12 }] };
const QUIET = { code: "loudness", severity: "fix", fixable: true, detail: "The sound is much quieter than normal. Fix it raises it to the usual level." };
const STILL = { code: "frozen-middle", severity: "fix", fixable: false, detail: "Mostly a still image. Re-export it." };
const NOSOUND = { code: "no-sound", severity: "info", fixable: false, detail: "No sound yet." };

describe.skipIf(!url)("library data layer (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const id: Record<string, string> = {};

  const media = async (key: string, qa: unknown, extra: { derivedFrom?: string } = {}) => {
    const r = await db.query(
      `insert into media (content_hash, source_path, r2_key, duration_s, pillar, status, qa, derived_from, poster_key, created_at)
       values ($1, $2, $3, 12, 'gym', 'ready', $4::jsonb, $5, $6, now() - ($7 || ' seconds')::interval) returning id`,
      [`dbt-lib-${run}-${key}`, `/clips/${run}-${key}.mp4`, `library/dbt-${run}-${key}.mp4`, qa === null ? null : JSON.stringify(qa), extra.derivedFrom ?? null, key === "frozen" ? "demo/x.jpg" : null, String(Object.keys(id).length)],
    );
    id[key] = r.rows[0].id;
    return id[key]!;
  };
  const mine = <T extends { mediaId: string }>(xs: T[]) => xs.filter((x) => Object.values(id).includes(x.mediaId));

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await media("frozen", qaV2([FROZEN, NOSOUND]));
    await media("quiet", qaV2([QUIET]));
    await media("still", qaV2([STILL]));
    await media("clean", qaV2([NOSOUND]));
    await media("legacy", { warnings: ["3 frozen-frame segment(s)", "effectively silent (-60.0 LUFS)"] });
  });

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("hidden clips: a fixed copy waiting for a decision (or rejected) and an original whose fix was kept stay out of the library", async () => {
    const fixed = await media("frozen-fixed", qaV2([NOSOUND]), { derivedFrom: id.frozen });
    const fixRow = (m: string, status: string, fixedId: string | null) =>
      db.query("insert into media_fixes (media_id, ops, status, fixed_media_id) values ($1, '{trim}', $2, $3)", [m, status, fixedId]);
    const shown = async () => mine((await loadLibrary(db, { q: run })).clips).map((c) => c.mediaId);

    await fixRow(id.frozen!, "done", fixed); // undecided: the original shows, the copy is hidden
    let lib = await shown();
    expect(lib).toContain(id.frozen);
    expect(lib).not.toContain(fixed);

    await db.query("update media_fixes set status = 'kept' where media_id = $1", [id.frozen]); // kept: the copy shows, the original is hidden
    lib = await shown();
    expect(lib).toContain(fixed);
    expect(lib).not.toContain(id.frozen);

    await db.query("update media_fixes set status = 'discarded' where media_id = $1", [id.frozen]); // discarded: the copy is hidden again
    lib = await shown();
    expect(lib).toContain(id.frozen);
    expect(lib).not.toContain(fixed);
    expect((await db.query("select count(*)::int n from media where id = $1", [id.frozen])).rows[0].n).toBe(1); // nothing deleted
  });

  it("loadLibrary: tags from info issues (legacy too), used-in count, focus first, tag filter, paging", async () => {
    const page = await loadLibrary(db, { q: run, focus: id.clean });
    const clips = mine(page.clips);
    expect(clips[0]).toMatchObject({ mediaId: id.clean, focused: true, tags: [{ code: "no-sound", label: "No sound yet" }] });
    expect(clips.filter((c) => c.mediaId === id.clean)).toHaveLength(1);
    const legacy = clips.find((c) => c.mediaId === id.legacy)!;
    expect(legacy.flagged).toBe(0);
    expect(legacy.tags.map((t) => t.code)).toEqual(["recheck", "no-sound"]);
    expect(mine((await loadLibrary(db, { q: run, tag: "recheck" })).clips).map((c) => c.mediaId)).toEqual([id.legacy]);

    const p1 = await loadLibrary(db, { q: run, limit: 2 });
    expect(p1.clips).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await loadLibrary(db, { q: run, limit: 2, cursor: p1.nextCursor });
    expect(p2.clips.map((c) => c.mediaId).some((m) => p1.clips.some((c) => c.mediaId === m))).toBe(false);
  });

  it("loadClipUses: upcoming soonest first, then untimed, then past newest first; rejected never; capped", async () => {
    const clip = await media("uses", qaV2([]));
    const batch = (await db.query("insert into batches (week_start, status) values ('2099-07-06', 'draft') returning id")).rows[0].id;
    const now = new Date("2099-07-08T12:00:00Z");
    const add = (platform: string, at: string | null, status: string) =>
      db.query("insert into batch_items (batch_id, media_id, platform, caption, status, scheduled_for) values ($1, $2, $3, 'x', $4, $5)", [batch, clip, platform, status, at]);
    await add("instagram", "2099-07-10T18:00:00Z", "approved");
    await add("youtube", "2099-07-09T08:00:00Z", "draft");
    await add("tiktok", null, "draft");
    await add("snapchat", "2099-07-06T08:00:00Z", "published");
    await add("instagram", "2099-07-07T08:00:00Z", "published");
    await add("tiktok", "2099-07-09T09:00:00Z", "rejected");

    const uses = await loadClipUses(db, clip, now);
    expect(uses.map((u) => [u.platform, u.scheduledFor?.toISOString() ?? null, u.status])).toEqual([
      ["youtube", "2099-07-09T08:00:00.000Z", "draft"],
      ["instagram", "2099-07-10T18:00:00.000Z", "approved"],
      ["tiktok", null, "draft"],
      ["instagram", "2099-07-07T08:00:00.000Z", "published"],
      ["snapchat", "2099-07-06T08:00:00.000Z", "published"],
    ]);
    expect(await loadClipUses(db, clip, now, 2)).toHaveLength(2);
    expect(await loadClipUses(db, "not-a-uuid", now)).toEqual([]);
    expect(mine((await loadLibrary(db, { q: `${run}-uses` })).clips)[0]!.usedIn).toBe(5);
  });

  it("search: finds a clip by the name of an upload that turned out to be a duplicate of it, in every chip (an archived style example too)", async () => {
    const ex = await media("orig", qaV2([]));
    await db.query(`update media set role = 'final', lifecycle = 'archived', status = 'archived', example_for = 'workout' where id = $1`, [ex]);
    await db.query(
      `insert into uploads (original_name, size_bytes, content_type, r2_key, status, media_id) values ($1, 10, 'video/mp4', $2, 'duplicate', $3)`,
      [`${run}-saved-from-phone.mov`, `incoming/dbt-${run}-dup`, ex],
    );
    const found = async (q: string, status?: "all" | "examples" | "ready") => mine((await loadLibrary(db, { q, status })).clips).map((c) => c.mediaId);
    expect(await found(`${run}-saved-from`, "all")).toEqual([ex]); // the upload's name, not the clip's
    expect(await found(`${run}-orig`, "all")).toEqual([ex]); // the clip's own name still works
    expect(await found(`${run}-saved-from`, "examples")).toEqual([ex]);
    expect(await found(`${run}-saved-from`, "ready")).toEqual([]); // a style example is never Ready footage
    expect(await loadLibraryCounts(db, { q: `${run}-saved-from` })).toMatchObject({ examples: 1, archived: 1, ready: 0, unsorted: 0, all: 1 });
    expect(await found(`${run}-nothing-like-it`, "all")).toEqual([]);
  });

  it("keptFixCopyOf: a link to an original whose touch-up fix was kept resolves to the kept copy; anything else to null", async () => {
    const orig = await media("kept-orig", qaV2([]));
    const copy = await media("kept-copy", qaV2([]));
    await db.query("insert into media_fixes (media_id, ops, status, fixed_media_id, finished_at) values ($1, '{trim}', 'kept', $2, now())", [orig, copy]);
    expect(await keptFixCopyOf(db, orig)).toBe(copy);
    expect(await keptFixCopyOf(db, copy)).toBeNull();
    expect(await keptFixCopyOf(db, "not-a-uuid")).toBeNull();
    // The Library shows the copy, not the original.
    expect(mine((await loadLibrary(db, { q: `${run}-kept`, status: "all" })).clips).map((c) => c.mediaId)).toEqual([copy]);
  });

  it("Raw takes chip: raw takes waiting to be edited only, not archived ones or style examples uploaded as Raw", async () => {
    const take = await media("raw-take", qaV2([]));
    const ex = await media("raw-example", qaV2([]));
    const old = await media("raw-archived", qaV2([]));
    await db.query(`update media set role = 'raw', lifecycle = 'new' where id = $1`, [take]);
    await db.query(`update media set role = 'raw', lifecycle = 'archived', example_for = 'split-breakdown' where id = $1`, [ex]);
    await db.query(`update media set role = 'raw', lifecycle = 'archived' where id = $1`, [old]);
    const inChip = async (status: "raw" | "examples" | "archived") => mine((await loadLibrary(db, { q: `${run}-raw-`, status })).clips).map((c) => c.mediaId).sort();
    expect(await inChip("raw")).toEqual([take]);
    expect(await inChip("examples")).toEqual([ex]);
    expect(await inChip("archived")).toEqual([ex, old].sort());
    expect(await loadLibraryCounts(db, { q: `${run}-raw-` })).toMatchObject({ raw: 1, examples: 1, archived: 2, all: 3 });
  });
});
