import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findCapBreaches, type CadenceSettings, type Platform } from "@autopilot/core";
import { loadCadence } from "@autopilot/db";
import { ROLL_PAST_DRAFTS_KEY, runRollPastDraftsOnce } from "../jobs/roll-past-drafts.js";

/**
 * F30 roll-past-drafts against the scratch DB (DATABASE_URL). The job moves EVERY draft more than 15 min past, so `now`
 * is 1998-06-10 12:00 UTC: nothing else in the scratch DB is a draft that old (other suites use 1999 and later), and the
 * fixtures (week of 1998-06-08) are the only candidates. Dedicated clips without a clean file (the outbox never sees the
 * approved ones); fresh ingest keys per run; everything is rejected at the end and the run's alert acknowledged (nothing
 * is deleted). The roll_past_drafts setting is restored.
 */
const url = process.env.DATABASE_URL;
const WEEK = "1998-06-08";
const KEY = "test-f30-roll:";
const TZ = "UTC";
const NOW = new Date("1998-06-10T12:00:00.000Z");
const RUN = `${Date.now()}`;

describe.skipIf(!url)("roll-past-drafts job (db)", () => {
  let pool: pg.Pool;
  let cadence: CadenceSettings;
  let batchId: string;
  let eventsBefore: number;
  let setting: { existed: boolean; value: unknown };
  const id: Record<string, string> = {};
  const clipIds: string[] = [];
  const at: Record<string, string> = {};

  const item = async (i: string) => (await pool.query("select * from batch_items where id = $1", [i])).rows[0];
  const events = async (i: string) => (await pool.query("select * from batch_item_events where batch_item_id = $1 and id > $2 order by id", [i, eventsBefore])).rows;
  const alerts = async () => (await pool.query("select * from alerts where kind = 'drafts-rolled' and created_at = $1 and acknowledged_at is null", [NOW])).rows; // earlier runs' rows are acknowledged in beforeAll
  const setToggle = (v: boolean) => pool.query(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [ROLL_PAST_DRAFTS_KEY, JSON.stringify(v)]);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    cadence = await loadCadence(pool);
    const s = (await pool.query("select value from settings where key = $1", [ROLL_PAST_DRAFTS_KEY])).rows[0];
    setting = { existed: !!s, value: s?.value };
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    await pool.query("update alerts set acknowledged_at = coalesce(acknowledged_at, now()) where kind = 'drafts-rolled' and created_at = $1", [NOW]);
    const found = (await pool.query("select id from batches where week_start = $1 order by created_at, id limit 1", [WEEK])).rows[0];
    batchId = found?.id ?? (await pool.query("insert into batches (week_start, status) values ($1, 'draft') returning id", [WEEK])).rows[0].id;

    const clip = async (name: string): Promise<string> => {
      const hash = `test-f30-roll-${name}`;
      await pool.query("insert into media (content_hash, source_path, status, role) values ($1, $2, 'ready', 'final') on conflict (content_hash) do nothing", [hash, `/clips/${hash}.mp4`]);
      const mid = (await pool.query("select id from media where content_hash = $1", [hash])).rows[0].id as string;
      await pool.query("update media set lifecycle = 'new', ig_media_id = null where id = $1", [mid]);
      clipIds.push(mid);
      return mid;
    };
    const put = async (key: string, platform: Platform, status: string, when: string, caption = "Morning stretch"): Promise<void> => {
      at[key] = when;
      id[key] = (
        await pool.query(
          `insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status, ingest_key, approved_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, case when $7 not in ('draft', 'rejected') then $9::timestamptz end) returning id`,
          [batchId, await clip(key), platform, caption, platform === "youtube" ? caption : null, when, status, `${KEY}${RUN}:${key}`, new Date("1998-06-01T00:00:00Z")],
        )
      ).rows[0].id as string;
    };
    await put("tt-a", "tiktok", "draft", "1998-06-09T09:00:00.000Z");
    await put("tt-b", "tiktok", "draft", "1998-06-09T10:00:00.000Z");
    await put("tt-c", "tiktok", "draft", "1998-06-10T08:00:00.000Z");
    await put("yt-day2", "youtube", "draft", "1998-06-09T08:00:00.000Z", "Day 2 of the cut");
    await put("yt-day1", "youtube", "draft", "1998-06-10T09:00:00.000Z", "Day 1 of the cut");
    await put("recent", "tiktok", "draft", "1998-06-10T11:50:00.000Z"); // 10 min past: not yet
    for (const status of ["approved", "queued", "publishing", "published", "rejected", "unknown", "failed"]) await put(status, "youtube", status, "1998-06-09T07:00:00.000Z");
    await put("ig-locked", "instagram", "draft", "1998-06-09T12:00:00.000Z");
    await pool.query("update media set ig_media_id = $2 where id = (select media_id from batch_items where id = $1)", [id["ig-locked"], `test-f30-roll-${RUN}`]);
    eventsBefore = Number((await pool.query("select coalesce(max(id), 0) as m from batch_item_events")).rows[0].m);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    await pool.query("update alerts set acknowledged_at = coalesce(acknowledged_at, now()) where kind = 'drafts-rolled' and created_at = $1", [NOW]);
    await pool.query("update media set ig_media_id = null where id = any($1::uuid[])", [clipIds]);
    if (setting?.existed) await pool.query("update settings set value = $2::jsonb where key = $1", [ROLL_PAST_DRAFTS_KEY, JSON.stringify(setting.value)]);
    else await pool.query("update settings set value = 'true'::jsonb where key = $1", [ROLL_PAST_DRAFTS_KEY]); // the default; never deleted
    await pool.end();
  });

  it("setting off: nothing moves, no alert", async () => {
    await setToggle(false);
    const r = await runRollPastDraftsOnce(pool, { timeZone: TZ, now: NOW, log: () => {} });
    expect(r.skipped).toBe("paused");
    expect(await events(id["tt-a"]!)).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it("on (the default): drafts only move, stay drafts, in order with caps; locked reported; one alert; one event each", async () => {
    await setToggle(true);
    const lines: string[] = [];
    const r = await runRollPastDraftsOnce(pool, { timeZone: TZ, now: NOW, log: (l) => lines.push(l) });
    expect(r).toMatchObject({ found: 6, moved: 5, stayed: { locked: 1 }, alertRaised: true, skipped: null });
    expect(lines).toEqual(["[roll-past-drafts] found 6 · moved 5 · stayed locked 1 · alert raised"]);

    const moved = ["tt-a", "tt-b", "tt-c", "yt-day1", "yt-day2"];
    const to: Record<string, number> = {};
    for (const k of moved) {
      const row = await item(id[k]!);
      expect(row.status, k).toBe("draft");
      expect(row.approved_at, k).toBeNull();
      to[k] = new Date(row.scheduled_for).getTime();
      expect(to[k], k).toBeGreaterThanOrEqual(NOW.getTime() + 30 * 60_000);
      const ev = await events(id[k]!);
      expect(ev, k).toHaveLength(1);
      expect(ev[0]).toMatchObject({ kind: "move", from_status: "draft", to_status: "draft", session_id: null });
      expect(ev[0].detail).toMatchObject({ reason: "past-draft", from: at[k], auto: true });
    }
    expect(to["tt-a"]!).toBeLessThan(to["tt-b"]!);
    expect(to["tt-b"]!).toBeLessThan(to["tt-c"]!);
    expect(to["yt-day1"]!).toBeLessThan(to["yt-day2"]!); // the series keeps its day order
    expect(findCapBreaches(moved.map((k) => ({ platform: (k.startsWith("tt") ? "tiktok" : "youtube") as Platform, scheduledFor: new Date(to[k]!).toISOString() })), cadence, TZ)).toEqual([]);

    // Never touched: not yet 15 min past, every non-draft status, the locked Instagram catch-up clip.
    for (const k of ["recent", "approved", "queued", "publishing", "published", "rejected", "unknown", "failed", "ig-locked"]) {
      const row = await item(id[k]!);
      expect(new Date(row.scheduled_for).toISOString(), k).toBe(at[k]);
      expect(row.status, k).toBe(k === "recent" || k === "ig-locked" ? "draft" : k);
      expect(await events(id[k]!), k).toEqual([]);
    }

    const a = await alerts();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ batch_item_id: null, platform: "all", acknowledged_at: null });
    expect(a[0].message).toBe(
      "Moved 5 drafts you hadn't approved to the next open slots. They're still drafts: approve them in the calendar. 1 stayed: 1 the clip is already posted, archived or a raw take.",
    );
  });

  it("the next tick moves nothing more (the drafts are in the future now) and raises no second alert", async () => {
    const r = await runRollPastDraftsOnce(pool, { timeZone: TZ, now: new Date(NOW.getTime() + 60_000), log: () => {} });
    expect(r).toMatchObject({ moved: 0, alertRaised: false });
    expect(await alerts()).toHaveLength(1);
    expect(await events(id["tt-a"]!)).toHaveLength(1);
  });
});
