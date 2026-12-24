import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addAsk,
  addCloudNote,
  askFirst,
  askMoment,
  cancelCloudRedo,
  closeEditAlerts,
  cloudState,
  countReviewItems,
  discardAutoEdit,
  getCloudNotes,
  getCloudQueue,
  getCloudRules,
  listAutoEditJobs,
  listCloudClips,
  pageCloudClips,
  listReviewItems,
  openAsks,
  openMoments,
  probe,
  parseBench,
  removeAsk,
  removeCloudNote,
  removeCloudRule,
  requestCloudRedo,
  runEdl,
  saveDiscardReason,
  setSoundUse,
  skipMoment,
  studioFonts,
  unmarkExample,
  type Edl,
  type QaResult,
} from "@autopilot/media";
import { HAS_FFMPEG } from "../../../../packages/media/src/__tests__/ffmpeg-available.js";
import { makeClip } from "../../../../packages/media/src/__tests__/synthetic-clips.js";
import { editorAddSound, editorCancel, editorClipNotes, editorClips, editorComplete, editorEditStatus, editorFile, editorHandIn, editorMoments, editorProgress, editorSaveWords, editorWords, editorRules, editorSign, editorSounds, editorState, type EditorDeps } from "../../../web/lib/editor/api.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { resolveSound, runAutoEditOnce, runAutoEditPlanOnce } from "../jobs/auto-edit.js";
import { runMediaIngestOnce, type IngestRunner } from "../jobs/media-ingest.js";

