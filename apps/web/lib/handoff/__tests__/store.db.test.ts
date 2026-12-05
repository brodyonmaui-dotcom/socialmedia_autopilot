import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_CLEAN_FILE } from "../logic.js";
import { dropItem, listHandoff, loadShareable, markPosted, RELOAD, SKIP_LOCK_KEY, skipToNextDay } from "../store.js";

/**
 * Runs against a real dev DB (DATABASE_URL), like batches/pg-store.db.test.ts. The store opens its own
 * transactions, so the test uses two throwaway batches far in the future (weeks 2097-11-11, approved,
 * and 2097-11-18, draft), found-or-created and reset each run. Two dedicated clips (one with a clean file, one
 * without) carry the fixtures; migration 0019 refuses to revive a rejected item, so every run inserts fresh items.
 * At the end every fixture item (title "f10-…") is left rejected and both batches draft. Nothing is ever deleted.
 * The weeks are this file's alone: no other test seeds 2097-11, and skipToNextDay counts every Snapchat
 * item in the DB, so another test's posts here would shift the expected days. Keep other tests off it.
 * The two skip-race tests each use their own "today" and day window (RACE_NOW, WAIT_NOW), so their expected days
 * don't depend on what an earlier test left behind: one failure stays one failure.
 */
const url = process.env.DATABASE_URL;
const TZ = "Europe/London"; // fixture zone, not the creator's
const NOW = new Date("2097-11-13T12:00:00.000Z"); // local day 2097-11-13 (GMT)
const RACE_NOW = new Date("2097-11-20T12:00:00.000Z"); // concurrent-skips test: due 11-20, nothing else on 11-20..12-04
const WAIT_NOW = new Date("2097-11-27T12:00:00.000Z"); // in-flight-skip test: due 11-27, nothing else on 11-27..12-11
const SESSION = randomUUID();

