import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Static checks on the hand-applied migration (additive, re-runnable, never destructive), plus the constraints
// against a real database when DATABASE_URL is set (inside one rolled-back transaction).
const raw = readFileSync(new URL("../../migrations/0020_auto_edit.sql", import.meta.url), "utf8");
const sql = raw
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .replace(/\s+/g, " ")
  .toLowerCase();

describe("migration 0020_auto_edit", () => {
  it("caches beats on sounds and marks example videos on media, guarded", () => {
    expect(sql).toContain("alter table sounds add column if not exists beats jsonb;");
    expect(sql).toContain("alter table sounds add column if not exists bpm numeric;");
    expect(sql).toContain("alter table media add column if not exists example_for text;");
    expect(sql).toContain("check (example_for is null or example_for in ('workout','physique'))");
  });

  it("creates auto_edits with the spec's columns and checks", () => {
    const m = sql.match(/create table if not exists auto_edits \((.*?)\);/);
    expect(m).not.toBeNull();
    const body = m![1]!;
    for (const col of [
      "id uuid primary key default gen_random_uuid()",
      "video_type text not null",
      "source_ids uuid[] not null",
      "style jsonb not null",
      "seed int not null",
      "status text not null default 'queued'",
      "result_media_id uuid references media(id)",
      "error text",
      "requested_at timestamptz not null default now()",
      "finished_at timestamptz",
    ]) {
      expect(body).toContain(col);
    }
    expect(sql).toContain("check (status in ('queued','running','done','failed'))");
    expect(sql).toContain("check (video_type in ('workout','physique'))");
    expect(sql).toContain("check (cardinality(source_ids) between 1 and 40)");
  });

  it("is re-runnable and additive: guarded creates, add-column alters, duplicate-safe constraints; updates only inside the sync function", () => {
    const creates = sql.match(/create (table|index|unique index) /g) ?? [];
    const guarded = sql.match(/create (table|index|unique index) if not exists /g) ?? [];
    expect(creates.length).toBe(4);
    expect(guarded.length).toBe(creates.length);
    const addCols = sql.match(/alter table \w+ add column if not exists /g) ?? [];
    const addConstraints = sql.match(/alter table \w+ add constraint /g) ?? [];
    const alters = sql.match(/alter table /g) ?? [];
    expect(addCols.length + addConstraints.length).toBe(alters.length);
    expect((sql.match(/exception when duplicate_object then null/g) ?? []).length).toBe(addConstraints.length);
    const outsideFunctions = sql.replace(/create or replace function .*? \$\$ .*? \$\$;/g, " ");
    expect(outsideFunctions).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b|\bupdate\b/);
    expect(sql).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b/);
  });

  it("replaces media_lifecycle_sync with 0019's rules intact plus the auto-edit sources rule", () => {
    const fn = (s: string) => s.match(/create or replace function media_lifecycle_sync\(mid uuid\) returns void language plpgsql as \$\$ (.*?) \$\$;/)?.[1] ?? "";
    const v20 = fn(sql);
    const v19raw = readFileSync(new URL("../../migrations/0019_lifecycle.sql", import.meta.url), "utf8");
    const v19 = fn(v19raw.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").replace(/\s+/g, " ").toLowerCase());
    expect(v19.length).toBeGreaterThan(100);
    // Every statement of 0019's body is still there, in order (the F27 rule is one extra update at the end).
    const strip = (b: string) => b.replace(/ end if; end$/, "");
    expect(v20.startsWith(strip(v19).slice(0, strip(v19).lastIndexOf("end if;")))).toBe(true);
    expect(v20).toContain("where p.role = 'raw' and p.lifecycle not in ('used','archived')");
    expect(v20).toContain("where p.id <> mid and p.lifecycle in ('new','ready','review')");
    expect((v20.match(/e\.kind = 'auto'/g) ?? []).length).toBe(2);
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("migration 0020 (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  const refused = async (q: string, params: unknown[] = []) => {
    await db.query("savepoint s");
    try {
      await db.query(q, params);
      await db.query("release savepoint s");
      return false;
    } catch {
      await db.query("rollback to savepoint s");
      return true;
    }
  };

  it("accepts a queued workout edit and refuses a bad status, type, empty or oversized source list", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const ok = await db.query(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}'::jsonb, 7) returning status, origin`, [[id]]);
    expect(ok.rows[0]).toEqual({ status: "queued", origin: "manual" });
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed, status) values ('workout', $1::uuid[], '{}', 1, 'nope')`, [[id]])).toBe(true);
    // (0023 added yap and trading for the talking template.)
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('cooking', $1::uuid[], '{}', 1)`, [[id]])).toBe(true);
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', '{}'::uuid[], '{}', 1)`)).toBe(true);
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}', 1)`, [Array(41).fill(id)])).toBe(true);
  });

  it("lifecycle sync: a posted AUTO edit uses up its sources whatever their role; a Studio edit still only raw ones", async () => {
    const clip = async (role: string, lifecycle = "new", type: string | null = "workout") =>
      (await db.query(`insert into media (content_hash, r2_key, status, role, lifecycle, video_type) values ('mig0020-' || gen_random_uuid(), 'library/x.mp4', 'ready', $1, $2, $3) returning id`, [role, lifecycle, type])).rows[0].id as string;
    const batch = (await db.query(`insert into batches (week_start, status) values ('2031-03-03', 'draft') returning id`)).rows[0].id as string;
    const post = async (mid: string) => {
      const it = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'youtube', now(), 'draft') returning id`, [batch, mid])).rows[0].id;
      await db.query(`update batch_items set status = 'published' where id = $1`, [it]);
    };
    const life = async (id: string) => (await db.query(`select lifecycle from media where id = $1`, [id])).rows[0].lifecycle as string;
    const edit = async (kind: string, sources: string[], result: string) =>
      db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ($1, $2, $3::jsonb, 'done', $4)`, [
        kind,
        sources[0],
        JSON.stringify({ v: 1, clips: sources.map((m) => ({ mediaId: m, inS: 0, outS: 2, speed: 1 })) }),
        result,
      ]);

    const finalNew = await clip("final");
    const finalReady = await clip("final", "ready");
    const raw = await clip("raw", "new", null);
    const auto = await clip("final");
    await edit("auto", [finalNew, finalReady, raw], auto);
    await post(auto);
    expect(await life(auto)).toBe("posted");
    expect([await life(finalNew), await life(finalReady), await life(raw)]).toEqual(["used", "used", "used"]);

    const studioSrc = await clip("final");
    const studioRaw = await clip("raw", "new", null);
    const studio = await clip("final");
    await edit("studio", [studioSrc, studioRaw], studio);
    await post(studio);
    expect([await life(studioSrc), await life(studioRaw)]).toEqual(["new", "used"]); // 0019 behaviour unchanged
  });

  it("media.example_for takes the known types/templates or null only (0023 widened it); sounds take a beat grid", async () => {
    expect(await refused(`insert into media (content_hash, example_for) values ('mig0020-a-' || gen_random_uuid(), 'banana')`)).toBe(true);
    expect(await refused(`insert into media (content_hash, example_for) values ('mig0020-b-' || gen_random_uuid(), 'physique')`)).toBe(false);
    const s = await db.query(`insert into sounds (name, r2_key, beats, bpm) values ('t', 'sounds/mig0020-' || gen_random_uuid(), '{"v":1,"bpm":120,"beats":[0.5],"confidence":0.9}', 120) returning bpm`);
    expect(Number(s.rows[0].bpm)).toBe(120);
  });
});
