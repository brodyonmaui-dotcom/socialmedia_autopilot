/**
 * Moments worth pulling out of his longer talking videos: an editing session listens to a take once and writes down the
 * parts that could stand alone; he taps "Make this" (it goes on Claude's list) or "Skip". One settings row, no migration.
 */
import { addAsk, type AskResult } from "./cloud-queue.js";
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

export const CLOUD_MOMENTS_KEY = "cloud_editor_moments";
export const MOMENT_LIMITS = { perTake: 8, kept: 200, heard: 1000, minS: 8, maxS: 120, title: 80, text: 200 } as const;
/** A talking take this long is worth going through; anything shorter is one video already. */
export const LONG_TALK_S = 75;

export interface Moment {
  id: string;
  mediaId: string;
  inS: number;
  outS: number;
  title: string;
  /** Why it would work, and the line it hangs on. */
  why: string;
  said: string;
  at: string;
  state: "new" | "asked" | "skipped";
}
interface Row {
  /** Takes a session has listened to, also the ones with nothing in them. */
  heard: string[];
  moments: Moment[];
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const asRow = (v: unknown): Row => {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    heard: arr(o.heard).filter(isUuid),
    moments: arr(o.moments).flatMap((m) =>
      m && typeof m.id === "string" && isUuid(m.mediaId) && Number.isFinite(m.inS) && Number.isFinite(m.outS)
        ? [{ id: m.id, mediaId: m.mediaId, inS: m.inS, outS: m.outS, title: String(m.title ?? ""), why: String(m.why ?? ""), said: String(m.said ?? ""), at: String(m.at ?? ""), state: m.state === "asked" || m.state === "skipped" ? m.state : ("new" as const) }]
        : [],
    ),
  };
};

export const heardTakes = async (db: AutoEditDb): Promise<Set<string>> => new Set(asRow(await readSettingRow(db, CLOUD_MOMENTS_KEY)).heard);

export interface OpenMoment extends Moment {
  clipName: string | null;
  hasPoster: boolean;
}
/** Suggestions he hasn't decided on, best take first in the order the session gave them. Gone clips drop out. */
export async function openMoments(db: AutoEditDb): Promise<OpenMoment[]> {
  const open = asRow(await readSettingRow(db, CLOUD_MOMENTS_KEY)).moments.filter((m) => m.state === "new");
  if (!open.length) return [];
  const { rows } = await db.query(`select id, source_path, poster_key from media where id = any($1::uuid[]) and status <> 'archived' and lifecycle <> 'archived' and coalesce(r2_key, '') <> ''`, [open.map((m) => m.mediaId)]);
  const by = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
  return open.flatMap((m) => {
    const c = by.get(m.mediaId);
    return c ? [{ ...m, clipName: typeof c.source_path === "string" ? c.source_path.split(/[\\/]/).pop() || null : null, hasPoster: !!c.poster_key }] : [];
  });
}

/** Over the limit the ones he decided on go first, the oldest of them at the head; what he still has to look at stays. */
const trimmed = (all: Moment[]): Moment[] => {
  const extra = all.length - MOMENT_LIMITS.kept;
  if (extra <= 0) return all;
  const out = new Set([...all.filter((m) => m.state !== "new"), ...all.filter((m) => m.state === "new")].slice(0, extra));
  return all.filter((m) => !out.has(m));
};

/**
 * A session files what it heard: `[{ clip, moments: [{ from, to, title, why, said }] }]`, an empty list when a take has
 * nothing. A take done again replaces the suggestions he hasn't decided on. `lint` = the privacy problems of a text.
 */
export async function saveMoments(db: AutoEditDb, raw: unknown, lint: (t: string) => string[] = () => [], newId: () => string = () => globalThis.crypto.randomUUID()): Promise<{ ok: true; takes: number; saved: number } | { ok: false; errors: string[] }> {
  const L = MOMENT_LIMITS;
  const errors: string[] = [];
  const takes = arr(raw);
  if (!takes.length || takes.length > 50) return { ok: false, errors: ['Send { "takes": [{ "clip", "moments": [...] }] }, up to 50 takes.'] };
  const ids = takes.map((t) => (isUuid(t?.clip) ? t.clip.toLowerCase() : null));
  const { rows } = await db.query(`select id, duration_s from media where id = any($1::uuid[]) and status <> 'archived' and example_for is null`, [ids.filter((x) => x)]);
  const lengthOf = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r.duration_s == null ? Infinity : Number(r.duration_s)]));
  const now = new Date().toISOString();
  const fresh: Moment[] = [];
  takes.forEach((t, i) => {
    const id = ids[i];
    if (!id || !lengthOf.has(id)) return void errors.push(`${String(t?.clip)} isn't a clip of his.`);
    const list = arr(t.moments);
    if (list.length > L.perTake) errors.push(`${id.slice(0, 8)}: at most ${L.perTake} moments, the best ones.`);
    for (const m of list) {
      const title = String(m?.title ?? "").trim();
      const why = String(m?.why ?? "").trim();
      const said = String(m?.said ?? "").trim();
      const at = `${id.slice(0, 8)} "${title.slice(0, 30)}"`;
      if (!title || title.length > L.title || why.length > L.text || said.length > L.text) errors.push(`${at}: a title up to ${L.title} characters, why and said up to ${L.text}.`);
      if (!Number.isFinite(m?.from) || !Number.isFinite(m?.to) || m.from < 0 || m.to > lengthOf.get(id)! + 0.5) errors.push(`${at}: from and to must be seconds inside the take.`);
      else if (m.to - m.from < L.minS || m.to - m.from > L.maxS) errors.push(`${at}: ${L.minS} to ${L.maxS} s long.`);
      for (const p of lint([title, why, said].join(" "))) errors.push(`${at}: ${p}`);
      fresh.push({ id: newId(), mediaId: id, inS: Math.round(m?.from * 100) / 100, outS: Math.round(m?.to * 100) / 100, title, why, said, at: now, state: "new" });
    }
  });
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  await changeSettingRow(db, CLOUD_MOMENTS_KEY, (cur) => {
    const row = asRow(cur);
    const kept = row.moments.filter((m) => !(m.state === "new" && ids.includes(m.mediaId)));
    return { value: { heard: [...new Set([...row.heard, ...(ids as string[])])].slice(-L.heard), moments: trimmed([...kept, ...fresh]) }, out: true };
  });
  return { ok: true, takes: takes.length, saved: fresh.length };
}

const decide = (db: AutoEditDb, id: string, state: "asked" | "skipped"): Promise<Moment | null> =>
  changeSettingRow<Moment>(db, CLOUD_MOMENTS_KEY, (cur) => {
    const row = asRow(cur);
    const m = row.moments.find((x) => x.id === id && x.state === "new");
    return m ? { value: { ...row, moments: row.moments.map((x) => (x === m ? { ...m, state } : x)) }, out: m } : null;
  });

export const skipMoment = async (db: AutoEditDb, id: string): Promise<boolean> => (await decide(db, id, "skipped")) !== null;

/** "Make this": the moment goes on Claude's list as a talking video of just that part. */
export async function askMoment(db: AutoEditDb, id: string): Promise<AskResult> {
  const m = asRow(await readSettingRow(db, CLOUD_MOMENTS_KEY)).moments.find((x) => x.id === id && x.state === "new");
  if (!m) return { ok: false, error: "That moment isn't here any more." };
  const r = await addAsk(db, { style: "talking", words: m.title, clipIds: [m.mediaId], part: { mediaId: m.mediaId, inS: m.inS, outS: m.outS } });
  if (r.ok) await decide(db, id, "asked");
  return r;
}