describe.skipIf(!url)("handoff store (db)", () => {
  let pool: pg.Pool;
  let okBatch: string;
  let draftBatch: string;
  let clean: string;
  let raw: string;
  const ids: Record<string, string> = {};

  const item = async (id: string) => (await pool.query("select * from batch_items where id = $1", [id])).rows[0];
  const events = async (id: string, kind: string) =>
    (await pool.query("select * from batch_item_events where batch_item_id = $1 and kind = $2 and session_id = $3 order by id", [id, kind, SESSION])).rows;
  const ours = <T extends { batchId: string }>(xs: T[]): T[] => xs.filter((x) => x.batchId === okBatch || x.batchId === draftBatch);

  /** Waits (pg_locks, not a sleep) until `n` sessions are queued on an advisory lock held by `holderPid`; fails after 10 s. */
  const queuedBehind = async (holderPid: number, n: number): Promise<void> => {
    const until = Date.now() + 10_000;
    for (;;) {
      const { rows } = await pool.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and $1 = any(pg_blocking_pids(pid))`, [holderPid]);
      if (rows[0].n >= n) return;
      if (Date.now() > until) throw new Error(`expected ${n} skip(s) queued behind the held skip lock, saw ${rows[0].n}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const batch = async (week: string, status: string): Promise<string> => {
    const found = (await pool.query("select id from batches where week_start = $1 order by created_at, id limit 1", [week])).rows[0];
    const id = found?.id ?? (await pool.query("insert into batches (week_start, status) values ($1, 'draft') returning id", [week])).rows[0].id;
    await pool.query("update batch_items set status = 'rejected', approved_at = null, approved_session = null where batch_id = $1 and title like 'f10-%'", [id]);
    await pool.query(`update batches set status = $2, approved_at = case when $2 = 'approved' then now() else null end, updated_at = now() where id = $1`, [id, status]);
    return id;
  };

  const fixture = async (tag: string, batchId: string, media: string, platform: string, at: string, status: string, approved: boolean): Promise<string> => {
    const id: string = (
      await pool.query("insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status) values ($1, $2, $3, '', $4, $5, 'draft') returning id", [batchId, media, platform, tag, at])
    ).rows[0].id;
    await pool.query(
      `update batch_items set media_id = $2, platform = $3, caption = 'Pull day, slow and boring\nsecond line #gym #lifting #extra', scheduled_for = $4,
              status = $5, approved_at = case when $6 then now() else null end, approved_session = null, platform_post_url = null, updated_at = now()
        where id = $1`,
      [id, media, platform, at, status, approved],
    );
    return id;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 6 });
    const clip = async (hash: string, r2: string | null): Promise<string> => {
      await pool.query("insert into media (content_hash, source_path, r2_key, status, role) values ($1, $2, $3, 'ready', 'final') on conflict (content_hash) do nothing", [hash, `/clips/${hash}.mp4`, r2]);
      return (await pool.query("select id from media where content_hash = $1", [hash])).rows[0].id;
    };
    clean = await clip("test-handoff-clean", "library/test-handoff-clean.mp4");
    raw = await clip("test-handoff-raw", null);
    okBatch = await batch("2097-11-11", "approved");
    draftBatch = await batch("2097-11-18", "draft");
    await pool.query("update media set lifecycle = 'new' where id = any($1) and lifecycle <> 'new'", [[clean, raw]]); // heal a crashed earlier run

    ids.today = await fixture("f10-today", okBatch, clean, "snapchat", "2097-11-13T18:00:00Z", "approved", true);
    ids.missedRaw = await fixture("f10-missed-raw", okBatch, raw, "snapchat", "2097-11-11T18:00:00Z", "approved", true);
    ids.future = await fixture("f10-future", okBatch, clean, "snapchat", "2097-11-15T18:00:00Z", "approved", true);
    ids.noApprovedAt = await fixture("f10-no-approved-at", okBatch, clean, "snapchat", "2097-11-13T08:00:00Z", "approved", false);
    ids.instagram = await fixture("f10-instagram", okBatch, clean, "instagram", "2097-11-13T08:00:00Z", "approved", true);
    ids.draftStatus = await fixture("f10-draft", okBatch, clean, "snapchat", "2097-11-13T08:00:00Z", "draft", false);
    ids.draftBatch = await fixture("f10-draft-batch", draftBatch, clean, "snapchat", "2097-11-13T08:00:00Z", "approved", true);
  });

  afterAll(async () => {
    for (const b of [okBatch, draftBatch]) {
      if (!b) continue;
      await pool.query("update batch_items set status = 'rejected', approved_at = null, approved_session = null where batch_id = $1 and title like 'f10-%'", [b]);
      await pool.query("update batches set status = 'draft', approved_at = null where id = $1", [b]);
    }
    await pool?.end();
  });

  it("lists only snapchat + approved + approved_at + batch approved, due today or missed", async () => {
    const l = await listHandoff(pool, NOW, TZ, []);
    expect(ours(l.today).map((i) => i.id)).toEqual([ids.today]);
    expect(ours(l.missed).map((i) => i.id)).toEqual([ids.missedRaw]);
    const t = ours(l.today)[0]!;
    expect(t).toMatchObject({ bucket: "today", localDay: "2097-11-13", hasCleanFile: true, blocks: [], caption: "Pull day, slow and boring #gym #lifting" });
    expect(t.checklist.length).toBeGreaterThan(0);
    expect(ours(l.missed)[0]!.blocks).toEqual([NO_CLEAN_FILE]);
  });

  it("loadShareable: only the due item with a clean file", async () => {
    expect(await loadShareable(pool, ids.today!, NOW, TZ)).toEqual({ r2Key: expect.any(String) });
    for (const k of ["missedRaw", "future", "noApprovedAt", "instagram", "draftStatus", "draftBatch"]) {
      expect(await loadShareable(pool, ids[k]!, NOW, TZ), k).toBeNull();
    }
    expect(await loadShareable(pool, randomUUID(), NOW, TZ)).toBeNull();
  });

  it("markPosted is conditional, drops an off-host link and writes one event with the session", async () => {
    expect(await markPosted(pool, ids.today!, SESSION, "https://snapchat.com.evil.example/x", NOW)).toEqual({ ok: true });
    const r = await item(ids.today!);
    expect(r.status).toBe("published");
    expect(r.platform_post_url).toBeNull();
    expect(r.updated_at.toISOString()).toBe(NOW.toISOString());
    expect(await markPosted(pool, ids.today!, SESSION, null, NOW)).toEqual({ ok: false, reason: RELOAD });
    const ev = await events(ids.today!, "snap-posted");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ from_status: "approved", to_status: "published", session_id: SESSION });
    // Not listed any more; the others are refused too.
    expect(ours((await listHandoff(pool, NOW, TZ, [])).today)).toEqual([]);
    for (const k of ["noApprovedAt", "instagram", "draftBatch"]) expect((await markPosted(pool, ids[k]!, SESSION, null, NOW)).ok, k).toBe(false);
  });

  it("markPosted keeps a snapchat.com https link", async () => {
    const id = await fixture("f10-link", okBatch, clean, "snapchat", "2097-11-12T18:00:00Z", "approved", true);
    expect(await markPosted(pool, id, SESSION, "https://www.snapchat.com/spotlight/abc", NOW)).toEqual({ ok: true });
    expect((await item(id)).platform_post_url).toBe("https://www.snapchat.com/spotlight/abc");
  });

  it("two concurrent markPosted calls publish once, with one event", async () => {
    const id = await fixture("f10-post-race", okBatch, clean, "snapchat", "2097-11-10T18:00:00Z", "approved", true);
    const rs = await Promise.all([markPosted(pool, id, SESSION, null, NOW), markPosted(pool, id, SESSION, null, NOW)]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok)).toEqual([{ ok: false, reason: RELOAD }]);
    expect(await events(id, "snap-posted")).toHaveLength(1);
  });

  it("skip moves a missed item to the next free day after today, same local time, audited", async () => {
    expect(await skipToNextDay(pool, ids.missedRaw!, SESSION, TZ, NOW)).toEqual({ ok: true, to: "2097-11-14" });
    const r = await item(ids.missedRaw!);
    expect(r.scheduled_for.toISOString()).toBe("2097-11-14T18:00:00.000Z");
    expect(r.status).toBe("approved");
    const ev = await events(ids.missedRaw!, "snap-skip");
    expect(ev.at(-1)).toMatchObject({ from_status: "approved", to_status: "approved", detail: { from: "2097-11-11T18:00:00.000Z", to: "2097-11-14T18:00:00.000Z" } });
    // Now in the future: not due, so a second skip is refused.
    expect((await skipToNextDay(pool, ids.missedRaw!, SESSION, TZ, NOW)).ok).toBe(false);
    for (const k of ["noApprovedAt", "instagram", "draftBatch"]) expect((await skipToNextDay(pool, ids[k]!, SESSION, TZ, NOW)).ok, k).toBe(false);
  });

  it("two concurrent skips never land on the same day", async () => {
    const x = await fixture("f10-race-x", okBatch, clean, "snapchat", "2097-11-20T09:00:00Z", "approved", true);
    const y = await fixture("f10-race-y", okBatch, clean, "snapchat", "2097-11-20T10:00:00Z", "approved", true);
    // Both skips start while a held skip lock makes them wait, and race for it the moment it's released: they really
    // overlap, instead of one perhaps finishing before the other starts.
    const gate = await pool.connect();
    await gate.query("begin");
    const gatePid: number = (await gate.query("select pg_backend_pid() as pid")).rows[0].pid;
    await gate.query("select pg_advisory_xact_lock(hashtext($1))", [SKIP_LOCK_KEY]);
    const both = Promise.allSettled([skipToNextDay(pool, x, SESSION, TZ, RACE_NOW), skipToNextDay(pool, y, SESSION, TZ, RACE_NOW)]);
    try {
      await queuedBehind(gatePid, 2);
    } finally {
      await gate.query("commit").catch(() => {});
      gate.release();
      await both; // allSettled never throws: no skip outlives this test
    }
    const [rx, ry] = (await both).map((r) => (r.status === "fulfilled" ? r.value : { ok: false as const, reason: String(r.reason) }));
    expect(rx).toMatchObject({ ok: true });
    expect(ry).toMatchObject({ ok: true });
    const days = [rx, ry].map((r) => (r?.ok ? r.to : "")).sort();
    // Nothing else holds 11-21 or 11-22: the first two free days after today, one each.
    expect(days).toEqual(["2097-11-21", "2097-11-22"]);
  }, 20_000); // room for queuedBehind's own 10 s limit, so a skip that never queues fails with its message

  it("a skip waits for an in-flight skip and sees the day it took", async () => {
    // Simulate skip A mid-transaction: it holds the skip lock and has moved z onto 11-28, the first free day after
    // WAIT_NOW (so the day B would pick from a stale read), but not committed.
    const z = await fixture("f10-race-z", okBatch, clean, "snapchat", "2097-11-27T09:30:00Z", "approved", true);
    const w = await fixture("f10-race-w", okBatch, clean, "snapchat", "2097-11-27T10:30:00Z", "approved", true);
    const a = await pool.connect();
    let b: Promise<unknown> | undefined;
    try {
      await a.query("begin");
      const aPid: number = (await a.query("select pg_backend_pid() as pid")).rows[0].pid;
      await a.query("select pg_advisory_xact_lock(hashtext($1))", [SKIP_LOCK_KEY]);
      await a.query("update batch_items set scheduled_for = '2097-11-28T09:30:00Z' where id = $1", [z]);
      let settled = false;
      const skip = skipToNextDay(pool, w, SESSION, TZ, WAIT_NOW).finally(() => (settled = true));
      b = skip.catch(() => {});
      await queuedBehind(aPid, 1); // B is queued on the skip lock behind A (seen in pg_locks, not assumed after a sleep)
      expect(settled).toBe(false);
      await a.query("commit");
      // Without the lock B would read z on 11-27 and pick 11-28 too.
      expect(await skip).toEqual({ ok: true, to: "2097-11-29" });
    } finally {
      await a.query("rollback").catch(() => {});
      a.release();
      await b; // no skip outlives this test
    }
  }, 20_000);

  it("drop rejects with F2 semantics + a snap-drop event; a second drop is refused", async () => {
    expect(await dropItem(pool, ids.future!, SESSION, NOW)).toEqual({ ok: true });
    const r = await item(ids.future!);
    expect(r).toMatchObject({ status: "rejected", approved_at: null, approved_session: null });
    expect(await events(ids.future!, "snap-drop")).toHaveLength(1);
    expect(await dropItem(pool, ids.future!, SESSION, NOW)).toEqual({ ok: false, reason: RELOAD });
    // Other items in the batch are still live, so it stays approved.
    expect((await pool.query("select status from batches where id = $1", [okBatch])).rows[0].status).toBe("approved");
  });
});
