// F30: past drafts get a one-tap fix. A draft whose time passed can't be approved ("Needs a fix: time is in the
// past"); this moves it to the next open slot for its platform and it STAYS A DRAFT: nothing here approves,
// queues or publishes, and only status 'draft' rows are ever written.
//
// Same rules as every other placement:
//  - Slots: createSlotPicker's rule (slotPicker: assignSlots, sameDay = earliest free time, 30-day horizon),
//    against every non-rejected timed post minus the movers, so caps, gaps and taken times hold.
//  - Order per platform: oldest first; a series keeps its day order (Day 10 never lands after Day 11).
//  - Duplicate guard v2: the same video on the platform within 90 days of the NEW time → skipped ("duplicate").
//  - 0019 lifecycle / 0021 Instagram catch-up: a clip that may not take a pending post is skipped ("locked"); the
//    write also keeps `status` in its SET list so the database guards run, and SQLSTATE AP001 skips that item.
//  - One transaction: per-week advisory locks 'batch-week:<monday>' (sorted, like add-to-calendar) over every week
//    the plan can reach plus the movers' own weeks, rows re-read `for update` and re-planned inside the lock,
//    optimistic writes (`status = 'draft' and scheduled_for = <the time we saw>`), one 'move' event per item
//    with detail {reason: 'past-draft', from, to}.
// The worker's hourly auto-roll (apps/worker/src/jobs/roll-past-drafts.ts) is a copy of this planner + writer
// (the worker can't import web code); a parity test keeps the two planners in step.
import type { Pool, PoolClient } from "pg";
import {
  classifyVideoUse,
  localDate,
  localHHMM,
  PLATFORMS,
  seriesOf,
  SLOT_HORIZON_DAYS,
  videoFamily,
  type CadenceSettings,
  type ClipSibling,
  type ExistingPost,
  type Platform,
} from "@autopilot/core";
import { isClipLockedError, loadCadence, loadVideoIndex, loadVideoUses, SCHEDULABLE_SQL, type VideoFamily } from "@autopilot/db";
import { mondayOf, whenText } from "./model.js";
import { loadSlotExisting, NEXT_SLOT_HORIZON_MS, slotPicker, type SlotPicker } from "./next-slot.js";

/** New times start this far from now: time to look at the draft and approve it before it is due. */
export const PAST_DRAFT_LEAD_MS = 30 * 60_000;
/** The auto-roll only moves drafts MORE than this far past their time (the calendar's fix works at once). */
export const ROLL_GRACE_MS = 15 * 60_000;

/** no-slot: nothing free in the next 30 days · duplicate: the duplicate guard · locked: 0019/0021 · not-past: not a past draft (any more). */
export type PastDraftSkip = "no-slot" | "duplicate" | "locked" | "not-past";

/** What the planner needs about one item (always read from the DB). */
export interface PastDraftCandidate {
  id: string;
  batchId: string;
  /** The batch's week (YYYY-MM-DD), locked with the target weeks. */
  weekStart: string;
  mediaId: string;
  platform: Platform;
  status: string;
  scheduledFor: string | null;
  title: string | null;
  caption: string;
  platformPostId: string | null;
  /** The clip may not take a pending post (0019: posted / used / archived / raw; 0021: an Instagram catch-up clip on Instagram). */
  locked: boolean;
}

export interface PastDraftRow {
  id: string;
  platform: Platform;
  mediaId: string;
  batchId: string;
  weekStart: string;
  /** Current time (ISO), or null when untimed. */
  from: string | null;
  /** New time (ISO), or null when the item stays as it is (see reason). */
  to: string | null;
  series: { key: string; day: number } | null;
  title: string;
  reason?: PastDraftSkip;
}

export interface PastDraftPlanContext {
  now: Date;
  timeZone: string;
  cadence: CadenceSettings;
  /** Every non-rejected timed post around the window, minus the candidates. */
  existing: ExistingPost[];
  /** Duplicate guard inputs: every use of the candidates' videos on their platforms (loadVideoUses), and each media's family. */
  uses: ClipSibling[];
  families: Map<string, VideoFamily>;
  /** 0 = any past time (the calendar's fix); ROLL_GRACE_MS for the auto-roll. */
  graceMs?: number;
}

const ms = (iso: string | null): number => (iso ? Date.parse(iso) : NaN);

/** A draft the app still controls whose time has passed (by more than `graceMs` when it is > 0). */
export function isPastDraft(c: Pick<PastDraftCandidate, "status" | "scheduledFor" | "platformPostId">, now: Date, graceMs = 0): boolean {
  if (c.status !== "draft" || c.platformPostId != null) return false;
  const t = ms(c.scheduledFor);
  if (!Number.isFinite(t)) return false;
  const age = now.getTime() - t;
  return graceMs > 0 ? age > graceMs : age >= 0;
}

