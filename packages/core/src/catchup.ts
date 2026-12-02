import type { Platform, PostingWindow } from "./types.js";
import { addCalendarDays, localDate, localToUtc, minutesOfDay, weekdayIndex, zonedTimeToUtc } from "./time.js";
import type { CadenceSettings } from "./cadence.js";
import { assignSlots, type ExistingPost } from "./scheduler.js";
import { DAY_RE_G, normalizeCaption, seriesOf, STOP_WORDS, type SeriesInfo } from "./series.js";

export interface CatchUpSlotParams {
  /** How many slots to return. */
  count: number;
  /** Target posting cadence, e.g. 3 for "2-3 posts a day". */
  slotsPerDay: number;
  windows: PostingWindow[];
  timeZone: string;
  /** Slots before this instant are dropped (a platform can reject a past scheduledFor). */
  startFrom: Date;
}

/**
 * Evenly spaces `count` future slots across the posting windows, `slotsPerDay` per day,
 * starting from `startFrom`'s calendar date in `timeZone`. Each day's slots sit at the
 * midpoint of `slotsPerDay` equal segments of that day's total window minutes.
 */
export function generateCatchUpSlots(params: CatchUpSlotParams): Date[] {
  const { count, slotsPerDay, windows, timeZone, startFrom } = params;
  if (count <= 0 || slotsPerDay <= 0 || windows.length === 0) return [];

  const ranges = [...windows].sort((a, b) => minutesOfDay(a.start) - minutesOfDay(b.start)).map((w) => [minutesOfDay(w.start), minutesOfDay(w.end)] as const);
  const totalMinutes = ranges.reduce((sum, [s, e]) => sum + (e - s), 0);

  function pointAtFraction(f: number): number {
    let target = f * totalMinutes;
    for (const [s, e] of ranges) {
      const len = e - s;
      if (target <= len) return s + target;
      target -= len;
    }
    const last = ranges[ranges.length - 1] as (typeof ranges)[number];
    return last[1];
  }
  const dailyOffsets = Array.from({ length: slotsPerDay }, (_, i) => pointAtFraction((i + 0.5) / slotsPerDay));

  const startParts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(startFrom).map((p) => [p.type, p.value]),
  );
  // Pure calendar-date arithmetic, never read back as a real instant — DST-safe by construction.
  const base = Date.UTC(Number(startParts.year), Number(startParts.month) - 1, Number(startParts.day));

  const candidates: Date[] = [];
  for (let dayIndex = 0; candidates.length < count + slotsPerDay && dayIndex < 400; dayIndex++) {
    const dayCounter = new Date(base + dayIndex * 86_400_000);
    const dy = dayCounter.getUTCFullYear();
    const dmo = dayCounter.getUTCMonth() + 1;
    const dd = dayCounter.getUTCDate();
    for (const offsetMin of dailyOffsets) {
      candidates.push(zonedTimeToUtc(dy, dmo, dd, Math.floor(offsetMin / 60), Math.round(offsetMin % 60), timeZone));
    }
  }
  return candidates.filter((d) => d.getTime() > startFrom.getTime()).slice(0, count);
}

// =====================================================================================================================
// F28: Instagram catch-up (TikTok + YouTube drafts from the creator's own Instagram reels). Pure rules only: the
// fetch lives in packages/adapters/src/instagram-media.ts, the ingest + drafts in apps/worker/src/jobs/ig-catchup.ts.
// Bias everywhere: when unsure a reel is "check" (a human decides), never "missing". A wrong "missing" is a double post.
// The matching and caption helpers below moved here from scripts/skills/lib/backfill*.ts so the worker can use them;
// the backfill skill re-exports them unchanged.
// =====================================================================================================================

export type CatchupTarget = "youtube" | "tiktok";
export const CATCHUP_TARGETS: readonly CatchupTarget[] = ["youtube", "tiktok"];

/** An Instagram reel as the backfill compares it (caption, time, link). */
export interface SourcePost {
  id: string;
  caption: string;
  timestamp: string; // ISO
  permalink?: string;
  /** IG omits media_url for reels with licensed audio (research.md): the IG version was cut to a song. */
  licensedAudio?: boolean;
}

