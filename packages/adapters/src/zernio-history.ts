import type { TargetPost } from "@autopilot/core";
import type { FetchLike } from "./http.js";

/**
 * TikTok post history via Zernio, read-only (moved from scripts/skills/backfill.ts so the worker's Instagram catch-up
 * (F28) uses the same listing). Three sources, merged:
 *   1. synced history: posts made outside Zernio too (the TikTok app), ~12 months (GET /v1/posts source=external);
 *   2. live: the 25 most recent posts straight from TikTok (catches what the sync hasn't picked up);
 *   3. Zernio's own queue: scheduled / held / draft posts not on TikTok yet (failed ones dropped).
 * When the synced history can't be read and the live list is full, `coverageFrom` = the oldest live post: anything
 * older can't be compared, so the caller treats it as "check". `ok` false = nothing could be read at all.
 */
export interface ZernioHistoryConfig {
  apiKey: string;
  accountId: string;
  fetch: FetchLike;
  baseUrl?: string;
  maxPages?: number;
}

export interface ZernioHistory {
  posts: TargetPost[];
  coverageFrom?: string;
  notes: string[];
  ok: boolean;
}

/** Error text without echoing URLs (they can carry ids) or bodies. */
const why = (r: { status: number; body: any }) => `HTTP ${r.status}${r.body?.error?.message ? ` ${String(r.body.error.message).slice(0, 80)}` : ""}`;

export async function fetchZernioTikTokHistory(cfg: ZernioHistoryConfig): Promise<ZernioHistory> {
  const base = cfg.baseUrl ?? "https://zernio.com/api/v1";
  const maxPages = cfg.maxPages ?? 20;
  const auth = { Authorization: `Bearer ${cfg.apiKey}` };
  const acc = encodeURIComponent(cfg.accountId);
  const get = async (url: string): Promise<{ status: number; body: any }> => {
    try {
      const res = await cfg.fetch(url, { headers: auth, signal: AbortSignal.timeout(30_000) });
      let body: any = null;
      try {
        body = await res.json();
      } catch {
        /* non-JSON */
      }
      return { status: res.status, body };
    } catch (err) {
      return { status: 0, body: { error: { message: `network error or timeout (${(err as Error)?.name ?? "error"})` } } };
    }
  };
  const posts: TargetPost[] = [];
  const notes: string[] = [];
  const pick = (p: any) => p.platforms?.find((x: any) => x.platform === "tiktok") ?? p.platforms?.[0] ?? {};
  let coverageFrom: string | undefined;

  // 1. Synced history.
  let externalOk = true;
  for (let page = 1; page <= maxPages; page++) {
    const r = await get(`${base}/posts?source=external&accountId=${acc}&page=${page}&limit=50`);
    if (r.status !== 200) {
      externalOk = false;
      notes.push(`external history: ${why(r)}`);
      break;
    }
    const rows: any[] = r.body?.posts ?? [];
    for (const p of rows) posts.push({ id: pick(p).platformPostId ?? p._id, text: p.content ?? "", timestamp: pick(p).publishedAt ?? p.createdAt, via: "platform" });
    if (rows.length < 50) break;
  }
  // 2. Live.
  let liveOk = false;
  const live = await get(`${base}/accounts/${acc}/posts`);
  if (live.status === 200) {
    liveOk = true;
    const rows: any[] = live.body?.posts ?? [];
    for (const p of rows) posts.push({ id: p.id, text: p.message ?? "", timestamp: p.createdTime, via: "platform" });
    if (!externalOk && rows.length >= 25) {
      const oldest = rows.map((p) => p.createdTime).sort()[0];
      notes.push(`only the 25 most recent TikToks were listed; IG reels before ${String(oldest).slice(0, 10)} are "check"`);
      coverageFrom = oldest;
    }
  } else notes.push(`live list: ${why(live)}`);
  // 3. Zernio's own queue.
  for (let page = 1; page <= maxPages; page++) {
    const r = await get(`${base}/posts?accountId=${acc}&page=${page}&limit=50&view=summary`);
    if (r.status !== 200) {
      notes.push(`zernio queue: ${why(r)}`);
      break;
    }
    const rows: any[] = r.body?.posts ?? [];
    for (const p of rows) {
      if (p.status === "failed" || pick(p).status === "failed") continue;
      posts.push({ id: p._id, text: p.content ?? "", timestamp: p.scheduledFor ?? p.createdAt, via: "zernio-queue" });
    }
    if (rows.length < 50) break;
  }
  // A row without a time is kept (as ""): it is still compared by text, never silently dropped.
  return { posts: posts.map((p) => ({ ...p, timestamp: typeof p.timestamp === "string" ? p.timestamp : "" })), ...(coverageFrom ? { coverageFrom } : {}), notes, ok: externalOk || liveOk };
}
