import {
  addCalendarDays,
  assignSlots,
  classifyVideoUse,
  localDate,
  PLATFORMS,
  seriesOf,
  SLOT_HORIZON_DAYS,
  SLOT_HORIZON_MS,
  videoFamily,
  weekdayIndex,
  type CadenceSettings,
  type ClipSibling,
  type ExistingPost,
  type Platform,
} from "@autopilot/core";
import { getSetting, isClipLockedError, loadCadence, loadVideoIndex, loadVideoUses, SCHEDULABLE_SQL, type VideoFamily } from "@autopilot/db";
import { QUEUES } from "../queue.js";
import { closeOlderAlerts } from "./media-common.js";
import type { ConnectPool, CronBoss, Queryable } from "./weekly-draft.js";

/**
 * F30 `roll-past-drafts`: every hour, drafts (status 'draft', and ONLY drafts) whose time is more than 15 min past move
 * to the next open slots, oldest first per platform, a series in day order. They STAY drafts: nothing is approved,
 * queued or published, and approved / queued / publishing / published / rejected / unknown / failed items are never
 * read for writing (those keep the missed-slot flow). Paused by settings.roll_past_drafts = false (default on).
 *
 * A copy of the calendar's "Fix past drafts" (apps/web/lib/calendar/past-drafts.ts; the worker image has no web code),
 * kept in step by a parity test: slots by assignSlots (sameDay, 30 days from now + 30 min, caps and gaps against every
 * non-rejected timed post minus the movers), the duplicate guard at the new time, 0019 / 0021 locked clips skipped (and
 * SQLSTATE AP001 from the database guards skips that one item), ONE transaction with the 'batch-week:<monday>' advisory
 * locks (sorted) over every week a move can land in plus the movers' own weeks, optimistic writes, one 'move' event per
 * item ({reason: 'past-draft', from, to, auto: true}), and one 'drafts-rolled' alert per run that moved anything (counts
 * only: no titles, captions or places). Own tables only, so it runs in dry-run too. No delete statement in this file.
 */
export const ROLL_PAST_DRAFTS_KEY = "roll_past_drafts";
export const ROLL_PAST_DRAFTS_CRON = "7 * * * *"; // hourly, a few minutes past (pg-boss `tz`)
export const ROLL_NO_TZ_LINE = "[roll-past-drafts] TZ_CREATOR not set: roll-past-drafts not scheduled";
export const ROLL_PAUSED_LINE = "[roll-past-drafts] paused (settings.roll_past_drafts is false); nothing moved";
/** Only drafts more than this far past their time are moved. */
export const ROLL_GRACE_MS = 15 * 60_000;
/** New times start this far from now (time to approve before it is due). Same as the calendar's fix. */
export const PAST_DRAFT_LEAD_MS = 30 * 60_000;
export const NEXT_SLOT_HORIZON_MS = SLOT_HORIZON_MS;
/** At most this many drafts per run (the rest next hour). */
export const ROLL_MAX_PER_RUN = 200;

export type PastDraftSkip = "no-slot" | "duplicate" | "locked" | "not-past";

export interface PastDraftCandidate {
  id: string;
  batchId: string;
  weekStart: string;
  mediaId: string;
  platform: Platform;
  status: string;
  scheduledFor: string | null;
  title: string | null;
  caption: string;
  platformPostId: string | null;
  locked: boolean;
}

export interface PastDraftRow {
  id: string;
  platform: Platform;
  mediaId: string;
  batchId: string;
  weekStart: string;
  from: string | null;
  to: string | null;
  series: { key: string; day: number } | null;
  title: string;
  reason?: PastDraftSkip;
}

export interface PastDraftPlanContext {
  now: Date;
  timeZone: string;
  cadence: CadenceSettings;
  existing: ExistingPost[];
  uses: ClipSibling[];
  families: Map<string, VideoFamily>;
  graceMs?: number;
}

interface SlotPicker {
  pick(platform: Platform): string | null;
  release(platform: Platform, at: string): void;
}

/** Settings toggle: on unless exactly false. */
export async function rollPastDraftsEnabled(db: Queryable): Promise<boolean> {
  return (await getSetting<unknown>(db as never, ROLL_PAST_DRAFTS_KEY)) !== false;
}