/** A post on the target platform (or our outbox / Zernio's queue) that an IG reel may already be. */
export interface TargetPost {
  id: string;
  /** YouTube: title + "\n" + description. TikTok: caption. */
  text: string;
  timestamp: string; // published or scheduled time, ISO
  /** Where we saw it: the platform itself, Zernio's own queue, or our outbox/batches. */
  via: "platform" | "zernio-queue" | "outbox";
  /** Seconds, when known (YouTube account_posts, our own media). F28's duration match. */
  durationS?: number | null;
}

export type Verdict = "posted" | "missing" | "check";

function matchTokens(text: string): Set<string> {
  return new Set(normalizeCaption(text).split(" ").filter((t) => t.length > 1 && !STOP_WORDS.has(t)));
}

export function similarity(a: string, b: string): number {
  const ta = matchTokens(a);
  const tb = matchTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  // Mean of overlap (a YouTube title is a short subset of the IG caption, which Jaccard under-scores)
  // and Jaccard (so a 4-word title sharing 3 common words isn't a match on its own).
  const overlap = inter / Math.min(ta.size, tb.size);
  const jaccard = inter / (ta.size + tb.size - inter);
  return (overlap + jaccard) / 2;
}

/** Same day number is only a match if the series words overlap too (two "Day N" series can run at once). */
export function seriesWordsOverlap(a: string, b: string): number {
  const clean = (x: string) => new Set([...matchTokens(x.replace(DAY_RE_G, " "))].filter((t) => !/^\d+$/.test(t) && t !== "day"));
  const ta = clean(a);
  const tb = clean(b);
  if (!ta.size || !tb.size) return ta.size === tb.size ? 1 : 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

const CATCHUP_DAY_MS = 86_400_000;

/**
 * One IG reel against one platform's posts.
 * - Series posts ("Day 13"): posted iff a target has the same day number and shares the series words.
 * - Others: posted at similarity ≥ 0.6; 0.35–0.6 → check; below → missing.
 * - Targets published more than a day before the IG reel can't be its copy (except outbox/queue rows).
 */
export function matchOne(ig: SourcePost, targets: TargetPost[], coverageFrom?: string): { verdict: Verdict; id?: string; reason: string } {
  const igTime = Date.parse(ig.timestamp);
  const series = seriesOf(ig.caption);
  let best: { score: number; post: TargetPost } | null = null;
  for (const t of targets) {
    if (t.via === "platform" && Date.parse(t.timestamp) < igTime - CATCHUP_DAY_MS) continue;
    let score = similarity(ig.caption, t.text);
    if (series) {
      const ts = seriesOf(t.text);
      if (ts && ts.day === series.day) score = Math.max(score, seriesWordsOverlap(ig.caption, t.text) >= 0.25 ? 1 : 0.5);
      else if (ts && ts.day !== series.day) score = Math.min(score, 0.3); // a different episode is never this one
    }
    if (!best || score > best.score) best = { score, post: t };
  }
  if (best && best.score >= 0.6) return { verdict: "posted", id: best.post.id, reason: `match ${best.score.toFixed(2)} (${best.post.via})` };
  if (coverageFrom && igTime < Date.parse(coverageFrom)) return { verdict: "check", reason: "older than the platform listing covers" };
  if (best && best.score >= 0.35) return { verdict: "check", id: best.post.id, reason: `weak match ${best.score.toFixed(2)} (${best.post.via})` };
  return { verdict: "missing", reason: best ? `best ${best.score.toFixed(2)}` : "no posts to compare" };
}

/** F28 matching window: a copy elsewhere is published within ±10 days of the IG reel. */
export const CATCHUP_MATCH = { windowDays: 10, durationS: 1, minPrefix: 12 } as const;

export interface ElsewhereOptions {
  /** The caption key (captionPrefix from packages/adapters instagram.ts: NFC, no hashtags, 60 chars). Injected: core can't import adapters. */
  prefixOf: (text: string) => string;
  /** IG reels older than this are "check" when nothing matches (the listing doesn't reach that far back). */
  coverageFrom?: string;
  /** The downloaded reel's duration (ffprobe), for the YouTube duration match. Unknown before the download. */
  durationS?: number | null;
}

/**
 * Is this IG reel already on the platform? In order: the same caption prefix (first line or whole text) within
 * ±10 days; the same duration (±1 s) within ±10 days on the platform's own listing (YouTube account_posts); the backfill's
 * similarity rule (matchOne: posted / check / missing). Generous on purpose: a false "posted" only skips a cross-post.
 */
export function verdictElsewhere(ig: SourcePost, targets: TargetPost[], o: ElsewhereOptions): { verdict: Verdict; id?: string; reason: string } {
  const igTime = Date.parse(ig.timestamp);
  const near = (t: TargetPost) => Math.abs(Date.parse(t.timestamp) - igTime) <= CATCHUP_MATCH.windowDays * CATCHUP_DAY_MS;
  const firstLine = (s: string) => s.split(/\r?\n/).find((l) => l.replace(/#[^\s#]+/gu, "").trim()) ?? "";
  const keys = (s: string) => [o.prefixOf(s), o.prefixOf(firstLine(s))].filter((k) => k.length >= CATCHUP_MATCH.minPrefix);
  const igKeys = new Set(keys(ig.caption));
  if (igKeys.size) {
    const hit = targets.find((t) => near(t) && keys(t.text).some((k) => igKeys.has(k)));
    if (hit) return { verdict: "posted", id: hit.id, reason: `caption match (${hit.via})` };
  }
  if (o.durationS != null && Number.isFinite(o.durationS)) {
    // Length is weak evidence on its own, so only the platform's own listing counts (YouTube account_posts); our
    // own items are matched by caption and by the fingerprint guard instead.
    const hit = targets.find((t) => t.via === "platform" && near(t) && t.durationS != null && Math.abs(t.durationS - o.durationS!) <= CATCHUP_MATCH.durationS);
    if (hit) return { verdict: "posted", id: hit.id, reason: `same length ±${CATCHUP_MATCH.durationS} s within ${CATCHUP_MATCH.windowDays} days (${hit.via})` };
  }
  return matchOne(ig, targets, o.coverageFrom);
}

/**
 * Oldest first, and each "Day N" series re-seated in day order on the positions the series already holds, so a
 * lagging platform never shows an episode before the ones that come before it.
 */
export function seriesOrdered<T>(rows: readonly T[], timeOf: (r: T) => string, seriesOfRow: (r: T) => SeriesInfo | null): T[] {
  const ordered = [...rows].sort((a, b) => Date.parse(timeOf(a)) - Date.parse(timeOf(b)));
  for (const key of new Set(ordered.map(seriesOfRow).filter((s): s is SeriesInfo => !!s).map((s) => s.key))) {
    const idx = ordered.map((r, i) => (seriesOfRow(r)?.key === key ? i : -1)).filter((i) => i >= 0);
    const eps = idx.map((i) => ordered[i]!).sort((a, b) => seriesOfRow(a)!.day - seriesOfRow(b)!.day);
    idx.forEach((i, k) => (ordered[i] = eps[k]!));
  }
  return ordered;
}

// ---- Captions (docs/voice.md platform tailoring; the backfill-draft rules) -------------------------------------------

const HASHTAG_RE = /#[\p{L}\p{N}_]+/gu;

export function guessPillar(caption: string): string {
  if (/p\/l|\btrad(e|es|ing)\b|prop firm|nasdaq|\bict\b|#daytrading|liquidity|\bbos\b|\bsmt\b/i.test(caption)) return "trading";
  if (/meal|protein|full day of eating|macros/i.test(caption)) return "meal";
  if (/\brun(ning)?\b|blister|miles?\b/i.test(caption)) return "running";
  return "gym";
}

const DEFAULT_TAGS: Record<string, string[]> = {
  trading: ["#daytrading", "#nasdaq", "#ict", "#discipline", "#trading"],
  meal: ["#mealprep", "#highproteinmeals", "#fulldayofeating"],
  running: ["#running", "#discipline", "#collegefitness"],
  gym: ["#gym", "#gymbro", "#physique", "#hypertrophy"],
};

/** First non-empty line, hashtags and "Not financial advice." removed. */
export function firstCaptionLine(caption: string): string {
  const line = caption.split("\n").map((l) => l.replace(HASHTAG_RE, "").replace(/not financial advice\.?/i, "").trim()).find((l) => l.length > 0) ?? "";
  return line.replace(/\s+/g, " ");
}

/** His own hashtags first, then the pillar's defaults, at most `n`. */
export function catchupTags(caption: string, pillar: string, n: number): string {
  const own = [...new Set(caption.match(HASHTAG_RE) ?? [])].map((t) => t.toLowerCase());
  return [...new Set([...own, ...(DEFAULT_TAGS[pillar] ?? DEFAULT_TAGS.gym!)])].slice(0, n).join(" ");
}

/** YouTube titles are ≤ 60 chars; cut on a word boundary and keep his trailing "…". */
export function ytTitle(line: string): string {
  if (line.length <= 60) return line;
  const cut = line.slice(0, 59);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 59).trimEnd()}…`;
}

/** F28: trading words → trading; "Day N … profitable" → a trading series. Otherwise null (the creator sets it in Sort). */
export function guessCatchupVideoType(caption: string): { videoType: "trading" | null; tradingSeries: boolean } {
  const tradingSeries = /\bday\s*#?\s*\d{1,4}\b[\s\S]*\bprofitab/i.test(caption);
  return { videoType: tradingSeries || guessPillar(caption) === "trading" ? "trading" : null, tradingSeries };
}

/**
 * The media row's topic: the caption's first line without hashtags and @handles, with any part that names a place
 * dropped (`isPlaceFree` = the privacy lint, injected). null when nothing place-free is left.
 */
export function catchupTopic(caption: string, isPlaceFree: (text: string) => boolean): string | null {
  const line = firstCaptionLine(caption).replace(/(^|\s)@[\w.]{1,30}/gu, "$1").replace(/\s+/g, " ").trim();
  if (!line) return null;
  if (isPlaceFree(line)) return line.slice(0, 160);
  const kept = line.split(/\s*[,.;:!?|–—]\s*/u).map((p) => p.trim()).filter((p) => p && isPlaceFree(p));
  const out = kept.join(", ").trim();
  return out && isPlaceFree(out) ? out.slice(0, 160) : null;
}

export interface CatchupCaptions {
  youtube: { title: string; caption: string };
  tiktok: { caption: string };
}

/**
 * The IG caption adapted per platform (backfill-draft rules): YouTube title ≤ 60 chars + 3 hashtags, TikTok ≤ 5
 * hashtags (4 used), "Not financial advice." on trading. `line` = the place-free first line (catchupTopic); null →
 * empty captions ("needs a caption": the creator writes them).
 */
export function catchupCaptions(caption: string, line: string | null): CatchupCaptions {
  if (!line) return { youtube: { title: "", caption: "" }, tiktok: { caption: "" } };
  const pillar = guessPillar(caption);
  const nfa = pillar === "trading" ? " Not financial advice." : "";
  return {
    youtube: { title: ytTitle(line), caption: `${line}${nfa}\n\n${catchupTags(caption, pillar, 3)}` },
    tiktok: { caption: `${line}${nfa} ${catchupTags(caption, pillar, 4)}` },
  };
}

// ---- Classification -------------------------------------------------------------------------------------------------

export type IgAudioType = "MUSIC" | "ORIGINAL_SOUND";

/** One of the account's own reels as listed. The download link itself is never part of this (never stored). */
export interface IgReel {
  id: string;
  caption: string;
  timestamp: string; // ISO
  permalink: string;
  productType: string | null;
  /** media_audio_type; null = not returned (treated like MUSIC: the safe side). */
  audioType: IgAudioType | null;
  sharedToFeed: boolean | null;
  /** media_url was present in the listing. */
  hasFile: boolean;
}

export type CatchupFileClass = "fetchable" | "music-url" | "no-file";
export type CatchupClass = CatchupFileClass | "already-elsewhere" | "skip" | "check";
/**
 * Per platform: draft (TikTok/YouTube draft), inbox-draft (TikTok inbox draft: he adds the sound), posted (already
 * there), check (ambiguous match: never drafted), needs-file (no media_url), skip (rule), hold (a series episode
 * waiting for an earlier one), failed (apply-time: download / location / storage).
 */
export type PlatformPlan = "draft" | "inbox-draft" | "posted" | "check" | "needs-file" | "skip" | "hold" | "failed";

export interface ReelPlan {
  reel: IgReel;
  cls: CatchupClass;
  file: CatchupFileClass;
  series: SeriesInfo | null;
  videoType: "trading" | null;
  platforms: Record<CatchupTarget, { plan: PlatformPlan; reason: string; matchedId?: string }>;
  /** Why the whole reel is skipped / done (skip class only). */
  reason: string;
  /** The library clip an earlier run made from this reel: a missing platform is drafted from it (no new download). */
  mediaId?: string;
}

/** A reel an earlier run already turned into a library clip (media.ig_media_id), as the next run sees it. */
export interface CaughtUp {
  mediaId: string;
  /** 0019: the clip may still get a new pending post (role final, lifecycle new / ready / scheduled). */
  schedulable: boolean;
  lifecycle: string;
  /** Status of the clip's post on each platform (absent = never drafted there: e.g. it was waiting for an earlier episode). */
  items: Partial<Record<CatchupTarget, string>>;
}

/** fetchable = media_url + ORIGINAL_SOUND; music-url = media_url + MUSIC (or no audio type); no-file = no media_url. */
export function fileClassOf(r: Pick<IgReel, "hasFile" | "audioType">): CatchupFileClass {
  if (!r.hasFile) return "no-file";
  return r.audioType === "ORIGINAL_SOUND" ? "fetchable" : "music-url";
}

/** Trading posts older than this are skipped (dated market talk), except "Day N" series episodes (they always stay). */
export const CATCHUP_TRADING_MAX_AGE_DAYS = 30;

export interface ClassifyContext {
  now: Date;
  /** Reels an earlier run made a clip from (by IG id), with what is already on each platform. Done PER PLATFORM. */
  caughtUp: ReadonlyMap<string, CaughtUp>;
  /** Reels the creator excluded (settings.ig_catchup_exclude: ids or permalink shortcodes). */
  excluded: ReadonlySet<string>;
  /** Reels the app itself published (their clip is in the library already: Add to calendar). */
  appPosted: ReadonlySet<string>;
  /** Already-elsewhere verdicts per platform (verdictElsewhere). */
  verdicts: Record<CatchupTarget, { verdict: Verdict; id?: string; reason: string }>;
  /**
   * settings.ig_catchup_music_inbox (default off). The rule (docs/backfill.md, 2026-12-01) downloads ORIGINAL_SOUND
   * reels only, so a MUSIC reel's TikTok copy needs his own export ("needs your file"). On: the MUSIC reel's file is
   * downloaded too and goes to TikTok as an inbox draft (he adds the sound in the app). YouTube never gets music.
   */
  musicInbox?: boolean;
}

/** The permalink's shortcode (".../reel/<code>/"), for exclusions written by hand. */
export function igShortcode(permalink: string): string | null {
  return /instagram\.com\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/.exec(permalink)?.[1] ?? null;
}

export function classifyReel(reel: IgReel, ctx: ClassifyContext): ReelPlan {
  const series = seriesOf(reel.caption);
  const { videoType } = guessCatchupVideoType(reel.caption);
  const file = fileClassOf(reel);
  const none = (plan: PlatformPlan, reason: string) => ({ youtube: { plan, reason }, tiktok: { plan, reason } });
  const skip = (reason: string): ReelPlan => ({ reel, cls: "skip", file, series, videoType, platforms: none("skip", reason), reason });
  const code = igShortcode(reel.permalink);
  const cu = ctx.caughtUp.get(reel.id);
  if (ctx.excluded.has(reel.id) || (code && ctx.excluded.has(code))) return skip("excluded by you");
  if (ctx.appPosted.has(reel.id)) return skip("posted by the app: the clip is in your library (use Add to calendar)");
  const ageDays = (ctx.now.getTime() - Date.parse(reel.timestamp)) / CATCHUP_DAY_MS;
  if (videoType === "trading" && !series && ageDays > CATCHUP_TRADING_MAX_AGE_DAYS) return skip(`trading, older than ${CATCHUP_TRADING_MAX_AGE_DAYS} days`);

  const platforms = {} as ReelPlan["platforms"];
  // A clip made earlier has its file already; only the audio rule still applies to it.
  const fileNow: CatchupFileClass = cu && file === "no-file" ? (reel.audioType === "ORIGINAL_SOUND" ? "fetchable" : "music-url") : file;
  for (const t of CATCHUP_TARGETS) {
    const v = ctx.verdicts[t];
    const had = cu?.items[t];
    // Done per platform: a post of the clip exists there (drafted earlier, or added by hand). A rejected one = his call.
    if (had) platforms[t] = had === "rejected" ? { plan: "skip", reason: "you rejected its post" } : { plan: "posted", reason: "drafted earlier" };
    else if (v.verdict === "posted") platforms[t] = { plan: "posted", reason: v.reason, ...(v.id ? { matchedId: v.id } : {}) };
    else if (v.verdict === "check") platforms[t] = { plan: "check", reason: v.reason, ...(v.id ? { matchedId: v.id } : {}) };
    // Never drafted here yet (it was waiting, or had no slot): only while the clip can still be scheduled (0019).
    else if (cu && !cu.schedulable) platforms[t] = { plan: "check", reason: `the clip is ${cu.lifecycle} now: add it to ${t} by hand if you still want it` };
    else if (fileNow === "no-file") platforms[t] = { plan: "needs-file", reason: "Instagram gives no file for it (licensed audio or flagged)" };
    else if (fileNow === "music-url")
      platforms[t] =
        t === "youtube"
          ? { plan: "skip", reason: "music: not uploaded to YouTube (Content ID)" }
          : ctx.musicInbox
            ? { plan: "inbox-draft", reason: "music: TikTok inbox draft, add the sound in the app" }
            : { plan: "needs-file", reason: "music: only original-sound reels are downloaded; upload your export (TikTok inbox draft)" };
    else platforms[t] = { plan: "draft", reason: v.reason };
  }
  if (cu) {
    const open = CATCHUP_TARGETS.some((t) => ["draft", "inbox-draft", "check", "needs-file"].includes(platforms[t].plan));
    if (!open) return { ...skip("caught up earlier"), file: fileNow, mediaId: cu.mediaId };
    return { reel, cls: classOf(fileNow, platforms), file: fileNow, series, videoType, platforms, reason: "", mediaId: cu.mediaId };
  }
  return { reel, cls: classOf(file, platforms), file, series, videoType, platforms, reason: "" };
}

/** The reel's overall class from its per-platform plans. */
export function classOf(file: CatchupFileClass, platforms: ReelPlan["platforms"]): CatchupClass {
  const plans = CATCHUP_TARGETS.map((t) => platforms[t].plan);
  if (plans.some((p) => p === "draft" || p === "inbox-draft")) return file;
  if (plans.some((p) => p === "needs-file")) return file === "music-url" ? "music-url" : "no-file";
  if (plans.some((p) => p === "check" || p === "hold" || p === "failed")) return "check";
  if (plans.some((p) => p === "posted")) return "already-elsewhere";
  return "skip";
}

/** Plans that stop the later episodes of a series on that platform (the series goes strictly in day order). */
const SERIES_BLOCKERS = new Set<PlatformPlan>(["check", "needs-file", "hold", "failed"]);

/**
 * Series rule (docs/backfill.md): on a platform that's behind, a series posts strictly in order. Once an episode
 * can't be drafted on a platform (check / needs your file / failed), every LATER episode's draft there waits ("hold").
 * Plans are changed in place and returned (the class is recomputed).
 */
export function holdSeriesGaps(plans: ReelPlan[]): ReelPlan[] {
  for (const t of CATCHUP_TARGETS) {
    const bySeries = new Map<string, ReelPlan[]>();
    for (const p of plans) if (p.series && p.cls !== "skip") (bySeries.get(p.series.key) ?? bySeries.set(p.series.key, []).get(p.series.key)!).push(p);
    for (const eps of bySeries.values()) {
      eps.sort((a, b) => a.series!.day - b.series!.day);
      let blocker: number | null = null;
      for (const p of eps) {
        const cur = p.platforms[t];
        if (blocker !== null && (cur.plan === "draft" || cur.plan === "inbox-draft")) {
          p.platforms[t] = { plan: "hold", reason: `waits for Day ${blocker} on ${t}` };
          p.cls = classOf(p.file, p.platforms);
        } else if (blocker === null && SERIES_BLOCKERS.has(cur.plan)) blocker = p.series!.day;
      }
    }
  }
  return plans;
}

// ---- Pace + slots ----------------------------------------------------------------------------------------------------

/**
 * Catch-up pace (docs/backfill.md; F29 for TikTok): at most this many catch-up posts per creator-local day per
 * platform, on top of the cadence caps (which still hold for everything). TikTok inbox drafts ≤ 3/day keeps
 * pending drafts under TikTok's 5 per 24 h.
 */
export const CATCHUP_PACE = { youtube: 3, tiktok: 2, tiktokInboxDrafts: 3 } as const;
/** Drafts start at least this far ahead, so there is time to approve them. */
export const CATCHUP_LEAD_MS = 2 * 3_600_000;
/** How far ahead the planner looks for a free slot. */
export const CATCHUP_HORIZON_DAYS = 180;

export interface CatchupExistingPost {
  platform: Platform;
  scheduledFor: string;
  /** origin 'ig-catchup': counts toward the catch-up pace and moves the per-platform cursor. */
  catchup?: boolean;
  /** A TikTok inbox draft (any origin): counts toward the ≤ 3/day inbox drafts. */
  inboxDraft?: boolean;
}

export interface CatchupPlannerInput {
  cadence: CadenceSettings;
  timeZone: string;
  now: Date;
  existing: readonly CatchupExistingPost[];
  pace?: { youtube: number; tiktok: number; tiktokInboxDrafts: number };
  leadMs?: number;
  horizonDays?: number;
}

export interface CatchupPlanner {
  /** The next open slot (ISO) for a catch-up post on `platform`, or null within the horizon; the slot is then taken. */
  pick(platform: CatchupTarget, o?: { inboxDraft?: boolean }): string | null;
}

/**
 * Next open slots per platform for catch-up drafts: the add-to-calendar picker's rules (assignSlots, sameDay: grid then
 * flex times, the cadence caps and min gap against every existing post) plus the catch-up pace per local day and a
 * monotonic cursor per platform (each pick is after the previous catch-up post there, across runs too), so the posting
 * order is exactly the queue order (oldest first, series in day order).
 */
export function createCatchupPlanner(i: CatchupPlannerInput): CatchupPlanner {
  const pace = i.pace ?? CATCHUP_PACE;
  const existing: ExistingPost[] = i.existing.map((e) => ({ platform: e.platform, scheduledFor: e.scheduledFor }));
  const perDay = new Map<string, number>();
  const inboxPerDay = new Map<string, number>();
  const cursor = new Map<CatchupTarget, number>();
  const start = i.now.getTime() + (i.leadMs ?? CATCHUP_LEAD_MS);
  const horizon = i.horizonDays ?? CATCHUP_HORIZON_DAYS;
  const dayOf = (iso: string) => localDate(new Date(iso), i.timeZone);
  for (const e of i.existing) {
    if (e.catchup) {
      const k = `${e.platform}|${dayOf(e.scheduledFor)}`;
      perDay.set(k, (perDay.get(k) ?? 0) + 1);
      if (e.platform === "youtube" || e.platform === "tiktok") cursor.set(e.platform, Math.max(cursor.get(e.platform) ?? 0, Date.parse(e.scheduledFor)));
    }
    if (e.inboxDraft) inboxPerDay.set(dayOf(e.scheduledFor), (inboxPerDay.get(dayOf(e.scheduledFor)) ?? 0) + 1);
  }
  return {
    pick(platform, o = {}) {
      const notBefore = Math.max(start, (cursor.get(platform) ?? 0) + 1);
      const firstDay = localDate(new Date(notBefore), i.timeZone);
      const limit = platform === "youtube" ? pace.youtube : pace.tiktok;
      for (let d = 0; d < horizon; d++) {
        const date = addCalendarDays(firstDay, d);
        if ((perDay.get(`${platform}|${date}`) ?? 0) >= limit) continue;
        if (o.inboxDraft && (inboxPerDay.get(date) ?? 0) >= pace.tiktokInboxDrafts) continue;
        const from = Math.max(notBefore, localToUtc(date, "00:00", i.timeZone).getTime());
        const to = localToUtc(addCalendarDays(date, 1), "00:00", i.timeZone).getTime();
        if (to <= from) continue;
        const res = assignSlots({
          weekStart: date,
          days: 1,
          items: [{ key: "catchup", platforms: [platform], window: { notBefore: new Date(from).toISOString(), notAfter: new Date(to).toISOString() }, sameDay: true }],
          cadence: i.cadence,
          timeZone: i.timeZone,
          existing,
          now: new Date(from - 1),
        });
        const at = res.assignments.find((a) => a.platform === platform)?.scheduledFor;
        if (!at) continue;
        existing.push({ platform, scheduledFor: at });
        perDay.set(`${platform}|${date}`, (perDay.get(`${platform}|${date}`) ?? 0) + 1);
        if (o.inboxDraft) inboxPerDay.set(date, (inboxPerDay.get(date) ?? 0) + 1);
        cursor.set(platform, Date.parse(at));
        return at;
      }
      return null;
    },
  };
}

/** The creator-local Monday (YYYY-MM-DD) of an instant: the week a catch-up batch holds. */
export function catchupWeekOf(iso: string, timeZone: string): string {
  const d = localDate(new Date(iso), timeZone);
  return addCalendarDays(d, -weekdayIndex(d));
}