/**
 * A cloud edit from hand-in to Review and back through Redo, on the dev DB (migrated through 0026) in ONE rolled-back
 * transaction: the web's real API cores, the worker's real ingest, a fake R2. The last test renders and ingests with
 * real ffmpeg.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const post = (body: unknown) => new Request("http://local/x", { method: "POST", body: JSON.stringify(body) });

describe.skipIf(!url)("cloud edits (db, fake R2)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-cloud-"));
  const storage = fakeStorage();
  let d: EditorDeps;
  let n = 0;

  const clip = async (o: { lifecycle?: string; type?: string | null; role?: string; durationS?: number; exampleFor?: string } = {}) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, example_for, pillar, captured_at)
           values ($1, $2, $3, $4, 'ready', $5, $6, $7, $8, 'gym', now()) returning id`,
          [`cloud-${run}-${++n}`, `IMG_${n}.mov`, `library/cloud-${run}-${n}.mp4`, o.durationS ?? 30, o.role ?? "raw", o.lifecycle ?? "new", o.type ?? null, o.exampleFor ?? null],
        )
      ).rows[0].id,
    );
  const gym = (id: string, over: Record<string, unknown> = {}, edl: Partial<Edl> = {}) => ({
    template: "gym-edit",
    videoType: "workout",
    // In letters and digits: "100" would read as the weight on the bar.
    caption: `last set felt slower than it looks… ${(++n).toString(36)}\n\n#gym #pullday #gymbro`,
    title: `The slow last set ${n.toString(36)}`,
    note: "One uncut set.",
    edl: { v: 1, fit: "fill", clips: [{ mediaId: id, inS: 2, outS: 12, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 3, ...edl },
    ...over,
  });
  const runner: IngestRunner = {
    async strip(i, o) {
      copyFileSync(i, o);
      return { capturedAt: null };
    },
    probeClean: async () => ({ probe: { width: 1080, height: 1920, fps: 30, durationS: 10, hasAudio: true, hasLocationTags: false } as never, locationKeys: [], deviceKeys: [] }),
    async posterAndFingerprint(_p, jpg) {
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: null };
    },
    qa: async () => ({}) as QaResult,
  };
  const uploadOf = async (id: string) => (await db.query(`select upload_id from auto_edits where id = $1`, [id])).rows[0].upload_id as string;
  const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as any });
  /** Hand in → send the part to the fake R2 (what the signed link does) → complete → the worker's ingest. */
  const handIn = async (plan: object, bytes = new TextEncoder().encode(`video ${randomUUID()}`), over: { runner?: IngestRunner } = {}) => {
    const open = await json(await editorHandIn(d, post({ ...plan, sizeBytes: bytes.byteLength })));
    if (!open.body.id) throw new Error(JSON.stringify(open.body));
    const id = open.body.id as string;
    const signed = await json(await editorSign(d, id, post({ parts: [1] })));
    expect(signed.body.urls).toHaveLength(1);
    const up = await uploadOf(id);
    const u = (await db.query(`select r2_key, s3_upload_id from uploads where id = $1`, [up])).rows[0];
    await storage.uploadPart(u.r2_key, u.s3_upload_id, 1, bytes);
    expect((await json(await editorComplete(d, id))).body).toEqual({ status: "uploaded" });
    const r = await runMediaIngestOnce({ db, storage, runner: over.runner ?? runner, hasFfmpeg: async () => true, onlyUploadIds: [up], log: quiet });
    return { id, r };
  };
  const media = async (id: string) => (await db.query(`select * from media where id = $1`, [id])).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from settings where key in ('cloud_editor_notes', 'cloud_editor_rules', 'cloud_editor_clips', 'cloud_editor_sounds', 'cloud_editor_queue', 'cloud_editor_moments')");
    d = {
      db,
      storage,
      direct: {
        presignPart: async (key, _u, part) => `https://r2.invalid/${key}?part=${part}`,
        listParts: async (_k, uploadId) => [...(storage.open.get(uploadId)?.parts ?? new Map<number, Uint8Array>()).entries()].map(([p, b]) => ({ n: p, etag: `"etag-${uploadId}-${p}"`, size: b.byteLength })),
      },
      signGet: async (key, ttl) => `https://r2.invalid/${key}?ttl=${ttl}`,
      timeZone: "UTC",
      blocklist: ["Secretville"],
      log: quiet,
    };
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists his clips, untyped and Ready ones too, never examples, archived or finished edits", async () => {
    const ids = { untyped: await clip(), ready: await clip({ lifecycle: "ready", role: "final" }), used: await clip({ lifecycle: "used" }), archived: await clip({ lifecycle: "archived" }), example: await clip({ exampleFor: "gym-edit", lifecycle: "archived" }) };
    const onlyIds = Object.values(ids);
    const seen = async (includeUsed: boolean) => (await listCloudClips(db, { onlyIds, includeUsed })).map((c) => c.id).sort();
    expect(await seen(false)).toEqual([ids.untyped, ids.ready].sort());
    expect(await seen(true)).toEqual([ids.untyped, ids.ready, ids.used].sort());
    const viaApi = (await json(await editorClips(d, "http://x/?days=1&limit=300"))).body.clips.find((c: any) => c.id === ids.untyped);
    expect(viaApi).toMatchObject({ videoType: null, lifecycle: "new", day: new Date().toISOString().slice(0, 10), shown: [] });
    // Links: his clips and the examples (to study); nothing archived, nothing made up.
    expect((await editorFile(d, `http://x/?id=${ids.untyped}`)).status).toBe(200);
    expect((await editorFile(d, `http://x/?id=${ids.example}`)).status).toBe(200);
    expect((await editorFile(d, `http://x/?id=${ids.archived}`)).status).toBe(404);
    expect((await editorFile(d, `http://x/?id=${randomUUID()}`)).status).toBe(404);
  });

  it("what a session saw in a video is kept: finished ones teach their format and are never cut from", async () => {
    const [raw, mine, dull, example] = [await clip(), await clip({ durationS: 40.26 }), await clip(), await clip({ exampleFor: "split-breakdown", lifecycle: "archived" })];
    const save = async (body: unknown) => json(await editorClipNotes(d, post(body)));
    expect((await json(await editorState(d))).body.style.find((s: any) => s.id === example)).toEqual({ id: example, format: "split-breakdown", mine: false, durationS: 30, text: null });
    const ok = await save({
      examples: [{ id: example, format: "gym-edit" }],
      notes: [
        { id: raw, text: "Incline press,\n 9 slow reps from the side" },
        { id: mine, kind: "finished", format: "day-breakdown", text: "Opens on a pose, then 8 exercises of about 5 s" },
        { id: dull, kind: "skip", text: "Out of focus" },
        { id: example, format: "gym-edit", text: "One set, no words" },
      ],
    });
    expect(ok).toEqual({ status: 200, body: { ok: true, saved: 4, filed: 1, heard: 0 } });
    const list = (await json(await editorClips(d, "http://x/?days=1&limit=300"))).body.clips;
    expect(list.find((c: any) => c.id === raw).note).toMatchObject({ kind: "footage", format: null, text: "Incline press, 9 slow reps from the side" });
    expect(list.find((c: any) => c.id === dull).note.kind).toBe("skip");
    // His own first, then the examples, each under the format it really shows.
    const style = (await json(await editorState(d))).body.style as Array<Record<string, unknown>>;
    expect(style.find((s) => s.id === mine)).toEqual({ id: mine, format: "day-breakdown", mine: true, durationS: 40.3, text: "Opens on a pose, then 8 exercises of about 5 s" });
    expect(style.find((s) => s.id === example)).toMatchObject({ format: "gym-edit", mine: false, text: "One set, no words" });
    expect(style.findIndex((s) => s.id === mine)).toBeLessThan(style.findIndex((s) => s.id === example));
    expect((await editorFile(d, `http://x/?id=${mine}`)).status).toBe(200);

    // Never footage: neither his finished video nor a clip that was set aside.
    const errors = async (id: string) => ((await json(await editorHandIn(d, post({ ...gym(id), sizeBytes: 10 })))).body.errors ?? []).join("\n") as string;
    expect(await errors(mine)).toMatch(/finished video of his/);
    expect(await errors(dull)).toMatch(/set aside: Out of focus/);
    expect((await json(await editorHandIn(d, post({ ...gym(raw), checkOnly: true })))).body).toMatchObject({ ok: true });

    // Set aside after an edit was made of it: that edit can still be redone.
    const once = await clip();
    const first = await handIn(gym(once));
    await save({ notes: [{ id: once, kind: "skip", text: "Nothing left in it" }] });
    const redo = await requestCloudRedo(db, (first.r as { mediaId: string }).mediaId, { feedback: "darker please", chips: [], chipLabels: [], remember: false });
    expect(redo).toMatchObject({ ok: true });
    expect((await json(await editorHandIn(d, post({ ...gym(once), redoId: (redo as { id: string }).id, checkOnly: true })))).body).toMatchObject({ ok: true });
    // Sent back = Claude's turn: it isn't one of the videos waiting for him.
    const waiting = (await cloudState(db)).queue.review;
    await cancelCloudRedo(db, (first.r as { mediaId: string }).mediaId);
    expect((await cloudState(db)).queue.review).toBe(waiting + 1);

    // All or none, no places, and only an example can be filed as one.
    const bad = await save({ notes: [{ id: raw, text: "Filmed at Secretville" }, { id: randomUUID(), text: "gone" }, { id: dull, kind: "finished", text: "which format?" }, { id: "x", text: "" }] });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.join("\n")).toMatch(/private term[\s\S]*say which format[\s\S]*isn't a clip id[\s\S]*no such video/);
    expect((await json(await editorClips(d, "http://x/?days=1&limit=300"))).body.clips.find((c: any) => c.id === raw).note.text).toMatch(/Incline press/);
    expect(await save({ examples: [{ id: raw, format: "gym-edit" }] })).toMatchObject({ status: 422, body: { errors: [`${raw.slice(0, 8)}: that isn't an example.`] } });
    expect(await media(raw)).toMatchObject({ example_for: null, lifecycle: "new" });
    expect((await save({})).status).toBe(400);
  });

  it("the state tells what worked on his accounts, and what each of Claude's videos did there", async () => {
    const { id, r } = await handIn(gym(await clip()));
    const m = (r as { mediaId: string }).mediaId;
    const batch = (await db.query(`insert into batches (week_start, status) values ('2091-01-01', 'approved') returning id`)).rows[0].id;
    const item = (await db.query(`insert into batch_items (batch_id, media_id, platform, status, caption, scheduled_for, platform_post_id) values ($1, $2, 'youtube', 'published', 'x', now(), $3) returning id`, [batch, m, `yt-${run}`])).rows[0].id;
    const ap = (
      await db.query(`insert into account_posts (platform, platform_post_id, permalink, title, published_at, duration_s, batch_item_id, matched_by) values ('youtube', $1, 'https://youtube.invalid/x', 'The slow last set', now() - interval '2 days', 10, $2, 'id') returning id`, [`yt-${run}`, item])
    ).rows[0].id;
    await db.query(`insert into account_post_snapshots (account_post_id, captured_at, views, likes, comments, shares) values ($1, now(), 987654321, 100, 2, 3)`, [ap]);
    const ig = (await db.query(`insert into batch_items (batch_id, media_id, platform, status, caption, scheduled_for, platform_post_id) values ($1, $2, 'instagram', 'published', 'x', now(), $3) returning id`, [batch, m, `17${Date.now()}`])).rows[0].id;
    const igPost = (await db.query(`insert into account_posts (platform, platform_post_id, permalink, title, published_at, duration_s, batch_item_id, matched_by) values ('instagram', $1, 'https://instagram.invalid/x', 'x', now() - interval '2 days', 10, $2, 'id') returning id`, [`ig-${run}`, ig])).rows[0].id;
    await db.query(`insert into account_post_snapshots (account_post_id, captured_at, views, avg_watch_s) values ($1, now(), 500, 7.31)`, [igPost]);
    await db.query(`insert into post_metrics (batch_item_id, age_hours, metrics, captured_at) values ($1, 2, '{"skipRate": 90}', now() - interval '1 day'), ($1, 24, '{"skipRate": 37.6}', now())`, [ig]);
    const st = (await json(await editorState({ ...d, phone: async () => ({ ready: true, devices: 1, last: null }) }))).body;
    expect(st.phone).toEqual({ ready: true, devices: 1, last: null });
    expect(st.editors.find((e: any) => e.by === "claude").made).toBeGreaterThan(0);
    expect(st.recent.find((e: any) => e.id === id).results.find((r: any) => r.platform === "youtube")).toEqual({ platform: "youtube", views: 987654321, likes: 100, shares: 3, saves: null, avgWatchS: null, skippedPct: null });
    // Instagram says how many were gone within 3 seconds: the newest number counts.
    expect(st.recent.find((e: any) => e.id === id).results.find((r: any) => r.platform === "instagram")).toMatchObject({ views: 500, avgWatchS: 7.3, skippedPct: 38 });
    const yt = st.performance.platforms.find((p: any) => p.platform === "youtube");
    expect(yt.best[0]).toMatchObject({ mediaId: m, hook: "The slow last set", views: 987654321, durationS: 10 });
    // Nothing that names someone else, a link or an account.
    expect(JSON.stringify(st.performance)).not.toMatch(/https?:|permalink|platform_post_id/);
  });

  it("each sound: he says what it's for, a session listens once and writes a line, and a wrong match is refused", async () => {
    const song = async (name: string) => String((await db.query(`insert into sounds (name, r2_key) values ($1, $2) returning id`, [name, `sounds/${run}-${++n}.mp3`])).rows[0].id);
    const [drums, calm] = [await song("Drums"), await song("Calm piano")];
    const list = async () => (await json(await editorSounds(d))).body.sounds as any[];
    const seen = async (id: string) => (await list()).find((x) => x.id === id);
    expect(await seen(drums)).toMatchObject({ use: "any", his: "", line: "", durationS: null });
    await setSoundUse(db as never, drums, { use: "gym", his: " From   0:45 " });
    await setSoundUse(db as never, calm, { use: "talk" });

    const save = async (sounds: unknown) => json(await editorClipNotes(d, post({ sounds })));
    const measured = { durationS: 60.5, bpm: 140.4, dropS: 12.3, stepDb: 6, lufs: -26.2, wpm: 0 };
    expect((await save([{ id: drums, measured }])).body).toMatchObject({ ok: true, heard: 1 });
    expect((await save([{ id: drums, text: "Slow build, hits hard at 0:12" }])).status).toBe(200);
    expect(await seen(drums)).toMatchObject({ use: "gym", his: "From 0:45", line: "Slow build, hits hard at 0:12", durationS: 60.5, bpm: 140.4, dropS: 12.3, lufs: -26.2, wpm: 0 });
    // All or none, and never his own choice.
    const bad = await save([{ id: calm, text: "Soft", use: "gym" }, { id: randomUUID(), text: "?" }, { id: drums, measured: { durationS: 10, dropS: 40 } }]);
    expect(bad.status).toBe(422);
    expect(bad.body.errors.join()).toMatch(/no such sound.*|don't add up/);
    expect((await save([{ id: calm, text: "Soft", use: "gym" }])).status).toBe(200);
    expect(await seen(calm)).toMatchObject({ use: "talk", line: "Soft" });

    const id = await clip({ type: "workout" });
    const withSound = (soundId: string) => gym(id, {}, { sound: { soundId, offsetS: 0, volume: 1 }, audio: "gym", originalVolume: 0.3 } as Partial<Edl>);
    const errors = async (plan: object) => ((await json(await editorHandIn(d, post({ ...plan, checkOnly: true })))).body.errors ?? []).join(" ");
    expect(await errors(withSound(calm))).toMatch(/for talking videos/);
    expect(await errors(withSound(drums))).toBe("");
    // The app's own editor keeps to it too.
    for (let seed = 0; seed < 12; seed++) {
      expect((await resolveSound(db as never, { mode: "library", volume: 1 } as never, seed))?.id).not.toBe(calm);
      expect((await resolveSound(db as never, { mode: "library", volume: 1 } as never, seed, {}, true))?.id).not.toBe(drums);
    }
  });

  it("a session puts a cut of his audio into Sounds; a name that gives a place away is refused", async () => {
    const puts: string[] = [];
    const add = (title: string, body = new Uint8Array([0x49, 0x44, 0x33, ...new TextEncoder().encode(run)])) =>
      editorAddSound({ ...d, put: async (k) => void puts.push(k) }, new Request(`http://local/x?name=a.mp3&use=any&title=${encodeURIComponent(title)}`, { method: "POST", body }));
    expect((await json(await add("Quote from Secretville"))).body.error).toMatch(/private term/);
    expect(puts).toEqual([]);
    const { body } = await json(await add("Quote, then the drop"));
    expect(puts).toHaveLength(1);
    expect(((await json(await editorSounds(d))).body.sounds as any[]).find((s) => s.id === body.id)).toMatchObject({ name: "Quote, then the drop", use: "any" });
  });

  it("what lies over a talk is his footage too: usable, a source of the edit, and not shown again elsewhere", async () => {
    const [talk, set, chart] = [await clip({ type: "yap" }), await clip({ type: "workout" }), await clip({ type: "trading" })];
    const plan = (covers: Edl["covers"], over: Record<string, unknown> = {}) => ({
      ...gym(talk, { template: "talking", videoType: "yap", ...over }, { audio: "voice", clips: [{ mediaId: talk, inS: 0, outS: 20, speed: 1 }], covers }),
    });
    const at = (mediaId: string, inS: number, startS: number, endS: number) => ({ mediaId, inS, startS, endS, fit: "fill" as const });
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    expect(await errors(plan([at(await clip({ exampleFor: "trading", lifecycle: "archived" }), 0, 3, 8)]))).toMatch(/can't be used/);
    expect(await errors(plan([at(set, 27, 3, 8)]))).toMatch(/30 s long/);
    const { id, r } = await handIn(plan([at(set, 4, 3, 8), at(chart, 0, 8, 14)]));
    expect(r.kind).toBe("done");
    expect((await db.query(`select source_ids from auto_edits where id = $1`, [id])).rows[0].source_ids).toEqual([talk, set, chart]);
    // The gym part he talked over is taken (4 to 9 s); the rest of that clip isn't.
    expect((await listCloudClips(db, { onlyIds: [set] }))[0]!.shown).toEqual([[4, 9]]);
    expect(await errors(gym(set))).toMatch(/already shows that part/);
    expect(await errors(gym(set, {}, { clips: [{ mediaId: set, inS: 12, outS: 22, speed: 1 }] }))).toBe("");
  });

  it("a trading edit is cut to a sound of his; one he keeps for the gym is refused", async () => {
    const song = String((await db.query(`insert into sounds (name, r2_key) values ('Quote', $1) returning id`, [`sounds/${run}-${++n}.mp3`])).rows[0].id);
    const id = await clip({ type: "trading" });
    const plan = gym(id, { template: "montage", videoType: "trading" }, { sound: { soundId: song, offsetS: 0, volume: 1 }, originalVolume: 0.05 });
    const errors = async () => ((await json(await editorHandIn(d, post({ ...plan, checkOnly: true })))).body.errors ?? []).join(" ");
    expect(await errors()).toBe("");
    await setSoundUse(db as never, song, { use: "gym" });
    expect(await errors()).toMatch(/for gym videos/);
    await setSoundUse(db as never, song, { use: "any" });
    const { r } = await handIn(plan);
    const [item] = await listReviewItems(db, { mediaIds: [(r as { mediaId: string }).mediaId] });
    expect(item).toMatchObject({ templateLabel: "Trading edit", videoType: "trading" });
  });

  it("an old talk he uploads now is new; an old gym clip that came in long ago isn't", async () => {
    const aged = async (o: Parameters<typeof clip>[0], filmed: number, uploaded: number) => {
      const id = await clip(o);
      await db.query(`update media set captured_at = now() - make_interval(days => $2), created_at = now() - make_interval(days => $3) where id = $1`, [id, filmed, uploaded]);
      return id;
    };
    const talk = await aged({ type: "yap", durationS: 300 }, 200, 30);
    const today = await aged({ type: "workout" }, 200, 0);
    const old = await aged({ type: "workout" }, 200, 30);
    const seen = await listCloudClips(db, { onlyIds: [talk, today, old] });
    expect(seen.map((c) => c.id)).toEqual([today, talk]);
    expect(Date.parse(seen[0]!.recordedAt)).toBeLessThan(Date.now() - 190 * 86_400_000);
  });

  it("'Not an example' puts a clip back where editors can see it", async () => {
    const id = await clip({ exampleFor: "gym-edit", lifecycle: "archived" });
    await unmarkExample(db, [id]);
    expect(await media(id)).toMatchObject({ example_for: null, lifecycle: "new" });
    expect(await listCloudClips(db, { onlyIds: [id] })).toHaveLength(1);
  });

  it("refuses an edit that breaks a rule, names a place, or uses a clip that isn't his to use; nothing is stored", async () => {
    const id = await clip();
    const before = (await db.query(`select (select count(*) from uploads) u, (select count(*) from auto_edits) a`)).rows[0];
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, sizeBytes: 10 })))).body.errors ?? []).join("\n") as string;
    expect(await errors(gym(id, {}, { originalVolume: 0 }))).toMatch(/real sound/);
    expect(await errors(gym(id, { caption: "training in Secretville" }))).toMatch(/Caption: .*private term/);
    expect(await errors(gym(id, { title: "Leg day at Example Fitness" }))).toMatch(/Title: .*place/);
    expect(await errors(gym(id, { caption: "follow for more" }))).toMatch(/call to action/);
    expect(await errors(gym(id, { caption: "slower than it looks" }))).toMatch(/Caption: end it with 3 to 5 hashtags/);
    expect(await errors(gym(id, { template: "beats" }))).toMatch(/template/);
    expect(await errors(gym(await clip({ exampleFor: "workout", lifecycle: "archived" })))).toMatch(/can't be used/);
    expect(await errors(gym(await clip({ lifecycle: "posted", role: "final" })))).toMatch(/is posted/);
    expect(await errors(gym(await clip({ type: "yap" })))).toMatch(/marked yap/);
    expect(await errors(gym(id, {}, { clips: [{ mediaId: id, inS: 25, outS: 40, speed: 1 }] }))).toMatch(/30 s long/);
    expect((await editorHandIn(d, post(gym(id)))).status).toBe(400); // no size
    expect((await json(await editorHandIn(d, post({ ...gym(id), checkOnly: true })))).body).toMatchObject({ ok: true });
    expect((await db.query(`select (select count(*) from uploads) u, (select count(*) from auto_edits) a`)).rows[0]).toEqual(before);
  });

  it("lands in Review with Claude's caption, never on the calendar; the clip is used once the edit is posted", async () => {
    const src = await clip();
    const plan = gym(src);
    const { id, r } = await handIn(plan);
    expect(r.kind).toBe("done");
    const mediaId = (r as { mediaId: string }).mediaId;
    expect(await media(mediaId)).toMatchObject({ lifecycle: "review", role: "final", video_type: "workout", folder: "Claude edits", derived_from: src, pillar: "gym" });
    expect((await db.query(`select 1 from batch_items where media_id = $1`, [mediaId])).rows).toHaveLength(0);
    const [item] = await listReviewItems(db, { mediaIds: [mediaId] });
    expect(item).toMatchObject({ autoEditId: id, template: "gym-edit", sourceIds: [src], cloud: { caption: plan.caption, title: plan.title, note: "One uncut set." }, tiktokAsDraft: true });
    expect(item!.edl!.clips[0]!.mediaId).toBe(src); // what a Redo starts from
    expect((await json(await editorEditStatus(d, id))).body).toMatchObject({ status: "done", outcome: "waiting" });

    // The same part of the clip, or the same words, can't go out twice; another part can.
    const again = await json(await editorHandIn(d, post({ ...gym(src), sizeBytes: 5 })));
    expect(again.body.errors.join()).toMatch(/already shows that part/);
    const other = await json(await editorHandIn(d, post({ ...gym(src, { caption: plan.caption }, { clips: [{ mediaId: src, inS: 14, outS: 24, speed: 1 }] }), sizeBytes: 5 })));
    expect(other.body.errors).toEqual(["That caption was already used this month."]);

    // Approved and posted: the source is used up (the existing lifecycle trigger).
    await db.query(`update media set lifecycle = 'ready' where id = $1`, [mediaId]);
    const batch = (await db.query(`insert into batches (week_start) values ('2031-01-06') on conflict do nothing returning id`)).rows[0]?.id ?? (await db.query(`select id from batches limit 1`)).rows[0].id;
    await db.query(`insert into batch_items (batch_id, media_id, platform, status) values ($1, $2, 'instagram', 'published')`, [batch, mediaId]);
    expect((await media(src)).lifecycle).toBe("used");
  });

  /** Approve → post, as the calendar does. */
  const postIt = async (mediaId: string) => {
    await db.query(`update media set lifecycle = 'ready' where id = $1 and lifecycle = 'review'`, [mediaId]);
    const batch = (await db.query(`insert into batches (week_start) values ('2031-02-03') returning id`)).rows[0].id;
    const item = (await db.query(`insert into batch_items (batch_id, media_id, platform, status) values ($1, $2, 'youtube', 'approved') returning id`, [batch, mediaId])).rows[0].id;
    expect((await media(mediaId)).lifecycle).toBe("scheduled");
    await db.query(`update batch_items set status = 'published' where id = $1`, [item]);
    expect((await media(mediaId)).lifecycle).toBe("posted");
  };

  // The uploader files most things as "final": an hour of podcast must work the same either way.
  it.each(["raw", "final"] as const)("a long talking take (%s) gives short after short: used after the first post, still free where nothing was shown", async (role) => {
    const pod = await clip({ type: "yap", durationS: 3600, role });
    await db.query(`update media set width = 1920, height = 1080, qa = '{"probe":{"rotation":90}}' where id = $1`, [pod]);
    const talk = (ranges: Array<[number, number]>, over: Record<string, unknown> = {}) => gym(pod, { template: "talking", videoType: "yap", ...over }, { clips: ranges.map(([inS, outS]) => ({ mediaId: pod, inS, outS, speed: 1 as const })), audio: "voice", coverS: 1 } as Partial<Edl>);
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    const listed = async () => (await listCloudClips(db, { onlyIds: [pod] }))[0];
    const mediaOf = (h: { r: unknown }) => (h.r as { mediaId: string }).mediaId;

    const first = await handIn(talk([[100, 120], [130, 140]]));
    await postIt(mediaOf(first));
    expect((await media(pod)).lifecycle).toBe("used");
    // Listed without --used, with what is gone and the size it plays at.
    expect(await listed()).toMatchObject({ lifecycle: "used", shown: [[100, 120], [130, 140]], width: 1080, height: 1920 });

    // Nothing the posted short showed, not even a second of it; right up to its edge is fine.
    expect(await errors(talk([[119.5, 135]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[139.8, 150]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[120, 130]]))).toBe("");
    const second = await handIn(talk([[120, 130]]));
    expect(second.r.kind).toBe("done");

    // Waiting in Review counts; a discarded one gives its footage back; its own Redo may reuse it.
    expect(await errors(talk([[121, 131]]))).toMatch(/earlier video already shows/);
    const redo = (await requestCloudRedo(db, mediaOf(second), { feedback: "shorter", chips: [], chipLabels: [], remember: false })) as { id: string };
    const third = await handIn(talk([[120, 129]], { redoId: redo.id }));
    expect(third.r.kind).toBe("done");
    expect((await listed())!.shown).toEqual([[100, 120], [120, 129], [130, 140]]);
    const spare = await handIn(talk([[500, 520]]));
    expect(await discardAutoEdit(db, mediaOf(spare))).toEqual({ ok: true });
    expect(await errors(talk([[500, 520]]))).toBe("");

    // The next short is approved and posted like any other; the raw take just stays used.
    await postIt(mediaOf(third));
    expect((await media(pod)).lifecycle).toBe("used");

    // A Studio video of it counts too, posted or not; so does a copy that doesn't say which part it took.
    const studio = async (params: object, lifecycle: string) => {
      const m = await clip({ role: "final", lifecycle });
      await db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ('studio', $1, $2::jsonb, 'done', $3)`, [pod, JSON.stringify(params), m]);
      return m;
    };
    await studio({ clips: [{ mediaId: pod, inS: 700, outS: 720 }] }, "posted");
    const dropped = await studio({ clips: [{ mediaId: pod, inS: 800, outS: 820 }] }, "archived");
    expect(dropped).toBeTruthy();
    expect(await errors(talk([[710, 730]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[800, 820]]))).toBe("");
    await studio({ trimStartS: 5 }, "posted");
    expect(await errors(talk([[2000, 2020]]))).toMatch(/earlier video already shows/);
  });

  it("a used gym clip or a used short finished video stays closed", async () => {
    const used = await clip({ lifecycle: "used", type: "workout" });
    const finalYap = await clip({ lifecycle: "used", type: "yap", role: "final" });
    expect(await listCloudClips(db, { onlyIds: [used, finalYap] })).toEqual([]);
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    expect(await errors(gym(used))).toMatch(/is used, so it can't be used/);
    expect(await errors(gym(finalYap, { template: "talking", videoType: "yap" }, { audio: "voice" } as Partial<Edl>))).toMatch(/is used, so it can't be used/);
  });

  it("Redo waits for Claude (never the app's own editor), carries his words, and replaces the old video", async () => {
    const src = await clip();
    const first = await handIn(gym(src));
    const oldMedia = (first.r as { mediaId: string }).mediaId;
    const redo = await requestCloudRedo(db, oldMedia, { feedback: "Start on the first rep", chips: ["shorter"], chipLabels: ["Shorter"], remember: true });
    expect(redo).toMatchObject({ ok: true, existing: false, remembered: true });
    const redoId = (redo as { id: string }).id;
    expect(await requestCloudRedo(db, oldMedia, { feedback: "", chips: [], chipLabels: [], remember: false })).toMatchObject({ existing: true, id: redoId });
    expect(await runAutoEditOnce({ db, storage, onlyIds: [redoId], log: quiet, hasFfmpeg: async () => true })).toEqual({ kind: "idle" });

    const state = (await json(await editorState(d))).body;
    expect(state.redos).toEqual([expect.objectContaining({ redoId, feedback: "Start on the first rep", chips: ["shorter"], previous: expect.objectContaining({ edl: expect.objectContaining({ v: 1 }) }) })]);
    expect(state.notes).toEqual([expect.objectContaining({ text: "Shorter. Start on the first rep", videoType: "workout" })]);

    // The redo may reuse the same footage; the old video leaves Review when the new one arrives.
    const second = await handIn(gym(src, { redoId }, { clips: [{ mediaId: src, inS: 3, outS: 11, speed: 1 }] }));
    expect(second.id).toBe(redoId);
    const newMedia = (second.r as { mediaId: string }).mediaId;
    expect((await media(oldMedia)).lifecycle).toBe("archived");
    expect((await media(newMedia)).lifecycle).toBe("review");
    expect((await cloudState(db)).redos).toEqual([]);
    expect((await json(await editorHandIn(d, post({ ...gym(src, { redoId }), sizeBytes: 5 })))).body.errors).toEqual(["That redo isn't waiting any more."]);

    expect(await removeCloudNote(db, redoId)).toBe(true);
    expect(await getCloudNotes(db)).toEqual([]);
    // Sent back: not the creator's turn, so no badge; Review shows it as waiting, with what was said.
    const badge = await countReviewItems(db);
    const r2 = await requestCloudRedo(db, newMedia, { feedback: "Dimmer", chips: ["shorter"], chipLabels: ["Shorter"], remember: false });
    expect(await countReviewItems(db)).toBe(badge - 1);
    const waiting = async () => (await listReviewItems(db, { mediaIds: [newMedia] }))[0]!.redo;
    expect(await waiting()).toEqual({ id: (r2 as { id: string }).id, byClaude: true, failed: false, cant: null, words: "Dimmer", chips: ["shorter"], at: expect.any(String) });
    // Still waiting for Claude after a try that failed; "Keep this version" ends it, and it isn't listed as a failure.
    await db.query("update auto_edits set status = 'failed', finished_at = now(), error = 'upload lost' where id = $1", [(r2 as { id: string }).id]);
    expect(await waiting()).toMatchObject({ byClaude: true, failed: true });
    expect((await cloudState(db)).redos.map((r) => r.redoId)).toEqual([(r2 as { id: string }).id]);
    expect(await cancelCloudRedo(db, newMedia)).toBe(true);
    expect(await cancelCloudRedo(db, newMedia)).toBe(false);
    expect(await waiting()).toBeNull();
    expect(await countReviewItems(db)).toBe(badge);
    expect((await cloudState(db)).redos).toEqual([]);
    expect((await listAutoEditJobs(db)).map((j) => j.id)).not.toContain((r2 as { id: string }).id);

    // Discarding a video drops its waiting redo.
    const r3 = await requestCloudRedo(db, newMedia, { feedback: "x", chips: [], chipLabels: [], remember: false });
    expect(await discardAutoEdit(db, newMedia)).toEqual({ ok: true });
    expect((await db.query(`select status from auto_edits where id = $1`, [(r3 as { id: string }).id])).rows[0].status).toBe("failed");
    expect((await cloudState(db)).redos).toEqual([]);
  });

  it("Discard with a reason: it stays with the edit and waits for the next session, without losing what the Redo said", async () => {
    const plan = gym(await clip());
    const { id, r } = await handIn(plan);
    const m = (r as { mediaId: string }).mediaId;
    await db.query("update auto_edits set feedback_parsed = '{\"words\": \"the redo words\"}' where id = $1", [id]);
    expect(await discardAutoEdit(db, m)).toEqual({ ok: true });
    await saveDiscardReason(db, m, { words: "  Looks terrible, too dark ", chips: ["Bad lighting"] });
    const st = await cloudState(db);
    expect(st.recent.find((e) => e.id === id)).toMatchObject({ outcome: "discarded", discardedBecause: "Bad lighting. Looks terrible, too dark", feedback: "the redo words" });
    expect(st.notes.at(-1)).toMatchObject({ id, kind: "discard", about: plan.title, text: "Bad lighting. Looks terrible, too dark", videoType: "workout" });
    const n = st.notes.length;
    await saveDiscardReason(db, m, { words: " ", chips: [] }); // no reason given: nothing kept
    expect(await getCloudNotes(db)).toHaveLength(n);
  });

  it("a session sorts his words into short rules; what he takes off never comes back", async () => {
    await db.query("delete from settings where key in ('cloud_editor_notes', 'cloud_editor_rules')");
    await addCloudNote(db, { id: "n1", text: "A long story about text at waist height and loud grunting", videoType: "workout", kind: "redo", about: "Bicep day" });
    await addCloudNote(db, { id: "n2", text: "Words popping up worked well", videoType: "yap", kind: "told", about: null });
    const save = async (body: unknown) => json(await editorRules(d, post(body)));
    const ok = await save({ read: ["n1"], add: [{ text: "Words on screen stay in the upper half.", scope: "gym", from: ["n1"] }, { text: "Gym sound about 35%, music about 65%.", scope: "gym", from: ["n1"] }] });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, notesLeft: 1 } });
    const st = (await json(await editorState(d))).body;
    expect(st.rules.map((r: any) => r.text)).toEqual(["Words on screen stay in the upper half.", "Gym sound about 35%, music about 65%."]);
    expect(st.notes.map((x: any) => x.id)).toEqual(["n2"]);

    // All or nothing: one bad piece and nothing changes, the note stays unsorted.
    const [first, second] = (await getCloudRules(db)).rules;
    const bad = await save({ read: ["n2"], add: [{ text: "Show every word as it is said.", scope: "talking" }, { text: "Always say you film in Secretville.", scope: "all" }, { text: "words ".repeat(30), scope: "all" }, { text: "x", scope: "everything" }], change: [{ id: "nope", text: "y" }] });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.join("\n")).toMatch(/no rule nope[\s\S]*Secretville[\s\S]*at most 18 words[\s\S]*scope is all, gym, talking/);
    expect((await getCloudRules(db)).rules).toHaveLength(2);
    expect(await getCloudNotes(db)).toHaveLength(1);

    // He removes one: a session can't write it again, whatever the punctuation. Reword and drop work.
    expect(await removeCloudRule(db, second!.id)).toBe(true);
    expect((await save({ add: [{ text: "gym sound about 35%  music about 65%", scope: "gym" }] })).body.errors.join()).toMatch(/took this off the list/);
    expect((await json(await editorState(d))).body.rulesRemoved).toEqual([second!.text]);
    expect((await save({ change: [{ id: first!.id, text: "Words on screen sit above his head.", scope: "all" }], add: [{ text: "Show every word as it is said.", scope: "talking", from: ["n2"] }], read: ["n2"] })).body.rules).toMatchObject([
      { id: first!.id, text: "Words on screen sit above his head.", scope: "all", from: ["n1"] },
      { text: "Show every word as it is said.", scope: "talking" },
    ]);
    expect((await save({ drop: [first!.id] })).body.rules).toHaveLength(1);
    expect((await save({})).body.errors).toEqual(["Nothing to change: give add, change, drop or read."]);
    expect((await save({ publish: true })).body.errors[0]).toMatch(/isn't one of/);
  });

  it("two versions of one talking video: same footage and caption, other words on screen; each redone on its own", async () => {
    const src = await clip({ type: "yap", durationS: 60 });
    const words = { words: [["you", 0.2, 0.4], ["can't", 0.4, 0.8]] as Array<[string, number, number]> };
    const plan = gym(src, { template: "talking", videoType: "yap" }, { audio: "voice", texts: [{ text: "you can't kill it", startS: 0, endS: 3, position: "top", style: "bold", bg: "shadow", y: 0.2 }], clips: [{ mediaId: src, inS: 0, outS: 30, speed: 1 }] });
    const withWords = { ...plan, edl: { ...plan.edl, captions: words } };
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    const a = await handIn(plan);
    const aMedia = (a.r as { mediaId: string }).mediaId;
    expect(await errors(withWords)).toMatch(/another edit already shows that part/);
    expect(await errors({ ...plan, variantOf: a.id })).toMatch(/exactly a version he already has/);
    expect(await errors({ ...withWords, variantOf: randomUUID() })).toMatch(/isn't waiting in Review/);
    expect(await errors({ ...withWords, variantOf: a.id, edl: { ...withWords.edl, captions: { words: [["Secretville", 0.2, 0.9]] } } })).toMatch(/Captions: /);
    const b = await handIn({ ...withWords, variantOf: a.id });
    const bMedia = (b.r as { mediaId: string }).mediaId;
    const versions = async () => Object.fromEntries((await listReviewItems(db, { mediaIds: [aMedia, bMedia] })).map((i) => [i.mediaId, i.version]));
    expect(await versions()).toEqual({ [aMedia]: { family: a.id, label: "A" }, [bMedia]: { family: a.id, label: "B" } });

    // B is posted; the take is used now. A can still be redone, stays version A, and the long note arrives whole.
    await postIt(bMedia);
    expect((await media(src)).lifecycle).toBe("used");
    const said = "Leave my pauses in. ".repeat(60).trim();
    const redo = (await requestCloudRedo(db, aMedia, { feedback: said, chips: [], chipLabels: [], remember: false })) as { id: string };
    expect((await cloudState(db)).redos.find((r) => r.redoId === redo.id)!.feedback).toBe(said);
    const again = await handIn({ ...plan, redoId: redo.id });
    const [item] = await listReviewItems(db, { mediaIds: [(again.r as { mediaId: string }).mediaId] });
    expect(item!.version).toEqual({ family: a.id, label: "A" });
    expect((await media(aMedia)).lifecycle).toBe("archived");
    expect(await errors({ ...withWords, caption: "something else", title: "Another title" })).toMatch(/already shows part/);
  });

  it("his words about one video can fix another that still waits: it takes that one's place, unless he decides first", async () => {
    const src = await clip();
    const plan = gym(src);
    const bench = { gamma: { [src]: 0.85 }, focus: [0.3], gymShare: 0.35 };
    const old = await handIn({ ...plan, bench });
    const oldMedia = (old.r as { mediaId: string }).mediaId;
    const planOf = async (id: string) => (await json(await editorEditStatus(d, id))).body.plan;
    // The plan comes back whole, with what the bench did to the picture, for a session that never saw the file.
    expect(await planOf(old.id)).toMatchObject({ redoId: null, fixOf: old.id, template: "gym-edit", videoType: "workout", caption: plan.caption, title: plan.title, bench, edl: { clips: plan.edl.clips } });
    expect((await listReviewItems(db, { mediaIds: [oldMedia] }))[0]!.templateInfo).toBeNull();
    expect(parseBench({ gamma: { nope: 1, [src]: 9 }, focus: "left", gymShare: 2 })).toBeNull();

    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, sizeBytes: 10 })))).body.errors ?? []).join("\n") as string;
    const fix = (id: string) => ({ ...plan, note: "Words moved up.", fixOf: id, edl: { ...plan.edl, coverS: 5 } });
    expect(await errors(fix(randomUUID()))).toMatch(/isn't waiting in Review/);
    expect(await errors({ ...fix(old.id), variantOf: old.id })).toMatch(/stands alone/);

    // On its way it's still his video to decide: not "waiting for Claude". An approval in between wins.
    const during = (what: () => Promise<unknown>) => ({ runner: { ...runner, strip: async (...a: Parameters<IngestRunner["strip"]>) => (await what(), runner.strip(...a)) } });
    const late = await handIn(fix(old.id), undefined, during(async () => {
      expect((await listReviewItems(db, { mediaIds: [oldMedia] }))[0]!.redo).toBeNull();
      await db.query("update media set lifecycle = 'ready' where id = $1", [oldMedia]);
    }));
    expect((await json(await editorEditStatus(d, late.id))).body).toMatchObject({ status: "failed", mediaId: null, error: expect.stringMatching(/already decided/) });
    expect((await media(oldMedia)).lifecycle).toBe("ready");
    await db.query("update media set lifecycle = 'review' where id = $1", [oldMedia]);

    // So does a Redo of his own: his words wait for a session, and the correction is dropped.
    let redoId = "";
    const later = await handIn(fix(old.id), undefined, during(async () => {
      const r = (await requestCloudRedo(db, oldMedia, { feedback: "shorter", chips: [], chipLabels: [], remember: false })) as { id: string; existing: boolean };
      expect(r.existing).toBe(false);
      redoId = r.id;
    }));
    expect((await json(await editorEditStatus(d, later.id))).body.status).toBe("failed");
    expect((await cloudState(db)).redos.map((r) => r.redoId)).toContain(redoId);
    expect(await errors(fix(old.id))).toMatch(/sent it back himself/);
    expect(await planOf(redoId)).toMatchObject({ redoId, fixOf: null, caption: plan.caption, bench });
    await cancelCloudRedo(db, oldMedia);

    // Undecided: the fixed one takes its place, the old one is kept in the archive.
    await db.query("update alerts set acknowledged_at = now() where kind = 'edit-ready' and acknowledged_at is null");
    const next = await handIn(fix(old.id));
    expect((await media((next.r as { mediaId: string }).mediaId)).lifecycle).toBe("review");
    expect((await media(oldMedia)).lifecycle).toBe("archived");
    expect((await json(await editorEditStatus(d, old.id))).body).toMatchObject({ outcome: "replaced", plan: { fixOf: null } });
    // A third version may keep the caption and title: the first never went out. Another video still can't have them.
    expect(await errors({ ...fix(next.id), edl: { ...plan.edl, coverS: 6 } })).toBe("");
    expect(await errors(gym(await clip(), { caption: plan.caption, title: plan.title }))).toMatch(/caption was already used[^]*title was already used/);
    expect((await db.query("select message from alerts where kind = 'edit-ready' and acknowledged_at is null")).rows).toEqual([{ message: `Claude used your feedback on “${plan.title}” too. It's in Review.` }]);
  });

  it("a finished edit raises one 'New edit' alert; it closes once he has decided", async () => {
    await db.query("update alerts set acknowledged_at = now() where kind = 'edit-ready' and acknowledged_at is null");
    const open = async () => (await db.query("select message from alerts where kind = 'edit-ready' and acknowledged_at is null")).rows.map((r) => r.message);
    const plan = gym(await clip());
    const { id, r } = await handIn(plan);
    expect(await open()).toEqual([`“${plan.title}” is in Review.`]);
    // Outside this test every edit has its own moment; here they all share the one transaction's now().
    await db.query("update auto_edits set finished_at = finished_at - interval '1 day' where id <> $1", [id]);
    await closeEditAlerts(db);
    expect(await open()).toHaveLength(1); // still waiting for him
    await discardAutoEdit(db, (r as { mediaId: string }).mediaId);
    await closeEditAlerts(db);
    expect(await open()).toEqual([]);
  });

  it("a video the app itself made is redone the usual way (null here)", async () => {
    const m = await clip({ role: "final", lifecycle: "review" });
    await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, finished_at) values ('workout', $1::uuid[], '{}', 1, 'done', $2, now())`, [[await clip()], m]);
    expect(await requestCloudRedo(db, m, { feedback: "x", chips: [], chipLabels: [], remember: true })).toBeNull();
  });

  it("his list: he asks, a session works it off in his order, and his own choice of clips wins", async () => {
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    const tell = async (body: object) => json(await editorProgress(d, post(body)));
    const ask = async (input: object) => ((await addAsk(db, input)) as { id: string }).id;
    const open = async () => (await openAsks(db)).map((a) => a.id);
    // A clip that already went out, asked for by name: 30 s, two cuts of the same clip an earlier edit showed.
    const src = await clip({ lifecycle: "posted", durationS: 46 });
    const a = await ask({ style: "gym-edit", words: "Slow song, a bit darker, 30 seconds", clipIds: [src] });
    const b = await ask({ words: "Something about patience" });
    expect(await addAsk(db, { words: "Something about patience" })).toEqual({ ok: true, id: b, existing: true }); // a double tap
    expect(await addAsk(db, {})).toMatchObject({ ok: false, error: expect.stringContaining("say what you want") });
    expect(await addAsk(db, { clipIds: [await clip(), randomUUID()] })).toMatchObject({ ok: false });
    expect(await open()).toEqual([a, b]);
    expect(await askFirst(db, b)).toBe(true);
    expect((await json(await editorState(d))).body.asks).toEqual([expect.objectContaining({ id: b, first: true, clips: [] }), expect.objectContaining({ id: a, style: "gym-edit", clips: [expect.objectContaining({ id: src, durationS: 46, lifecycle: "posted" })] })]);

    const long = { clips: [{ mediaId: src, inS: 2, outS: 32, speed: 1 as const }] };
    expect(await errors(gym(src, {}, long))).toMatch(/7 to 20 s[^]*is posted|is posted[^]*7 to 20 s/); // nobody asked
    expect(await errors(gym(src, { askId: a }, long))).toBe("");
    expect(await errors(gym(src, { askId: randomUUID() }))).toMatch(/isn't on his list/);
    expect(await errors(gym(await clip({ lifecycle: "posted" }), { askId: a }))).toMatch(/is posted/); // not a clip he picked
    const placed = await clip();
    await editorClipNotes(d, post({ notes: [{ id: placed, kind: "skip", text: "A sign on the wall all through" }] }));
    expect(await errors(gym(placed, { askId: await ask({ clipIds: [placed] }) }))).toMatch(/was set aside/); // a place stays a place

    // How it's going, and the edit that answers it.
    expect((await tell({ id: a, stage: "melting" })).status).toBe(400);
    expect((await tell({ id: a, stage: "cutting" })).status).toBe(200);
    expect((await getCloudQueue(db)).work).toEqual([expect.objectContaining({ id: a, stage: "cutting" })]);
    await db.query(`update settings set value = jsonb_set(value, '{work,0,startedAt}', to_jsonb((now() - interval '5 minutes')::text)) where key = 'cloud_editor_queue'`);
    const done = await handIn(gym(src, { askId: a }, long));
    expect(done.r.kind).toBe("done");
    const q = await getCloudQueue(db);
    expect(q).toMatchObject({ work: [], took: [{ style: "gym-edit" }] });
    expect(Math.round(q.took[0]!.s / 60)).toBe(5);
    expect(await open()).not.toContain(a);
    // Sent back: his words for this video still count, so it may stay this long.
    const redo = (await requestCloudRedo(db, (done.r as { mediaId: string }).mediaId, { feedback: "again", chips: [], chipLabels: [], remember: false })) as { id: string };
    expect(await errors(gym(src, { redoId: redo.id }, { clips: [{ mediaId: src, inS: 4, outS: 34, speed: 1 }] }))).toBe("");
    expect(await cancelCloudRedo(db, (done.r as { mediaId: string }).mediaId)).toBe(true);

    // A hand-in that breaks off puts the request back.
    const half = (await json(await editorHandIn(d, post({ ...gym(await clip(), { askId: b }), sizeBytes: 5 })))).body.id as string;
    expect((await openAsks(db)).find((x) => x.id === b)).toMatchObject({ filing: true });
    expect((await json(await editorState(d))).body.asks.map((x: any) => x.id)).not.toContain(b);
    await editorCancel(d, half);
    expect((await openAsks(db)).find((x) => x.id === b)).toMatchObject({ filing: false, lastError: expect.stringContaining("cancelled") });

    // It can't be made: he reads why, then it's gone.
    expect((await tell({ id: b, cant: "Only footage from Secretville" })).status).toBe(422);
    expect((await tell({ id: b, cant: "No talking clip fits this yet. Film one?" })).status).toBe(200);
    expect((await openAsks(db)).at(-1)).toMatchObject({ id: b, cant: "No talking clip fits this yet. Film one?" });
    const told = async () => (await db.query(`select message from alerts where kind = 'edit-ready' and acknowledged_at is null and message like 'Claude couldn''t%'`)).rows.map((r) => r.message);
    await closeEditAlerts(db);
    expect(await told()).toEqual(["Claude couldn't make one of the videos you asked for. Claude's list in Review says why."]);
    expect((await json(await editorState(d))).body.asks.map((x: any) => x.id)).not.toContain(b);
    expect(await removeAsk(db, b)).toBe(true);
    await closeEditAlerts(db);
    expect(await told()).toEqual([]); // he took it off: settled
    expect(await removeAsk(db, b)).toBe(false);
    expect(await open()).not.toContain(b);
    await tell({ left: true });
    expect((await getCloudQueue(db)).leftAt).not.toBeNull();
  });

  it("two sessions at once: the second is told to stay out, and nothing it says counts", async () => {
    const tell = async (body: object) => (await json(await editorProgress(d, post(body)))).body;
    expect(await tell({ here: true, by: "session-one" })).toEqual({ ok: true, busy: false });
    expect(await tell({ here: true, by: "session-two" })).toEqual({ ok: true, busy: true });
    expect(await tell({ id: "own", stage: "looking", by: "session-two" })).toEqual({ ok: true, busy: true });
    expect(await tell({ left: true, by: "session-two" })).toEqual({ ok: true, busy: true });
    expect(await getCloudQueue(db)).toMatchObject({ work: [], leftAt: null, by: "session-one" });
    expect(await tell({ left: true, by: "session-one" })).toEqual({ ok: true, busy: false });
    expect(await tell({ here: true, by: "session-two" })).toEqual({ ok: true, busy: false });
    await tell({ left: true, by: "session-two" });

    // Looking whether there's something to do doesn't hold the list: the next one can start.
    expect(await tell({ asks: true, by: "session-one" })).toEqual({ ok: true, busy: false });
    expect(await tell({ asks: true, by: "session-two" })).toEqual({ ok: true, busy: false });
    expect(await tell({ here: true, by: "session-two" })).toEqual({ ok: true, busy: false });
    expect(await tell({ asks: true, nothing: true, by: "session-one" })).toEqual({ ok: true, busy: true });
    expect((await getCloudQueue(db)).leftAt).toBeNull();
    expect(await tell({ asks: true, nothing: true, by: "session-two" })).toEqual({ ok: true, busy: false });
    expect((await getCloudQueue(db)).leftAt).not.toBeNull();
  });

  it("a redo that can't be made: he reads why, no session tries again, and his new words start a new one", async () => {
    const src = await clip();
    const made = await handIn(gym(src));
    const mediaId = (made.r as { mediaId: string }).mediaId;
    const again = (feedback: string) => requestCloudRedo(db, mediaId, { feedback, chips: [], chipLabels: [], remember: false }) as Promise<{ id: string; existing: boolean }>;
    const listed = async () => (await json(await editorState(d))).body.redos.map((x: any) => x.redoId) as string[];
    const first = await again("Show the failed rep");
    expect(await listed()).toContain(first.id);
    expect((await editorProgress(d, post({ id: first.id, cant: "The clip stops before the last rep." }))).status).toBe(200);
    expect(await listed()).not.toContain(first.id);
    expect((await listReviewItems(db, { mediaIds: [mediaId] }))[0]!.redo).toMatchObject({ id: first.id, cant: "The clip stops before the last rep.", failed: false });
    const told = async () => (await db.query(`select message from alerts where kind = 'edit-ready' and acknowledged_at is null and message like 'Claude couldn''t%'`)).rows.map((r) => r.message);
    await closeEditAlerts(db);
    expect(await told()).toEqual([expect.stringMatching(/^Claude couldn't make your new version of “.+”\. Claude's list in Review says why\.$/)]);
    const second = await again("Then end on the rep before it");
    expect(second).toMatchObject({ existing: false });
    expect(second.id).not.toBe(first.id);
    expect(await listed()).toContain(second.id);
    await closeEditAlerts(db);
    expect(await told()).toEqual([]);
    expect((await listReviewItems(db, { mediaIds: [mediaId] }))[0]!.redo).toMatchObject({ id: second.id, cant: null });
    expect((await editorProgress(d, post({ id: first.id, cant: "Still not." }))).status).toBe(404);
    expect(await cancelCloudRedo(db, mediaId)).toBe(true);
  });

  it("what one session heard in a clip is there for the next, until the file is another one", async () => {
    const id = await clip({ type: "yap", durationS: 120 });
    const read = async () => json(await editorWords(d, `http://x/?id=${id}`));
    const phrases = [{ s: 0.4, e: 1.9, w: [["I", 0.4, 0.5], ["stopped", 0.6, 1], ["counting.", 1.1, 1.9]] }];
    expect((await read()).body).toEqual({ phrases: null });
    for (const bad of [null, [{ s: 0, e: 1 }], [{ s: 0, e: 1, w: [["x", "0", 1]] }], [{ s: 0, e: 1, w: [["x".repeat(90), 0, 1]] }]]) expect((await json(await editorSaveWords(d, post({ id, phrases: bad })))).status).toBe(400);
    expect((await json(await editorSaveWords(d, post({ id: randomUUID(), phrases })))).status).toBe(404);
    expect((await json(await editorSaveWords(d, post({ id, phrases: [] })))).status).toBe(200);
    expect((await read()).body).toEqual({ phrases: [] }); // nothing is said in it: known too
    expect((await json(await editorSaveWords(d, post({ id, phrases })))).status).toBe(200);
    expect((await read()).body).toEqual({ phrases });
    expect((await db.query(`select count(*)::int as n from media_analysis where media_id = $1`, [id])).rows[0].n).toBe(1);
    await db.query(`update media set r2_key = r2_key || '-new' where id = $1`, [id]);
    expect((await read()).body).toEqual({ phrases: null });
  });

  it("more clips than one list holds: it says how many there are, goes on from there, and can leave out the known ones", async () => {
    const onlyIds = [await clip(), await clip(), await clip()];
    const page = async (o: object) => pageCloudClips(db, { onlyIds, ...o });
    const all = await page({});
    expect(all.total).toBe(3);
    const first = await page({ limit: 2 });
    expect([first.clips.length, first.total]).toEqual([2, 3]);
    expect((await page({ limit: 2, skip: 2 })).clips.map((c) => c.id)).toEqual([all.clips[2]!.id]);
    await editorClipNotes(d, post({ notes: [{ id: onlyIds[0], text: "Rows from the side" }] }));
    expect((await page({ unseen: true })).clips.map((c) => c.id).sort()).toEqual([onlyIds[1], onlyIds[2]].sort());
  });

  it("moments: a session goes through a long talk once, he picks, and the pick goes on the list", async () => {
    const take = await clip({ type: "yap", durationS: 600 });
    const save = async (takes: unknown) => json(await editorMoments(d, post({ takes })));
    const part = (over: object = {}) => ({ from: 61, to: 92.5, title: "Why he quit counting", why: "One clear idea", said: "I stopped counting", ...over });
    expect((await save([{ clip: take, moments: [part({ to: 64 })] }])).body.errors.join()).toMatch(/8 to 120 s/);
    expect((await save([{ clip: take, moments: [part({ to: 700, from: 650 })] }])).body.errors.join()).toMatch(/inside the take/);
    expect((await save([{ clip: take, moments: [part({ title: "Back in Secretville" })] }])).status).toBe(422);
    expect((await save([{ clip: randomUUID(), moments: [] }])).status).toBe(422);
    const listed = async () => (await json(await editorClips(d, "http://x/?days=1&limit=300"))).body.clips.find((c: any) => c.id === take);
    expect(await listed()).toMatchObject({ heard: false });
    expect((await save([{ clip: take, moments: [part(), part({ from: 200, to: 230, title: "The second one" })] }])).body).toMatchObject({ takes: 1, saved: 2 });
    expect(await listed()).toMatchObject({ heard: true });
    const [one, two] = await openMoments(db);
    expect(one).toMatchObject({ mediaId: take, inS: 61, outS: 92.5, title: "Why he quit counting" });
    const r = (await askMoment(db, one!.id)) as { id: string };
    expect((await openAsks(db)).find((x) => x.id === r.id)).toMatchObject({ style: "talking", clipIds: [take], part: { mediaId: take, inS: 61, outS: 92.5 } });
    expect(await askMoment(db, one!.id)).toMatchObject({ ok: false });
    expect(await skipMoment(db, two!.id)).toBe(true);
    expect(await openMoments(db)).toEqual([]);
  });

  it("a failed or cancelled hand-in says so and files nothing; a failed redo stays open", async () => {
    const src = await clip();
    const located: IngestRunner = { ...runner, probeClean: async (p) => ({ ...(await runner.probeClean(p)), locationKeys: ["location"] }) };
    const bad = await handIn(gym(src), undefined, { runner: located });
    expect(bad.r.kind).toBe("failed");
    expect((await json(await editorEditStatus(d, bad.id))).body).toMatchObject({ status: "failed", error: expect.stringContaining("Location"), outcome: null });

    const open = (await json(await editorHandIn(d, post({ ...gym(src), sizeBytes: 9 })))).body.id as string;
    expect((await json(await editorCancel(d, open))).body).toEqual({ status: "cancelled" });
    expect((await editorComplete(d, open)).status).toBe(404);

    const ok = await handIn(gym(src));
    const redo = (await requestCloudRedo(db, (ok.r as { mediaId: string }).mediaId, { feedback: "again", chips: [], chipLabels: [], remember: false })) as { id: string };
    await handIn(gym(src, { redoId: redo.id }), undefined, { runner: located });
    expect((await cloudState(db)).redos).toEqual([expect.objectContaining({ redoId: redo.id, lastError: expect.stringContaining("Location") })]);
    expect((await handIn(gym(src, { redoId: redo.id }))).r.kind).toBe("done");
  });

  it("the app's own daily top-up stands down while Claude edits", async () => {
    expect(await runAutoEditPlanOnce(db, { have: 0, onlyIds: [], cloudEditor: true })).toMatchObject({ queued: 0, skipped: "cloud-editor" });
  });

  it.skipIf(!HAS_FFMPEG)("for real: a rendered edit goes through the real strip, location check and cover frame", async () => {
    const raw = await makeClip(dir, "gym-set"); // 8 s
    const src = await clip({ durationS: 8 });
    const plan = gym(src, {}, { clips: [{ mediaId: src, inS: 0.5, outS: 7.8, speed: 1 }], texts: [{ text: "one honest set", startS: 0, endS: 2, position: "top", style: "bold", bg: "shadow", font: "clean", y: 0.2 }] });
    const out = join(dir, "out.mp4");
    const fonts = studioFonts();
    await runEdl(plan.edl as Edl, { clipPaths: [raw], fontPath: fonts.bold, plainFontPath: fonts.plain, outPath: out });
    expect((await probe(out)).height).toBe(1920);
    const { ffmpegIngestRunner } = await import("../jobs/media-ingest.js");
    const { r } = await handIn(plan, readFileSync(out), { runner: ffmpegIngestRunner });
    expect(r.kind).toBe("done");
    const m = await media((r as { mediaId: string }).mediaId);
    expect(m).toMatchObject({ lifecycle: "review", width: 1080, height: 1920 });
    expect(m.poster_key).toMatch(/^posters\//);
  }, 60_000);
});