const ms = (iso: string | null): number => (iso ? Date.parse(iso) : NaN);
const mondayOf = (ymd: string) => addCalendarDays(ymd, -weekdayIndex(ymd));

/** Same as the web's slotPicker (apps/web/lib/calendar/next-slot.ts). */
export function slotPicker(cadence: CadenceSettings, existing: readonly ExistingPost[], after: Date, timeZone: string): SlotPicker {
  const taken: ExistingPost[] = [...existing];
  const notAfter = new Date(after.getTime() + NEXT_SLOT_HORIZON_MS);
  const key = "next-slot";
  return {
    pick(platform) {
      const res = assignSlots({
        weekStart: localDate(after, timeZone),
        days: SLOT_HORIZON_DAYS + 1,
        items: [{ key, platforms: [platform], window: { notBefore: after.toISOString(), notAfter: notAfter.toISOString() }, sameDay: true }],
        cadence,
        timeZone,
        existing: taken,
        now: after,
      });
      const at = res.assignments.find((a) => a.key === key && a.platform === platform)?.scheduledFor ?? null;
      if (at) taken.push({ platform, scheduledFor: at });
      return at;
    },
    release(platform, at) {
      const i = taken.findIndex((e) => e.platform === platform && e.scheduledFor === at);
      if (i >= 0) taken.splice(i, 1);
    },
  };
}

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

/** Oldest first; a series keeps its day order on each platform (same as the web). */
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

/** Pure; identical to the web's planPastDraftMoves (parity-tested). */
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
  const picked = new Map<string, string>();
  for (const r of movers) {
    const at = pick.pick(r.platform);
    if (at) picked.set(r.id, at);
  }
  for (const p of PLATFORMS) {
    const mine = movers.filter((r) => r.platform === p && picked.has(r.id));
    const times = mine.map((r) => picked.get(r.id)!).sort((a, b) => Date.parse(a) - Date.parse(b));
    mine.forEach((r, i) => picked.set(r.id, times[i]!));
  }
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

/** Every Monday a move can land in (a day before now to a day past the horizon). */
export function reachWeeks(now: Date, timeZone: string): string[] {
  const out = new Set<string>();
  const end = now.getTime() + PAST_DRAFT_LEAD_MS + NEXT_SLOT_HORIZON_MS + 86_400_000;
  for (let t = now.getTime() - 86_400_000; t <= end; t += 86_400_000) out.add(mondayOf(localDate(new Date(t), timeZone)));
  out.add(mondayOf(localDate(new Date(end), timeZone)));
  return [...out];
}

// ---------------------------------------------------------------- DB

interface LoadedCandidate extends PastDraftCandidate {
  fromRaw: string | null;
}

const SELECT = `select bi.id, bi.batch_id, b.week_start::text as week_start, bi.media_id, bi.platform, bi.status, bi.scheduled_for,
       bi.scheduled_for::text as from_raw, bi.title, bi.caption, bi.platform_post_id,
       (not ${SCHEDULABLE_SQL("m")} or (bi.platform = 'instagram' and m.ig_media_id is not null)) as locked
  from batch_items bi join batches b on b.id = bi.batch_id join media m on m.id = bi.media_id`;

const toCandidate = (r: Record<string, unknown>): LoadedCandidate => ({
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
});

async function loadExisting(q: Queryable, after: Date, excludeIds: string[]): Promise<ExistingPost[]> {
  const notAfter = new Date(after.getTime() + NEXT_SLOT_HORIZON_MS);
  const { rows } = await q.query(
    `select platform, scheduled_for from batch_items
      where scheduled_for is not null and status <> 'rejected' and not (id = any($1::uuid[]))
        and scheduled_for >= $2 and scheduled_for < $3`,
    [excludeIds, new Date(after.getTime() - 86_400_000), new Date(notAfter.getTime() + 86_400_000)],
  );
  return rows.map((r) => ({ platform: r.platform as Platform, scheduledFor: new Date(r.scheduled_for as Date | string).toISOString() }));
}

