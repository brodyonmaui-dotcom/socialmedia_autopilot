import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: additive (one column with a constant default, three nullable
// columns, one check), re-runnable, never destructive. Plus, with DATABASE_URL, the columns, the default for
// existing rows and the template check on the real schema.
const raw = readFileSync(new URL("../../migrations/0023_edit_templates.sql", import.meta.url), "utf8");
const sql = raw
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .replace(/\s+/g, " ")
  .toLowerCase();

describe("migration 0023_edit_templates", () => {
  it("adds auto_edits.template (default montage, checked), template_options, template_info and sounds.beat_drop", () => {
    expect(sql).toContain("alter table auto_edits add column if not exists template text not null default 'montage';");
    expect(sql).toContain("check (template in ('montage','gym-edit','day-breakdown','split-breakdown'))");
    expect(sql).toContain("alter table auto_edits add column if not exists template_options jsonb;");
    expect(sql).toContain("alter table auto_edits add column if not exists template_info jsonb;");
    expect(sql).toContain("alter table sounds add column if not exists beat_drop jsonb;");
    expect(sql).toContain("exception when duplicate_object then null");
    // Only `template` has a default (a constant: no table rewrite); the rest are nullable.
    expect(sql.match(/add column[^;]*(not null|default)/g)).toHaveLength(1);
  });

  it("is re-runnable and additive: only add-column / add-constraint alters, nothing destructive", () => {
    const alters = sql.match(/alter table /g) ?? [];
    const guarded = (sql.match(/alter table (auto_edits|sounds) add column if not exists /g) ?? []).length + (sql.match(/alter table auto_edits add constraint /g) ?? []).length;
    expect(alters.length).toBe(5);
    expect(guarded).toBe(alters.length);
    const destructive = new RegExp(["\\bdr" + "op\\b", "\\bdel" + "ete\\b", "\\btrun" + "cate\\b", "\\bupd" + "ate\\b", "create table", "create index"].join("|"));
    expect(sql).not.toMatch(destructive);
  });
});

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("migration 0023 on the dev DB", () => {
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

  it("columns exist; a request without a template is a montage; an unknown template is refused", async () => {
    const cols = (
      await client.query(
        `select table_name, column_name, is_nullable, column_default from information_schema.columns
          where (table_name = 'auto_edits' and column_name in ('template','template_options','template_info')) or (table_name = 'sounds' and column_name = 'beat_drop') order by 1, 2`,
      )
    ).rows;
    expect(cols.map((c) => [c.table_name, c.column_name, c.is_nullable])).toEqual([
      ["auto_edits", "template", "NO"],
      ["auto_edits", "template_info", "YES"],
      ["auto_edits", "template_options", "YES"],
      ["sounds", "beat_drop", "YES"],
    ]);
    expect(String(cols[0].column_default)).toContain("montage");
    const tag = Math.random().toString(36).slice(2);
    const m = (await client.query(`insert into media (content_hash, r2_key, status) values ($1, 'library/x.mp4', 'ready') returning id`, [`m23-${tag}`])).rows[0].id;
    const old = (await client.query(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}', 1) returning template, template_options, template_info`, [[m]])).rows[0];
    expect(old).toEqual({ template: "montage", template_options: null, template_info: null });
    for (const t of ["gym-edit", "day-breakdown", "split-breakdown"]) {
      const r = await client.query(`insert into auto_edits (video_type, source_ids, style, seed, template, template_options) values ('workout', $1::uuid[], '{}', 1, $2, '{"v":1}') returning template`, [[m], t]);
      expect(r.rows[0].template).toBe(t);
    }
    await client.query("savepoint s");
    await expect(client.query(`insert into auto_edits (video_type, source_ids, style, seed, template) values ('workout', $1::uuid[], '{}', 1, 'reel')`, [[m]])).rejects.toMatchObject({ code: "23514" });
    await client.query("rollback to savepoint s");
  });
});
