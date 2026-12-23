import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOUD_SOUNDS_KEY, setSoundUse, SOUND_NOTE_LIMITS } from "@autopilot/media/src/cloud-sounds.js";
import { SOUND_MAX_BYTES, SOUND_NOTE_MAX } from "../limits.js";
import { addSound, archiveSound, listSounds, sniffSound } from "../sounds.js";
import { handleSoundUpload } from "../upload.js";

/**
 * Real dev DB (DATABASE_URL). Everything runs in ONE transaction that is rolled back,
 * so no fixture survives. Storage is a recording fake. Assertions only look at this run's rows.
 */
const url = process.env.DATABASE_URL;
/** Every sound's use and note share one settings row: a row of our own, so no other test file's transaction holds it. */
const ownNotes = (c: pg.PoolClient, run: string) => ({ query: (q: string, p?: unknown[]) => c.query(q, p?.map((x) => (x === CLOUD_SOUNDS_KEY ? `${CLOUD_SOUNDS_KEY}_${run}` : x))) }) as unknown as pg.PoolClient;

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
const WAV = new Uint8Array([..."RIFF"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0], [..."WAVE"].map((c) => c.charCodeAt(0))));
const ftyp = (brand: string) => new Uint8Array([0, 0, 0, 0x20, ...`ftyp${brand}`.split("").map((c) => c.charCodeAt(0))]);
const M4A = ftyp("M4A ");