async function planContext(q: Queryable, candidates: PastDraftCandidate[], now: Date, timeZone: string): Promise<PastDraftPlanContext> {
  const after = new Date(now.getTime() + PAST_DRAFT_LEAD_MS);
  const cadence = await loadCadence(q as never);
  const existing = await loadExisting(q, after, candidates.map((c) => c.id));
  const index = await loadVideoIndex(q as never);
  const families = new Map<string, VideoFamily>();
  const related = new Set<string>();
  for (const id of new Set(candidates.map((c) => c.mediaId))) {
    const f = videoFamily(index, id);
    families.set(id, f);
    for (const k of f.keys()) related.add(k);
  }
  const uses = await loadVideoUses(q as never, { mediaIds: [...related], platforms: [...new Set(candidates.map((c) => c.platform))] });
  return { now, timeZone, cadence, existing, uses, families, graceMs: ROLL_GRACE_MS };
}

export interface RollPastDraftsResult {
  /** Drafts found more than 15 min past (at most ROLL_MAX_PER_RUN). */
  found: number;
  moved: number;
  /** Left as they are, by reason (locked = the 0019 / 0021 guards: reported, never forced). */
  stayed: Partial<Record<PastDraftSkip, number>>;
  alertRaised: boolean;
  skipped: null | "no-tz" | "paused" | "nothing";
}

const SKIP_TEXT: Record<PastDraftSkip, string> = {
  "no-slot": `no open slot in the next ${SLOT_HORIZON_DAYS} days`,
  duplicate: "the same video is already on that platform within 90 days",
  locked: "the clip is already posted, archived or a raw take",
  "not-past": "changed meanwhile",
};

/** The alert text: counts only (no titles, captions, ids or places). */
export function rolledMessage(moved: number, stayed: Partial<Record<PastDraftSkip, number>>): string {
  const head = `Moved ${moved === 1 ? "1 draft" : `${moved} drafts`} you hadn't approved to the next open slots. ${moved === 1 ? "It's" : "They're"} still ${moved === 1 ? "a draft" : "drafts"}: approve ${moved === 1 ? "it" : "them"} in the calendar.`;
  const left = (Object.entries(stayed) as Array<[PastDraftSkip, number]>).filter(([k, n]) => n > 0 && k !== "not-past");
  if (left.length === 0) return head;
  const n = left.reduce((a, [, c]) => a + c, 0);
  return `${head} ${n === 1 ? "1 stayed" : `${n} stayed`}: ${left.map(([k, c]) => `${c} ${SKIP_TEXT[k]}`).join("; ")}.`;
}

export function formatRollLine(r: RollPastDraftsResult): string {
  if (r.skipped === "no-tz") return ROLL_NO_TZ_LINE;
  if (r.skipped === "paused") return ROLL_PAUSED_LINE;
  const stayed = (Object.entries(r.stayed) as Array<[string, number]>).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(" · ");
  return `[roll-past-drafts] found ${r.found} · moved ${r.moved}${stayed ? ` · stayed ${stayed}` : ""} · alert ${r.alertRaised ? "raised" : "none"}`;
}

/**
 * One run (see the header). `now` and `timeZone` are injectable for tests. Reads the toggle first; a run with nothing
 * past opens no transaction.
 */
