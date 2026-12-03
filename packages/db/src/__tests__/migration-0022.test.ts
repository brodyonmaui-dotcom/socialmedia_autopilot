import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: additive (three nullable columns, one check), re-runnable, never
// destructive. Plus, with DATABASE_URL, the columns and the length check on the real schema.
const raw = readFileSync(new URL("../../migrations/0022_editor_feedback.sql", import.meta.url), "utf8");
const sql = raw
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .replace(/\s+/g, " ")
  .toLowerCase();

describe("migration 0022_editor_feedback", () => {
  it("adds auto_edits.feedback, feedback_parsed and rules (nullable, guarded) and a length check on feedback", () => {
    expect(sql).toContain("alter table auto_edits add column if not exists feedback text;");
    expect(sql).toContain("alter table auto_edits add column if not exists feedback_parsed jsonb;");
    expect(sql).toContain("alter table auto_edits add column if not exists rules jsonb;");
    expect(sql).not.toMatch(/add column[^;]*(not null|default)/);
    expect(sql).toContain("check (feedback is null or char_length(feedback) <= 500)");
    expect(sql).toContain("exception when duplicate_object then null");
  });

  it("is re-runnable and additive: only add-column / add-constraint alters, no drop, delete, truncate or update", () => {
    const alters = sql.match(/alter table /g) ?? [];
    const guarded = (sql.match(/alter table auto_edits add column if not exists /g) ?? []).length + (sql.match(/alter table auto_edits add constraint /g) ?? []).length;
    expect(alters.length).toBe(4);
    expect(guarded).toBe(alters.length);
    expect(sql).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b|\bupdate\b|create table|create index/);
  });
});

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("migration 0022 on the dev DB", () => {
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

  it("columns exist; feedback over 500 characters is refused", async () => {
    const cols = (await client.query(`select column_name, is_nullable from information_schema.columns where table_name = 'auto_edits' and column_name in ('feedback','feedback_parsed','rules') order by 1`)).rows;
    expect(cols).toEqual([
      { column_name: "feedback", is_nullable: "YES" },
      { column_name: "feedback_parsed", is_nullable: "YES" },
      { column_name: "rules", is_nullable: "YES" },
    ]);
    const tag = Math.random().toString(36).slice(2);
    const m = (await client.query(`insert into media (content_hash, r2_key, status) values ($1, 'library/x.mp4', 'ready') returning id`, [`m22-${tag}`])).rows[0].id;
    const ins = (fb: string) =>
      client.query(`insert into auto_edits (video_type, source_ids, style, seed, feedback, feedback_parsed, rules) values ('workout', $1::uuid[], '{}', 1, $2, '{"chips":[]}', '{"requireReps":true}') returning id`, [[m], fb]);
    expect((await ins("x".repeat(500))).rows).toHaveLength(1);
    await client.query("savepoint s");
    await expect(ins("x".repeat(501))).rejects.toMatchObject({ code: "23514" });
    await client.query("rollback to savepoint s");
  });
});
