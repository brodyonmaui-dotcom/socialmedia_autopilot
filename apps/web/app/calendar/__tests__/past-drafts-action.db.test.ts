import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * F30 movePastDraftsAction end to end on the scratch DB (DATABASE_URL): the session gate, the time-zone guard, the
 * redirect note, drafts only, and the event's session. The action uses the real clock, so the fixtures sit a few
 * hours in the past on dedicated clips without a clean file; everything is rejected at the end (nothing deleted).
 */
const url = process.env.DATABASE_URL;
const KEY = "test-f30-action:";
const RUN = `${Date.now()}`;

const auth = vi.hoisted(() => ({ requireSession: vi.fn() }));
const db = vi.hoisted(() => ({ getPool: vi.fn() }));
const nav = vi.hoisted(() => ({ redirect: vi.fn(), revalidatePath: vi.fn() }));
vi.mock("../../../lib/auth/require.js", () => auth);
vi.mock("../../../lib/db.js", () => db);
vi.mock("next/navigation", () => ({ redirect: nav.redirect, notFound: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: nav.revalidatePath }));

class Redirect extends Error {
  constructor(public url: string) {
    super(`redirect ${url}`);
  }
}
const { movePastDraftsAction } = await import("../actions.js");

async function redirected(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return decodeURIComponent(e.url.replace(/\+/g, " "));
    throw e;
  }
  throw new Error("expected a redirect");
}

describe.skipIf(!url)("movePastDraftsAction (db)", () => {
  let pool: pg.Pool;
  let sessionId: string;
  const id: Record<string, string> = {};
  const tzBefore = process.env.TZ_CREATOR;
  const BACK = "/calendar?d=2026-12-01&day=2026-12-01&fixpast=all";
  const form = (ids: string[]) => {
    const fd = new FormData();
    fd.set("back", BACK);
    for (const i of ids) fd.append("itemId", i);
    return fd;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    db.getPool.mockReturnValue(pool);
    nav.redirect.mockImplementation((u: string) => {
      throw new Redirect(u);
    });
    sessionId = (
      await pool.query(
        `insert into auth_sessions (token_hash, expires_at, hard_expires_at, revoked_at)
         values ('test-f30-action-db', now() + interval '1 day', now() + interval '1 day', now())
         on conflict (token_hash) do update set revoked_at = coalesce(auth_sessions.revoked_at, now()) returning id`,
      )
    ).rows[0].id;
    auth.requireSession.mockResolvedValue({ id: sessionId, createdAt: new Date(), expiresAt: new Date(), hardExpiresAt: new Date() });
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    const past = new Date(Date.now() - 3 * 3_600_000);
    const week = (await pool.query("select (date_trunc('week', $1::timestamptz at time zone 'UTC'))::date::text as w", [past])).rows[0].w as string;
    const found = (await pool.query("select id from batches where week_start = $1 and status <> 'archived' order by created_at desc, id desc limit 1", [week])).rows[0];
    const batchId = (found?.id ?? (await pool.query("insert into batches (week_start, status) values ($1, 'draft') returning id", [week])).rows[0].id) as string;
    for (const [k, status] of [["draft", "draft"], ["approved", "approved"]] as const) {
      const hash = `test-f30-action-${k}`;
      await pool.query("insert into media (content_hash, source_path, status, role) values ($1, $2, 'ready', 'final') on conflict (content_hash) do nothing", [hash, `/clips/${hash}.mp4`]);
      const mid = (await pool.query("update media set lifecycle = 'new' where content_hash = $1 returning id", [hash])).rows[0].id;
      id[k] = (
        await pool.query(
          `insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status, ingest_key, approved_at)
           values ($1, $2, 'tiktok', 'Morning stretch', $3, $4, $5, case when $4 = 'approved' then now() end) returning id`,
          [batchId, mid, past, status, `${KEY}${RUN}:${k}`],
        )
      ).rows[0].id;
    }
  });

  afterAll(async () => {
    if (tzBefore === undefined) delete process.env.TZ_CREATOR;
    else process.env.TZ_CREATOR = tzBefore;
    if (!pool) return;
    await pool.query("update batch_items set status = 'rejected', approved_at = null where ingest_key like $1 and status <> 'rejected'", [`${KEY}%`]);
    await pool.end();
  });

  it("refuses without a time zone and writes nothing", async () => {
    delete process.env.TZ_CREATOR;
    const u = await redirected(movePastDraftsAction(form([id.draft!])));
    expect(u).toContain("error=Set your time zone first");
    expect((await pool.query("select count(*)::int as n from batch_item_events where batch_item_id = $1", [id.draft])).rows[0].n).toBe(0);
  });

  it("moves the draft (still a draft), leaves the approved post alone, notes the 12-hour time and closes the confirm", async () => {
    process.env.TZ_CREATOR = "UTC";
    const u = await redirected(movePastDraftsAction(form([id.draft!, id.approved!])));
    expect(u).toMatch(/^\/calendar\?d=2026-12-01&day=2026-12-01&note=Moved TikTok to \w{3}, \w{3} \d{1,2} · \d{1,2}:\d{2} (AM|PM)\. It's still a draft: approve it when you're happy\. 1 stayed: not a past draft any more\.$/);
    const draft = (await pool.query("select status, scheduled_for, approved_at from batch_items where id = $1", [id.draft])).rows[0];
    expect(draft.status).toBe("draft");
    expect(draft.approved_at).toBeNull();
    expect(new Date(draft.scheduled_for).getTime()).toBeGreaterThan(Date.now());
    const ev = (await pool.query("select kind, session_id, detail from batch_item_events where batch_item_id = $1", [id.draft])).rows;
    expect(ev).toEqual([{ kind: "move", session_id: sessionId, detail: expect.objectContaining({ reason: "past-draft" }) }]);
    const approved = (await pool.query("select status from batch_items where id = $1", [id.approved])).rows[0];
    expect(approved.status).toBe("approved");
    expect((await pool.query("select count(*)::int as n from batch_item_events where batch_item_id = $1", [id.approved])).rows[0].n).toBe(0);
  });

  it("a repeat submit moves nothing and says so as an error", async () => {
    const u = await redirected(movePastDraftsAction(form([id.draft!])));
    expect(u).toContain("error=Nothing moved. 1 stayed: not a past draft any more.");
    expect((await pool.query("select count(*)::int as n from batch_item_events where batch_item_id = $1", [id.draft])).rows[0].n).toBe(1);
  });
});
