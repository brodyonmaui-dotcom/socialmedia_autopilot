import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lifecycleFromItems, type ClipItemFact, type Lifecycle } from "@autopilot/core";
import { applyCreatorLifecycle, clipLifecycle, isClipLockedError, loadClipFacts } from "../lifecycle.js";

/**
 * Migration 0019 against a real database (DATABASE_URL): the triggers keep media.lifecycle in step with the calendar,
 * the guard refuses pending posts for locked clips on every platform, and the SQL agrees with the pure rules in
 * packages/core/src/lifecycle.ts. Every row uses fresh ids, so it runs next to the other db tests.
 */
const url = process.env.DATABASE_URL;
const PLATFORMS = ["instagram", "youtube", "tiktok", "snapchat"] as const;

describe.skipIf(!url)("clip lifecycle (db, migration 0019)", () => {
  let pool: pg.Pool;
  let batchId: string;
  const at = (h: number) => new Date(Date.UTC(2031, 0, 6, h)).toISOString();

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    batchId = (await pool.query(`insert into batches (week_start, status) values ('2031-01-06', 'draft') returning id`)).rows[0].id;
  });
  afterAll(async () => {
    await pool?.end();
  });

  const clip = async (o: { role?: "raw" | "final"; lifecycle?: Lifecycle; derivedFrom?: string } = {}): Promise<string> =>
    (
      await pool.query(`insert into media (content_hash, r2_key, status, role, lifecycle, derived_from) values ($1, $2, 'ready', $3, $4, $5) returning id`, [
        `test-lifecycle-${randomUUID()}`,
        `library/${randomUUID()}.mp4`,
        o.role ?? "final",
        o.lifecycle ?? "new",
        o.derivedFrom ?? null,
      ])
    ).rows[0].id;
  const item = async (mediaId: string, platform: string, status = "draft", h = 12): Promise<string> =>
    (await pool.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, $3, $4, $5) returning id`, [batchId, mediaId, platform, at(h), status])).rows[0].id;
  const setStatus = (id: string, status: string) => pool.query(`update batch_items set status = $2, updated_at = now() where id = $1`, [id, status]);
  const rejectAlreadyPosted = async (id: string) => {
    await setStatus(id, "rejected");
    await pool.query(`insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail) values ($1, 'reject', 'draft', 'rejected', '{"reason":"already-posted"}'::jsonb)`, [id]);
  };
  const life = async (id: string) => (await pool.query(`select lifecycle, lifecycle_at from media where id = $1`, [id])).rows[0] as { lifecycle: Lifecycle; lifecycle_at: Date | null };
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      return isClipLockedError(err);
    }
    return false;
  };

  it("a draft puts a new clip in scheduled; it stays scheduled while any platform is pending; the last publish makes it posted", async () => {
    const m = await clip();
    const ig = await item(m, "instagram");
    const yt = await item(m, "youtube", "draft", 13);
    expect((await life(m)).lifecycle).toBe("scheduled");
    for (const s of ["approved", "queued", "publishing", "published"]) await setStatus(ig, s);
    expect((await life(m)).lifecycle).toBe("scheduled"); // YouTube still to go: cross-posting continues
    await setStatus(yt, "approved");
    await setStatus(yt, "published");
    const l = await life(m);
    expect(l.lifecycle).toBe("posted");
    expect(l.lifecycle_at).not.toBeNull();
  });

  it("a posted clip can't be redrafted on ANY platform, nor a rejected post of it revived", async () => {
    const m = await clip();
    const ig = await item(m, "instagram");
    const yt = await item(m, "youtube");
    await setStatus(yt, "rejected");
    await setStatus(ig, "published");
    expect((await life(m)).lifecycle).toBe("posted");
    for (const p of PLATFORMS) {
      for (const s of ["draft", "approved", "queued"]) expect(await refused(item(m, p, s))).toBe(true);
    }
    expect(await refused(setStatus(yt, "draft"))).toBe(true);
    // Recording history is still allowed (a published / rejected row is a fact, not a new post).
    await item(m, "tiktok", "published");
    await item(m, "snapchat", "rejected");
    expect((await life(m)).lifecycle).toBe("posted");
  });

  it("every post plainly rejected → back to new, and it can be scheduled again", async () => {
    const m = await clip({ lifecycle: "ready" });
    const a = await item(m, "instagram");
    const b = await item(m, "tiktok");
    await setStatus(a, "rejected");
    expect((await life(m)).lifecycle).toBe("scheduled");
    await setStatus(b, "rejected");
    expect((await life(m)).lifecycle).toBe("new");
    await item(m, "instagram", "draft", 15);
    expect((await life(m)).lifecycle).toBe("scheduled");
  });

  it("an 'Already posted' reject counts as gone out: posted when nothing else is pending", async () => {
    const solo = await clip();
    await rejectAlreadyPosted(await item(solo, "instagram"));
    expect((await life(solo)).lifecycle).toBe("posted");
    expect(await refused(item(solo, "youtube"))).toBe(true);

    const pair = await clip();
    const ig = await item(pair, "instagram");
    const yt = await item(pair, "youtube");
    await rejectAlreadyPosted(ig);
    expect((await life(pair)).lifecycle).toBe("scheduled"); // YouTube still goes
    await setStatus(yt, "rejected");
    expect((await life(pair)).lifecycle).toBe("posted");
  });

  it("a failed or unknown post holds the clip in scheduled; a retry is allowed", async () => {
    const m = await clip();
    const ig = await item(m, "instagram");
    await setStatus(ig, "failed");
    expect((await life(m)).lifecycle).toBe("scheduled");
    await setStatus(ig, "queued");
    await setStatus(ig, "unknown");
    expect((await life(m)).lifecycle).toBe("scheduled");
    await setStatus(ig, "published");
    expect((await life(m)).lifecycle).toBe("posted");
  });

  it("archived, used, review and raw clips get no pending post", async () => {
    for (const o of [{ lifecycle: "archived" as const }, { lifecycle: "used" as const, role: "raw" as const }, { lifecycle: "review" as const }, { role: "raw" as const }]) {
      const m = await clip(o);
      for (const p of PLATFORMS) expect(await refused(item(m, p))).toBe(true);
    }
  });

  it("moving a pending post onto a locked clip is refused", async () => {
    const ok = await clip();
    const done = await clip({ lifecycle: "posted" });
    const id = await item(ok, "instagram");
    expect(await refused(pool.query(`update batch_items set media_id = $2 where id = $1`, [id, done]))).toBe(true);
  });

  it("posting an edit uses up the raw takes it was made from (derived_from and Studio clips), never finished parents", async () => {
    const rawA = await clip({ role: "raw" });
    const rawB = await clip({ role: "raw" });
    const finalParent = await clip();
    const out = await clip({ derivedFrom: rawA });
    await pool.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ('studio', $1, $2::jsonb, 'done', $3)`, [
      rawA,
      JSON.stringify({ clips: [{ mediaId: rawA }, { mediaId: rawB }, { mediaId: finalParent }, { mediaId: "not-a-uuid" }] }),
      out,
    ]);
    const ig = await item(out, "instagram");
    expect((await life(rawA)).lifecycle).toBe("new");
    await setStatus(ig, "published");
    expect((await life(out)).lifecycle).toBe("posted");
    expect((await life(rawA)).lifecycle).toBe("used");
    expect((await life(rawB)).lifecycle).toBe("used");
    expect((await life(finalParent)).lifecycle).toBe("new");
  });

  it("the SQL agrees with lifecycleFromItems on every mix of item outcomes", async () => {
    const outcomes = ["draft", "approved", "failed", "unknown", "published", "rejected", "already"] as const;
    const combos: Array<Array<(typeof outcomes)[number]>> = [];
    for (const a of outcomes) {
      combos.push([a]);
      for (const b of outcomes) combos.push([a, b]);
    }
    for (const combo of combos) {
      const m = await clip();
      // All start as drafts (the guard allows them), then move to their outcome in order, like the real calendar.
      const ids: string[] = [];
      for (let i = 0; i < combo.length; i++) ids.push(await item(m, PLATFORMS[i]!, "draft", 10 + i));
      for (let i = 0; i < combo.length; i++) {
        const o = combo[i]!;
        if (o === "already") await rejectAlreadyPosted(ids[i]!);
        else if (o !== "draft") await setStatus(ids[i]!, o);
      }
      const facts: ClipItemFact[] = combo.map((o) => ({ status: o === "already" ? "rejected" : o, alreadyPosted: o === "already" }));
      expect({ combo, got: (await life(m)).lifecycle }).toEqual({ combo, got: lifecycleFromItems("scheduled", facts) });
    }
  });

  it("the creator's taps: file away, undo, and refusals for clips on the calendar or gone out", async () => {
    const a = await clip();
    const b = await clip();
    const onCal = await clip();
    await item(onCal, "instagram");
    const gone = await clip();
    await setStatus(await item(gone, "instagram"), "published");

    const r = await applyCreatorLifecycle(pool, [a, b, onCal, gone, randomUUID()], { kind: "file", to: "posted" });
    expect(r.map((x) => x.ok)).toEqual([true, true, false, true, false]);
    expect(r[3]).toMatchObject({ ok: true, changed: false });
    expect((await life(a)).lifecycle).toBe("posted");
    expect(await refused(item(a, "youtube"))).toBe(true);

    expect((await applyCreatorLifecycle(pool, [a], { kind: "unfile" }))[0]).toMatchObject({ ok: true, to: "new" });
    expect((await applyCreatorLifecycle(pool, [gone], { kind: "unfile" }))[0]!.ok).toBe(false);
    expect((await applyCreatorLifecycle(pool, [b], { kind: "file", to: "ready" }))[0]).toMatchObject({ ok: true, to: "ready" });
    expect((await applyCreatorLifecycle(pool, [b], { kind: "file", to: "archived" }))[0]).toMatchObject({ ok: true, to: "archived" });
    expect(await refused(item(b, "tiktok"))).toBe(true);
    expect(await clipLifecycle(pool, b)).toEqual({ role: "final", lifecycle: "archived" });

    const facts = await loadClipFacts(pool, [onCal, gone]);
    expect(facts.get(onCal)).toMatchObject({ lifecycle: "scheduled", pending: true, wentOut: false });
    expect(facts.get(gone)).toMatchObject({ lifecycle: "posted", pending: false, wentOut: true });
  });

  it("two transactions writing posts for the same clip at once don't deadlock (0024: FOR NO KEY UPDATE)", async () => {
    const def: string = (await pool.query(`select pg_get_functiondef('media_lifecycle_sync(uuid)'::regprocedure) as d`)).rows[0].d;
    expect(def, "this database is missing migration 0024: run the migrate CLI on it").toMatch(/from media where id = mid for no key update/i);
    const m = await clip();
    const insert = (c: pg.PoolClient, platform: string, h: number) =>
      c
        .query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, $3, $4, 'draft')`, [batchId, m, platform, at(h)])
        .then(
          () => "ok",
          (err: { code?: string; message: string }) => err.code ?? err.message,
        );
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("begin");
      await b.query("begin");
      // Each insert's foreign-key check takes FOR KEY SHARE on the clip row. Taking it in both transactions first
      // pins the interleaving that deadlocked: under FOR UPDATE each sync waited for the other's key-share lock.
      await a.query("select 1 from media where id = $1 for key share", [m]);
      await b.query("select 1 from media where id = $1 for key share", [m]);
      const pa = insert(a, "instagram", 9);
      const pb = insert(b, "youtube", 10);
      // One sync gets the clip lock straight away; the other queues behind it (not a deadlock: SQLSTATE 40P01).
      const [first, firstResult] = await Promise.race([pa.then((r) => ["a", r] as const), pb.then((r) => ["b", r] as const)]);
      expect(firstResult).toBe("ok");
      const [winner, loser, loserResult] = first === "a" ? [a, b, pb] : [b, a, pa];
      await winner.query("commit");
      expect(await loserResult).toBe("ok");
      await loser.query("commit");
    } finally {
      for (const c of [a, b]) {
        await c.query("rollback").catch(() => {});
        c.release();
      }
    }
    expect((await pool.query(`select count(*)::int as n from batch_items where media_id = $1 and status = 'draft'`, [m])).rows[0].n).toBe(2);
    expect((await life(m)).lifecycle).toBe("scheduled");
  });

  // 0025: the race the guard alone can't see. One transaction holds the clip row lock while it turns the clip posted
  // (or archived); another adds a post for the clip meanwhile. Each test opens both transactions, waits until the
  // second is really queued behind the first's lock (pg_stat_activity), then commits the first: no timing guesses.
  const pending = async (id: string) =>
    (await pool.query(`select count(*)::int as n from batch_items where media_id = $1 and status in ('draft','approved','queued','publishing','unknown','failed')`, [id])).rows[0].n as number;
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (err: { code?: string; message: string }) => err.code ?? err.message,
    );
  const waitingOnLock = async (pid: number) => {
    for (let i = 0; i < 500; i++) {
      const w = (await pool.query(`select wait_event_type from pg_stat_activity where pid = $1`, [pid])).rows[0]?.wait_event_type;
      if (w === "Lock") return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`backend ${pid} never waited on a lock`);
  };
  /**
   * `first` runs in an open transaction A; `second` (transaction B) must queue behind it; then `between` runs in A
   * while B waits, and A commits (or rolls back if `between` failed). Returns how `between` and `second` ended.
   */
  const race = async (first: (c: pg.PoolClient) => Promise<unknown>, second: (c: pg.PoolClient) => Promise<unknown>, between?: (c: pg.PoolClient) => Promise<unknown>) => {
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("begin");
      await b.query("begin");
      await first(a);
      const pid: number = (await b.query("select pg_backend_pid() as pid")).rows[0].pid;
      const second$ = outcome(second(b));
      await waitingOnLock(pid);
      const mid = between ? await outcome(between(a)) : "ok";
      await a.query(mid === "ok" ? "commit" : "rollback");
      const result = await second$;
      await b.query(result === "ok" ? "commit" : "rollback");
      return { between: mid, second: result };
    } finally {
      for (const c of [a, b]) {
        await c.query("rollback").catch(() => {});
        c.release();
      }
    }
  };
  const draftFor = (c: pg.PoolClient, mediaId: string, platform: string, h: number, batch = batchId) =>
    c.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, $3, $4, 'draft')`, [batch, mediaId, platform, at(h)]);

  it("a post added while the clip's last pending post goes out is refused (AP001), not left pending on a posted clip (0025)", async () => {
    const m = await clip();
    const ig = await item(m, "instagram", "queued", 9);
    await setStatus(await item(m, "youtube", "draft", 10), "published");
    expect((await life(m)).lifecycle).toBe("scheduled"); // Instagram is the last one still to go
    // U publishes it: its sync turns the clip posted and holds the clip lock. T's draft passes the guard (it reads the
    // committed 'scheduled') and queues in its own sync behind U's lock; once U commits, T sees posted.
    const t = await race(
      (u) => u.query(`update batch_items set status = 'published', updated_at = now() where id = $1`, [ig]),
      (t) => draftFor(t, m, "tiktok", 11),
    );
    expect(t.second, "the draft was let through: is migration 0025 applied on this database? (run the migrate CLI)").toBe("AP001");
    expect((await life(m)).lifecycle).toBe("posted");
    expect(await pending(m)).toBe(0);
  });

  it("a post added while the creator files the clip away (archive) is refused too (0025)", async () => {
    const m = await clip({ lifecycle: "ready" });
    const t = await race(
      async (v) => expect((await applyCreatorLifecycle(v, [m], { kind: "file", to: "archived" }))[0]).toMatchObject({ ok: true, to: "archived" }),
      (t) => draftFor(t, m, "instagram", 12),
    );
    expect(t.second, "the draft was let through: is migration 0025 applied on this database?").toBe("AP001");
    expect((await life(m)).lifecycle).toBe("archived");
    expect(await pending(m)).toBe(0);
  });

  it("adding a post while another add holds the week's row lock doesn't deadlock (why 0025 locks after the foreign keys)", async () => {
    // apps/web/lib/batches/pg-store.ts addItem: lock the week's batches row FOR UPDATE, then insert. Another insert
    // for the same clip and week queues on its foreign-key check (FOR KEY SHARE on that row). Had the clip lock moved
    // into the BEFORE guard, that insert would hold the clip while waiting, addItem would wait for the clip: 40P01.
    const week = (await pool.query(`insert into batches (week_start, status) values ('2031-01-13', 'draft') returning id`)).rows[0].id as string;
    const m = await clip();
    const r = await race(
      (x) => x.query(`select status from batches where id = $1 for update`, [week]),
      (t) => draftFor(t, m, "youtube", 13, week),
      (x) => draftFor(x, m, "instagram", 14, week), // addItem's insert, while the other one waits for the week
    );
    expect(r).toEqual({ between: "ok", second: "ok" }); // a deadlock shows up here as 40P01 on one side
    expect(await pending(m)).toBe(2);
    expect((await life(m)).lifecycle).toBe("scheduled");
  });

  // The other db test files run in parallel on the same database. As written, 0019 locks media first and batch_items
  // later, while app writes lock batch_items first and reach media through the lifecycle trigger: run bare, the
  // re-run could deadlock with them, and Postgres would kill the OTHER file's statement (that made the handoff
  // store's race tests flaky). So it takes every table lock it needs up front, in the app's order, with a lock_timeout
  // well under deadlock_timeout (1 s by default), and retries when a lock isn't free: it waits its turn and always
  // backs off before the deadlock detector could pick a victim. The set is what 0019 locks (checked in pg_locks).
  const RERUN_LOCKS = "lock table batch_items, batch_item_events, media, uploads in access exclusive mode; lock table media_analysis in share mode";

  it("migration 0019 re-runs cleanly on a migrated database (functions, triggers, backfill)", async () => {
    const sql = readFileSync(new URL("../../migrations/0019_lifecycle.sql", import.meta.url), "utf8");
    for (let attempt = 1; ; attempt++) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        await c.query("set local lock_timeout = '100ms'");
        await c.query(RERUN_LOCKS);
        await c.query(sql);
        await c.query("rollback");
        return;
      } catch (err) {
        await c.query("rollback").catch(() => {});
        if ((err as { code?: string }).code !== "55P03" || attempt >= 200) throw err; // 55P03: lock_timeout
      } finally {
        c.release();
      }
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
    }
  }, 30_000);
});
