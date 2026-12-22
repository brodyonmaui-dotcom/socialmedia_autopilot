import { getJson, type FetchLike } from "./http.js";

/**
 * What became of posts handed to Zernio (TikTok), read-only: one GET per page of the same list zernio-history.ts reads
 * (`GET /v1/posts?accountId=…&view=summary`), nothing is ever sent, moved or retried. Zernio accepting a scheduled post
 * says nothing about the later publish, so the worker asks afterwards (tiktok-verify.ts).
 *
 * Statuses and fields: the types in Zernio's own npm package @zernio/node 0.4.305 (read 2026-12-22, research.md). A
 * target is pending, processing, uploading, published, failed or cancelled; a summary row carries `errorMessage`.
 * Everything but "published" and "failed" is "unknown" here, with the word kept. Not exercised live.
 */
export type ZernioPostState = { state: "published"; url?: string } | { state: "failed"; reason?: string } | { state: "unknown"; status?: string };

export interface ZernioStatusConfig {
  apiKey: string;
  accountId: string;
  fetch?: FetchLike;
  baseUrl?: string;
}

const PAGE = 50;
const MAX_PAGES = 5;
const TIMEOUT_MS = 30_000;
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Only a link to tiktok.com is worth keeping. */
function tiktokUrl(v: unknown): string | undefined {
  const s = text(v);
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && /(^|\.)tiktok\.com$/.test(u.hostname) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** One row of the list → its state (pure). */
export function zernioPostState(post: any): ZernioPostState {
  const plat = post?.platforms?.find?.((x: any) => x?.platform === "tiktok") ?? post?.platforms?.[0] ?? {};
  const status = text(plat.status) ?? text(post?.status);
  if (status === "published") {
    const url = tiktokUrl(plat.platformPostUrl);
    return { state: "published", ...(url ? { url } : {}) };
  }
  if (status === "failed" || post?.status === "failed") {
    const reason = text(plat.errorMessage) ?? text(plat.reason) ?? text(plat.error);
    return { state: "failed", ...(reason ? { reason } : {}) };
  }
  return { state: "unknown", ...(status ? { status } : {}) };
}

/** The state of each of these Zernio post ids. Ids that weren't found are absent. Throws when the list can't be read. */
export async function fetchZernioPostStates(cfg: ZernioStatusConfig, ids: readonly string[]): Promise<Map<string, ZernioPostState>> {
  const fetchImpl = cfg.fetch ?? ((url, init) => fetch(url, init));
  const base = cfg.baseUrl ?? "https://zernio.com/api/v1";
  const want = new Set(ids);
  const out = new Map<string, ZernioPostState>();
  for (let page = 1; page <= MAX_PAGES && out.size < want.size; page++) {
    const url = `${base}/posts?accountId=${encodeURIComponent(cfg.accountId)}&page=${page}&limit=${PAGE}&view=summary`;
    const r = await getJson<{ posts?: any[] }>(fetchImpl, url, { headers: { Authorization: `Bearer ${cfg.apiKey}` } }, AbortSignal.timeout(TIMEOUT_MS));
    if (r.status !== 200) throw new Error(`zernio posts list: HTTP ${r.status}`);
    const rows = Array.isArray(r.body?.posts) ? r.body.posts : [];
    for (const p of rows) {
      const id = p?._id ?? p?.id;
      if (typeof id === "string" && want.has(id)) out.set(id, zernioPostState(p));
    }
    if (rows.length < PAGE) break;
  }
  return out;
}