function label(c: Pick<PastDraftCandidate, "title" | "caption">): string {
  const text = (c.title?.trim() || c.caption.trim()).split("\n")[0]!.trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * Pure. Oldest first (then platform, then id); then, per platform and series, the series' members take the
 * positions they hold in that order sorted by day, so each series keeps its day order and everything else stays
 * oldest first. Picks are made in this order, and per platform the times are handed out in this order too.
 */
export function orderPastDrafts<T extends { id: string; platform: Platform; scheduledFor: string | null; series: { key: string; day: number } | null }>(rows: readonly T[]): T[] {
  const byTime = (a: T, b: T) => ms(a.scheduledFor) - ms(b.scheduledFor) || a.platform.localeCompare(b.platform) || a.id.localeCompare(b.id);
  const out = [...rows].sort(byTime);
  const groups = new Map<string, number[]>();
  out.forEach((r, i) => {
    if (!r.series) return;
    const k = `${r.platform}|${r.series.key}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(i);
  });
  for (const positions of groups.values()) {
    const members = positions.map((i) => out[i]!).sort((a, b) => a.series!.day - b.series!.day || byTime(a, b));
    positions.forEach((pos, j) => (out[pos] = members[j]!));
  }
  return out;
}

/**
 * Pure. Plans the move of every past draft among `candidates`:
 *  1. not a past draft → "not-past"; locked clip → "locked" (neither takes a slot);
 *  2. the rest in orderPastDrafts order, each the earliest open slot for its platform in [now + 30 min, + 30 days)
 *     (`picker`, default slotPicker over ctx.existing) → none: "no-slot";
 *  3. per platform the picked times are sorted and handed out in that order (the set of times is what caps and gaps
 *     allow; the hand-out keeps oldest first and series day order even when a later pick found an earlier flex time);
 *  4. the duplicate guard at each new time, with the other movers at THEIR new times → "duplicate" (time dropped).
 * Rows come back in the planned order, then the skipped ones.
 */
export function planPastDraftMoves(candidates: readonly PastDraftCandidate[], ctx: PastDraftPlanContext, picker?: SlotPicker): PastDraftRow[] {
  const after = new Date(ctx.now.getTime() + PAST_DRAFT_LEAD_MS);
  const pick = picker ?? slotPicker(ctx.cadence, ctx.existing, after, ctx.timeZone);
  const rows = candidates.map((c) => ({ c, id: c.id, platform: c.platform, scheduledFor: c.scheduledFor, series: seriesOf(c.title?.trim() || c.caption) }));
  const row = (r: (typeof rows)[number], to: string | null, reason?: PastDraftSkip): PastDraftRow => ({
    id: r.c.id,
    platform: r.c.platform,
    mediaId: r.c.mediaId,
    batchId: r.c.batchId,
    weekStart: r.c.weekStart,
    from: r.c.scheduledFor,
    to,
    series: r.series,
    title: label(r.c),
    ...(reason ? { reason } : {}),
  });

  const skipped: PastDraftRow[] = [];
  const movers = orderPastDrafts(
    rows.filter((r) => {
      if (!isPastDraft(r.c, ctx.now, ctx.graceMs ?? 0)) skipped.push(row(r, null, "not-past"));
      else if (r.c.locked) skipped.push(row(r, null, "locked"));
      else return true;
      return false;
    }),
  );

  // 2. Picks, in order.
  const picked = new Map<string, string>();
  for (const r of movers) {
    const at = pick.pick(r.platform);
    if (at) picked.set(r.id, at);
  }
  // 3. Per platform, hand the picked times out in planned order.
  for (const p of PLATFORMS) {
    const mine = movers.filter((r) => r.platform === p && picked.has(r.id));
    const times = mine.map((r) => picked.get(r.id)!).sort((a, b) => Date.parse(a) - Date.parse(b));
    mine.forEach((r, i) => picked.set(r.id, times[i]!));
  }
  // 4. Duplicate guard at the new times.
  const moving = new Map(picked);
  const out: PastDraftRow[] = [];
  for (const r of movers) {
    const at = picked.get(r.id);
    if (!at) {
      out.push(row(r, null, "no-slot"));
      continue;
    }
    const siblings = ctx.uses.map((s) => (moving.has(s.id) ? { ...s, scheduledFor: moving.get(s.id)! } : s));
    const family = ctx.families.get(r.c.mediaId);
    const use = classifyVideoUse({ id: r.id, mediaId: r.c.mediaId, platform: r.platform, scheduledFor: at }, siblings, (m) => family?.get(m) ?? null, ctx.now);
    if (use.level === "block") {
      moving.delete(r.id);
      pick.release(r.platform, at);
      out.push(row(r, null, "duplicate"));
      continue;
    }
    out.push(row(r, at));
  }
  return [...out, ...skipped];
}

// ---------------------------------------------------------------- view text (pure)

/** "Wed, Dec 2 · 9:30 AM" in the creator zone (12-hour). */
export function instantText(iso: string, timeZone: string): string {
  const d = new Date(iso);
  return whenText(localDate(d, timeZone), localHHMM(d, timeZone));
}

const NAME: Record<Platform, string> = { instagram: "Instagram", youtube: "YouTube", tiktok: "TikTok", snapchat: "Snapchat" };

export const SKIP_TEXT: Record<PastDraftSkip, string> = {
  "no-slot": `no open slot in the next ${SLOT_HORIZON_DAYS} days`,
  duplicate: "this video is already on that platform within 90 days",
  locked: "that clip is already posted, archived or a raw take",
  "not-past": "not a past draft any more",
};

/** The note after a manual fix: "Moved TikTok to Thu, Dec 3 · 9:30 AM. It's still a draft: approve it when you're happy." */
export function movedNote(rows: readonly PastDraftRow[], timeZone: string): string {
  const moved = rows.filter((r) => r.to);
  const stayed = rows.filter((r) => !r.to);
  const tail = stayed.length ? ` ${stayed.length} stayed: ${SKIP_TEXT[stayed[0]!.reason ?? "not-past"]}${stayed.length > 1 ? "; …" : ""}.` : "";
  if (moved.length === 0) return `Nothing moved.${tail}`;
  if (moved.length === 1) return `Moved ${NAME[moved[0]!.platform]} to ${instantText(moved[0]!.to!, timeZone)}. It's still a draft: approve it when you're happy.${tail}`;
  return `Moved ${moved.length} drafts to the next open slots. They're still drafts: approve them when you're happy.${tail}`;
}

// ---------------------------------------------------------------- DB

type Q = Pick<PoolClient, "query">;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const cleanIds = (ids: readonly unknown[]): string[] => [...new Set(ids.filter((i): i is string => typeof i === "string" && UUID.test(i)))];

export interface LoadedCandidate extends PastDraftCandidate {
  /** scheduled_for exactly as Postgres prints it (microseconds kept) for the optimistic check. */
  fromRaw: string | null;
}

const SELECT = `select bi.id, bi.batch_id, b.week_start::text as week_start, bi.media_id, bi.platform, bi.status, bi.scheduled_for,
       bi.scheduled_for::text as from_raw, bi.title, bi.caption, bi.platform_post_id,
       (not ${SCHEDULABLE_SQL("m")} or (bi.platform = 'instagram' and m.ig_media_id is not null)) as locked
  from batch_items bi join batches b on b.id = bi.batch_id join media m on m.id = bi.media_id`;

/** The candidates by id (`forUpdate`: row locks, inside the caller's transaction). Exported for the DB tests. */
export async function loadPastDraftCandidates(q: Q, ids: string[], forUpdate: boolean): Promise<LoadedCandidate[]> {
  const { rows } = await q.query(`${SELECT} where bi.id = any($1::uuid[]) order by bi.id${forUpdate ? " for update of bi" : ""}`, [ids]);
  return rows.map((r) => ({
    id: String(r.id),
    batchId: String(r.batch_id),
    weekStart: String(r.week_start),
    mediaId: String(r.media_id),
    platform: r.platform as Platform,
    status: String(r.status),
    scheduledFor: r.scheduled_for ? new Date(r.scheduled_for as Date | string).toISOString() : null,
    fromRaw: (r.from_raw as string | null) ?? null,
    title: (r.title as string | null) ?? null,
    caption: (r.caption as string | null) ?? "",
    platformPostId: (r.platform_post_id as string | null) ?? null,
    locked: r.locked === true,
  }));
}

/** Cadence, existing posts (minus the movers) and the duplicate-guard inputs, in one go. */
async function planContext(q: Q, candidates: PastDraftCandidate[], now: Date, timeZone: string): Promise<PastDraftPlanContext> {
  const after = new Date(now.getTime() + PAST_DRAFT_LEAD_MS);
  // Sequential: `q` may be one transaction client (no concurrent queries on a client).
  const cadence = await loadCadence(q as Pool);
  const existing = await loadSlotExisting(q, after, candidates.map((c) => c.id));
  return { now, timeZone, cadence, existing, ...(await loadDuplicateInputs(q, candidates)) };
}

/** The duplicate guard's inputs for these videos (also for "Move up"). */
export async function loadDuplicateInputs(q: Q, candidates: ReadonlyArray<{ mediaId: string; platform: Platform }>): Promise<Pick<PastDraftPlanContext, "uses" | "families">> {
  const index = await loadVideoIndex(q);
  const families = new Map<string, VideoFamily>();
  const related = new Set<string>();
  for (const id of new Set(candidates.map((c) => c.mediaId))) {
    const f = videoFamily(index, id);
    families.set(id, f);
    for (const k of f.keys()) related.add(k);
  }
  const uses = await loadVideoUses(q, { mediaIds: [...related], platforms: [...new Set(candidates.map((c) => c.platform))] });
  return { uses, families };
}

/** Read-only: what the fix would do now (the confirm). Advisory only: movePastDrafts re-plans inside its locks. */
export async function previewPastDrafts(pool: Pool, itemIds: readonly string[], now: Date, timeZone: string): Promise<PastDraftRow[]> {
  const ids = cleanIds(itemIds);
  if (ids.length === 0) return [];
  const candidates = await loadPastDraftCandidates(pool, ids, false);
  return planPastDraftMoves(candidates, await planContext(pool, candidates, now, timeZone));
}

/** Monday of every creator-local day from a day before `now` to a day past the planner's horizon (where a move can land). */
export function reachWeeks(now: Date, timeZone: string): string[] {
  const out = new Set<string>();
  const end = now.getTime() + PAST_DRAFT_LEAD_MS + NEXT_SLOT_HORIZON_MS + 86_400_000;
  for (let t = now.getTime() - 86_400_000; t <= end; t += 86_400_000) out.add(mondayOf(localDate(new Date(t), timeZone)));
  out.add(mondayOf(localDate(new Date(end), timeZone)));
  return [...out];
}

/**
 * Moves the given past drafts to the next open slots in ONE transaction (see the header). Returns the plan as written:
 * a row with `to` was moved (still a draft); `to: null` was left untouched (`reason` says why).
 */
export async function movePastDrafts(pool: Pool, itemIds: readonly string[], now: Date, timeZone: string, sessionId: string | null): Promise<PastDraftRow[]> {
  const ids = cleanIds(itemIds);
  if (ids.length === 0) return [];
  const first = await loadPastDraftCandidates(pool, ids, false); // only for the source weeks to lock
  const client = await pool.connect();
  try {
    await client.query("begin");
    const weeks = [...new Set([...reachWeeks(now, timeZone), ...first.map((c) => c.weekStart)])].sort();
    for (const w of weeks) await client.query(`select pg_advisory_xact_lock(hashtext('batch-week:' || $1::text))`, [w]);
    const candidates = await loadPastDraftCandidates(client, ids, true);
    const plan = planPastDraftMoves(candidates, await planContext(client, candidates, now, timeZone));
    const out = await writePastDraftMoves(client, plan, candidates, now, sessionId);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The writes (inside the caller's transaction): drafts only, optimistic, one savepoint per item so a guard refusal
 * (SQLSTATE AP001) skips just that item and reports it as "locked". Exported for the DB tests.
 */
export async function writePastDraftMoves(client: Q, plan: PastDraftRow[], candidates: LoadedCandidate[], now: Date, sessionId: string | null): Promise<PastDraftRow[]> {
  const raw = new Map(candidates.map((c) => [c.id, c.fromRaw]));
  const session = sessionId && UUID.test(sessionId) ? sessionId : null;
  const out: PastDraftRow[] = [];
  const touched = new Set<string>();
  for (const r of plan) {
    if (!r.to) {
      out.push(r);
      continue;
    }
    await client.query("savepoint past_draft");
    try {
      // `status = 'draft'` stays in the SET list on purpose: the 0019 / 0021 guards run on every write.
      const res = await client.query(
        `update batch_items set status = 'draft', scheduled_for = $2::timestamptz, updated_at = $3
          where id = $1 and status = 'draft' and platform_post_id is null and scheduled_for = $4::timestamptz`,
        [r.id, r.to, now, raw.get(r.id)],
      );
      if (res.rowCount !== 1) {
        await client.query("release savepoint past_draft");
        out.push({ ...r, to: null, reason: "not-past" });
        continue;
      }
      await client.query(
        `insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail, session_id, at)
         values ($1, 'move', 'draft', 'draft', $2::jsonb, $3, $4)`,
        [r.id, JSON.stringify({ reason: "past-draft", from: r.from, to: r.to }), session, now],
      );
      await client.query("release savepoint past_draft");
      touched.add(r.batchId);
      out.push(r);
    } catch (err) {
      if (!isClipLockedError(err)) throw err; // the caller rolls the whole transaction back
      await client.query("rollback to savepoint past_draft");
      await client.query("release savepoint past_draft");
      out.push({ ...r, to: null, reason: "locked" });
    }
  }
  for (const b of touched) await client.query(`update batches set updated_at = $2 where id = $1`, [b, now]);
  return out;
}
