/**
 * Claude's list: the videos the creator asked for, in order, and how far the one being made is. He adds to it in Review
 * and in the Library; an editing session works it off from the top (his Redos live in auto_edits and go along with it).
 * One settings row, no migration. Nothing here edits, approves or posts.
 */
import { isCloudTemplate, type CloudTemplate } from "./cloud-rules.js";
import { raiseCantMake } from "./edit-alerts.js";
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

export const CLOUD_QUEUE_KEY = "cloud_editor_queue";
export const ASK_LIMITS = { waiting: 60, clips: 40, words: 2000, closed: 60 } as const;

/** Part of a longer take, picked from the moments a session suggested. */
export interface AskPart {
  mediaId: string;
  inS: number;
  outS: number;
}
/** "Make this trial again, differently": the post it starts from. */
export interface AskRemake {
  /** The post (batch_items) whose numbers he looked at. */
  itemId: string;
  /** Its video. */
  mediaId: string;
  title: string;
}
export interface CloudAsk {
  id: string;
  at: string;
  /** null = Claude decides. */
  style: CloudTemplate | null;
  words: string;
  /** What to make it from; empty = Claude picks. */
  clipIds: string[];
  part: AskPart | null;
  remake: AskRemake | null;
  /** "Do this first". */
  first: boolean;
  /** Edits handed in for it. */
  editIds: string[];
  /** Why it couldn't be made. */
  cant: string | null;
  /** When it said so (its alert carries the same time). */
  cantAt?: string | null;
  /** He took it off the list, or read why it couldn't be made. */
  gone: boolean;
}

export const WORK_STAGES = ["looking", "cutting", "checking", "sending"] as const;
export type WorkStage = (typeof WORK_STAGES)[number];
export interface CloudWork {
  /** A request, a Redo, or something of Claude's own ("own"). */
  id: string;
  name: string | null;
  stage: WorkStage;
  startedAt: string;
  stageAt: string;
}
export interface CloudQueue {
  asks: CloudAsk[];
  work: CloudWork[];
  /** How long the last ones took, for the estimate. */
  took: Array<{ style: string; s: number }>;
  /** Last sign of life of an editing session; `leftAt` = when it said it was done. */
  seenAt: string | null;
  leftAt: string | null;
  /** Which session that was: a second one stays out while the first is at work. */
  by: string | null;
  /** When the app itself started a session (editor-start.ts), newest last. */
  starts: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const isStage = (v: unknown): v is WorkStage => (WORK_STAGES as readonly unknown[]).includes(v);

export function asQueue(v: unknown): CloudQueue {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    asks: arr(o.asks).flatMap((a) =>
      a && typeof a.id === "string"
        ? [
            {
              id: a.id,
              at: String(a.at ?? ""),
              style: isCloudTemplate(a.style) ? a.style : null,
              words: String(a.words ?? ""),
              clipIds: arr(a.clipIds).filter(isUuid),
              part: a.part && isUuid(a.part.mediaId) && Number.isFinite(a.part.inS) && Number.isFinite(a.part.outS) ? { mediaId: a.part.mediaId, inS: a.part.inS, outS: a.part.outS } : null,
              remake: a.remake && isUuid(a.remake.itemId) && isUuid(a.remake.mediaId) ? { itemId: a.remake.itemId, mediaId: a.remake.mediaId, title: String(a.remake.title ?? "") } : null,
              first: a.first === true,
              editIds: arr(a.editIds).filter(isUuid),
              cant: str(a.cant),
              ...(str(a.cantAt) ? { cantAt: str(a.cantAt) } : {}),
              gone: a.gone === true,
            },
          ]
        : [],
    ),
    work: arr(o.work).flatMap((w) => (w && typeof w.id === "string" && isStage(w.stage) ? [{ id: w.id, name: str(w.name), stage: w.stage, startedAt: String(w.startedAt), stageAt: String(w.stageAt) }] : [])),
    took: arr(o.took).flatMap((t) => (t && typeof t.style === "string" && Number(t.s) > 0 ? [{ style: t.style, s: Number(t.s) }] : [])),
    seenAt: str(o.seenAt),
    leftAt: str(o.leftAt),
    by: str(o.by),
    starts: arr(o.starts).filter((x): x is string => typeof x === "string" && Number.isFinite(Date.parse(x))),
  };
}
export const getCloudQueue = async (db: AutoEditDb): Promise<CloudQueue> => asQueue(await readSettingRow(db, CLOUD_QUEUE_KEY));
const change = <T>(db: AutoEditDb, fn: (q: CloudQueue) => { q: CloudQueue; out: T } | null) =>
  changeSettingRow(db, CLOUD_QUEUE_KEY, (cur) => {
    const r = fn(asQueue(cur));
    return r && { value: r.q, out: r.out };
  });

