import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addSound, archiveSound, listSounds, sniffSound, SOUND_MAX_BYTES } from "../sounds.js";

/**
 * Real dev DB (DATABASE_URL). Everything runs in ONE transaction that is rolled back,
 * so no fixture survives. Storage is a recording fake. Assertions only look at this run's rows.
 */
const url = process.env.DATABASE_URL;

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
const WAV = new Uint8Array([..."RIFF"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0], [..."WAVE"].map((c) => c.charCodeAt(0))));
const M4A = new Uint8Array([0, 0, 0, 0x20, ..."ftypM4A ".split("").map((c) => c.charCodeAt(0))]);

describe("sniffSound (pure)", () => {
  it("recognises mp3 / wav / m4a by content", () => {
    expect(sniffSound(MP3)).toBe("mp3");
    expect(sniffSound(new Uint8Array([0xff, 0xfb, 0x90]))).toBe("mp3");
    expect(sniffSound(WAV)).toBe("wav");
    expect(sniffSound(M4A)).toBe("m4a");
    expect(sniffSound(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe.skipIf(!url)("studio sounds data layer (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const puts: Array<{ key: string; type: string; n: number }> = [];
  const put = async (key: string, body: Uint8Array, type: string) => {
    puts.push({ key, type, n: body.byteLength });
  };
  let soundId: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    const s = await addSound(db, { fileName: `beat-${run}.mp3`, bytes: new Uint8Array([...MP3, ...new TextEncoder().encode(run)]) }, put);
    if (!s.ok) throw new Error(s.reason);
    soundId = s.id;
  });

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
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

  it("addSound refuses: wrong type, fake content, empty, over 15 MB, no storage", async () => {
    expect(await addSound(db, { fileName: "a.ogg", bytes: MP3 }, put)).toMatchObject({ ok: false, reason: "Pick an mp3, m4a or wav file." });
    expect(await addSound(db, { fileName: "a.wav", bytes: MP3 }, put)).toMatchObject({ ok: false, reason: "That file isn't a real wav file." });
    expect(await addSound(db, { fileName: "a.mp3", bytes: new Uint8Array() }, put)).toMatchObject({ ok: false, reason: "That file is empty." });
    const big = new Uint8Array(SOUND_MAX_BYTES + 1);
    big.set(MP3);
    expect(await addSound(db, { fileName: "a.mp3", bytes: big }, put)).toMatchObject({ ok: false, reason: "That file is over 15 MB." });
    expect((await addSound(db, { fileName: "a.m4a", bytes: M4A }, null)).ok).toBe(false);
    expect(puts).toHaveLength(1);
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