describe("sniffSound (pure)", () => {
  it("the note box takes what the app keeps", () => expect(SOUND_NOTE_MAX).toBe(SOUND_NOTE_LIMITS.his));
  it("tells a song from a video, and AAC from MP3", () => {
    expect(sniffSound(ftyp("qt  "))).toBe("mov");
    expect(sniffSound(ftyp("isom"))).toBe("mp4");
    expect(sniffSound(new Uint8Array([0xff, 0xf1, 0x50]))).toBe("aac");
    expect(sniffSound(new Uint8Array([0xff, 0xf9, 0x50]))).toBe("aac");
    expect(sniffSound(new Uint8Array([0xff, 0xf3, 0x40]))).toBe("mp3");
  });
  it("recognises mp3 / wav / m4a by content", () => {
    expect(sniffSound(MP3)).toBe("mp3");
    expect(sniffSound(new Uint8Array([0xff, 0xfb, 0x90]))).toBe("mp3");
    expect(sniffSound(WAV)).toBe("wav");
    expect(sniffSound(M4A)).toBe("m4a");
    expect(sniffSound(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe.skipIf(!url)("sounds data layer (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let raw: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const puts: Array<{ key: string; type: string; n: number }> = [];
  const put = async (key: string, body: Uint8Array, type: string) => {
    puts.push({ key, type, n: body.byteLength });
  };
  let soundId: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    raw = await pool.connect();
    db = ownNotes(raw, run);
    await db.query("begin");
    const s = await addSound(db, { fileName: `beat-${run}.mp3`, bytes: new Uint8Array([...MP3, ...new TextEncoder().encode(run)]) }, put);
    if (!s.ok) throw new Error(s.reason);
    soundId = s.id;
  });

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      raw.release();
    }
    await pool?.end();
  });

  it("addSound: uploads to sounds/<sha256>.<ext> and inserts one row; the same bytes twice is one row", async () => {
    expect(puts[0]).toMatchObject({ type: "audio/mpeg" });
    expect(puts[0]!.key).toMatch(/^sounds\/[0-9a-f]{64}\.mp3$/);
    const row = (await db.query(`select * from sounds where id = $1`, [soundId])).rows[0];
    expect(row).toMatchObject({ name: `beat-${run}`, r2_key: puts[0]!.key, archived_at: null });
    const again = await addSound(db, { fileName: "other-name.mp3", bytes: new Uint8Array([...MP3, ...new TextEncoder().encode(run)]) }, put);
    expect(again).toEqual({ ok: true, id: soundId, already: true });
    expect(puts).toHaveLength(1);
  });

  it("addSound goes by what the file is, not by its name, and refuses the rest", async () => {
    // Converter sites name an m4a "song.mp3": it's stored as what it is.
    const tail = new TextEncoder().encode(run);
    const wrong = await addSound(db, { fileName: "song.mp3", bytes: new Uint8Array([...M4A, ...tail]), use: "talk" }, put);
    expect(wrong.ok && !wrong.already).toBe(true);
    expect(puts[1]).toMatchObject({ type: "audio/mp4", key: expect.stringMatching(/\.m4a$/) });
    expect((await listSounds(db)).find((s) => wrong.ok && s.id === wrong.id)).toMatchObject({ name: "song", use: "talk", his: "" });
    const voice = await addSound(db, { fileName: "memo.m4a", bytes: new Uint8Array([...ftyp("mp42"), ...tail]) }, put);
    expect(voice.ok).toBe(true);
    expect(puts[2]!.key).toMatch(/\.m4a$/);

    expect(await addSound(db, { fileName: "a.mp3", bytes: new Uint8Array([1, 2, 3, 4]) }, put)).toMatchObject({ ok: false, reason: expect.stringContaining("isn't a sound file") });
    expect(await addSound(db, { fileName: "a.mp3", bytes: new Uint8Array() }, put)).toMatchObject({ ok: false, reason: "That file is empty." });
    const big = new Uint8Array(SOUND_MAX_BYTES + 1);
    big.set(MP3);
    expect(await addSound(db, { fileName: "a.mp3", bytes: big }, put)).toMatchObject({ ok: false, reason: expect.stringContaining("over 60 MB") });
    expect((await addSound(db, { fileName: "a.m4a", bytes: M4A }, null)).ok).toBe(false);
    expect(puts).toHaveLength(3);
  });

  it("the upload route: one file, his choice of use, and nothing half", async () => {
    const send = (q: string, body: Uint8Array, headers: Record<string, string> = {}) => handleSoundUpload({ db, put, log: () => {} }, new Request(`http://x/app/media/sound?${q}`, { method: "POST", body: body as BodyInit, headers }));
    const bytes = new Uint8Array([...MP3, ...new TextEncoder().encode(`route ${run}`)]);
    const ok = await send(`name=${encodeURIComponent("clip 1.mp3")}&title=${encodeURIComponent("Gym  drums")}&use=gym`, bytes);
    expect(ok.status).toBe(200);
    const { id } = (await ok.json()) as { id: string };
    expect((await listSounds(db)).find((s) => s.id === id)).toMatchObject({ name: "Gym drums", use: "gym" });
    // The same file again, for something else: still one sound, with the new use.
    expect(await (await send("name=x.mp3&use=any", bytes)).json()).toEqual({ id, already: true });
    expect((await listSounds(db)).find((s) => s.id === id)).toMatchObject({ name: "Gym drums", use: "any" });

    expect((await send("name=x.mp3&use=loud", bytes)).status).toBe(400);
    expect((await send("name=x.mp3", bytes, { "content-length": String(bytes.length + 5) })).status).toBe(400);
    expect((await send("name=x.mp3", bytes, { "content-length": String(SOUND_MAX_BYTES + 1) })).status).toBe(413);
    expect((await send("name=x.txt", new Uint8Array([1, 2, 3]))).status).toBe(422);
  });

  it("a session adds new sounds only: what he has, chose or archived stays as he left it", async () => {
    const send = (body: Uint8Array, q = "") => handleSoundUpload({ db, put, session: true, log: () => {} }, new Request(`http://x/app/api/editor/sounds?name=cut.mp3&title=Cut&use=gym${q}`, { method: "POST", body: body as BodyInit }));
    const bytes = (t: string) => new Uint8Array([...MP3, ...new TextEncoder().encode(`${t} ${run}`)]);
    const { id, already } = (await (await send(bytes("cut"))).json()) as { id: string; already: boolean };
    expect(already).toBe(false);
    const his = async () => (await listSounds(db)).find((s) => s.id === id);
    expect(await his()).toMatchObject({ name: "Cut", use: "gym" });
    await setSoundUse(db as never, id, { use: "talk" });
    expect(await (await send(bytes("cut"))).json()).toEqual({ id, already: true });
    expect(await his()).toMatchObject({ use: "talk" });
    await archiveSound(db, id);
    expect((await send(bytes("cut"))).status).toBe(422);
    expect(await his()).toBeUndefined();
  });

  it("archiveSound hides it from the picker; re-adding the file brings it back", async () => {
    expect(await archiveSound(db, soundId)).toEqual({ ok: true });
    expect(await archiveSound(db, soundId)).toEqual({ ok: false });
    expect((await listSounds(db)).some((s) => s.id === soundId)).toBe(false);
    expect((await listSounds(db, { includeArchived: true })).find((s) => s.id === soundId)?.archived).toBe(true);
    await addSound(db, { fileName: "x.mp3", bytes: new Uint8Array([...MP3, ...new TextEncoder().encode(run)]) }, put);
    expect((await listSounds(db)).some((s) => s.id === soundId)).toBe(true);
  });
});