// ---------- The creator's side ----------

export interface AskInput {
  style?: unknown;
  words?: unknown;
  clipIds?: unknown;
  part?: AskPart | null;
  remake?: AskRemake | null;
}
export type AskResult = { ok: true; id: string; existing: boolean } | { ok: false; error: string };

/** Adds a video to the list. The same request twice in a row (a double tap) is kept once; an `id` that's on it already gets the new words. */
export async function addAsk(db: AutoEditDb, input: AskInput, o: { now?: Date; id?: string } = {}): Promise<AskResult> {
  const style = isCloudTemplate(input.style) ? input.style : null;
  const words = [...String(input.words ?? "").trim()].slice(0, ASK_LIMITS.words).join("");
  const clipIds = [...new Set(arr(input.clipIds).filter(isUuid).map((c: string) => c.toLowerCase()))];
  if (!style && !words && !clipIds.length) return { ok: false, error: "Pick a style or say what you want." };
  if (clipIds.length > ASK_LIMITS.clips) return { ok: false, error: `Pick at most ${ASK_LIMITS.clips} clips.` };
  if (clipIds.length) {
    const { rows } = await db.query(
      `select m.id, (m.example_for is not null) as example, exists (select 1 from auto_edits x where x.result_media_id = m.id) as made
         from media m where m.id = any($1::uuid[]) and m.status <> 'archived' and coalesce(m.r2_key, '') <> ''`,
      [clipIds],
    );
    const one = clipIds.length === 1;
    if (rows.length < clipIds.length) return { ok: false, error: one ? "That clip can't be used any more." : "One of those clips can't be used any more. Pick them again." };
    if ((rows as Array<{ made: boolean }>).some((r) => r.made)) return { ok: false, error: `${one ? "That's" : "One of those is"} a finished edit already. Pick the clips it was made from.` };
    if ((rows as Array<{ example: boolean }>).some((r) => r.example)) return { ok: false, error: `${one ? "That's" : "One of those is"} a style example, not your own footage.` };
  }
  const open = new Set((await openAsks(db)).map((a) => a.id));
  const now = o.now ?? new Date();
  const ask: CloudAsk = { id: o.id ?? globalThis.crypto.randomUUID(), at: now.toISOString(), style, words, clipIds, part: input.part ?? null, remake: input.remake ?? null, first: false, editIds: [], cant: null, gone: false };
  const same = (a: CloudAsk) => open.has(a.id) && a.style === style && a.words === words && a.clipIds.join() === clipIds.join() && a.part?.inS === ask.part?.inS && a.remake?.itemId === ask.remake?.itemId && now.getTime() - Date.parse(a.at) < 10 * 60_000;
  const r = await change<AskResult>(db, (q) => {
    if (open.has(ask.id)) return { q: { ...q, asks: q.asks.map((a) => (a.id === ask.id ? { ...a, style, words } : a)) }, out: { ok: true, id: ask.id, existing: true } };
    const twice = q.asks.find(same);
    if (twice) return { q, out: { ok: true, id: twice.id, existing: true } };
    if (q.asks.filter((a) => open.has(a.id)).length >= ASK_LIMITS.waiting) return { q, out: { ok: false, error: `${ASK_LIMITS.waiting} videos are waiting already. Let Claude catch up first.` } };
    const closed = q.asks.filter((a) => !open.has(a.id) && a.id !== ask.id).slice(-ASK_LIMITS.closed);
    return { q: { ...q, asks: [...closed, ...q.asks.filter((a) => open.has(a.id)), ask] }, out: { ok: true, id: ask.id, existing: false } };
  });
  return r!;
}

const changeAsk = async (db: AutoEditDb, id: string, fn: (a: CloudAsk, q: CloudQueue) => CloudAsk): Promise<boolean> =>
  (await change(db, (q) => (q.asks.some((a) => a.id === id && !a.gone) ? { q: { ...q, asks: q.asks.map((a) => (a.id === id ? fn(a, q) : a)) }, out: true } : null))) === true;

/** Takes a request off the list (also: "OK" under one that couldn't be made). */
export const removeAsk = (db: AutoEditDb, id: string) => changeAsk(db, id, (a) => ({ ...a, gone: true }));

/** "Do this first": ahead of everything else. Only one is first at a time. */
export async function askFirst(db: AutoEditDb, id: string): Promise<boolean> {
  return (await change(db, (q) => (q.asks.some((a) => a.id === id && !a.gone) ? { q: { ...q, asks: q.asks.map((a) => ({ ...a, first: a.id === id })) }, out: true } : null))) === true;
}

