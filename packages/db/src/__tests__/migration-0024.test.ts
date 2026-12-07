import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: it only swaps the clip row lock in media_lifecycle_sync, and the
// function is otherwise 0020's, statement for statement. The behaviour (no deadlock when two transactions write
// posts for one clip) is checked against a real database in lifecycle.db.test.ts.
const norm = (raw: string) =>
  raw
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
const file = (name: string) => norm(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), "utf8"));
const FN = /create or replace function media_lifecycle_sync\(mid uuid\) returns void language plpgsql as \$\$ (.*?) \$\$;/;

const OLD_LOCK = "select lifecycle into cur from media where id = mid for update;";
const NEW_LOCK = "select lifecycle into cur from media where id = mid for no key update;";

describe("migration 0024_lifecycle_lock", () => {
  const sql = file("0024_lifecycle_lock.sql");

  it("is one create-or-replace of media_lifecycle_sync and nothing else", () => {
    const fn = sql.match(FN);
    expect(fn).not.toBeNull();
    expect(sql.replace(FN, "").trim()).toBe("");
  });

  it("is 0020's media_lifecycle_sync with FOR NO KEY UPDATE on the clip row instead of FOR UPDATE", () => {
    const v20 = file("0020_auto_edit.sql").match(FN)?.[1] ?? "";
    const v24 = sql.match(FN)?.[1] ?? "";
    expect(v20.split(OLD_LOCK)).toHaveLength(2); // exactly one, so the swap below is the whole difference
    expect(v24).toBe(v20.replace(OLD_LOCK, NEW_LOCK));
    expect(v24).not.toMatch(/\bfor update\b|\bfor share\b/);
  });
});
