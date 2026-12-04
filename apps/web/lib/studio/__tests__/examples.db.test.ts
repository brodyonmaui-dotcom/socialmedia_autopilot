import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadStudioClips, requestStudioRender } from "../data.js";

/**
 * F33 review #1: Studio never offers or accepts a style example (another creator's video: its render would be
 * postable) or a clip the creator archived. Real dev DB, one rolled-back transaction.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("Studio eligibility excludes style examples and archived clips (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const clip = async (tag: string, o: { exampleFor?: string; lifecycle?: string } = {}) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, example_for) values ($1, $2, $3, 12, 'ready', 'final', $4, $5) returning id`,
          [`dbt-studio-ex-${run}-${tag}`, `${tag}.mp4`, `library/dbt-studio-ex-${run}-${tag}.mp4`, o.lifecycle ?? "new", o.exampleFor ?? null],
        )
      ).rows[0].id,
    );
  const edl = (id: string) => JSON.stringify({ v: 1, fit: "fill", clips: [{ mediaId: id, inS: 0, outS: 4, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: null });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
    await db.query("begin");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("the picker and the render request refuse an example (archived or used) and a creator-archived clip; an own clip passes", async () => {
    const own = await clip("own");
    const exArchived = await clip("ex-a", { exampleFor: "workout", lifecycle: "archived" });
    const exUsed = await clip("ex-u", { exampleFor: "split-breakdown", lifecycle: "used" });
    const filed = await clip("filed", { lifecycle: "archived" });
    const ids = (await loadStudioClips(db as never, { include: [own, exArchived, exUsed, filed] })).map((c) => c.mediaId);
    expect(ids).toContain(own);
    for (const x of [exArchived, exUsed, filed]) expect(ids).not.toContain(x);
    for (const x of [exArchived, exUsed, filed]) expect(await requestStudioRender(db as never, edl(x), { blocklist: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/isn't in the library/) });
    expect(await requestStudioRender(db as never, edl(own), { blocklist: [] })).toMatchObject({ ok: true });
  });
});
