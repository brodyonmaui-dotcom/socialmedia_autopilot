import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Sounds page's server actions: every one checks the session first; archive runs on the real dev DB
 * (DATABASE_URL) inside ONE rolled-back transaction.
 */
const url = process.env.DATABASE_URL;
const NO_SESSION = new Error("NO_SESSION (redirect to /login)");
const SESSION = { id: "5e5510e0-0000-4000-8000-000000000001", createdAt: new Date(), expiresAt: new Date(), hardExpiresAt: new Date() };
const auth = vi.hoisted(() => ({ requireSession: vi.fn() }));
const dbm = vi.hoisted(() => ({ getPool: vi.fn() }));
const nav = vi.hoisted(() => ({ redirect: vi.fn(), revalidatePath: vi.fn() }));

vi.mock("../../../lib/auth/require.js", () => auth);
vi.mock("../../../lib/db.js", () => dbm);
vi.mock("next/navigation", () => ({ redirect: nav.redirect, notFound: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: nav.revalidatePath }));

class Redirect extends Error {
  constructor(public url: string) {
    super(`redirect ${url}`);
  }
}

const actions = await import("../actions.js");
const { CLOUD_SOUNDS_KEY } = await import("@autopilot/media/src/cloud-sounds.js");
const { listSounds } = await import("../../../lib/sounds/sounds.js");

beforeEach(() => {
  vi.clearAllMocks();
  nav.redirect.mockImplementation((u: string) => {
    throw new Redirect(u);
  });
});

describe("sounds actions without a session", () => {
  it("every action refuses before touching the DB", async () => {
    auth.requireSession.mockRejectedValue(NO_SESSION);
    await expect(actions.saveSoundForm(new FormData())).rejects.toBe(NO_SESSION);
    await expect(actions.archiveSoundForm(new FormData())).rejects.toBe(NO_SESSION);
    expect(dbm.getPool).not.toHaveBeenCalled();
  });
});

describe.skipIf(!url)("sounds actions (db)", () => {
  let pool: pg.Pool;
  let raw: pg.PoolClient;
  /** Every sound's use and note share one settings row: a row of our own, so no other test file's transaction holds it. */
  const db = { query: (q: string, p?: unknown[]) => raw.query(q, p?.map((x) => (x === CLOUD_SOUNDS_KEY ? `${CLOUD_SOUNDS_KEY}_${run}` : x))) } as unknown as pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  let sound: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    raw = await pool.connect();
    await db.query("begin");
    sound = (await db.query(`insert into sounds (name, r2_key) values ('beat', $1) returning id`, [`sounds/dbt-act-${run}.mp3`])).rows[0].id;
  });

  afterAll(async () => {
    if (raw) {
      await raw.query("rollback");
      raw.release();
    }
    await pool?.end();
  });

  beforeEach(() => {
    auth.requireSession.mockResolvedValue(SESSION);
    dbm.getPool.mockReturnValue(db);
  });

  it("saves the name, what it's for and his note; a wrong id or use changes nothing", async () => {
    const fd = (o: Record<string, string>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries({ soundId: sound, name: " Night  drive ", use: "talk", note: "From 0:45", ...o })) f.set(k, v);
      return f;
    };
    await expect(actions.saveSoundForm(fd({}))).rejects.toMatchObject({ url: "/sounds?done=saved" });
    const row = async () => (await listSounds(db)).find((x) => x.id === sound);
    expect(await row()).toMatchObject({ name: "Night drive", use: "talk", his: "From 0:45" });
    await expect(actions.saveSoundForm(fd({ use: "loud", name: "x" }))).rejects.toMatchObject({ url: expect.stringContaining("error=") });
    await expect(actions.saveSoundForm(fd({ soundId: randomUUID() }))).rejects.toMatchObject({ url: expect.stringContaining("error=") });
    // An empty name keeps the old one; an empty note takes the note away.
    await expect(actions.saveSoundForm(fd({ name: " ", note: "" }))).rejects.toMatchObject({ url: "/sounds?done=saved" });
    expect(await row()).toMatchObject({ name: "Night drive", use: "talk", his: "" });
  });

  it("archive redirects with a note", async () => {
    const fd = new FormData();
    fd.set("soundId", sound);
    await expect(actions.archiveSoundForm(fd)).rejects.toMatchObject({ url: "/sounds?done=archived" });
    expect((await db.query(`select archived_at from sounds where id = $1`, [sound])).rows[0].archived_at).not.toBeNull();
  });
});
