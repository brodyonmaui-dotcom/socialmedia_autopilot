import { createWriteStream, rmSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IgAudioType, IgReel } from "@autopilot/core";
import type { FetchLike } from "./http.js";

/**
 * F28 Instagram catch-up: the account's OWN reels, read-only (Graph API, Facebook Login, the scopes we already hold:
 * instagram_basic, pages_read_engagement, business_management; research.md 2026-12-01).
 *
 *   GET /{ig-user-id}/media?fields=<IG_CATCHUP_FIELDS>&limit=50   newest first, `after` cursor, back to `since`
 *
 * `media_url` is requested here and nowhere else in the app. It is kept in memory only (OwnReel.mediaUrl), used for
 * ONE download in the same run (downloadMediaUrl → a temp file the caller deletes) and then dropped: never stored,
 * never logged, never printed. Instagram omits it for reels with copyrighted / licensed audio (including the IG audio
 * library) or flagged ones, even for the owner; `media_audio_type` is MUSIC | ORIGINAL_SOUND.
 * Throttling: the same Graph codes the account source handles (HTTP 429, codes 4/17/32/613/80002) end the listing
 * with what was read; a per-run request cap does the same. Network errors and timeouts are retried (bounded).
 */
export const IG_CATCHUP_FIELDS = "id,caption,media_type,media_product_type,media_audio_type,is_shared_to_feed,timestamp,permalink,thumbnail_url,media_url";
const FIELDS_WITHOUT_AUDIO = IG_CATCHUP_FIELDS.replace("media_audio_type,", "");
export const IG_CATCHUP_PAGE_SIZE = 50;
/** Per-run cap: 120 days of a busy account is ~4 pages; this leaves room without nearing Graph's hourly budget. */
export const IG_CATCHUP_MAX_REQUESTS = 30;
export const IG_CATCHUP_LOOKBACK_DAYS = 120;
/** Graph throttling codes (same set as packages/analytics instagram-account.ts). */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80002]);

/** One own reel plus its download link for THIS run only. */
export interface OwnReel extends IgReel {
  /** In memory only: never stored, logged or printed. null = Instagram gave no file. */
  mediaUrl: string | null;
}

export interface OwnReelsResult {
  reels: OwnReel[];
  requests: number;
  /** null = read back to `since` (or the last page). */
  stoppedBy: null | "rate-limit" | "budget" | "error";
  /** Plain words, never a URL or a token. */
  error: string | null;
  /** false = Graph refused `media_audio_type` (unknown field), so every reel's audio type is unknown (treated as music). */
  audioField: boolean;
}

