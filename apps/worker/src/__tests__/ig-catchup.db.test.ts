import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FetchLike } from "@autopilot/adapters";
import { isClipLockedError, recentVideoUse } from "@autopilot/db";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { PgOutboxStore } from "../jobs/outbox.js";
import { LOCATION_SURVIVED, type IngestRunner } from "../jobs/media-ingest.js";
import { catchupIngestKey, fingerprintVerdicts, formatCatchup, runIgCatchup, type IgCatchupDeps, type IgCatchupResult } from "../jobs/ig-catchup.js";
import type { ConnectPool, Queryable } from "../jobs/weekly-draft.js";

/**
 * F28 Instagram catch-up against the dev DB (migrated through 0021), inside ONE transaction rolled back at the end (the
 * job's begin/commit become savepoints). Every platform call is a fake (Graph listing, CDN download, Zernio); storage is
 * the in-memory fake; the ffmpeg side is a fake runner. Captions use made-up words so nothing in the dev data matches.
 */
const url = process.env.DATABASE_URL;
const TZ = "UTC";
const TAG = randomBytes(4).toString("hex");
const NOW = new Date(Date.UTC(2111 + Math.floor(Math.random() * 50), 2, 15, 3, 0));
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const quiet = () => {};
const igId = (i: number) => `18${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}${String(i).padStart(6, "0")}`;
const CDN = "https://cdn.example.invalid/v";
const word = (w: string) => `${w}${TAG}`;
/** Fingerprints the fake runner returns, by IG id (default: none). */
const fps = new Map<string, string>();
/** A random, valid fingerprint text (8 dHashes of 16 hex chars). */
const randomFp = () => `v1:21.0:${Array.from({ length: 8 }, () => randomBytes(8).toString("hex")).join(",")}`;

const formatCatchupLines = (r: IgCatchupResult) => formatCatchup(r, "UTC");

interface FakeReel {
  id: string;
  caption: string;
  at: Date;
  audio?: "MUSIC" | "ORIGINAL_SOUND";
  file?: boolean;
  durationS?: number;
}

function savepointPool(client: pg.PoolClient): ConnectPool {
  const map = (sql: string) => (sql === "begin" ? "savepoint igc" : sql === "commit" ? "release savepoint igc" : sql === "rollback" ? "rollback to savepoint igc" : sql);
  const q: Queryable = { query: (sql, params) => client.query(map(sql), params as unknown[]) };
  return { ...q, connect: async () => ({ ...q, release() {} }) };
}

/** Graph /media (one page, newest first), the CDN (bytes carry the reel id), Zernio (empty history). Records every URL. */
function fakePlatforms(reels: () => FakeReel[]) {
  const calls: string[] = [];
  const fetch: FetchLike = async (u) => {
    calls.push(u);
    if (u.startsWith("https://graph.facebook.com/")) {
      const data = [...reels()]
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .map((r) => ({
          id: r.id,
          caption: r.caption,
          media_type: "VIDEO",
          media_product_type: "REELS",
          media_audio_type: r.audio ?? "ORIGINAL_SOUND",
          is_shared_to_feed: true,
          timestamp: r.at.toISOString().replace("Z", "+0000"),
          permalink: `https://www.instagram.com/reel/C${r.id}/`,
          ...(r.file === false ? {} : { media_url: `${CDN}/${r.id}.mp4?sig=SECRETSIG${TAG}` }),
        }));
      return new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });
    }
    if (u.startsWith(CDN)) {
      const id = /\/v\/(\d+)\.mp4/.exec(u)![1];
      return new Response(new TextEncoder().encode(`video-bytes-${id}-${TAG}`), { headers: { "content-type": "video/mp4" } });
    }
    if (u.startsWith("https://zernio.com/")) return new Response(JSON.stringify({ posts: [] }), { headers: { "content-type": "application/json" } });
    throw new Error(`unexpected url in test: ${u.slice(0, 40)}`);
  };
  return { fetch, calls };
}