// ---------- What's open ----------

export interface AskClip {
  id: string;
  name: string | null;
  durationS: number | null;
  videoType: string | null;
  lifecycle: string;
  hasPoster: boolean;
}
export interface OpenAsk extends CloudAsk {
  clips: AskClip[];
  /** Handed in and on its way into Review. */
  filing: boolean;
  /** Why the last hand-in failed. */
  lastError: string | null;
}

/** Requests that aren't answered yet, in the order they're made. The ones that couldn't be made come last, until he has read why. */
export async function openAsks(db: AutoEditDb): Promise<OpenAsk[]> {
  const { asks } = await getCloudQueue(db);
  const live = asks.filter((a) => !a.gone);
  if (!live.length) return [];
  const edits = await db.query(`select id, status, error from auto_edits where id = any($1::uuid[])`, [live.flatMap((a) => a.editIds)]);
  const statusOf = new Map((edits.rows as Array<{ id: string; status: string; error: string | null }>).map((e) => [String(e.id), e]));
  const open = live.filter((a) => !a.editIds.some((e) => statusOf.get(e)?.status === "done"));
  const media = await db.query(`select id, source_path, duration_s, video_type, lifecycle, poster_key from media where id = any($1::uuid[])`, [open.flatMap((a) => a.clipIds)]);
  const clipOf = new Map(
    (media.rows as Array<Record<string, unknown>>).map((m) => [
      String(m.id),
      { id: String(m.id), name: str(m.source_path)?.split(/[\\/]/).pop() ?? null, durationS: m.duration_s == null ? null : Number(m.duration_s), videoType: str(m.video_type), lifecycle: String(m.lifecycle), hasPoster: !!m.poster_key },
    ]),
  );
  const rank = (a: CloudAsk) => (a.cant ? 2 : a.first ? 0 : 1);
  return open
    .map((a) => {
      const tries = a.editIds.map((e) => statusOf.get(e)).filter((e) => !!e);
      return { ...a, clips: a.clipIds.flatMap((c) => clipOf.get(c) ?? []), filing: tries.some((e) => e!.status === "running"), lastError: tries.at(-1)?.status === "failed" ? (tries.at(-1)!.error ?? "It didn't go through.") : null };
    })
    .sort((a, b) => rank(a) - rank(b)); // stable: otherwise the order he asked in
}

/** The request behind an edit (or behind any of these versions of it). */
export async function askOf(db: AutoEditDb, ids: readonly string[]): Promise<CloudAsk | null> {
  return (await getCloudQueue(db)).asks.find((a) => a.editIds.some((e) => ids.includes(e))) ?? null;
}
/** A request a hand-in may answer: still on the list (more than one video may answer it). */
export async function getAsk(db: AutoEditDb, id: unknown): Promise<CloudAsk | null> {
  return isUuid(id) ? ((await getCloudQueue(db)).asks.find((a) => a.id === id.toLowerCase() && !a.gone) ?? null) : null;
}

// ---------- The session's side ----------

/** Work nobody reported on for this long was dropped (the session ended in the middle). */
const WORK_LOST_MS = 45 * 60_000;
const fresh = (q: CloudQueue, now: Date) => q.work.filter((w) => now.getTime() - Date.parse(w.stageAt) < WORK_LOST_MS);

/** Another session is at work right now. One that doesn't say who it is never counts as another. */
const taken = (q: CloudQueue, by: string | null | undefined, now: Date) => sessionLive(q, now) && !!q.by && !!by && q.by !== by;

/**
 * An editing session is here (`left` = it's done for now). `busy` = another one is at work: this one must stay out, or
 * both make the same videos. Nothing it says counts then.
 */
export async function sessionSeen(db: AutoEditDb, o: { left?: boolean; by?: string | null; now?: Date } = {}): Promise<{ busy: boolean }> {
  const now = o.now ?? new Date();
  return (await change<{ busy: boolean }>(db, (q) => {
    if (taken(q, o.by, now)) return { q, out: { busy: true } };
    return { q: { ...q, work: o.left ? [] : fresh(q, now), seenAt: now.toISOString(), leftAt: o.left ? now.toISOString() : null, by: o.by ?? q.by }, out: { busy: false } };
  }))!;
}

/**
 * Asks without sitting down: is another session at work? A run that only looks whether there's something to do must not hold
 * the list, or the next one (his "Start now") is turned away for a quarter of an hour. `nothing` = it found nothing and goes
 * again, so Review stops saying that Claude is on its way.
 */