export async function runRollPastDraftsOnce(pool: ConnectPool, opts: { timeZone: string | undefined; now?: Date; log?: (l: string) => void }): Promise<RollPastDraftsResult> {
  const log = opts.log ?? console.log;
  const empty = (skipped: RollPastDraftsResult["skipped"], found = 0): RollPastDraftsResult => ({ found, moved: 0, stayed: {}, alertRaised: false, skipped });
  if (!opts.timeZone) {
    log(ROLL_NO_TZ_LINE);
    return empty("no-tz");
  }
  const timeZone = opts.timeZone;
  if (!(await rollPastDraftsEnabled(pool))) {
    log(ROLL_PAUSED_LINE);
    return empty("paused");
  }
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - ROLL_GRACE_MS);
  // Drafts only, by SQL and again by the planner and the write.
  const first = (
    await pool.query(`${SELECT} where bi.status = 'draft' and bi.platform_post_id is null and bi.scheduled_for < $1 order by bi.scheduled_for, bi.id limit ${ROLL_MAX_PER_RUN}`, [cutoff])
  ).rows.map(toCandidate);
  if (first.length === 0) {
    const r = empty("nothing");
    log(formatRollLine(r));
    return r;
  }

  const client = await pool.connect();
  let result: RollPastDraftsResult;
  try {
    await client.query("begin");
    const weeks = [...new Set([...reachWeeks(now, timeZone), ...first.map((c) => c.weekStart)])].sort();
    for (const w of weeks) await client.query(`select pg_advisory_xact_lock(hashtext('batch-week:' || $1::text))`, [w]);
    const candidates = (await client.query(`${SELECT} where bi.id = any($1::uuid[]) order by bi.id for update of bi`, [first.map((c) => c.id)])).rows.map(toCandidate);
    const plan = planPastDraftMoves(candidates, await planContext(client, candidates, now, timeZone));
    const raw = new Map(candidates.map((c) => [c.id, c.fromRaw]));
    const stayed: Partial<Record<PastDraftSkip, number>> = {};
    const touched = new Set<string>();
    let moved = 0;
    const stay = (k: PastDraftSkip) => (stayed[k] = (stayed[k] ?? 0) + 1);
    for (const r of plan) {
      if (!r.to) {
        stay(r.reason ?? "not-past");
        continue;
      }
      await client.query("savepoint roll_past_draft");
      try {
        // `status = 'draft'` stays in the SET list on purpose: the 0019 / 0021 guards run on every write.
        const res = await client.query(
          `update batch_items set status = 'draft', scheduled_for = $2::timestamptz, updated_at = $3
            where id = $1 and status = 'draft' and platform_post_id is null and scheduled_for = $4::timestamptz`,
          [r.id, r.to, now, raw.get(r.id)],
        );
        if (res.rowCount !== 1) {
          await client.query("release savepoint roll_past_draft");
          stay("not-past");
          continue;
        }
        await client.query(
          `insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail, session_id, at)
           values ($1, 'move', 'draft', 'draft', $2::jsonb, null, $3)`,
          [r.id, JSON.stringify({ reason: "past-draft", from: r.from, to: r.to, auto: true }), now],
        );
        await client.query("release savepoint roll_past_draft");
        touched.add(r.batchId);
        moved++;
      } catch (err) {
        if (!isClipLockedError(err)) throw err;
        await client.query("rollback to savepoint roll_past_draft");
        await client.query("release savepoint roll_past_draft");
        stay("locked");
      }
    }
    for (const b of touched) await client.query(`update batches set updated_at = $2 where id = $1`, [b, now]);
    let alertRaised = false;
    if (moved > 0) {
      // batch_item_id null: unique (kind, batch_item_id) treats NULLs as distinct, so every run that moved something gets its row.
      const ins = await client.query(`insert into alerts (kind, batch_item_id, platform, message, created_at) values ('drafts-rolled', null, 'all', $1, $2) returning id`, [
        rolledMessage(moved, stayed),
        now,
      ]);
      alertRaised = ins.rows.length === 1;
      if (alertRaised) await closeOlderAlerts(client, "drafts-rolled", ins.rows[0]!.id as string);
    }
    await client.query("commit");
    result = { found: first.length, moved, stayed, alertRaised, skipped: null };
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  log(formatRollLine(result));
  return result;
}

/** Hourly. No TZ_CREATOR → one log line, nothing registered (caps count creator-local days). */
export async function registerRollPastDraftsJob(boss: CronBoss, pool: ConnectPool, timeZone: string | undefined, log: (l: string) => void = console.log): Promise<boolean> {
  if (!timeZone) {
    log(ROLL_NO_TZ_LINE);
    return false;
  }
  await boss.createQueue(QUEUES.rollPastDrafts);
  await boss.work(QUEUES.rollPastDrafts, async () => await runRollPastDraftsOnce(pool, { timeZone, log })); // stored as the pg-boss job output
  await boss.schedule(QUEUES.rollPastDrafts, ROLL_PAST_DRAFTS_CRON, {}, { tz: timeZone });
  return true;
}
