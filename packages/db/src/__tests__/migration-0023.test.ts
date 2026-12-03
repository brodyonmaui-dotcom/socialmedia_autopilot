import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: additive (one column with a constant default, three nullable
// columns, checks, one guard trigger), re-runnable, never destructive to data. Plus, with DATABASE_URL, the columns,
// the default for existing rows, the template / video type / example checks and the example guard (AP001).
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
    expect(sql).toContain("check (template in ('montage','gym-edit','day-breakdown','split-breakdown','talking'))");
    expect(sql).toContain("check (video_type in ('workout','physique','yap','trading'))");
    expect(sql).toContain("alter table auto_edits add column if not exists template_options jsonb;");
    expect(sql).toContain("alter table auto_edits add column if not exists template_info jsonb;");
    expect(sql).toContain("alter table sounds add column if not exists beat_drop jsonb;");
    // Only `template` has a default (a constant: no table rewrite); the rest are nullable.
    expect(sql.match(/add column[^;]*(not null|default)/g)).toHaveLength(1);
  });

  it("examples: a wider example_for check and a guard trigger raising AP001 for any pending post of an example", () => {
    expect(sql).toContain("check (example_for is null or example_for in ('workout','physique','yap','trading','montage','gym-edit','day-breakdown','split-breakdown','talking'))");
    expect(sql).toContain("if new.status in ('published','rejected') then return new; end if;");
    expect(sql).toContain("example_for is not null");
    expect(sql).toContain("using errcode = 'ap001'");
    expect(sql).toContain("create trigger batch_items_example_guard before insert or update of status, media_id on batch_items");
  });

  it("is re-runnable and changes no data: guarded adds, named constraint/trigger replacements only", () => {
    const body = sql.replace(/create or replace function[\s\S]*?end \$\$;/g, "").replace(/create trigger[^;]*;/g, "");
    const alters = body.match(/alter table /g) ?? [];
    const guarded =
      (body.match(/alter table (auto_edits|sounds) add column if not exists /g) ?? []).length +
      (body.match(/alter table (auto_edits|media) add constraint /g) ?? []).length +
      (body.match(/alter table (auto_edits|media) drop constraint if exists (auto_edits_template_check|auto_edits_video_type_check|media_example_for_check);/g) ?? []).length;
    expect(alters.length).toBe(10);
    expect(guarded).toBe(alters.length);
    const dropped = body.match(/\bdr[o]p\b[^;]*;/g) ?? [];
    expect(dropped.every((d) => /^drop (constraint if exists \w+|trigger if exists batch_items_example_guard on batch_items);$/.test(d))).toBe(true);
    const destructive = new RegExp(["\\bdel" + "ete\\b", "\\btrun" + "cate\\b", "\\bupd" + "ate\\b", "create table", "create index", "drop table", "drop column"].join("|"));
    expect(body).not.toMatch(destructive);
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
  const tag = Math.random().toString(36).slice(2);
  const refused = async (q: () => Promise<unknown>, code: string) => {
    await client.query("savepoint s");
    await expect(q()).rejects.toMatchObject({ code });
    await client.query("rollback to savepoint s");
  };

  it("columns exist; a request without a template is a montage; talking takes yap/trading; unknown values refused", async () => {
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
    const m = (await client.query(`insert into media (content_hash, r2_key, status) values ($1, 'library/x.mp4', 'ready') returning id`, [`m23-${tag}`])).rows[0].id;
    const old = (await client.query(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}', 1) returning template, template_options, template_info`, [[m]])).rows[0];
    expect(old).toEqual({ template: "montage", template_options: null, template_info: null });
    for (const [type, t] of [["workout", "gym-edit"], ["workout", "day-breakdown"], ["workout", "split-breakdown"], ["yap", "talking"], ["trading", "talking"]]) {
      const r = await client.query(`insert into auto_edits (video_type, source_ids, style, seed, template, template_options) values ($3, $1::uuid[], '{}', 1, $2, '{"v":1}') returning template`, [[m], t, type]);
      expect(r.rows[0].template).toBe(t);
    }
    await refused(() => client.query(`insert into auto_edits (video_type, source_ids, style, seed, template) values ('workout', $1::uuid[], '{}', 1, 'reel')`, [[m]]), "23514");
    await refused(() => client.query(`insert into auto_edits (video_type, source_ids, style, seed) values ('cooking', $1::uuid[], '{}', 1)`, [[m]]), "23514");
    await refused(() => client.query(`update media set example_for = 'banana' where id = $1`, [m]), "23514");
  });

  it("the example guard: no pending post for an example (insert or revive), history rows allowed, other clips unaffected", async () => {
    const clip = async (ex: string | null) =>
      (await client.query(`insert into media (content_hash, r2_key, status, role, lifecycle, example_for) values ($1, 'library/e.mp4', 'ready', 'final', 'ready', $2) returning id`, [`m23-${tag}-${Math.random()}`, ex])).rows[0].id as string;
    const batch = (await client.query(`insert into batches (week_start, status) values ('2033-01-03', 'draft') returning id`)).rows[0].id;
    const item = (media: string, status: string) => client.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'instagram', now(), $3) returning id`, [batch, media, status]);
    const ex = await clip("day-breakdown");
    for (const s of ["draft", "approved", "queued"]) {
      await client.query("savepoint s");
      await expect(item(ex, s)).rejects.toMatchObject({ code: "AP001", message: expect.stringMatching(/style example/) });
      await client.query("rollback to savepoint s");
    }
    const hist = (await item(ex, "rejected")).rows[0].id;
    await refused(() => client.query(`update batch_items set status = 'draft' where id = $1`, [hist]), "AP001");
    expect((await item(await clip(null), "draft")).rows).toHaveLength(1);
    // Marking a clip that already has a draft: the draft can't move on (it can only be rejected).
    const later = await clip(null);
    const d = (await item(later, "draft")).rows[0].id;
    await client.query(`update media set example_for = 'gym-edit' where id = $1`, [later]);
    await refused(() => client.query(`update batch_items set status = 'approved' where id = $1`, [d]), "AP001");
    await client.query(`update batch_items set status = 'rejected' where id = $1`, [d]);
  });
});