export async function sessionAsks(db: AutoEditDb, o: { nothing?: boolean; by?: string | null; now?: Date } = {}): Promise<{ busy: boolean }> {
  const now = o.now ?? new Date();
  if (o.nothing) return sessionSeen(db, { left: true, by: o.by, now });
  return { busy: taken(await getCloudQueue(db), o.by, now) };
}

/** How far a video is. `id` = a request or a Redo; anything else is Claude's own idea and is kept under its name. */
export async function noteWork(db: AutoEditDb, w: { id: string; stage: WorkStage; name?: string | null; by?: string | null }, now: Date = new Date()): Promise<{ busy: boolean }> {
  const at = now.toISOString();
  return (await change<{ busy: boolean }>(db, (q) => {
    if (taken(q, w.by, now)) return { q, out: { busy: true } };
    const work = fresh(q, now);
    const had = work.find((x) => x.id === w.id);
    const next: CloudWork = { id: w.id, name: w.name ?? had?.name ?? null, stage: w.stage, startedAt: had?.startedAt ?? at, stageAt: at };
    return { q: { ...q, work: [...work.filter((x) => x !== had), next].slice(-10), seenAt: at, leftAt: null, by: w.by ?? q.by }, out: { busy: false } };
  }))!;
}

/** A video was handed in: it leaves the work list, its time counts for the next estimate, and its request knows the edit. */
export async function workDone(db: AutoEditDb, o: { id: string; editId: string; askId: string | null; style: string }, now: Date = new Date()): Promise<void> {
  await change(db, (q) => {
    const w = q.work.find((x) => x.id === o.id);
    const s = w ? Math.round((now.getTime() - Date.parse(w.startedAt)) / 1000) : 0;
    return {
      q: {
        ...q,
        asks: q.asks.map((a) => (a.id === o.askId ? { ...a, first: false, cant: null, cantAt: null, editIds: [...a.editIds, o.editId].slice(-10) } : a)),
        work: q.work.filter((x) => x !== w),
        took: s >= 30 ? [...q.took, { style: o.style, s }].slice(-40) : q.took,
        seenAt: now.toISOString(),
      },
      out: true,
    };
  });
}

/** Claude can't make this one, and says why. It stays on the list until he has read it. */
export async function cantAsk(db: AutoEditDb, id: string, why: string, now: Date = new Date()): Promise<boolean> {
  const at = now.toISOString();
  const ok = await changeAsk(db, id, (a) => ({ ...a, first: false, cant: why.trim().slice(0, 300), cantAt: at }));
  if (!ok) return false;
  await dropWork(db, id);
  await raiseCantMake(db, null, at);
  return true;
}
/** Nobody is making this one any more. */
export const dropWork = (db: AutoEditDb, id: string) => change(db, (q) => ({ q: { ...q, work: q.work.filter((w) => w.id !== id) }, out: true }));

// ---------- When will it be ready? ----------

/**
 * When a session starts by itself, in the creator's own time. The schedule itself lives with the editing session (it can't
 * be read from here), so change the two together: docs/runbooks/cloud-editor.md, "The schedule".
 */
export const EDITOR_RUNS = { minute: 48, hours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] } as const;

/** The next run after `now`, or (`back`) the last one before it. */
export function editorRun(now: Date, timeZone: string, back = false): Date {
  const local = (d: Date) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, Number(x.value)]));
    return { h: p.hour!, m: p.minute! };
  };
  const minute = 60_000;
  const start = Math.floor(now.getTime() / minute) * minute;
  const m = local(new Date(start)).m;
  let t = start + (back ? -((m - EDITOR_RUNS.minute + 60) % 60) : (EDITOR_RUNS.minute - m + 60) % 60 || 60) * minute;
  for (let i = 0; i < 48 && !(EDITOR_RUNS.hours as readonly number[]).includes(local(new Date(t)).h); i++) t += (back ? -60 : 60) * minute;
  return new Date(t);
}

/** A session the app started needs about this long to set itself up. */
const START_UP_MS = 2.5 * 60_000;
/** Not heard of after this long: it isn't coming. */
const START_LOST_MS = 12 * 60_000;
/** The app started a session a moment ago and it hasn't checked in yet: when it should be there. */
export function startingAt(q: Pick<CloudQueue, "starts" | "seenAt">, now: Date): Date | null {
  const last = Date.parse(q.starts.at(-1) ?? "");
  if (!(now.getTime() - last < START_LOST_MS) || Date.parse(q.seenAt ?? "") >= last) return null;
  return new Date(Math.max(last + START_UP_MS, now.getTime() + 30_000));
}

