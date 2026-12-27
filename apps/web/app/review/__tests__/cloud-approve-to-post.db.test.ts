import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import type { OutboxPost, Platform, PlatformAdapter } from "@autopilot/core";
import type { QaResult } from "@autopilot/media";
import { requestCloudRedo } from "@autopilot/media/src/cloud-edits.js";
import { askRemake } from "@autopilot/media/src/cloud-remake.js";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMediaIngestOnce, type IngestRunner } from "../../../../worker/src/jobs/media-ingest.js";
import { runOutboxWith, type OutboxPool } from "../../../../worker/src/jobs/outbox.js";
import { PgBatchStore } from "../../../lib/batches/pg-store.js";
import { planTransition } from "../../../lib/batches/transitions.js";
import { editorComplete, editorHandIn, editorSign, editorState, type EditorDeps } from "../../../lib/editor/api.js";
import { judgePost, loadIgPosts } from "../../../lib/platforms/ig-posts.js";
import { loadTries } from "../../../lib/platforms/ig-remakes.js";
import { fakeStorage } from "../../../lib/uploads/__tests__/fake-storage.js";

/**
 * The whole way from Claude's hand-in to three posts: the editor API cores, the worker's ingest, the action behind
 * Review's "Approve & schedule", then the real outbox tick with FAKE adapters (no network, no credentials). One
 * rolled-back transaction: the action's own begin/commit become savepoints. The clock is in 2094, so the slots land
 * in weeks no other test uses; the ticks see only this file's posts.
 */
