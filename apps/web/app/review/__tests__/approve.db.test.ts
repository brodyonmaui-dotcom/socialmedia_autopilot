import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Real dev DB (DATABASE_URL, migrated through 0021) inside ONE rolled-back transaction: the /review "Approve & schedule"
 * server action end to end (review → ready via applyCreatorLifecycle, drafts at the next open slots, the normal approve path).
 */
const url = process.env.DATABASE_URL;
const h = vi.hoisted(() => ({ pool: null as unknown, session: "" }));
vi.mock("../../../lib/db.js", () => ({ getPool: () => h.pool }));
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: async () => ({ id: h.session }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

const form = (o: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};

describe.skipIf(!url)("review: Approve & schedule (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let sp = 0;
  const run = randomUUID().slice(0, 8);
  const ids: Record<string, string> = {};
  let actions: typeof import("../actions.js");

  const reviewMedia = async (key: string) => {
    const id = (
      await db.query(
        `insert into media (content_hash, source_path, r2_key, duration_s, video_type, status, role, lifecycle, poster_key) values ($1, $2, $3, 20, 'workout', 'ready', 'final', 'review', 'posters/x.jpg') returning id`,
        [`dbt-review-${run}-${key}`, `auto/zz${run}-${key}.mp4`, `library/dbt-review-${run}-${key}.mp4`],
      )
    ).rows[0].id as string;
    const style = { v: 1, type: "workout", lengthS: [15, 30], shotS: [1, 2.2], beatSync: false, pick: "action", maxClips: 8, speed: 1, originalVolume: 0.15, music: { mode: "in-app" }, hookText: { on: true, position: "top", durationS: 2.5 }, fit: "fill" };
    await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, origin, finished_at) values ('workout', array[$1]::uuid[], $2::jsonb, 1, 'done', $1, 'manual', now())`, [id, JSON.stringify(style)]);
    const edl = { v: 1, fit: "fill", clips: [{ mediaId: id, inS: 0, outS: 5, speed: 1 }], texts: [], sound: null, originalVolume: 0.15, coverS: null };
    await db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id, finished_at) values ('auto', $1, $2::jsonb, 'done', $1, now())`, [id, JSON.stringify(edl)]);
    ids[key] = id;
  };
  const items = async (key: string) => (await db.query(`select platform, status, trial, scheduled_for, approved_at, batch_id from batch_items where media_id = $1 order by platform`, [ids[key]])).rows as Array<{ platform: string; status: string; trial: { tiktokDraft?: boolean } | null; scheduled_for: Date; approved_at: Date | null; batch_id: string }>;
  const lifecycle = async (key: string) => (await db.query(`select lifecycle from media where id = $1`, [ids[key]])).rows[0].lifecycle as string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 2 });
    db = await pool.connect();
    await db.query("begin");
    h.session = (await db.query(`insert into auth_sessions (token_hash, expires_at, hard_expires_at) values ($1, now() + interval '1 day', now() + interval '1 day') returning id`, [`dbt-rv-${run}`])).rows[0].id;
    h.pool = {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      connect: async () => {
        const name = `sp${++sp}`;
        return {
          query: async (sql: string, params?: unknown[]) => (sql === "begin" ? db.query(`savepoint ${name}`) : sql === "commit" ? db.query(`release savepoint ${name}`) : sql === "rollback" ? db.query(`rollback to savepoint ${name}`) : db.query(sql, params)),
          release: () => {},
        };
      },
    };
    process.env.TZ_CREATOR = "UTC";
    await reviewMedia("ok");
    await reviewMedia("bad");
    actions = await import("../actions.js");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("approves at the next open slots through the normal path; in-app music flags only the TikTok item; a second approve adds nothing", async () => {
    const r = await actions.approveReviewAction(form({ mediaId: ids.ok!, platform: ["instagram", "tiktok", "youtube"], caption: "Slow reps, honest weight. #gym", title: "Slow reps" }));
    expect(r).toMatchObject({ ok: true });
    const rows = await items("ok");
    expect(rows.map((x) => x.platform)).toEqual(["instagram", "tiktok", "youtube"]);
    for (const x of rows) {
      expect(x.status).toBe("approved");
      expect(x.approved_at).not.toBeNull();
      expect(x.scheduled_for.getTime()).toBeGreaterThan(Date.now());
      expect(x.scheduled_for.getTime()).toBeLessThan(Date.now() + 8 * 86_400_000);
    }
    expect(rows.find((x) => x.platform === "tiktok")!.trial).toEqual({ tiktokDraft: true });
    expect(rows.find((x) => x.platform === "instagram")!.trial).toBeNull();
    expect(rows.find((x) => x.platform === "youtube")!.trial).toBeNull();
    const batch = (await db.query(`select status from batches where id = $1`, [rows[0]!.batch_id])).rows[0];
    expect(batch.status).toBe("approved");
    expect(await lifecycle("ok")).toBe("scheduled");

    const again = await actions.approveReviewAction(form({ mediaId: ids.ok!, platform: ["instagram", "tiktok", "youtube"], caption: "x #gym" }));
    expect(again.ok).toBe(false);
    expect(await items("ok")).toHaveLength(3);
  });

  it("a caption that fails a block warning stays a draft and is reported", async () => {
    const r = await actions.approveReviewAction(form({ mediaId: ids.bad!, platform: ["instagram"], caption: "" }));
    expect(r).toMatchObject({ ok: true });
    expect((r as { note: string }).note).toMatch(/left as a draft/);
    const rows = await items("bad");
    expect(rows.map((x) => x.status)).toEqual(["draft"]);
    expect(rows[0]!.approved_at).toBeNull();
  });
});