const STARTS = { gapMs: 10 * 60_000, perDay: 20 } as const;
export type StartSay = "go" | "live" | "starting" | "soon" | "enough";
/** May the app start a session now? "go" is also written down, so two taps start one. */
export async function claimStart(db: AutoEditDb, now: Date, nextRun: Date): Promise<StartSay> {
  return (await change<StartSay>(db, (q) => {
    const t = now.getTime();
    const starts = q.starts.filter((s) => t - Date.parse(s) < 24 * 60 * 60_000);
    if (sessionLive(q, now)) return { q, out: "live" };
    // One that came, did its work and left again is no reason to wait for the next one.
    const left = Date.parse(q.leftAt ?? "");
    if (starts.some((s) => t - Date.parse(s) < STARTS.gapMs && !(left > Date.parse(s)))) return { q, out: "starting" };
    if (nextRun.getTime() - t < 5 * 60_000) return { q, out: "soon" };
    if (starts.length >= STARTS.perDay) return { q, out: "enough" };
    return { q: { ...q, starts: [...starts, now.toISOString()] }, out: "go" };
  }))!;
}
/** The start didn't work: it doesn't count, and the list goes back to the next run. */
export const dropStart = (db: AutoEditDb, at: Date) => change(db, (q) => ({ q: { ...q, starts: q.starts.filter((s) => s !== at.toISOString()) }, out: true }));

/** Minutes one video takes, before there's enough history. */
const USUAL_MIN: Record<string, number> = { "gym-edit": 6, talking: 12, montage: 10, "day-breakdown": 12, "split-breakdown": 15, any: 8 };
export function usualS(style: string | null, took: CloudQueue["took"]): number {
  const mine = took.filter((t) => t.style === (style ?? "any") || style === null).slice(-8).map((t) => t.s).sort((a, b) => a - b);
  return mine.length >= 3 ? mine[Math.floor(mine.length / 2)]! : (USUAL_MIN[style ?? "any"] ?? USUAL_MIN.any!) * 60;
}

/** How full the bar is when a stage begins; it creeps on with the time, never into the stage after the next. */
const STAGE_FROM: Record<WorkStage, number> = { looking: 0.08, cutting: 0.35, checking: 0.65, sending: 0.9 };
const STAGE_TO: Record<WorkStage, number> = { looking: 0.45, cutting: 0.75, checking: 0.92, sending: 0.97 };
/** A session is at work when it was heard of this recently and hasn't said it's done. */
const LIVE_MS = 15 * 60_000;
/** A session reads the rules and looks at footage before its first cut. */
const SETTLE_S = 120;

export const sessionLive = (q: Pick<CloudQueue, "seenAt" | "leftAt">, now: Date): boolean => !!q.seenAt && !q.leftAt && now.getTime() - Date.parse(q.seenAt) < LIVE_MS;

export interface JobTime {
  id: string;
  /** null = not started. */
  stage: WorkStage | null;
  /** 0 to 1, for the bar. */
  share: number;
  startsAt: Date;
  readyAt: Date;
  /** Taking clearly longer than usual. */
  slow: boolean;
}
/** Start and finish of every video on the list, one after the other, from the time the last ones took. Pure. */
export function queueTimes(jobs: ReadonlyArray<{ id: string; style: string | null }>, q: CloudQueue, now: Date, nextRun: Date): JobTime[] {
  const live = sessionLive(q, now);
  const working = new Map((live ? fresh(q, now) : []).map((w) => [w.id, w]));
  let at = live ? now.getTime() : nextRun.getTime() + SETTLE_S * 1000;
  const out = new Map<string, JobTime>();
  const doing = jobs.filter((j) => working.has(j.id));
  for (const j of [...doing, ...jobs.filter((x) => !working.has(x.id))]) {
    const s = usualS(j.style, q.took);
    const w = working.get(j.id);
    if (w) {
      const spent = Math.max(0, (now.getTime() - Date.parse(w.startedAt)) / 1000);
      const share = Math.min(STAGE_TO[w.stage], Math.max(STAGE_FROM[w.stage], spent / s));
      const ready = Math.max(at, now.getTime() + Math.max(s - spent, s * (1 - STAGE_TO[w.stage]), 45) * 1000);
      out.set(j.id, { id: j.id, stage: w.stage, share, startsAt: new Date(w.startedAt), readyAt: new Date(ready), slow: spent > s * 1.75 });
      at = ready;
    } else {
      out.set(j.id, { id: j.id, stage: null, share: 0, startsAt: new Date(at), readyAt: new Date(at + s * 1000), slow: false });
      at += s * 1000;
    }
  }
  return jobs.map((j) => out.get(j.id)!);
}
