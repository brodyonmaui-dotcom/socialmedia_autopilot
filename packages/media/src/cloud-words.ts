/**
 * What was said in a clip, with word times: an editing session listens once (minutes for a long talk) and the next one,
 * on another machine, reads it here. Kept in media_analysis.words with the file it was made from, so a replaced file is
 * listened to again. His own speech, so it's only ever given back to an editing session.
 */
import type { AutoEditDb } from "./sessions.js";

export interface HeardPhrase {
  s: number;
  e: number;
  /** [word, start, end] */
  w: Array<[string, number, number]>;
}
/** Three hours of fast talking. */
export const WORDS_MAX = 40_000;

const time = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 86_400;
/** The transcript as a session sends it, or null when it isn't one. An empty list is one: nothing is said in it. */
export function asHeard(v: unknown): HeardPhrase[] | null {
  if (!Array.isArray(v)) return null;
  let words = 0;
  const out: HeardPhrase[] = [];
  for (const p of v) {
    if (!p || !time(p.s) || !time(p.e) || !Array.isArray(p.w) || (words += p.w.length) > WORDS_MAX) return null;
    const w: HeardPhrase["w"] = [];
    for (const x of p.w) {
      if (!Array.isArray(x) || typeof x[0] !== "string" || x[0].length > 80 || !time(x[1]) || !time(x[2])) return null;
      w.push([x[0], x[1], x[2]]);
    }
    out.push({ s: p.s, e: p.e, w });
  }
  return out;
}

/** null = nobody has listened to this file yet. */
export async function getHeard(db: AutoEditDb, mediaId: string): Promise<HeardPhrase[] | null> {
  const { rows } = await db.query(
    `select a.words->'phrases' as phrases from media_analysis a join media m on m.id = a.media_id
      where a.media_id = $1 and a.words->>'key' = m.r2_key order by a.created_at desc limit 1`,
    [mediaId],
  );
  return asHeard(rows[0]?.phrases ?? null);
}

/** Keeps one transcript per clip; listening again replaces it. */
export async function saveHeard(db: AutoEditDb, mediaId: string, phrases: HeardPhrase[], by = "small.en"): Promise<boolean> {
  const value = JSON.stringify({ by, phrases });
  const had = await db.query(
    `update media_analysis a set words = $2::jsonb || jsonb_build_object('key', m.r2_key) from media m
      where m.id = a.media_id and a.id = (select x.id from media_analysis x where x.media_id = $1 and x.words is not null order by x.created_at desc limit 1) returning a.id`,
    [mediaId, value],
  );
  if (had.rows.length) return true;
  // Its place in time is before anything else known about the clip: the other jobs add to the newest row.
  const w = await db.query(
    `insert into media_analysis (media_id, words, model, created_at)
     select m.id, $2::jsonb || jsonb_build_object('key', m.r2_key), $3, m.created_at from media m where m.id = $1 and coalesce(m.r2_key, '') <> '' returning id`,
    [mediaId, value, by],
  );
  return w.rows.length > 0;
}
