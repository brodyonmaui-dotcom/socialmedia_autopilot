// "Move up": approved posts that wait days or weeks for their turn (TikTok's low daily limit) take earlier days when
// room opens: he raised the limit in Settings, or a post was removed. The Calendar offers it; the tap on the confirm,
// which lists every new time, approves those times. Posts STAY approved and keep their order.
//
// Data integrity (CLAUDE.md non-negotiables 2-3):
//  - Only posts nothing was ever sent for: approved, no attempts, no platform id, more than MOVE_UP_LEAD_MS away. The
//    outbox claims a post only under the approved_at it read, so a post moved under it waits for the next tick.
//  - One transaction under the 'batch-week:<monday>' locks (sorted, like add-to-calendar), rows re-read `for update` and
//    re-planned inside. The write happens only when that plan is exactly the one he saw; else nothing changes.
//  - A time he chose himself (any edit of the time) never moves. Caps, gaps and taken times hold (assignSlots).
import type { Pool, PoolClient } from "pg";
import { assignSlots, classifyVideoUse, diffCalendarDays, localDate, localToUtc, PLATFORMS, type CadenceSettings, type ClipSibling, type ExistingPost, type Platform } from "@autopilot/core";
import { loadCadence, type VideoFamily } from "@autopilot/db";
import { mondayOf } from "./model.js";
import { loadDuplicateInputs } from "./past-drafts.js";

/** New times start this far from now, and a post due sooner than this is left alone. */
export const MOVE_UP_LEAD_MS = 60 * 60_000;

export interface MoveUpCandidate {
  id: string;
  mediaId: string;
  platform: Platform;
  scheduledFor: string;
  title: string;
}

export interface MoveUpRow {
  id: string;
  platform: Platform;
  title: string;
  from: string;
  to: string;
}

export interface MoveUpContext {
  now: Date;
  timeZone: string;
  cadence: CadenceSettings;
  /** Every non-rejected timed post, minus the candidates. */
  existing: readonly ExistingPost[];
  uses: ClipSibling[];
  families: Map<string, VideoFamily>;
}

const byTime = (a: MoveUpCandidate, b: MoveUpCandidate) => Date.parse(a.scheduledFor) - Date.parse(b.scheduledFor) || a.id.localeCompare(b.id);

/** One pass, per platform: each post in turn takes the first open time on an EARLIER DAY; the times are then handed out in the old order. */
function pass(movers: readonly MoveUpCandidate[], fixed: readonly ExistingPost[], ctx: MoveUpContext): Map<string, string> {
  const after = new Date(ctx.now.getTime() + MOVE_UP_LEAD_MS);
  const today = localDate(after, ctx.timeZone);
  const out = new Map<string, string>();
  for (const platform of PLATFORMS) {
    const mine = movers.filter((m) => m.platform === platform).sort(byTime);
    const others = fixed.filter((e) => e.platform === platform);
    const at = mine.map((m) => m.scheduledFor);
    mine.forEach((m, i) => {
      const day = localDate(new Date(m.scheduledFor), ctx.timeZone);
      if (day <= today) return;
      const res = assignSlots({
        weekStart: today,
        days: diffCalendarDays(today, day),
        items: [{ key: m.id, platforms: [platform], window: { notBefore: after.toISOString(), notAfter: localToUtc(day, "00:00", ctx.timeZone).toISOString() }, sameDay: true }],
        cadence: ctx.cadence,
        timeZone: ctx.timeZone,
        existing: [...others, ...at.filter((_, j) => j !== i).map((scheduledFor) => ({ platform, scheduledFor }))],
        now: after,
      });
      const to = res.assignments[0]?.scheduledFor;
      if (to) at[i] = to;
    });
    // Sorted, the n-th time is never later than the n-th post's old one: nobody moves back, and Day 11 stays after Day 10.
    at.sort((a, b) => Date.parse(a) - Date.parse(b));
    mine.forEach((m, i) => out.set(m.id, at[i]!));
  }
  return out;
}

/** Pure. The posts that can go out earlier, with their new times, soonest first. A post the duplicate guard refuses at its new time stays put. */
export function planMoveUp(candidates: readonly MoveUpCandidate[], ctx: MoveUpContext): MoveUpRow[] {
  const after = ctx.now.getTime() + MOVE_UP_LEAD_MS;
  let movers = candidates.filter((c) => Date.parse(c.scheduledFor) > after);
  const fixed: ExistingPost[] = [...ctx.existing, ...candidates.filter((c) => !movers.includes(c))];
  for (;;) {
    const times = pass(movers, fixed, ctx);
    const moved = movers.filter((m) => Date.parse(times.get(m.id)!) !== Date.parse(m.scheduledFor));
    const siblings = ctx.uses.map((s) => (times.has(s.id) ? { ...s, scheduledFor: times.get(s.id)! } : s));
    const refused = moved.filter((m) => {
      const family = ctx.families.get(m.mediaId);
      return classifyVideoUse({ id: m.id, mediaId: m.mediaId, platform: m.platform, scheduledFor: times.get(m.id)! }, siblings, (x) => family?.get(x) ?? null, ctx.now).level === "block";
    });
    if (refused.length === 0) {
      return moved
        .map((m) => ({ id: m.id, platform: m.platform, title: m.title, from: m.scheduledFor, to: times.get(m.id)! }))
        .sort((a, b) => a.to.localeCompare(b.to) || a.platform.localeCompare(b.platform));
    }
    movers = movers.filter((m) => !refused.includes(m));
    fixed.push(...refused);
  }
}

