import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: additive (two nullable columns, one unique index, a guard trigger),
// re-runnable, never destructive. Plus, with DATABASE_URL, the guard itself on the real schema.
const raw = readFileSync(new URL("../../migrations/0021_ig_catchup.sql", import.meta.url), "utf8");
const sql = raw
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .replace(/\s+/g, " ")
  .toLowerCase();

describe("migration 0021_ig_catchup", () => {
  it("adds media.source and media.ig_media_id (nullable, guarded) and a unique index on ig_media_id", () => {
    expect(sql).toContain("alter table media add column if not exists source text;");
    expect(sql).toContain("alter table media add column if not exists ig_media_id text;");
    expect(sql).toContain("create unique index if not exists media_ig_media_id_key on media (ig_media_id);");
    expect(sql).not.toMatch(/add column[^;]*(not null|default)/);
  });

  it("never stores a media URL: no url column", () => {
    expect(sql).not.toMatch(/media_url|download_url/);
  });

  it("guards Instagram: a pending Instagram post for a catch-up clip raises AP001; history rows are allowed", () => {
    expect(sql).toContain("create or replace function batch_items_ig_catchup_guard() returns trigger");
    expect(sql).toContain("new.platform <> 'instagram' or new.status in ('published','rejected')");
    expect(sql).toContain("errcode = 'ap001'");
    expect(sql).toContain("drop trigger if exists batch_items_ig_catchup_guard on batch_items;");
    expect(sql).toContain("create trigger batch_items_ig_catchup_guard before insert or update of status, media_id, platform on batch_items");
  });

  it("is re-runnable and additive: if-not-exists everywhere, only add-column alters, no drop of data, no delete/truncate/update", () => {
    const alters = sql.match(/alter table /g) ?? [];
    const addCols = sql.match(/alter table media add column if not exists /g) ?? [];
    expect(alters.length).toBe(2);
    expect(addCols.length).toBe(alters.length);
    const creates = sql.match(/create (table|index|unique index) /g) ?? [];
    const guarded = sql.match(/create (table|index|unique index) if not exists /g) ?? [];
    expect(guarded.length).toBe(creates.length);
    expect(sql.replace("drop trigger if exists batch_items_ig_catchup_guard on batch_items;", "")).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b|\bupdate\b(?! of status)/);
  });
});

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("migration 0021 on the dev DB", () => {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    client = await pool.connect();
    await client.query("begin");
  });
  afterAll(async () => {
    await client?.query("rollback");
    client?.release();
    await pool?.end();
  });

  it("columns exist; the guard refuses a pending Instagram post for a catch-up clip but not for others, nor history", async () => {
    const cols = (await client.query(`select column_name from information_schema.columns where table_name = 'media' and column_name in ('source','ig_media_id') order by 1`)).rows.map((r) => r.column_name);
    expect(cols).toEqual(["ig_media_id", "source"]);
    const tag = Math.random().toString(36).slice(2);
    const batch = (await client.query(`insert into batches (week_start, status) values ('2131-01-06', 'draft') returning id`)).rows[0].id;
    const igClip = (await client.query(`insert into media (content_hash, r2_key, status, source, ig_media_id) values ($1, 'library/x.mp4', 'ready', 'ig-catchup', $2) returning id`, [`m21-a-${tag}`, `18${tag}`])).rows[0].id;
    const plain = (await client.query(`insert into media (content_hash, r2_key, status) values ($1, 'library/y.mp4', 'ready') returning id`, [`m21-b-${tag}`])).rows[0].id;
    const ins = (media: string, platform: string, status: string) =>
      client.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, $3, '2131-01-07T12:00:00Z', $4) returning id`, [batch, media, platform, status]);
    const refused = async (p: () => Promise<unknown>) => {
      await client.query("savepoint s");
      try {
        await p();
        await client.query("release savepoint s");
        return false;
      } catch (err) {
        await client.query("rollback to savepoint s");
        return (err as { code?: string }).code === "AP001";
      }
    };
    expect(await refused(() => ins(igClip, "tiktok", "draft"))).toBe(false); // other platforms: fine
    for (const s of ["draft", "approved", "queued"]) expect(await refused(() => ins(igClip, "instagram", s))).toBe(true);
    expect(await refused(() => ins(igClip, "instagram", "published"))).toBe(false); // history is allowed
    expect(await refused(() => ins(plain, "instagram", "draft"))).toBe(false);
    // Moving a pending post onto the catch-up clip, or turning a TikTok draft into an Instagram one: refused too.
    const other = (await ins(plain, "instagram", "draft")).rows[0].id;
    expect(await refused(() => client.query(`update batch_items set media_id = $2 where id = $1`, [other, igClip]))).toBe(true);
    const tt = (await client.query(`select id from batch_items where media_id = $1 and platform = 'tiktok'`, [igClip])).rows[0].id;
    expect(await refused(() => client.query(`update batch_items set platform = 'instagram' where id = $1`, [tt]))).toBe(true);
  });
});