function fakeRunner(o: { locationFor?: Set<string>; durations?: Map<string, number> } = {}): IngestRunner & { calls: string[] } {
  const idOf = (path: string) => /video-bytes-(\d+)-/.exec(readFileSync(path, "utf8"))?.[1] ?? "";
  const r = {
    calls: [] as string[],
    async strip(input: string, out: string) {
      r.calls.push("strip");
      copyFileSync(input, out);
      return { capturedAt: null, durationS: undefined };
    },
    async probeClean(path: string) {
      r.calls.push("probeClean");
      const id = idOf(path);
      return {
        probe: { width: 1080, height: 1920, fps: 30, durationS: o.durations?.get(id) ?? 21, hasAudio: true, hasLocationTags: false },
        locationKeys: o.locationFor?.has(id) ? ["location"] : [],
        deviceKeys: [] as string[],
      };
    },
    async posterAndFingerprint(path: string, jpg: string) {
      r.calls.push("posterAndFingerprint");
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: fps.get(idOf(path)) ?? null };
    },
    async qa() {
      throw new Error("qa is not part of the catch-up");
    },
  };
  return r;
}

describe.skipIf(!url)("ig-catchup (db, fakes for every platform call)", () => {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  let db: ConnectPool;
  const storage = fakeStorage();
  const tmpRoot = mkdtempSync(join(tmpdir(), "igc-db-"));
  let reels: FakeReel[] = [];
  const platforms = fakePlatforms(() => reels);
  const deps = (over: Partial<IgCatchupDeps> = {}): IgCatchupDeps => ({
    db,
    storage,
    instagram: { accessToken: "EAAfake", igUserId: "17841400000000000" },
    zernio: { apiKey: "zfake", accountId: "acc1" },
    timeZone: TZ,
    fetch: platforms.fetch,
    runner: fakeRunner(),
    hasFfmpeg: async () => true,
    blocklist: [],
    log: quiet,
    now: () => NOW,
    tmpDir: () => mkdtempSync(join(tmpRoot, "run-")),
    ...over,
  });
  const setFlag = (key: string, v: unknown) =>
    client.query(`insert into settings (key, value, updated_at) values ($1, $2::jsonb, now()) on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(v)]);
  const itemsOf = async (mediaId: string) => (await client.query(`select * from batch_items where media_id = $1 order by created_at, id`, [mediaId])).rows;
  const mediaOf = async (ig: string) => (await client.query(`select * from media where ig_media_id = $1`, [ig])).rows[0];

  const original: FakeReel = { id: igId(1), caption: `${word("Quokka")} ${word("marmot")} ${word("lantern")} session\nsecond line #gym`, at: ago(20), durationS: 23 };
  const music: FakeReel = { id: igId(2), caption: `${word("Walrus")} ${word("teapot")} ${word("cobalt")} with a song #gym`, at: ago(15), audio: "MUSIC" };
  const noFile: FakeReel = { id: igId(3), caption: `${word("Heron")} ${word("velvet")} ${word("anchor")} licensed`, at: ago(12), audio: "MUSIC", file: false };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 2 });
    client = await pool.connect();
    await client.query("begin");
    db = savepointPool(client);
    await client.query(`delete from settings where key in ('ig_catchup_probe_ok','ig_catchup_auto','ig_catchup_state','ig_catchup_exclude','ig_catchup_music_inbox')`);
    // YouTube history read by account analytics (coverage from the first read − 60 days), nothing like our reels.
    await client.query(
      `insert into account_posts (platform, platform_post_id, permalink, kind, caption, title, published_at, duration_s, first_seen_at)
       values ('youtube', $1, 'https://www.youtube.com/shorts/x', 'short', 'unrelated', $2, $3, 999, $4)`,
      [`yt-${TAG}`, `Unrelated ${TAG}`, ago(400).toISOString(), ago(300).toISOString()],
    );
    // The account-ingest already saw the original reel (posted by hand): the catch-up links it.
    await client.query(
      `insert into account_posts (platform, platform_post_id, permalink, kind, caption, published_at, first_seen_at) values ('instagram', $1, $2, 'reels', 'x', $3, $3)`,
      [original.id, `https://www.instagram.com/reel/C${original.id}/`, original.at.toISOString()],
    );
  });
  afterAll(async () => {
    if (client) {
      await client.query("rollback");
      client.release();
    }
    await pool?.end();
  });

  it("--apply refuses without the probe flag: nothing listed, downloaded or written", async () => {
    reels = [original, music, noFile];
    const before = platforms.calls.length;
    const r = await runIgCatchup(deps(), { mode: "apply" });
    expect(r.refused).toBe("no-probe-flag");
    expect(platforms.calls.length).toBe(before);
    expect(await mediaOf(original.id)).toBeUndefined();
    await setFlag("ig_catchup_probe_ok", false);
    expect((await runIgCatchup(deps(), { mode: "apply" })).refused).toBe("no-probe-flag");
  });

  it("--plan is read-only: classes and planned dates, no rows, no downloads, no state", async () => {
    reels = [original, music, noFile];
    const r = await runIgCatchup(deps(), { mode: "plan" });
    expect(r.refused).toBeNull();
    const by = new Map(r.rows.map((x) => [x.plan.reel.id, x]));
    expect(by.get(original.id)!.plan.cls).toBe("fetchable");
    expect(by.get(original.id)!.at.youtube).toBeTruthy();
    expect(by.get(original.id)!.at.tiktok).toBeTruthy();
    expect(by.get(music.id)!.plan.cls).toBe("music-url");
    expect(by.get(music.id)!.plan.platforms.youtube.plan).toBe("skip");
    // Only ORIGINAL_SOUND reels are downloaded (the 2026-12-01 rule): a MUSIC reel's TikTok copy needs his file.
    expect(by.get(music.id)!.plan.platforms.tiktok.plan).toBe("needs-file");
    expect(by.get(noFile.id)!.plan.cls).toBe("no-file");
    expect(r.needsFile.map((n) => n.permalink)).toEqual([`https://www.instagram.com/reel/C${music.id}/`, `https://www.instagram.com/reel/C${noFile.id}/`]);
    expect(platforms.calls.some((u) => u.startsWith(CDN))).toBe(false);
    expect((await client.query(`select count(*)::int as n from media where source = 'ig-catchup' and ig_media_id = any($1)`, [[original.id, music.id, noFile.id]])).rows[0].n).toBe(0);
    expect((await client.query(`select 1 from settings where key = 'ig_catchup_state'`)).rows).toHaveLength(0);
    expect(JSON.stringify(r)).not.toContain("SECRETSIG");
  });

  it("--apply: drafts FIRST, then the Instagram post recorded as published; clip ends 'scheduled'; all DRAFTS; no media_url stored", async () => {
    await setFlag("ig_catchup_probe_ok", true);
    await setFlag("ig_catchup_music_inbox", true); // the creator's opt-in: MUSIC reels with a file → TikTok inbox drafts
    reels = [original, music, noFile];
    const r = await runIgCatchup(deps(), { mode: "apply" });
    expect(r.refused).toBeNull();
    expect(r.drafts).toBe(3); // original: TikTok + YouTube; music: TikTok inbox draft
    expect(r.needsFile).toHaveLength(1);

    const m = await mediaOf(original.id);
    expect(m).toMatchObject({ source: "ig-catchup", role: "final", lifecycle: "scheduled", r2_key: expect.stringMatching(/^library\/[0-9a-f]{64}\.mp4$/), qa_checked_at: null });
    expect(m.topic).toBe(`${word("Quokka")} ${word("marmot")} ${word("lantern")} session`);
    expect(storage.objects.has(m.r2_key)).toBe(true);
    const items = await itemsOf(m.id);
    expect(items.map((i) => [i.platform, i.status]).sort()).toEqual([["instagram", "published"], ["tiktok", "draft"], ["youtube", "draft"]]);
    for (const i of items.filter((x) => x.platform !== "instagram")) {
      expect(i).toMatchObject({ origin: "ig-catchup", approved_at: null, ingest_key: catchupIngestKey(original.id, i.platform) });
      expect(Date.parse(i.scheduled_for)).toBeGreaterThan(NOW.getTime());
    }
    expect(items.find((i) => i.platform === "youtube").title.length).toBeGreaterThan(0);
    const ig = items.find((i) => i.platform === "instagram");
    expect(ig).toMatchObject({ platform_post_id: original.id, platform_post_url: `https://www.instagram.com/reel/C${original.id}/`, origin: "ig-catchup" });
    expect(new Date(ig.scheduled_for).toISOString()).toBe(original.at.toISOString());
    // Order: the drafts' events come before the Instagram record's (one transaction, drafts inserted first).
    const ev = (await client.query(`select batch_item_id, to_status from batch_item_events where batch_item_id = any($1) order by id`, [items.map((i) => i.id)])).rows;
    expect(ev.map((e) => e.to_status)).toEqual(["draft", "draft", "published"]);
    expect(ev[2].batch_item_id).toBe(ig.id);
    // The catch-up batches are drafts; account_posts is linked to the Instagram record.
    const batches = (await client.query(`select distinct b.status from batches b join batch_items bi on bi.batch_id = b.id where bi.media_id = $1`, [m.id])).rows;
    expect(batches.map((b) => b.status)).toEqual(["draft"]);
    expect((await client.query(`select batch_item_id, matched_by from account_posts where platform = 'instagram' and platform_post_id = $1`, [original.id])).rows[0]).toEqual({ batch_item_id: ig.id, matched_by: "ig-catchup" });

    const mm = await mediaOf(music.id);
    const mItems = await itemsOf(mm.id);
    expect(mItems.map((i) => i.platform).sort()).toEqual(["instagram", "tiktok"]);
    expect(mItems.find((i) => i.platform === "tiktok").trial).toEqual({ tiktokDraft: true });
    expect(await mediaOf(noFile.id)).toBeUndefined();

    // media_url never stored: not in media, items, events, settings; temp files gone; nothing in the result.
    const leak = await client.query(
      `select 'media' as t from media where row_to_json(media)::text like $1
       union all select 'item' from batch_items where row_to_json(batch_items)::text like $1
       union all select 'event' from batch_item_events where detail::text like $1
       union all select 'settings' from settings where value::text like $1`,
      [`%SECRETSIG${TAG}%`],
    );
    expect(leak.rows).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("SECRETSIG");
    expect(readdirSync(tmpRoot).flatMap((d) => readdirSync(join(tmpRoot, d)))).toEqual([]);
  });

  it("Instagram is blocked for that video (duplicate guard + the 0021 trigger) and the outbox never selects it", async () => {
    const m = await mediaOf(original.id);
    const use = await recentVideoUse(client, { mediaId: m.id, platform: "instagram", now: NOW });
    expect(use.level).toBe("block");
    const batch = (await client.query(`select batch_id from batch_items where media_id = $1 limit 1`, [m.id])).rows[0].batch_id;
    let refused = false;
    try {
      await client.query("savepoint ig_try");
      await client.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'instagram', $3, 'draft')`, [batch, m.id, ago(-30).toISOString()]);
    } catch (err) {
      refused = isClipLockedError(err);
    } finally {
      await client.query("rollback to savepoint ig_try");
    }
    expect(refused).toBe(true);

    // Approve everything of this clip that can be approved (the TikTok draft + its batch): the outbox fires TikTok only.
    const items = await itemsOf(m.id);
    const tt = items.find((i) => i.platform === "tiktok");
    await client.query(`update batches set status = 'approved', approved_at = now() where id = any($1)`, [[...new Set(items.map((i) => i.batch_id))]]);
    await client.query(`update batch_items set status = 'approved', approved_at = now() where id = $1`, [tt.id]);
    const due = await new PgOutboxStore({ query: (q, p) => client.query(q, p as unknown[]) }, "https://media.example.invalid", quiet, TZ).listDue(ago(-400));
    const mine = due.filter((p) => p.mediaId === m.id);
    expect(mine.map((p) => p.platform)).toEqual(["tiktok"]);
    expect(due.some((p) => p.platform === "instagram" && p.mediaId === m.id)).toBe(false);
    // When the last draft goes out the clip is posted; Instagram stays blocked.
    for (const i of items.filter((x) => x.platform !== "instagram")) await client.query(`update batch_items set status = 'published', updated_at = now() where id = $1`, [i.id]);
    expect((await mediaOf(original.id)).lifecycle).toBe("posted");
  });

  it("re-running is idempotent: no new media, items or downloads (ig_media_id is unique)", async () => {
    const count = async () => (await client.query(`select (select count(*) from media where source = 'ig-catchup')::int as m, (select count(*) from batch_items where origin = 'ig-catchup')::int as i`)).rows[0];
    const before = await count();
    const downloads = platforms.calls.filter((u) => u.startsWith(CDN)).length;
    const r = await runIgCatchup(deps(), { mode: "apply" });
    expect(r.drafts).toBe(0);
    expect(await count()).toEqual(before);
    expect(platforms.calls.filter((u) => u.startsWith(CDN)).length).toBe(downloads);
    let dup = false;
    try {
      await client.query("savepoint dup");
      await client.query(`insert into media (content_hash, ig_media_id, source) values ($1, $2, 'ig-catchup')`, [`dup-${TAG}`, original.id]);
    } catch (err) {
      dup = (err as { code?: string }).code === "23505";
    } finally {
      await client.query("rollback to savepoint dup");
    }
    expect(dup).toBe(true);
  });

  it("fingerprint: the same video already on TikTok → TikTok 'already there', YouTube still drafted", async () => {
    const fp = randomFp();
    const lib = (await client.query(`insert into media (content_hash, r2_key, status, fingerprint, fingerprint_at, duration_s) values ($1, $2, 'ready', $3, now(), 21) returning id`, [`lib-${TAG}`, `library/lib-${TAG}.mp4`, fp])).rows[0].id;
    const batch = (await client.query(`insert into batches (week_start, status) values ($1::date, 'draft') returning id`, [ago(10).toISOString().slice(0, 10)])).rows[0].id;
    await client.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'tiktok', $3, 'published')`, [batch, lib, ago(9).toISOString()]);
    const twin: FakeReel = { id: igId(4), caption: `${word("Ocelot")} ${word("saffron")} ${word("granite")}`, at: ago(8) };
    fps.set(twin.id, fp);
    expect(await fingerprintVerdicts(client, { fingerprint: fp, durationS: 21, sourcePath: "x.mp4", platforms: ["tiktok", "youtube"], now: NOW })).toEqual({
      tiktok: { plan: "posted", reason: expect.stringContaining("already posted on tiktok") },
    });
    reels = [twin];
    const r = await runIgCatchup(deps(), { mode: "apply" });
    const row = r.rows.find((x) => x.plan.reel.id === twin.id)!;
    expect(row.plan.platforms.tiktok.plan).toBe("posted");
    expect(row.at.youtube).toBeTruthy();
    const items = await itemsOf((await mediaOf(twin.id)).id);
    expect(items.map((i) => i.platform).sort()).toEqual(["instagram", "youtube"]);
  });

  it("YouTube by length: a channel upload of the same length within 10 days → no YouTube draft", async () => {
    const r1: FakeReel = { id: igId(5), caption: `${word("Bison")} ${word("quartz")} ${word("meadow")}`, at: ago(6) };
    await client.query(`insert into account_posts (platform, platform_post_id, permalink, kind, title, caption, published_at, duration_s, first_seen_at) values ('youtube', $1, 'https://www.youtube.com/shorts/y', 'short', $2, '', $3, 33.4, $4)`, [
      `yt2-${TAG}`,
      `Totally different ${TAG}`,
      ago(4).toISOString(),
      ago(300).toISOString(),
    ]);
    reels = [r1];
    const r = await runIgCatchup(deps({ runner: fakeRunner({ durations: new Map([[r1.id, 33]]) }) }), { mode: "apply" });
    const row = r.rows.find((x) => x.plan.reel.id === r1.id)!;
    expect(row.plan.platforms.youtube.plan).toBe("posted");
    expect(row.at.tiktok).toBeTruthy();
  });

  it("location that survives the strip: not kept, listed under Needs your file, temp files deleted", async () => {
    const bad: FakeReel = { id: igId(6), caption: `${word("Lynx")} ${word("pepper")} ${word("harbor")}`, at: ago(5) };
    reels = [bad];
    const r = await runIgCatchup(deps({ runner: fakeRunner({ locationFor: new Set([bad.id]) }) }), { mode: "apply" });
    expect(r.failed).toBe(1);
    expect(r.needsFile.find((n) => n.permalink.includes(bad.id))?.why).toBe(LOCATION_SURVIVED);
    expect(await mediaOf(bad.id)).toBeUndefined();
    expect(readdirSync(tmpRoot).flatMap((d) => readdirSync(join(tmpRoot, d)))).toEqual([]);
    expect(existsSync(tmpRoot)).toBe(true);
    // Handled, not retried: remembered in the state, never downloaded again, and the watermark moves past it.
    const state = (await client.query(`select value from settings where key = 'ig_catchup_state'`)).rows[0].value;
    expect(state.needsFileIds[bad.id]).toBe(LOCATION_SURVIVED);
    expect(state.failures?.[bad.id]).toBeUndefined();
    expect(state.through).toBe(NOW.toISOString());
    const downloads = platforms.calls.filter((u) => u.includes(`/v/${bad.id}.mp4`)).length;
    const again = await runIgCatchup(deps({ runner: fakeRunner({ locationFor: new Set([bad.id]) }) }), { mode: "apply" });
    expect(platforms.calls.filter((u) => u.includes(`/v/${bad.id}.mp4`)).length).toBe(downloads);
    expect(again.processed).toBe(0);
    expect(again.needsFile.find((n) => n.permalink.includes(bad.id))?.why).toBe(LOCATION_SURVIVED);
  });

  it("done per platform: Day 904 is music (TikTok needs your file) → Day 905 goes to YouTube and waits on TikTok; once Day 904 is on TikTok, the next run drafts Day 905 there from the SAME clip (no new download)", async () => {
    await setFlag("ig_catchup_music_inbox", false);
    const ser = (n: number) => `Day ${n} of ${word("Zorblat")} ${word("quintus")} ${word("vexil")}`;
    const d904: FakeReel = { id: igId(9), caption: ser(904), at: ago(4), audio: "MUSIC" };
    const d905: FakeReel = { id: igId(10), caption: ser(905), at: ago(3) };
    reels = [d904, d905];
    const r1 = await runIgCatchup(deps(), { mode: "apply" });
    const row = (r: typeof r1) => r.rows.find((x) => x.plan.reel.id === d905.id)!;
    expect(row(r1).at.youtube).toBeTruthy();
    expect(row(r1).plan.platforms.tiktok).toEqual({ plan: "hold", reason: "waits for Day 904 on tiktok" });
    const clip = await mediaOf(d905.id);
    expect((await itemsOf(clip.id)).map((i) => i.platform).sort()).toEqual(["instagram", "youtube"]);
    const s1 = (await client.query(`select value from settings where key = 'ig_catchup_state'`)).rows[0].value;
    expect(Date.parse(s1.through)).toBeLessThan(d905.at.getTime()); // still open: the daily run comes back to it

    // Same state next run: still waiting, nothing new, no download.
    const dl = () => platforms.calls.filter((u) => u.includes(`/v/${d905.id}.mp4`)).length;
    const before = dl();
    const r2 = await runIgCatchup(deps(), { mode: "apply" });
    expect(row(r2).plan.platforms.tiktok.plan).toBe("hold");
    expect(dl()).toBe(before);

    // He posts Day 904 on TikTok himself (from his own export): Day 905's TikTok draft now comes from the existing clip.
    const own = (await client.query(`insert into media (content_hash, r2_key, status) values ($1, $2, 'ready') returning id`, [`own904-${TAG}`, `library/own904-${TAG}.mp4`])).rows[0].id;
    const b = (await client.query(`insert into batches (week_start, status) values ($1::date, 'approved') returning id`, [ago(4).toISOString().slice(0, 10)])).rows[0].id;
    await client.query(`insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status) values ($1, $2, 'tiktok', $3, $4, 'published')`, [b, own, ser(904), ago(4).toISOString()]);
    const r3 = await runIgCatchup(deps(), { mode: "apply" });
    expect(row(r3).at.tiktok).toBeTruthy();
    expect(r3.processed).toBe(0); // no download: the clip exists
    expect(dl()).toBe(before);
    expect((await itemsOf(clip.id)).map((i) => i.platform).sort()).toEqual(["instagram", "tiktok", "youtube"]);
    const tt = (await itemsOf(clip.id)).find((i) => i.platform === "tiktok");
    expect(tt).toMatchObject({ status: "draft", origin: "ig-catchup", ingest_key: catchupIngestKey(d905.id, "tiktok") });
    expect((await mediaOf(d905.id)).id).toBe(clip.id);
    const r4 = await runIgCatchup(deps(), { mode: "apply" });
    expect(r4.rows.find((x) => x.plan.reel.id === d905.id)?.plan.reason).toBe("caught up earlier");
  });

  it("an earlier clip that can't be scheduled any more (posted) → the missing platform is Check, never drafted", async () => {
    const z: FakeReel = { id: igId(11), caption: `${word("Tapir")} ${word("cobble")} ${word("mistral")}`, at: ago(2) };
    const m = (await client.query(`insert into media (content_hash, r2_key, status, source, ig_media_id, duration_s) values ($1, $2, 'ready', 'ig-catchup', $3, 40) returning id`, [`z-${TAG}`, `library/z-${TAG}.mp4`, z.id])).rows[0].id;
    const b = (await client.query(`insert into batches (week_start, status) values ($1::date, 'draft') returning id`, [ago(2).toISOString().slice(0, 10)])).rows[0].id;
    await client.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'youtube', $3, 'published')`, [b, m, ago(1).toISOString()]);
    expect((await mediaOf(z.id)).lifecycle).toBe("posted");
    reels = [z];
    const r = await runIgCatchup(deps(), { mode: "apply" });
    const row = r.rows.find((x) => x.plan.reel.id === z.id)!;
    expect(row.plan.platforms.tiktok).toEqual({ plan: "check", reason: "the clip is posted now: add it to tiktok by hand if you still want it" });
    expect(row.plan.platforms.youtube.plan).toBe("posted");
    expect((await itemsOf(m)).map((i) => i.platform)).toEqual(["youtube"]);
    expect(platforms.calls.some((u) => u.includes(`/v/${z.id}.mp4`))).toBe(false);
    expect(formatCatchupLines(r).some((l) => l.includes("Check by hand"))).toBe(true);
  });

  it("--since with a gap never moves the watermark; a contiguous run does", async () => {
    await setFlag("ig_catchup_state", { through: ago(30).toISOString() });
    const q: FakeReel = { id: igId(12), caption: `${word("Narwhal")} ${word("pumice")} ${word("sorrel")}`, at: ago(1) };
    reels = [q];
    const gap = await runIgCatchup(deps(), { mode: "apply", since: ago(10) });
    expect(gap.notes.some((n) => n.includes("--since left a gap"))).toBe(true);
    const st = async () => (await client.query(`select value from settings where key = 'ig_catchup_state'`)).rows[0].value;
    expect((await st()).through).toBe(ago(30).toISOString());
    await runIgCatchup(deps(), { mode: "apply", since: ago(40) });
    expect((await st()).through).toBe(NOW.toISOString());
  });

  it("the daily job: off by default; on → applies the new reels since the last run (from the stored watermark)", async () => {
    await client.query(`delete from settings where key = 'ig_catchup_auto'`);
    expect((await runIgCatchup(deps(), { mode: "apply", auto: true })).refused).toBe("auto-off");
    await setFlag("ig_catchup_auto", true);
    // The last run handled everything up to 3 days ago: the daily run reads from 2 days before that.
    await setFlag("ig_catchup_state", { through: ago(3).toISOString() });
    const old: FakeReel = { id: igId(8), caption: `${word("Ibis")} ${word("cedar")} ${word("pylon")}`, at: ago(9) };
    const fresh: FakeReel = { id: igId(7), caption: `${word("Gecko")} ${word("maple")} ${word("rivet")}`, at: ago(1) };
    reels = [old, fresh];
    const r = await runIgCatchup(deps(), { mode: "apply", auto: true, max: 10 });
    expect(r.refused).toBeNull();
    expect(r.since).toBe(ago(5).toISOString());
    expect(r.rows.map((x) => x.plan.reel.id)).toEqual([fresh.id]); // older than the watermark: not listed again
    expect(r.drafts).toBe(2);
    const state = (await client.query(`select value from settings where key = 'ig_catchup_state'`)).rows[0].value;
    expect(state.through).toBe(NOW.toISOString()); // everything read is handled: up to this run's start
    await setFlag("ig_catchup_probe_ok", false);
    expect((await runIgCatchup(deps(), { mode: "apply", auto: true })).refused).toBe("no-probe-flag");
  });
});
