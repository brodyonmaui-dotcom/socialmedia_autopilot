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

  it("is re-runnable and additive: guarded creates, add-column alters, duplicate-safe constraints, no drop/delete/truncate/update", () => {
    const creates = sql.match(/create (table|index|unique index) /g) ?? [];
    const guarded = sql.match(/create (table|index|unique index) if not exists /g) ?? [];
    expect(creates.length).toBe(4);
    expect(guarded.length).toBe(creates.length);
    const addCols = sql.match(/alter table \w+ add column if not exists /g) ?? [];
    const addConstraints = sql.match(/alter table \w+ add constraint /g) ?? [];
    const alters = sql.match(/alter table /g) ?? [];
    expect(addCols.length + addConstraints.length).toBe(alters.length);
    expect((sql.match(/exception when duplicate_object then null/g) ?? []).length).toBe(addConstraints.length);
    expect(sql).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b|\bupdate\b/);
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
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('yap', $1::uuid[], '{}', 1)`, [[id]])).toBe(true);
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', '{}'::uuid[], '{}', 1)`)).toBe(true);
    expect(await refused(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}', 1)`, [Array(41).fill(id)])).toBe(true);
  });

  it("media.example_for takes workout/physique/null only; sounds take a beat grid", async () => {
    expect(await refused(`insert into media (content_hash, example_for) values ('mig0020-a-' || gen_random_uuid(), 'yap')`)).toBe(true);
    expect(await refused(`insert into media (content_hash, example_for) values ('mig0020-b-' || gen_random_uuid(), 'physique')`)).toBe(false);
    const s = await db.query(`insert into sounds (name, r2_key, beats, bpm) values ('t', 'sounds/mig0020-' || gen_random_uuid(), '{"v":1,"bpm":120,"beats":[0.5],"confidence":0.9}', 120) returning bpm`);
    expect(Number(s.rows[0].bpm)).toBe(120);
  });
});
