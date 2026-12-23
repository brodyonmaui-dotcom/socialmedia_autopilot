/**
 * "Make this trial again": a posted reel goes back on Claude's list with what he wants different, and the new version
 * waits in Review like every other. Instagram gives a trial little reach when it repeats something already shared, so a
 * new try has to differ in more than one way (remakeProblem). Nothing here takes a post down, approves or posts.
 */
import { isCloudTemplate, type CloudTemplate } from "./cloud-rules.js";
import { addAsk, openAsks, type AskResult } from "./cloud-queue.js";
import { outputDuration, parseEdl, type Edl } from "./edl.js";
import type { AutoEditDb } from "./sessions.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What he can tap instead of saying it. */
export const REMAKE_CHIPS = [
  { id: "sound", label: "Different song" },
  { id: "words", label: "Different words on screen" },
  { id: "no-words", label: "No words on screen" },
  { id: "opening", label: "Different opening" },
  { id: "shorter", label: "Shorter" },
] as const;
export type RemakeChip = (typeof REMAKE_CHIPS)[number]["id"];

/** How a posted video was cut, and from what. */
export interface MadeFrom {
  mediaId: string;
  template: CloudTemplate | null;
  videoType: string | null;
  title: string | null;
  caption: string | null;
  edl: Edl | null;
  /** Light, crop and what's hidden, as the bench stored it. */
  bench: unknown;
  /** His footage behind it; a finished video he uploaded himself is its own footage. */
  sourceIds: string[];
}
export async function madeFrom(db: AutoEditDb, mediaId: string): Promise<MadeFrom | null> {
  if (!UUID.test(mediaId)) return null;
  const { rows } = await db.query(
    `select m.id, a.template, a.video_type, a.template_info->'bench' as bench, a.title, a.caption, a.source_ids, coalesce(a.edl, e.params) as edl, e.source_media_id
       from media m
       left join lateral (select * from auto_edits x where x.result_media_id = m.id order by x.finished_at desc nulls last limit 1) a on true
       left join lateral (select * from media_edits x where x.result_media_id = m.id order by x.requested_at desc limit 1) e on true
      where m.id = $1`,
    [mediaId],
  );
  const r = rows[0] as Record<string, any> | undefined;
  if (!r) return null;
  const parsed = r.edl ? parseEdl(r.edl) : null;
  const edl = parsed?.ok ? parsed.edl : null;
  const ids: string[] = r.source_ids?.length ? r.source_ids.map(String) : edl ? edl.clips.map((c) => c.mediaId) : r.source_media_id ? [String(r.source_media_id)] : [String(r.id)];
  return { mediaId: String(r.id), template: isCloudTemplate(r.template) ? r.template : null, videoType: r.video_type ?? null, bench: r.bench ?? null, title: r.title ?? null, caption: r.caption ?? null, edl, sourceIds: [...new Set(ids)] };
}

/** Puts a new try of a posted Instagram reel on Claude's list. One at a time per post. */
export async function askRemake(db: AutoEditDb, input: { itemId: string; words: string; chips: readonly string[] }): Promise<AskResult> {
  const { rows } = UUID.test(input.itemId) ? await db.query(`select id, media_id, caption from batch_items where id = $1 and platform = 'instagram' and status = 'published'`, [input.itemId]) : { rows: [] };
  const item = rows[0] as { id: string; media_id: string; caption: string } | undefined;
  if (!item) return { ok: false, error: "That reel wasn't found." };
  if ((await openAsks(db)).some((a) => a.remake?.itemId === item.id && !a.cant)) return { ok: false, error: "A new try of this one is already on Claude's list." };
  const made = await madeFrom(db, item.media_id);
  const usable = await db.query(
    `select m.id from media m where m.id = any($1::uuid[]) and m.status <> 'archived' and coalesce(m.r2_key, '') <> '' and m.example_for is null
        and not exists (select 1 from auto_edits x where x.result_media_id = m.id)`,
    [made?.sourceIds ?? []],
  );
  const clipIds = (usable.rows as Array<{ id: string }>).map((r) => String(r.id));
  if (!made || !clipIds.length) return { ok: false, error: "The footage behind it isn't in the Library any more, so it can't be made again." };
  const tapped = REMAKE_CHIPS.filter((c) => input.chips.includes(c.id)).map((c) => `${c.label}.`);
  const title = (made.title ?? "").trim() || (item.caption.split("\n")[0] ?? "").trim() || "a reel";
  return addAsk(db, { style: made.template, words: [...tapped, input.words.trim()].filter(Boolean).join(" "), clipIds, remake: { itemId: item.id, mediaId: item.media_id, title: title.slice(0, 100) } });
}

/** Every try of the same video: the first one, its remakes, and theirs. Discarded ones never went out and don't count. */
export async function earlierTries(db: AutoEditDb, mediaId: string): Promise<string[]> {
  const { rows } = await db.query(
    `select a.result_media_id as id, a.template_info->>'remakeOf' as of from auto_edits a join media m on m.id = a.result_media_id
      where a.status = 'done' and a.template_info->>'remakeOf' is not null and m.lifecycle <> 'archived'`,
  );
  const links = (rows as Array<{ id: string; of: string }>).map((r) => [String(r.id), r.of] as const);
  const all = new Set([mediaId]);
  for (let before = 0; before !== all.size; ) {
    before = all.size;
    for (const [a, b] of links) if (all.has(a) || all.has(b)) all.add(a).add(b);
  }
  return [...all];
}

/** Seconds of `a` that `b` shows too, as a share of `a`. */
function sharedFootage(a: Edl, b: Edl): number {
  let shared = 0;
  let total = 0;
  for (const x of a.clips) {
    total += x.outS - x.inS;
    for (const y of b.clips) if (x.mediaId === y.mediaId) shared += Math.max(0, Math.min(x.outS, y.outS) - Math.max(x.inS, y.inS));
  }
  return total > 0 ? Math.min(1, shared / total) : 0;
}
const wordsOn = (e: Edl) => e.texts.map((t) => t.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).sort().join("|");

/** What's really different between two cuts of the same video, in plain words. Another length, light or caption isn't enough to count. */
export function differences(next: Edl, old: Edl): string[] {
  const [a, b] = [next.clips[0]!, old.clips[0]!];
  return [
    ...(a.mediaId !== b.mediaId || Math.abs(a.inS - b.inS) >= 1 ? ["the opening"] : []),
    ...((next.sound?.soundId ?? null) !== (old.sound?.soundId ?? null) ? ["the song"] : []),
    ...(wordsOn(next) !== wordsOn(old) ? ["the words on screen"] : []),
    ...(sharedFootage(next, old) <= 0.5 ? ["the footage"] : []),
  ];
}
export const REMAKE_NEEDS = 2;
/** Null = different enough from every earlier try. */
export function remakeProblem(next: Edl, earlier: readonly Edl[]): string | null {
  for (const old of earlier) {
    const d = differences(next, old);
    if (d.length < REMAKE_NEEDS) return `A new try has to differ in at least ${REMAKE_NEEDS} of these from every earlier one, or Instagram treats it as a repeat: the opening (start a second or more away), the song, the words on screen, the footage (half of it new). ${d.length ? `So far only ${d[0]} is different` : "So far nothing is"}, compared with the ${Math.round(outputDuration(old))} s version.`;
  }
  return null;
}
