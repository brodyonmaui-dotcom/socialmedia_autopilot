import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Static checks on the hand-applied migration: it only replaces batch_items_lifecycle_after, and that function is
// 0019's, statement for statement, with the 0019 guard's own check added right after the clip's sync (the same
// exemptions, the same select, the same AP001 error), under the clip row lock FOR NO KEY UPDATE. The guard itself is
// left alone: a lock in a BEFORE trigger would come before the foreign-key checks and could deadlock with addItem.
// The behaviour (a post added while the clip's last post goes out is refused) is checked in lifecycle.db.test.ts.
const norm = (raw: string) =>
  raw
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
const migrations = new URL("../../migrations/", import.meta.url);
const file = (name: string) => norm(readFileSync(new URL(name, migrations), "utf8"));
const fn = (name: string, ret: "trigger") => new RegExp(`create or replace function ${name}\\(\\) returns ${ret} language plpgsql as \\$\\$ (.*?) \\$\\$;`);
const AFTER = fn("batch_items_lifecycle_after", "trigger");
const GUARD = fn("batch_items_lifecycle_guard", "trigger");

describe("migration 0025_lifecycle_recheck", () => {
  const sql = file("0025_lifecycle_recheck.sql");
  const v19 = file("0019_lifecycle.sql");

  it("is one create-or-replace of batch_items_lifecycle_after and nothing else", () => {
    expect(sql.match(AFTER)).not.toBeNull();
    expect(sql.replace(AFTER, "").trim()).toBe("");
  });

  it("is 0019's function with the guard's check, verbatim, inserted right after the clip's sync", () => {
    const after19 = v19.match(AFTER)?.[1] ?? "";
    const guard19 = v19.match(GUARD)?.[1] ?? "";
    // The guard's pieces, taken from 0019 as written (each must be there exactly once).
    const one = (re: RegExp) => {
      const all = [...guard19.matchAll(new RegExp(re.source, "g"))];
      expect(all, `0019 guard: ${re.source}`).toHaveLength(1);
      return all[0]![1]!;
    };
    const published = one(/if (new\.status in \('published','rejected'\)) then return new; end if;/);
    const unchanged = one(/if (tg_op = 'update' and new\.media_id = old\.media_id and old\.status <> 'rejected') then return new; end if;/);
    const select = one(/(select role, lifecycle into r, l from media where id = new\.media_id);/);
    const check = one(/(if r <> 'final' or l not in \('new','ready','scheduled'\) then raise exception .*? using errcode = 'ap001'; end if;)/);
    const declare = one(/^(declare r text; l text;) begin /);

    const SYNC = "perform media_lifecycle_sync(new.media_id);";
    expect(after19.startsWith(`begin ${SYNC} `)).toBe(true); // the insertion point below is right after it
    const recheck = `if not (${published} or (${unchanged})) then ${select} for no key update; ${check} end if;`;
    expect(sql.match(AFTER)?.[1]).toBe(`${declare} ${after19.replace(SYNC, `${SYNC} ${recheck}`)}`);
  });

  it("locks the clip FOR NO KEY UPDATE only (FOR UPDATE / FOR SHARE would conflict with the foreign key's FOR KEY SHARE)", () => {
    const body = sql.match(AFTER)?.[1] ?? "";
    expect(body.match(/\bfor no key update\b/g)).toHaveLength(1);
    expect(body).not.toMatch(/\bfor update\b|\bfor share\b|\block table\b/);
  });

  it("leaves the guard as 0019 wrote it: no later migration replaces it or its trigger", () => {
    const later = readdirSync(migrations)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f >= "0020")
      .filter((f) => /batch_items_lifecycle_guard/.test(file(f)));
    expect(later).toEqual([]);
  });
});