/** One planned move as the confirm posts it back. */
export const moveUpKey = (r: Pick<MoveUpRow, "id" | "to">): string => `${r.id}|${r.to}`;

/** "3 TikTok posts can go out earlier." / "5 posts can go out earlier." */
export function moveUpText(rows: readonly MoveUpRow[]): string {
  const platforms = new Set(rows.map((r) => r.platform));
  const name = platforms.size === 1 ? `${{ instagram: "Instagram", youtube: "YouTube", tiktok: "TikTok", snapchat: "Snapchat" }[rows[0]!.platform]} ` : "";
  return rows.length === 1 ? `1 ${name}post can go out earlier.` : `${rows.length} ${name}posts can go out earlier.`;
}

// ---------------------------------------------------------------- DB

type Q = Pick<PoolClient, "query">;
interface Loaded extends MoveUpCandidate {
  /** scheduled_for exactly as Postgres prints it, for the optimistic check. */
  fromRaw: string;
}

async function loadCandidates(q: Q, now: Date, forUpdate: boolean): Promise<Loaded[]> {
  const { rows } = await q.query(
    `select bi.id, bi.media_id, bi.platform, bi.scheduled_for, bi.scheduled_for::text as from_raw,
            coalesce(nullif(trim(bi.title), ''), split_part(trim(bi.caption), E'\\n', 1)) as title
       from batch_items bi join batches b on b.id = bi.batch_id
      where bi.status = 'approved' and b.status = 'approved' and bi.platform <> 'snapchat' and bi.attempts = 0
        and bi.platform_post_id is null and bi.scheduled_for > $1
        and not exists (select 1 from batch_item_events e
                         where e.batch_item_id = bi.id and e.kind = 'edit' and jsonb_typeof(e.detail) = 'object' and e.detail ? 'scheduled_for')
      order by bi.scheduled_for, bi.id${forUpdate ? " for update of bi" : ""}`,
    [new Date(now.getTime() + MOVE_UP_LEAD_MS)],
  );
  return rows.map((r) => ({
    id: String(r.id),
    mediaId: String(r.media_id),
    platform: r.platform as Platform,
    scheduledFor: new Date(r.scheduled_for as Date | string).toISOString(),
    fromRaw: String(r.from_raw),
    title: String(r.title ?? "").slice(0, 80),
  }));
}

async function plan(q: Q, candidates: Loaded[], now: Date, timeZone: string): Promise<MoveUpRow[]> {
  if (candidates.length === 0) return [];
  // Sequential: `q` may be one transaction client.
  const cadence = await loadCadence(q as Pool);
  const { rows } = await q.query(
    `select platform, scheduled_for from batch_items
      where scheduled_for >= $2 and status <> 'rejected' and not (id = any($1::uuid[]))`,
    [candidates.map((c) => c.id), new Date(now.getTime() - 86_400_000)],
  );
  const existing = rows.map((r) => ({ platform: r.platform as Platform, scheduledFor: new Date(r.scheduled_for as Date | string).toISOString() }));
  // Most page loads end here: nothing can move, so the duplicate guard has nothing to look at.
  const free = { now, timeZone, cadence, existing, uses: [], families: new Map<string, VideoFamily>() };
  if (planMoveUp(candidates, free).length === 0) return [];
  return planMoveUp(candidates, { ...free, ...(await loadDuplicateInputs(q, candidates)) });
}

/** Read-only: what "Move up" would do now. */
export async function previewMoveUp(pool: Pool, now: Date, timeZone: string): Promise<MoveUpRow[]> {
  return plan(pool as unknown as Q, await loadCandidates(pool as unknown as Q, now, false), now, timeZone);
}

/** Writes the plan he saw (`seen`: moveUpKey of every row). Returns the number moved, or null when the calendar changed since: nothing is written then. */
export async function moveUp(pool: Pool, seen: readonly string[], now: Date, timeZone: string, sessionId: string | null): Promise<number | null> {
  const last = (await loadCandidates(pool as unknown as Q, now, false)).at(-1);
  if (!last || seen.length === 0) return null;
  const weeks = new Set<string>();
  for (let t = now.getTime() - 86_400_000; t <= Date.parse(last.scheduledFor) + 86_400_000; t += 86_400_000) weeks.add(mondayOf(localDate(new Date(t), timeZone)));
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const w of [...weeks].sort()) await client.query(`select pg_advisory_xact_lock(hashtext('batch-week:' || $1::text))`, [w]);
    const candidates = await loadCandidates(client, now, true);
    const rows = await plan(client, candidates, now, timeZone);
    const want = new Set(seen);
    const raw = new Map(candidates.map((c) => [c.id, c.fromRaw]));
    let ok = rows.length === want.size && rows.every((r) => want.has(moveUpKey(r)));
    for (const r of ok ? rows : []) {
      const res = await client.query(
        `update batch_items set scheduled_for = $2::timestamptz, approved_at = $3, updated_at = $3
          where id = $1 and status = 'approved' and attempts = 0 and platform_post_id is null and scheduled_for = $4::timestamptz`,
        [r.id, r.to, now, raw.get(r.id)],
      );
      if (res.rowCount !== 1) {
        ok = false;
        break;
      }
      await client.query(
        `insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail, session_id, at)
         values ($1, 'move', 'approved', 'approved', $2::jsonb, $3, $4)`,
        [r.id, JSON.stringify({ reason: "move-up", from: r.from, to: r.to }), sessionId, now],
      );
    }
    await client.query(ok ? "commit" : "rollback");
    return ok ? rows.length : null;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
