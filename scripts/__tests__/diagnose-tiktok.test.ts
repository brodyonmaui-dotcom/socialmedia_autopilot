import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../packages/db/src/client.js";

// infra/diagnose-tiktok.sh (F29). No Docker here: the SQL heredocs are extracted and run against the scratch DB.
const repo = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(repo, "infra/diagnose-tiktok.sh");
const script = readFileSync(SCRIPT, "utf8");

function sqlBlocks(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/<<'(SQL_[A-Z0-9_]+)'\n([\s\S]*?)\n\1\n/g)) out.set(m[1]!, m[2] ?? "");
  return out;
}
const blocks = sqlBlocks(script);

describe("diagnose-tiktok.sh (static)", () => {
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

  it("has every SQL block, reads no secrets or URLs, and redacts", () => {
    expect([...blocks.keys()].sort()).toEqual(["SQL_FAMILIES", "SQL_FORYOU", "SQL_HASHTAGS", "SQL_PERDAY", "SQL_POSTS"].sort());
    for (const [name, sql] of blocks) expect(sql, name).not.toMatch(/\b(r2_key|content_hash|permalink|platform_post_url|source_path|endpoint|p256dh)\b/);
    expect(script).toContain("redact()");
    expect(script).toContain("scrub_env_values");
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("diagnose-tiktok.sh SQL (scratch DB, read-only / rolled back)", () => {
  let pool: ReturnType<typeof createPool>;
  let client: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(): void };
  const lines = async (name: string) => (await client.query(blocks.get(name)!)).rows.map((r) => String(Object.values(r)[0]));

  beforeAll(async () => {
    pool = createPool(url ?? "");
    client = await pool.connect();
  });
  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it("every block parses and runs in a read-only transaction", async () => {
    for (const [name, sql] of blocks) {
      await client.query("begin transaction read only");
      try {
        expect(Array.isArray((await client.query(sql)).rows), name).toBe(true);
      } finally {
        await client.query("rollback");
      }
    }
  });

  it("seeded rows: duplicate families (lineage + fingerprint), per-day counts, hashtags, For You (rolled back)", async () => {
    await client.query("begin");
    try {
      const media = async (derived: string | null, fp: string | null) =>
        (await client.query("insert into media (content_hash, source_path, status, derived_from, fingerprint) values ('difft-' || gen_random_uuid(), 'x.mp4', 'ready', $1, $2) returning id", [derived, fp])).rows[0].id as string;
      const fpA = "zz" + "a1".repeat(10);
      const orig = await media(null, null);
      const fixed = await media(orig, null);
      const reup1 = await media(null, fpA);
      const reup2 = await media(null, fpA);
      const solo = await media(null, null);
      const b = (await client.query("insert into batches (week_start) values (current_date) returning id")).rows[0].id as string;
      const item = async (m: string, platform: string, status: string, hoursAgo: number, caption: string, postId: string | null) =>
        (await client.query("insert into batch_items (batch_id, media_id, platform, caption, status, scheduled_for, platform_post_id) values ($1, $2, $3, $4, $5, now() - ($6 || ' hours')::interval, $7) returning id", [b, m, platform, caption, status, String(hoursAgo), postId])).rows[0].id as string;
      const i1 = await item(orig, "tiktok", "published", 100, "gym day #gym #lift #grind", "7430000000000000001");
      await item(fixed, "tiktok", "published", 90, "gym day again #gym", "6730000000000000000000a2zzzzzzzz");
      await item(reup1, "tiktok", "published", 80, "x ".repeat(40) + "#a #b #c #d #e #f", "7430000000000000003");
      await item(reup2, "tiktok", "published", 70, "reup", "7430000000000000004");
      await item(solo, "tiktok", "published", 60, "solo", "7430000000000000005");
      await item(orig, "instagram", "published", 50, "ig only", null);
      await client.query("insert into post_metrics (batch_item_id, age_hours, metrics) values ($1, 72, $2)", [i1, JSON.stringify({ views: 14, forYouShare: 0.02 })]);

      const posts = await lines("SQL_POSTS");
      expect(posts.some((l) => /^TOTAL [5-9]|^TOTAL \d{2,}/.test(l))).toBe(true);
      const mine = posts.find((l) => l.startsWith("POST ") && l.includes("tt=7430000000000000001"))!;
      expect(mine).toContain("views=14");
      expect(mine).toContain("foryou=2%");
      expect(posts.find((l) => l.includes("zzzzzzzz"))).toContain("tt=…");
      expect(posts.join("\n")).not.toMatch(/http|SECRET/);

      const fam = (await lines("SQL_FAMILIES")).filter((l) => l.startsWith("FAMILY "));
      expect(fam.some((l) => l.startsWith(`FAMILY LINEAGE ${orig.slice(0, 8)} posts=2 clips=2`) && l.includes("7430000000000000001"))).toBe(true);
      expect(fam.some((l) => l.startsWith("FAMILY FINGERPRINT zza1a1a1 posts=2 clips=2"))).toBe(true);
      expect(fam.some((l) => l.includes(solo.slice(0, 8)))).toBe(false);

      const days = (await lines("SQL_PERDAY")).filter((l) => l.startsWith("DAY "));
      expect(days.length).toBeGreaterThan(0);
      expect(days.every((l) => /^DAY \d{4}-\d\d-\d\d published=\d+ planned=\d+$/.test(l))).toBe(true);

      const tags = (await lines("SQL_HASHTAGS")).join("\n");
      expect(tags).toMatch(/^TAGS 6=\d+ posts/m);
      expect(tags).toMatch(/^TAGS 3=\d+ posts/m);

      const fy = (await lines("SQL_FORYOU")).join("\n");
      expect(fy).toMatch(/^STORED [1-9]\d* of \d+ published posts/m);
      expect(fy).toMatch(/^AVG .*under5pct=[1-9]/m);
    } finally {
      await client.query("rollback");
    }
  });
});
