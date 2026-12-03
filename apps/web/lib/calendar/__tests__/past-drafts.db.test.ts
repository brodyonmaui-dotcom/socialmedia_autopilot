import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findCapBreaches, type CadenceSettings, type Platform } from "@autopilot/core";
import { loadCadence } from "@autopilot/db";
import { loadPastDraftCandidates, movePastDrafts, previewPastDrafts, writePastDraftMoves } from "../past-drafts.js";

/**
 * F30 "Move to next open slot" / "Fix past drafts (N)" against the scratch DB (DATABASE_URL). Fixtures sit in the week of
 * 2096-05-07 and `now` is 2096-05-09 12:00 UTC. Every clip is dedicated and has NO clean file (r2_key null), so the
 * outbox's listDue never sees the approved one while other DB tests tick in 2099. Items are inserted fresh each run
 * (ingest_key carries a run id) and rejected at the end (never deleted); leftovers of a crashed run are rejected first.
 */
const url = process.env.DATABASE_URL;
const WEEK = "2096-05-07";
const KEY = "test-f30-past:";
const TZ = "UTC";
const NOW = new Date("2096-05-09T12:00:00.000Z");
const RUN = `${Date.now()}`;

describe.skipIf(!url)("movePastDrafts (db)", () => {
  let pool: pg.Pool;
  let sessionId: string;
  let cadence: CadenceSettings;
  let batchId: string;
  let eventsBefore: number;
  const id: Record<string, string> = {};
  const clipIds: string[] = [];

  const item = async (i: string) => (await pool.query("select * from batch_items where id = $1", [i])).rows[0];
  const events = async (i: string) => (await pool.query("select * from batch_item_events where batch_item_id = $1 and id > $2 order by id", [i, eventsBefore])).rows;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    cadence = await loadCadence(pool);
    sessionId = (
      await pool.query(
        `insert into auth_sessions (token_hash, expires_at, hard_expires_at, revoked_at)
         values ('test-f30-past-db', now() + interval '1 day', now() + interval '1 day', now())
         on conflict (token_hash) do update set revoked_at = coalesce(auth_sessions.revoked_at, now()) returning id`,
      )
    ).rows[0].id;
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    const found = (await pool.query("select id from batches where week_start = $1 order by created_at, id limit 1", [WEEK])).rows[0];
    batchId = found?.id ?? (await pool.query("insert into batches (week_start, status) values ($1, 'draft') returning id", [WEEK])).rows[0].id;

    const clip = async (name: string): Promise<string> => {
      const hash = `test-f30-past-${name}`;
      await pool.query("insert into media (content_hash, source_path, status, role) values ($1, $2, 'ready', 'final') on conflict (content_hash) do nothing", [hash, `/clips/${hash}.mp4`]);
      const mid = (await pool.query("select id from media where content_hash = $1", [hash])).rows[0].id as string;
      await pool.query("update media set lifecycle = 'new', ig_media_id = null where id = $1", [mid]); // heal a crashed earlier run
      clipIds.push(mid);
      return mid;
    };
    const put = async (key: string, mediaId: string, platform: Platform, status: string, at: string, caption = "Morning stretch"): Promise<string> =>
      (
        await pool.query(
          `insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status, ingest_key, approved_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, case when $7 in ('approved', 'published') then $9::timestamptz end) returning id`,
          [batchId, mediaId, platform, caption, platform === "youtube" ? caption : null, at, status, `${KEY}${RUN}:${key}`, new Date("2096-05-01T00:00:00Z")],
        )
      ).rows[0].id as string;

    id.tt1 = await put("tt1", await clip("tt1"), "tiktok", "draft", "2096-05-08T09:00:00Z");
    id.tt2 = await put("tt2", await clip("tt2"), "tiktok", "draft", "2096-05-08T10:00:00Z");
    id.tt3 = await put("tt3", await clip("tt3"), "tiktok", "draft", "2096-05-09T08:00:00Z");
    id.day11 = await put("yt-day11", await clip("yt11"), "youtube", "draft", "2096-05-08T08:00:00Z", "Day 11 of the climb");
    id.day10 = await put("yt-day10", await clip("yt10"), "youtube", "draft", "2096-05-08T11:00:00Z", "Day 10 of the climb");
    id.approved = await put("tt-approved", await clip("tt-approved"), "tiktok", "approved", "2096-05-08T07:00:00Z");
    id.future = await put("tt-future", await clip("tt-future"), "tiktok", "draft", "2096-05-10T13:00:00Z");
    // Duplicate guard: the same clip already went out on TikTok 10 days ago.
    const dupClip = await clip("tt-dup");
    id.dup = await put("tt-dup", dupClip, "tiktok", "draft", "2096-05-08T06:00:00Z"); // first: a posted clip can't take a new draft (0019)
    id.dupPosted = await put("tt-dup-posted", dupClip, "tiktok", "published", "2096-04-29T10:00:00Z");
    // 0021: an Instagram draft whose clip turned out to be an Instagram catch-up clip (set after the insert, as an old row would be).
    const igClip = await clip("ig-catchup");
    id.ig = await put("ig-catchup", igClip, "instagram", "draft", "2096-05-08T12:00:00Z");
    await pool.query("update media set ig_media_id = $2 where id = $1", [igClip, `test-f30-${RUN}`]);
    eventsBefore = Number((await pool.query("select coalesce(max(id), 0) as m from batch_item_events")).rows[0].m);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    await pool.query("update media set ig_media_id = null where id = any($1::uuid[])", [clipIds]);
    await pool.end();
  });

  it("the preview is read-only", async () => {
    const before = await item(id.tt1!);
    const rows = await previewPastDrafts(pool, [id.tt1!, id.approved!], NOW, TZ);
    expect(rows.find((r) => r.id === id.tt1)!.to).not.toBeNull();
    expect(rows.find((r) => r.id === id.approved)).toMatchObject({ to: null, reason: "not-past" });
    expect((await item(id.tt1!)).scheduled_for).toEqual(before.scheduled_for);
    expect(await events(id.tt1!)).toEqual([]);
  });

  it("the guard's AP001 inside the transaction skips just that item (locked) and the rest is written", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const cands = await loadPastDraftCandidates(client, [id.ig!, id.tt1!], true);
      expect(cands.find((c) => c.id === id.ig)!.locked).toBe(true); // the pre-check sees it too
      // Force the write past the pre-check: the database guard (0021) must still refuse it.
      const plan = cands.map((c) => ({ id: c.id, platform: c.platform, mediaId: c.mediaId, batchId: c.batchId, weekStart: c.weekStart, from: c.scheduledFor, to: "2096-05-09T16:30:00.000Z", series: null, title: "t" }));
      const out = await writePastDraftMoves(client, plan, cands, NOW, sessionId);
      expect(out.find((r) => r.id === id.ig)).toMatchObject({ to: null, reason: "locked" });
      expect(out.find((r) => r.id === id.tt1)!.to).toBe("2096-05-09T16:30:00.000Z");
      expect(new Date((await client.query("select scheduled_for from batch_items where id = $1", [id.tt1])).rows[0].scheduled_for).toISOString()).toBe("2096-05-09T16:30:00.000Z");
    } finally {
      await client.query("rollback"); // nothing from this test stays
      client.release();
    }
    expect(new Date((await item(id.tt1!)).scheduled_for).toISOString()).toBe("2096-05-08T09:00:00.000Z");
  });

  it("Fix past drafts: drafts only move, stay drafts, keep order per platform (series by day), respect caps, one event each", async () => {
    const all = Object.values(id);
    const rows = await movePastDrafts(pool, all, NOW, TZ, sessionId);
    const to = (k: string) => rows.find((r) => r.id === id[k])!;
    for (const k of ["tt1", "tt2", "tt3", "day10", "day11"]) expect(to(k).to, k).not.toBeNull();
    // Never moved: approved, future, already-published, the duplicate, the locked Instagram catch-up clip.
    expect(to("approved")).toMatchObject({ to: null, reason: "not-past" });
    expect(to("future")).toMatchObject({ to: null, reason: "not-past" });
    expect(to("dupPosted")).toMatchObject({ to: null, reason: "not-past" });
    expect(to("dup")).toMatchObject({ to: null, reason: "duplicate" });
    expect(to("ig")).toMatchObject({ to: null, reason: "locked" });

    // Order: TikTok oldest first; YouTube Day 10 before Day 11 although Day 11 was older.
    const ms = (k: string) => Date.parse(to(k).to!);
    expect(ms("tt1")).toBeLessThan(ms("tt2"));
    expect(ms("tt2")).toBeLessThan(ms("tt3"));
    expect(ms("day10")).toBeLessThan(ms("day11"));
    for (const k of ["tt1", "tt2", "tt3", "day10", "day11"]) expect(ms(k)).toBeGreaterThanOrEqual(NOW.getTime() + 30 * 60_000);
    const moved = rows.filter((r) => r.to).map((r) => ({ platform: r.platform, scheduledFor: r.to! }));
    expect(findCapBreaches(moved, cadence, TZ)).toEqual([]);

    for (const k of ["tt1", "tt2", "tt3", "day10", "day11"]) {
      const row = await item(id[k]!);
      expect(row.status, k).toBe("draft");
      expect(row.approved_at, k).toBeNull();
      expect(new Date(row.scheduled_for).toISOString()).toBe(to(k).to);
      const ev = await events(id[k]!);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ kind: "move", from_status: "draft", to_status: "draft", session_id: sessionId });
      expect(ev[0].detail).toMatchObject({ reason: "past-draft", from: to(k).from, to: to(k).to });
    }
    for (const k of ["approved", "future", "dupPosted", "dup", "ig"]) expect(await events(id[k]!), k).toEqual([]);
    const approved = await item(id.approved!);
    expect(approved.status).toBe("approved");
    expect(new Date(approved.scheduled_for).toISOString()).toBe("2096-05-08T07:00:00.000Z");
  });

  it("a second tap finds nothing past (the moved drafts are in the future now) and writes nothing", async () => {
    const rows = await movePastDrafts(pool, [id.tt1!, id.tt2!], NOW, TZ, sessionId);
    expect(rows.every((r) => r.to === null && r.reason === "not-past")).toBe(true);
    expect(await events(id.tt1!)).toHaveLength(1);
  });
});
