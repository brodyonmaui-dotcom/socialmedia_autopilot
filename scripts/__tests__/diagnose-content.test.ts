import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../packages/db/src/client.js";

// infra/diagnose-content.sh (library / usage / upcoming / uploads diagnosis the creator runs on the VPS).
// No Docker here: the SQL heredocs are extracted and run against the scratch DB (read-only / rolled back).
const repo = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(repo, "infra/diagnose-content.sh");
const script = readFileSync(SCRIPT, "utf8");

function sqlBlocks(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/<<'(SQL_[A-Z0-9_]+)'\n([\s\S]*?)\n\1\n/g)) out.set(m[1]!, m[2] ?? "");
  return out;
}
const blocks = sqlBlocks(script);

describe("diagnose-content.sh (static)", () => {
  it("parses with bash -n, never aborts early, always exits 0, ends with a VERDICT", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(script).not.toMatch(/^\s*set -[a-z]*e/m);
    expect(script.trimEnd().endsWith("exit 0")).toBe(true);
    expect(script).toContain("== VERDICT");
  });

  it("is read-only: psql in a read-only UTC session, no write statements, /dev/null on non-SQL compose calls", () => {
    expect(script).toContain("default_transaction_read_only=on -c TimeZone=UTC");
    for (const [name, sql] of blocks) expect(sql, name).not.toMatch(/\b(insert|update|delete|drop|alter|truncate|create)\s/i);
    for (const line of script.split("\n").filter((l) => /\bdc (ps|logs|exec)\b/.test(l) && !l.trim().startsWith("#") && !l.includes("PGOPTIONS"))) {
      expect(line, line).toContain("</dev/null");
    }
  });

  it("has every SQL block the sections use and reads no secrets or full paths", () => {
    expect([...blocks.keys()].sort()).toEqual(["SQL_ACCOUNT_POSTS", "SQL_ALERTS", "SQL_LIBRARY", "SQL_SETTINGS", "SQL_UPCOMING", "SQL_UPLOADS", "SQL_USAGE", "SQL_WORKER"].sort());
    for (const [name, sql] of blocks) {
      expect(sql, name).not.toMatch(/\b(r2_key|content_hash|permalink|platform_post_url|endpoint|p256dh)\b/);
    }
    expect(script).toContain("redact()");
    expect(script).toContain("scrub_env_values");
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("diagnose-content.sh SQL (scratch DB, read-only / rolled back)", () => {
  let pool: ReturnType<typeof createPool>;
  let client: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(): void };
  let hasPgboss = false;
  const lines = async (name: string) => (await client.query(blocks.get(name)!)).rows.map((r) => String(Object.values(r)[0]));

  beforeAll(async () => {
    pool = createPool(url ?? "");
    client = await pool.connect();
    hasPgboss = (await client.query("select to_regclass('pgboss.job') is not null and to_regclass('pgboss.archive') is not null as ok")).rows[0].ok;
  });
  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it("every block parses and runs in a read-only transaction (SQL_WORKER only if pgboss exists)", async () => {
    for (const [name, sql] of blocks) {
      if (name === "SQL_WORKER" && !hasPgboss) continue;
      await client.query("begin transaction read only");
      try {
        const res = await client.query(sql);
        expect(Array.isArray(res.rows), name).toBe(true);
      } finally {
        await client.query("rollback");
      }
    }
  });

  it("seeded rows: sources, usage, upcoming, unlinked posts, uploads and settings (rolled back)", async () => {
    await client.query("begin");
    try {
      const media = async (name: string | null, pillar: string | null, extra = "") =>
        (await client.query(`insert into media (content_hash, source_path, pillar, status ${extra ? ", derived_from" : ""}) values ('diagc-' || gen_random_uuid(), $1, $2, 'ready' ${extra ? ", $3" : ""}) returning id`, extra ? [name, pillar, extra] : [name, pillar])).rows[0].id as string;
      const a = await media("C:\\Users\\SECRETUSER\\Videos\\gym-one.mp4", "gym");
      const fixed = await media("/home/x/gym-one-fixed.mp4", "gym", a);
      const b = (await client.query("insert into batches (week_start) values (current_date) returning id")).rows[0].id as string;
      const item = async (m: string, platform: string, status: string, days: number, caption: string, extra = "") =>
        (await client.query(`insert into batch_items (batch_id, media_id, platform, caption, status, scheduled_for ${extra ? ", origin, ingest_key" : ""}) values ($1, $2, $3, $4, $5, now() + ($6 || ' days')::interval ${extra ? ", 'daily', $7" : ""}) returning id`, extra ? [b, m, platform, caption, status, String(days), extra] : [b, m, platform, caption, status, String(days)])).rows[0].id as string;
      await item(a, "instagram", "draft", 2, "x".repeat(200), `daily:2026-12-01:${a}:instagram`);
      await item(a, "youtube", "approved", 3, "short");
      await item(a, "tiktok", "rejected", 3, "nope");
      await item(fixed, "instagram", "published", -5, "old");
      for (let i = 0; i < 40; i++) await item(a, "snapchat", "draft", 20 + i, "pad"); // beyond 14 days: keeps `a` in the top 15 on a real library
      await client.query("insert into account_posts (platform, platform_post_id, permalink, published_at, caption) values ('instagram', 'diagc1', 'https://example.com/SECRETLINK', now(), $1)", ["y".repeat(100)]);
      await client.query("insert into uploads (original_name, size_bytes, r2_key, status, media_id, finished_at, error) values ('gym-one.mp4', 52428800, 'incoming/SECRETKEY.mp4', 'done', $1, now() + interval '25 seconds', null)", [a]);
      await client.query("insert into settings (key, value) values ('engagement', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ mode: { youtube: "live" }, killed: false, pools: { p: ["POOLTEXT"] } })]);

      const lib = (await lines("SQL_LIBRARY")).join("\n");
      expect(lib).toMatch(/^TOTAL \d+/m);
      expect(lib).toContain("SOURCE fix-derived=");
      expect(lib).toMatch(/^PILLAR gym=\d+/m);
      expect(lib).toMatch(/^BYTES .*total_mb=/m);

      const usage = await lines("SQL_USAGE");
      const top = usage.find((l) => l.startsWith(`TOP ${a.slice(0, 8)} `))!;
      expect(top).toContain("gym-one.mp4");
      expect(top).toContain("total=42");
      expect(top).not.toMatch(/SECRETUSER|Users/);
      expect(usage.some((l) => /^PLAT youtube published=\d+ scheduled=[1-9]/.test(l))).toBe(true);
      expect(usage.some((l) => /^MULTI_PLATFORM [1-9]/.test(l))).toBe(true);

      const up = (await lines("SQL_UPCOMING")).filter((l) => l.startsWith("ITEM "));
      // Pick OUR draft by its clip name: a dev database can hold other upcoming Instagram drafts (seed data) that sort earlier.
      const ig = up.find((l) => l.includes(" instagram draft ") && l.includes("gym-one.mp4"))!;
      expect(ig).toContain("job=daily/daily");
      expect(ig).toContain("elsewhere=");
      expect(ig.split('cap="')[1]!.length).toBeLessThanOrEqual(52);
      expect(up.join("\n")).not.toContain("nope");

      const ap = (await lines("SQL_ACCOUNT_POSTS")).join("\n");
      expect(ap).toMatch(/^COUNT instagram total=\d+ linked=\d+ unlinked=[1-9]/m);
      expect(ap).not.toContain("SECRETLINK");
      expect(ap.match(/^UNLINKED .*cap="(y*)"/m)![1]!.length).toBe(40);

      const upl = (await lines("SQL_UPLOADS")).join("\n");
      expect(upl).toMatch(/^ROW \w+ done mb=50\.0 total_s=2[0-9] /m);
      expect(upl).toMatch(/^AVG .*mb_per_s=/m);
      expect(upl).not.toContain("SECRETKEY");

      const set = (await lines("SQL_SETTINGS")).join("\n");
      expect(set).toContain("ENGAGEMENT mode=youtube:live");
      expect(set).toContain("ENGAGEMENT killed=false");
      expect(set).not.toContain("POOLTEXT");

      expect((await lines("SQL_ALERTS")).every((l) => /^(OPEN|DUP) /.test(l))).toBe(true);
    } finally {
      await client.query("rollback");
    }
  });
});