export interface OwnReelsConfig {
  accessToken: string;
  igUserId: string;
  fetch: FetchLike;
  since: Date;
  graphVersion?: string;
  baseUrl?: string;
  maxRequests?: number;
  /** Retries per request after a network error / timeout / 5xx (default 2). */
  retries?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Graph error code / message (message cut to 120 chars; Graph messages carry no token). */
function graphError(body: unknown): { code: number | null; message: string } {
  const e = isObj(body) && isObj(body.error) ? body.error : {};
  return { code: typeof e.code === "number" ? e.code : null, message: typeof e.message === "string" ? e.message.slice(0, 120) : "" };
}

/** One list item → an OwnReel, or null (not a reel / unusable). */
export function parseOwnReel(item: unknown): OwnReel | null {
  if (!isObj(item)) return null;
  const id = typeof item.id === "string" && /^\d+$/.test(item.id) ? item.id : null;
  const permalink = typeof item.permalink === "string" && /^https:\/\/(www\.)?instagram\.com\//.test(item.permalink) ? item.permalink : null;
  const t = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : NaN;
  if (!id || !permalink || !Number.isFinite(t)) return null;
  const product = typeof item.media_product_type === "string" ? item.media_product_type.toUpperCase() : null;
  if (product !== "REELS") return null;
  const audio = item.media_audio_type === "MUSIC" || item.media_audio_type === "ORIGINAL_SOUND" ? (item.media_audio_type as IgAudioType) : null;
  const url = typeof item.media_url === "string" && /^https:\/\//.test(item.media_url) ? item.media_url : null;
  return {
    id,
    caption: typeof item.caption === "string" ? item.caption : "",
    timestamp: new Date(t).toISOString(),
    permalink,
    productType: product,
    audioType: audio,
    sharedToFeed: typeof item.is_shared_to_feed === "boolean" ? item.is_shared_to_feed : null,
    hasFile: url !== null,
    mediaUrl: url,
  };
}

class Throttled extends Error {}

/**
 * Pages through the account's media newest first until `since`, keeping REELS. Never throws for an API answer:
 * a rate limit / the request cap / an error ends the listing with what was read (stoppedBy says which).
 */
export async function listOwnReels(cfg: OwnReelsConfig): Promise<OwnReelsResult> {
  if (!/^\d+$/.test(cfg.igUserId)) throw new Error("instagram user id must be numeric");
  const base = `${cfg.baseUrl ?? "https://graph.facebook.com"}/${cfg.graphVersion ?? "v25.0"}`;
  const max = cfg.maxRequests ?? IG_CATCHUP_MAX_REQUESTS;
  const retries = cfg.retries ?? 2;
  const sleep = cfg.sleep ?? defaultSleep;
  const out: OwnReelsResult = { reels: [], requests: 0, stoppedBy: null, error: null, audioField: true };
  const cutoff = cfg.since.getTime();

  const get = async (url: string): Promise<{ status: number; body: unknown }> => {
    for (let attempt = 0; ; attempt++) {
      if (out.requests >= max) throw Object.assign(new Error(`request cap of ${max} reached`), { budget: true });
      out.requests++;
      try {
        const res = await cfg.fetch(url, { headers: { Authorization: `Bearer ${cfg.accessToken}` }, signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000) });
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        if (res.status >= 500 && attempt < retries) {
          await sleep(1000 * 3 ** attempt);
          continue;
        }
        return { status: res.status, body };
      } catch (err) {
        // A network error or timeout on a read: nothing changed anywhere, so a bounded retry is safe.
        if (attempt < retries) {
          await sleep(1000 * 3 ** attempt);
          continue;
        }
        throw Object.assign(new Error(`network error or timeout (${(err as Error)?.name ?? "error"}) after ${retries + 1} tries`), { network: true });
      }
    }
  };

