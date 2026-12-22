import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: additive, re-runnable, never destructive.
const sql = readFileSync(new URL("../../migrations/0026_cloud_edits.sql", import.meta.url), "utf8")
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .replace(/\s+/g, " ")
  .toLowerCase();

describe("migration 0026_cloud_edits", () => {
  it("adds nullable, guarded columns to auto_edits only", () => {
    for (const c of ["edl jsonb", "caption text", "title text", "note text", "upload_id uuid references uploads(id)"]) expect(sql).toContain(`alter table auto_edits add column if not exists ${c};`);
    expect(sql).not.toMatch(/add column[^;]*(not null|default)/);
    expect(sql.match(/alter table (\w+)/g)!.every((a) => a === "alter table auto_edits")).toBe(true);
    expect((sql.match(/exception when duplicate_object then null/g) ?? []).length).toBe(3);
    expect(sql).toContain("create unique index if not exists auto_edits_upload_idx");
  });
  it("never drops, deletes or rewrites anything", () => expect(sql).not.toMatch(/\bdrop\b|\bdelete\b|\btruncate\b|\bupdate\b/));
});