const url = process.env.DATABASE_URL;
const NOW = new Date("2094-03-01T06:00:00.000Z"); // a Monday
const HOUR = 3_600_000;
const m = vi.hoisted(() => ({ getPool: vi.fn() }));
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: async () => ({ id: null }) }));
vi.mock("../../../lib/db.js", () => ({ getPool: m.getPool }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const { approveReviewAction } = await import("../actions.js");

type Item = { id: string; platform: Platform; status: string; caption: string; title: string | null; scheduled_for: Date; trial: { tiktokDraft?: boolean; graduationStrategy?: string; only?: boolean; regular?: boolean } | null };

describe.skipIf(!url)("a cloud edit from Approve to posted (db, fake adapters)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let d: EditorDeps;
  const storage = fakeStorage();
  const run = randomUUID().slice(0, 8);
  let n = 0;
  let failNext: string | null = null;
  const mine = new Set<string>();
  const post = (body: unknown) => new Request("http://local/x", { method: "POST", body: JSON.stringify(body) });

  /** The action opens its own transactions: on the test's one connection they are savepoints. */
  const nested = () => {
    const query = async (sql: string, params?: unknown[]) => {
      if (failNext && sql.includes(failNext)) {
        failNext = null;
        throw new Error("the database hiccuped");
      }
      const q = /^\s*(begin|commit|rollback)\s*$/i.exec(sql)?.[1]?.toLowerCase();
      return db.query(q === "begin" ? "savepoint act" : q === "commit" ? "release savepoint act" : q === "rollback" ? "rollback to savepoint act" : sql, params);
    };
    return { query, connect: async () => ({ query, release() {} }) };
  };
  const clip = async (durationS = 60) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, pillar, captured_at)
           values ($1, $2, $3, $4, 'ready', 'raw', 'new', 'gym', now()) returning id`,
          [`c2p-${run}-${++n}`, `c2p-${run}-${n}.mov`, `library/c2p-${run}-${n}.mp4`, durationS],
        )
      ).rows[0].id,
    );
  const runner: IngestRunner = {
    async strip(i, o) {
      copyFileSync(i, o);
      return { capturedAt: null };
    },
    probeClean: async () => ({ probe: { width: 1080, height: 1920, fps: 30, durationS: 20, hasAudio: true, hasLocationTags: false } as never, locationKeys: [], deviceKeys: [] }),
    async posterAndFingerprint(_p, jpg) {
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: null };
    },
    qa: async () => ({}) as QaResult,
  };
  const words = () => ({ caption: `last set felt slower than it looks ${run} ${++n}\n\n#gym #pullday #gymbro`, title: `The slow last set ${run} ${n}` });
  const cut = (mediaId: string, inS: number, outS: number) => ({ mediaId, inS, outS, speed: 1 });
  const edl = (clips: object[], over: object = {}) => ({ v: 1, fit: "fill", clips, texts: [], sound: null, originalVolume: 1, coverS: 1, ...over });
  const gym = (id: string, inS = 2, over: object = {}) => ({ template: "gym-edit", videoType: "workout", ...words(), edl: edl([cut(id, inS, inS + 10)], over) });

  /** Hand in → upload → ingest: the finished edit's media id, waiting in Review. */
  const file = async (plan: object, whileUploading?: () => Promise<unknown>): Promise<string> => {
    const bytes = new TextEncoder().encode(`video ${randomUUID()}`);
    const open = (await (await editorHandIn(d, post({ ...plan, sizeBytes: bytes.byteLength }))).json()) as { id?: string };
    if (!open.id) throw new Error(JSON.stringify(open));
    await whileUploading?.();
    await editorSign(d, open.id, post({ parts: [1] }));
    const up = (await db.query(`select u.id, u.r2_key, u.s3_upload_id from uploads u join auto_edits a on a.upload_id = u.id where a.id = $1`, [open.id])).rows[0];
    await storage.uploadPart(up.r2_key, up.s3_upload_id, 1, bytes);
    await editorComplete(d, open.id);
    const r = await runMediaIngestOnce({ db, storage, runner, hasFfmpeg: async () => true, onlyUploadIds: [up.id], log: () => {} });
    if (r.kind !== "done") throw new Error(JSON.stringify(r));
    return r.mediaId;
  };
  const approve = async (mediaId: string, plan: { caption: string; title: string }, platforms = ["instagram", "tiktok", "youtube"], trial?: "on" | "off") => {
    const fd = new FormData();
    fd.set("mediaId", mediaId);
    fd.set("caption", plan.caption);
    fd.set("title", plan.title);
    for (const p of platforms) fd.append("platform", p);
    if (trial) fd.set("trial", trial);
    return approveReviewAction(fd);
  };
  const items = async (mediaId: string): Promise<Item[]> => {
    const { rows } = await db.query(`select id, platform, status, caption, title, scheduled_for, trial from batch_items where media_id = $1 order by platform`, [mediaId]);
    for (const r of rows) mine.add(r.id);
    return rows;
  };
  const lifecycle = async (id: string) => (await db.query(`select lifecycle from media where id = $1`, [id])).rows[0].lifecycle as string;

  const sent: Array<{ at: number; post: OutboxPost }> = [];
  const adapters = Object.fromEntries(
    (["instagram", "youtube", "tiktok"] as const).map((platform) => [
      platform,
      {
        platform,
        async publish(p: OutboxPost) {
          if (!mine.has(p.id)) throw new Error("handed a row of another test");
          sent.push({ at: Date.now(), post: p });
          return { platformPostId: `${platform}-${p.id}`, platformPostUrl: `https://example.invalid/${p.id}` };
        },
      } satisfies PlatformAdapter,
    ]),
  );
  const tick = async (at: Date) => {
    vi.setSystemTime(at);
    const scoped: OutboxPool = {
      async query(sql, params) {
        const r = await db.query(sql, params);
        return { rows: r.rows.filter((x) => !("idempotency_key" in x) || mine.has(x.id)), rowCount: r.rowCount };
      },
    };
    // The engine's send path, with fake adapters only.
    return runOutboxWith(scoped, adapters, { publicMediaBase: "https://media.example.invalid", dryRun: false, timeZone: "UTC", blocklist: [], log: () => {}, alerts: { async send() {} }, now: () => at });
  };

  beforeAll(async () => {
    vi.stubEnv("TZ_CREATOR", "UTC");
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
    await db.query("begin");
    m.getPool.mockReturnValue(nested());
    d = {
      db,
      storage,
      direct: {
        presignPart: async (key, _u, part) => `https://r2.invalid/${key}?part=${part}`,
        listParts: async (_k, uploadId) => [...(storage.open.get(uploadId)?.parts ?? new Map<number, Uint8Array>()).entries()].map(([p, b]) => ({ n: p, etag: `"etag-${uploadId}-${p}"`, size: b.byteLength })),
      },
      signGet: null,
      timeZone: "UTC",
      blocklist: [],
      log: () => {},
    };
  });
  beforeEach(() => {
    vi.setSystemTime(NOW);
    sent.length = 0;
    failNext = null;
  });
  afterAll(async () => {
    await db?.query("rollback").catch(() => {});
    db?.release();
    await pool?.end();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const sound = async () => String((await db.query(`insert into sounds (name, r2_key, duration_s) values ('test sound', $1, 60) returning id`, [`sounds/c2p-${run}-${++n}.m4a`])).rows[0].id);
  const title = { text: "one honest day", startS: 0, endS: 2.5, position: "top", style: "bold", font: "clean", bg: "shadow" };
  const plans: Array<[string, boolean, (soundId: string | null) => Promise<{ caption: string; title: string }>]> = [];
  for (const withSound of [false, true]) {
    const mix = (id: string | null, volume: number) => ({ sound: id ? { soundId: id, offsetS: 0, volume } : null });
    const gymMix = (id: string | null) => ({ ...mix(id, 0.5), ...(id ? { audio: "gym" } : {}) });
    plans.push(["gym-edit", withSound, async (s) => gym(await clip(), 2, gymMix(s))]);
    plans.push(["day-breakdown", withSound, async (s) => ({ template: "day-breakdown", videoType: "workout", ...words(), edl: edl([cut(await clip(), 1, 7), cut(await clip(), 1, 7), cut(await clip(), 1, 7), cut(await clip(), 1, 7)], { texts: [title], ...gymMix(s) }) })]);
    plans.push(["talking", withSound, async (s) => ({ template: "talking", videoType: "yap", ...words(), edl: edl([cut(await clip(), 1, 21)], { audio: "voice", ...mix(s, 0.1) }) })]);
  }

  it.each(plans)("%s (sound: %s): one tap posts it once on each platform, at its time", async (template, withSound, make) => {
    const plan = await make(withSound ? await sound() : null);
    const id = await file(plan);
    expect(await lifecycle(id)).toBe("review");
    expect(await approve(id, plan)).toEqual({ ok: true, note: "Scheduled 3 posts" });
    const rows = await items(id);
    expect(rows.map((r) => [r.platform, r.status])).toEqual([["instagram", "approved"], ["tiktok", "approved"], ["youtube", "approved"]]);
    expect(await lifecycle(id)).toBe("scheduled");
    const at = Object.fromEntries(rows.map((r) => [r.platform, r.scheduled_for.getTime()])) as Record<Platform, number>;
    for (const t of Object.values(at)) expect(t).toBeGreaterThan(NOW.getTime());

    // A minute tick from 25 h before the last slot to an hour after it (15 min apart here), like the worker's.
    const last = Math.max(...Object.values(at));
    for (let t = NOW.getTime(); t <= last + HOUR; t += 15 * 60_000) await tick(new Date(t));
    expect(sent.map((s) => s.post.platform).sort()).toEqual(["instagram", "tiktok", "youtube"]); // once each, no doubles
    const of = (p: Platform) => sent.find((s) => s.post.platform === p)!;
    const ig = of("instagram");
    expect(ig.at).toBeGreaterThanOrEqual(at.instagram);
    expect(ig.at - at.instagram).toBeLessThan(15 * 60_000);
    for (const p of ["youtube", "tiktok"] as const) {
      expect(of(p).at).toBeLessThanOrEqual(at[p]); // handed over early, the platform holds the clock
      expect(Date.parse(of(p).post.scheduledFor)).toBe(at[p]);
    }
    expect(of("tiktok").post.tiktokDraft).toBe(!withSound && template !== "talking");
    expect(of("youtube").post.title).toBe(plan.title);
    expect((await items(id)).map((r) => r.status)).toEqual(["published", "published", "published"]);
    expect(await lifecycle(id)).toBe("posted");
    expect((await db.query(`select kind from alerts where batch_item_id = any($1::uuid[])`, [rows.map((r) => r.id)])).rows).toEqual([]);
  });

  it("two edits cut from different parts of one take both post, and a day breakdown that opens on that take too", async () => {
    const take = await clip();
    const a = gym(take, 2);
    const b = gym(take, 30);
    const day = { template: "day-breakdown", videoType: "workout", ...words(), edl: edl([cut(take, 45, 51), cut(await clip(), 1, 7), cut(await clip(), 1, 7), cut(await clip(), 1, 7)], { texts: [title] }) };
    const filed = [await file(a), await file(b), await file(day)]; // the hand-in rules allow it: no footage shown twice
    for (const [i, plan] of [a, b, day].entries()) expect(await approve(filed[i]!, plan)).toEqual({ ok: true, note: "Scheduled 3 posts" });
    // The last check before sending agrees.
    const all = (await Promise.all(filed.map(items))).flat();
    const last = Math.max(...all.map((r) => r.scheduled_for.getTime()));
    for (let t = NOW.getTime(); t <= last + HOUR; t += 15 * 60_000) await tick(new Date(t));
    expect(new Set(sent.map((s) => s.post.id)).size).toBe(9);
    expect(sent).toHaveLength(9);
    for (const id of filed) expect(await lifecycle(id)).toBe("posted");
  });

  it("the same footage again is still the same video: a redo that arrives while the first cut is being approved stays in Review", async () => {
    const take = await clip();
    const a = gym(take, 2);
    const first = await file(a);
    const redo = (await requestCloudRedo(db, first, { feedback: "shorter", chips: [], chipLabels: [], remember: false })) as { id: string };
    const b = { ...gym(take, 3), redoId: redo.id };
    const second = await file(b, async () => expect(await approve(first, a)).toMatchObject({ ok: true }));
    expect(await approve(second, b)).toEqual({ ok: false, error: "Nothing scheduled · 3 skipped (already scheduled). It's still in Review." });
    expect(await items(second)).toEqual([]);
    expect(await lifecycle(second)).toBe("review");
  });

  it("remake this trial: onto the list with its numbers, too-similar cuts are refused, and the new try goes out as a trial reel only", async () => {
    const take = await clip();
    const a = gym(take, 2);
    const first = await file(a);
    expect(await approve(first, a, ["instagram"], "on")).toMatchObject({ ok: true });
    const [item] = await items(first);
    expect(item!.trial).toEqual({ graduationStrategy: "MANUAL" });
    expect(await askRemake(db, { itemId: item!.id, words: "", chips: [] })).toEqual({ ok: false, error: "That reel wasn't found." }); // not out yet
    await tick(new Date(item!.scheduled_for.getTime() + 60_000));
    expect(sent.at(-1)!.post.trial).toEqual({ graduationStrategy: "MANUAL" });
    const later = new Date(item!.scheduled_for.getTime() + 30 * HOUR);
    vi.setSystemTime(later);
    await db.query(`insert into post_metrics (batch_item_id, age_hours, metrics, captured_at) values ($1, 24, '{"views": 312, "avgWatchTime": 4200, "skipRate": 61}', $2)`, [item!.id, later]);

    const asked = await askRemake(db, { itemId: item!.id, words: "start on the last rep", chips: ["sound", "nonsense"] });
    if (!asked.ok) throw new Error(asked.error);
    expect(await askRemake(db, { itemId: item!.id, words: "again", chips: [] })).toMatchObject({ ok: false });
    const state = await (await editorState(d)).json();
    const ask = state.asks.find((x: { id: string }) => x.id === asked.id);
    expect(ask).toMatchObject({ words: "Different song. start on the last rep", clipIds: [take], remake: { itemId: item!.id, mediaId: first }, remakeBrief: { views: 312, avgWatchS: 4.2, skippedPct: 61, tries: 1, previous: { template: "gym-edit" } } });
    expect(ask.remakeBrief.previous.edl.clips[0]).toMatchObject({ mediaId: take, inS: 2 });
    const [out] = await loadIgPosts(db, { now: later, itemIds: [item!.id] });
    expect(out).toMatchObject({ trial: true, points: [{ views: 312 }] });
    expect(judgePost(out!, [], later).verdict).toBe("early");
    expect((await loadTries(nested() as never, out!, later, "UTC")).next?.text).toMatch(/on Claude's list/);

    // One second of another opening isn't a new reel: only the opening differs.
    const refused = await (await editorHandIn(d, post({ ...gym(take, 4), askId: asked.id, sizeBytes: 9 }))).json();
    expect(JSON.stringify(refused)).toContain("So far only the opening is different");
    const b = { ...gym(take, 40, { sound: { soundId: await sound(), offsetS: 0, volume: 0.5 }, audio: "gym" }), askId: asked.id };
    const second = await file(b);
    expect((await loadTries(nested() as never, out!, later, "UTC")).next?.text).toMatch(/in Review/);
    expect(await approve(second, b, ["instagram"], "on")).toMatchObject({ ok: true }); // a day after the first, same take
    const [again] = await items(second);
    expect((await loadTries(nested() as never, out!, later, "UTC")).next?.text).toMatch(/^A new try is planned for/);
    expect(again!.trial).toEqual({ graduationStrategy: "MANUAL", only: true });
    await tick(new Date(again!.scheduled_for.getTime() + 60_000));
    expect(sent.at(-1)!.post).toMatchObject({ id: again!.id, trial: { graduationStrategy: "MANUAL", only: true } });
    const tries = await loadTries(nested() as never, out!, new Date(again!.scheduled_for.getTime() + HOUR), "UTC");
    expect(tries.posted.map((p) => p.itemId)).toEqual([again!.id, item!.id]);
    expect(tries.next).toBeNull();
  });

  it("below Instagram's minimum: a new try stays in Review, and nothing is planned", async () => {
    const a = gym(await clip());
    const id = await file(a);
    await db.query(`update auto_edits set template_info = jsonb_build_object('remakeOf', $2::text) where result_media_id = $1`, [id, randomUUID()]);
    await db.query(`insert into account_snapshots (platform, captured_on, followers) values ('instagram', '2094-03-01', 137)`);
    const r = await approve(id, a, ["instagram"]);
    await db.query(`delete from account_snapshots where captured_on = '2094-03-01'`);
    expect(r).toEqual({ ok: false, error: "Instagram allows trial reels from 200 followers, and you have 137. It's still in Review." });
    expect(await items(id)).toEqual([]);
    expect(await lifecycle(id)).toBe("review");
  });

  it("TikTok is full for a week: the video still gets the next open time after that, so it waits in line instead of losing its TikTok", async () => {
    const batch = (await db.query(`insert into batches (week_start, status) values ('2094-03-01', 'draft') returning id`)).rows[0].id;
    const filler = String((await db.query(`insert into media (content_hash, source_path, r2_key, status, role, lifecycle) values ($1, $1, $1, 'ready', 'final', 'ready') returning id`, [`c2p-${run}-week`])).rows[0].id);
    for (let day = 0; day < 9; day++) for (let k = 0; k < 15; k++) await db.query(`insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status) values ($1, $2, 'tiktok', '', $3, 'draft')`, [batch, filler, new Date(NOW.getTime() + day * 24 * HOUR + (6 + k * 0.75) * HOUR)]);
    const plan = gym(await clip());
    const id = await file(plan);
    expect(await approve(id, plan)).toEqual({ ok: true, note: "Scheduled 3 posts" });
    const at = (await db.query(`select scheduled_for, status from batch_items where media_id = $1 and platform = 'tiktok'`, [id])).rows[0];
    await db.query(`update batch_items set status = 'rejected' where media_id = $1`, [filler]);
    expect(at.status).toBe("approved");
    expect(at.scheduled_for.getTime()).toBeGreaterThan(NOW.getTime() + 7 * 24 * HOUR);
  });

  it("no open time on a platform: says so (not 'already scheduled'); none anywhere: the video stays in Review", async () => {
    // Drafts he never approved hold every TikTok slot of the coming 30 days (the default cap is 2 a day).
    const batch = (await db.query(`insert into batches (week_start, status) values ('2094-03-01', 'draft') returning id`)).rows[0].id;
    const filler = String((await db.query(`insert into media (content_hash, source_path, r2_key, status, role, lifecycle) values ($1, $1, $1, 'ready', 'final', 'ready') returning id`, [`c2p-${run}-filler`])).rows[0].id);
    for (let day = 0; day < 32; day++) for (let k = 0; k < 15; k++) await db.query(`insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status) values ($1, $2, 'tiktok', '', $3, 'draft')`, [batch, filler, new Date(NOW.getTime() + day * 24 * HOUR + (6 + k * 0.75) * HOUR)]);
    const plan = gym(await clip());
    const id = await file(plan);
    const only = await approve(id, plan, ["tiktok"]);
    expect(only).toEqual({ ok: false, error: "Nothing scheduled · 1 skipped (TikTok has no open time in the next 30 days). It's still in Review." });
    expect(await lifecycle(id)).toBe("review");
    expect(await approve(id, plan)).toEqual({ ok: true, note: "Scheduled 2 posts · 1 skipped (TikTok has no open time in the next 30 days)" });
  });

  it("a stale tap that rejects the week's only approved post can't un-approve the week under a post approved meanwhile", async () => {
    const [a, b] = [gym(await clip()), gym(await clip())];
    const [ma, mb] = [await file(a), await file(b)];
    await approve(ma, a, ["instagram"]);
    const [first] = await items(ma);
    const batchId = (await db.query(`select batch_id from batch_items where id = $1`, [first!.id])).rows[0].batch_id;
    await db.query(`update batch_items set status = 'rejected' where batch_id = $1 and id <> $2`, [batchId, first!.id]); // the other tests' posts
    const store = new PgBatchStore(nested() as never);
    const stale = (await store.loadBatch(batchId))!;
    expect(await approve(mb, b, ["instagram"])).toMatchObject({ ok: true });
    const reject = planTransition(stale, { kind: "reject", itemIds: [first!.id] }, NOW);
    if (!reject.ok) throw new Error(reject.reason);
    await store.apply(batchId, reject.changes, reject.batchStatus, null, NOW);
    const [second] = await items(mb);
    await tick(new Date(second!.scheduled_for.getTime() + 60_000));
    expect((await items(mb))[0]!.status).toBe("published");
  });

  it("a crash while scheduling leaves the video in Review, so the tap can be repeated", async () => {
    const plan = gym(await clip());
    const id = await file(plan);
    failNext = "insert into batch_items";
    expect(await approve(id, plan)).toEqual({ ok: false, error: "Something went wrong. Nothing was scheduled and the video is still in Review. Try again." });
    expect(await lifecycle(id)).toBe("review");
    expect(await approve(id, plan)).toMatchObject({ ok: true });
  });

  it("a crash after the drafts were saved says where they are", async () => {
    const plan = gym(await clip());
    const id = await file(plan);
    failNext = "update batch_items set status = $1";
    expect(await approve(id, plan)).toEqual({ ok: false, error: "Something went wrong halfway. The posts are in the calendar, some still as drafts: approve them there." });
    expect((await items(id)).every((r) => r.status === "draft")).toBe(true);
  });
});