  try {
    let after: string | null = null;
    let fields = IG_CATCHUP_FIELDS;
    for (let page = 0; ; page++) {
      const url: string = `${base}/${cfg.igUserId}/media?fields=${fields}&limit=${IG_CATCHUP_PAGE_SIZE}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
      const r = await get(url);
      if (r.status !== 200) {
        const e = graphError(r.body);
        if (r.status === 429 || (e.code !== null && RATE_LIMIT_CODES.has(e.code))) throw new Throttled(`rate limited (HTTP ${r.status}${e.code !== null ? ` code ${e.code}` : ""})`);
        // An unknown field (#100) on the first page: maybe this Graph version has no media_audio_type. Once, without it.
        if (page === 0 && e.code === 100 && fields === IG_CATCHUP_FIELDS && /media_audio_type/i.test(e.message)) {
          fields = FIELDS_WITHOUT_AUDIO;
          out.audioField = false;
          page = -1;
          continue;
        }
        throw new Error(`HTTP ${r.status}${e.code !== null ? ` code ${e.code}` : ""}${e.message ? ` ${e.message}` : ""}`);
      }
      const body = isObj(r.body) ? r.body : {};
      const data: unknown[] = Array.isArray(body.data) ? body.data : [];
      // Newest first, but not strictly (a pinned reel sits on top whatever its age): read the whole page, keep what is
      // new enough, and stop only after a page where nothing was (bounded by the request cap either way).
      let newer = 0;
      for (const raw of data) {
        const t = isObj(raw) && typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
        if (!Number.isFinite(t) || t < cutoff) continue;
        newer++;
        const reel = parseOwnReel(raw);
        if (reel) out.reels.push(reel);
      }
      const paging = isObj(body.paging) ? body.paging : {};
      const cursors = isObj(paging.cursors) ? paging.cursors : {};
      const next = typeof cursors.after === "string" && cursors.after && typeof paging.next === "string" ? cursors.after : null;
      if (!next || data.length === 0 || newer === 0) break;
      after = next;
    }
  } catch (err) {
    out.stoppedBy = err instanceof Throttled ? "rate-limit" : (err as { budget?: boolean }).budget ? "budget" : "error";
    out.error = (err as Error)?.message ?? "error";
  }
  return out;
}

// ---- Download (same run, temp file, link dropped) ------------------------------------------------------------------

/** The download's outcome is unknown (timeout, connection cut, short body): the partial file is deleted; try again next run. */
export class DownloadUnknownError extends Error {
  override readonly name = "DownloadUnknownError";
}
/** Instagram refused the file (expired link, gone, not a video, too big): not retried in this run. */
export class DownloadRefusedError extends Error {
  override readonly name = "DownloadRefusedError";
}

/** Reels are ≤ 3 min; anything bigger than this is not a reel file. */
export const IG_DOWNLOAD_MAX_BYTES = 1_000_000_000;

export interface DownloadOptions {
  fetch: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  /** Retries after a network error / timeout / 5xx / short body (default 2). */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Streams `url` (an own reel's media_url) to `toPath`. Never logs or returns the URL. On ANY failure the partial file
 * is removed. Network errors and timeouts are "unknown" (bounded retries, then DownloadUnknownError); a 4xx or a
 * non-video answer is DownloadRefusedError.
 */
export async function downloadMediaUrl(url: string, toPath: string, o: DownloadOptions): Promise<{ bytes: number; contentType: string | null }> {
  const retries = o.retries ?? 2;
  const max = o.maxBytes ?? IG_DOWNLOAD_MAX_BYTES;
  const sleep = o.sleep ?? defaultSleep;
  let last: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(1000 * 3 ** (attempt - 1));
    try {
      const res = await o.fetch(url, { signal: AbortSignal.timeout(o.timeoutMs ?? 120_000) });
      if (res.status >= 500) {
        last = new DownloadUnknownError(`the file server answered HTTP ${res.status}`);
        await res.body?.cancel().catch(() => {});
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new DownloadRefusedError(`Instagram refused the file (HTTP ${res.status}; the link may have expired)`);
      }
      const type = res.headers.get("content-type");
      if (type && !/^(video\/|application\/octet-stream|binary\/octet-stream)/i.test(type)) {
        await res.body?.cancel().catch(() => {});
        throw new DownloadRefusedError(`not a video file (${type.split(";")[0]!.slice(0, 40)})`);
      }
      const declared = Number(res.headers.get("content-length") ?? NaN);
      if (Number.isFinite(declared) && declared > max) {
        await res.body?.cancel().catch(() => {});
        throw new DownloadRefusedError(`file too big (${Math.round(declared / 1e6)} MB)`);
      }
      if (!res.body) throw new DownloadUnknownError("empty response body");
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > max) cb(new DownloadRefusedError(`file too big (over ${Math.round(max / 1e6)} MB)`));
          else cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream), counter, createWriteStream(toPath));
      if (bytes === 0) throw new DownloadUnknownError("empty file");
      if (Number.isFinite(declared) && declared !== bytes) throw new DownloadUnknownError(`short file (${bytes} of ${declared} bytes)`);
      return { bytes, contentType: type };
    } catch (err) {
      rmSync(toPath, { force: true });
      if (err instanceof DownloadRefusedError) throw err;
      last = err instanceof DownloadUnknownError ? err : new DownloadUnknownError(`network error or timeout (${(err as Error)?.name ?? "error"})`);
    }
  }
  rmSync(toPath, { force: true });
  throw last ?? new DownloadUnknownError("download failed");
}
