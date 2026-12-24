import { NonRetryableError } from "@autopilot/core";
import type { CommentSource, InboundComment } from "@autopilot/engagement";
import { assertNoLocationFields, getJson, PlatformRequestError, redactToken, type FetchLike } from "../http.js";
import { refreshAccessToken } from "../youtube.js";
import { commentCursorSince, MAX_COMMENT_PAGES, moreSince } from "./instagram.js";

export interface YouTubeCommentsConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Our channel id: `authorChannelId.value === channelId` marks our own comments. Missing → looked up at the first read, and again at the next one if that fails. */
  channelId?: string;
  fetch?: FetchLike;
  /** comments.insert needs the youtube.force-ssl scope, which we probably don't have (research.md YouTube "Comments"). Default false. */
  canReply?: boolean;
  /** comments.setModerationStatus needs youtube.force-ssl too. Default false. */
  canModerate?: boolean;
}

export type YouTubeCommentSource = CommentSource & { readonly capabilities: { reply: boolean; hide: boolean } };

interface YtError {
  error?: { code?: number; message?: string; errors?: Array<{ reason?: string; message?: string }> };
}
interface YtCommentSnippet {
  videoId?: string;
  parentId?: string;
  textDisplay?: string;
  textOriginal?: string;
  authorDisplayName?: string;
  authorChannelId?: { value?: string };
  publishedAt?: string;
}
interface YtComment {
  id: string;
  snippet?: YtCommentSnippet;
}
interface YtThread {
  id: string;
  snippet?: { videoId?: string; channelId?: string; topLevelComment?: YtComment; totalReplyCount?: number };
  replies?: { comments?: YtComment[] };
}
interface YtList<T> extends YtError {
  items?: T[];
  nextPageToken?: string;
}

const API = "https://www.googleapis.com/youtube/v3";
/** Shown in the Inbox / Platforms page when a YouTube reply waits because replies are off. */
export const YT_REPLIES_OFF = "YouTube replies are switched off on the server (YT_COMMENT_REPLIES=1 needed)";

function toIso(ts: string | undefined): string {
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date(0).toISOString();
}

export interface YouTubeChannelLookupConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch?: FetchLike;
}

/** One lookup per refresh token per process (F20 B). Only successes are cached. */
const channelIdCache = new Map<string, Promise<string>>();

/** Test helper: forget cached channel ids. */
export function clearYouTubeChannelIdCache(): void {
  channelIdCache.clear();
}

/**
 * Our channel id from `channels.list?part=id&mine=true` (1 quota unit, youtube.readonly) with the
 * existing OAuth refresh flow, for when YT_CHANNEL_ID isn't set. Cached for the process. Throws with a
 * redacted message when the token or the call fails, or no channel comes back.
 */
export async function resolveYouTubeChannelId(cfg: YouTubeChannelLookupConfig, signal?: AbortSignal): Promise<string> {
  const cached = channelIdCache.get(cfg.refreshToken);
  if (cached) return cached;
  const p = (async () => {
    const fetchImpl = cfg.fetch ?? ((url, init) => fetch(url, init));
    const access = await refreshAccessToken({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: cfg.refreshToken, fetch: fetchImpl }, signal);
    const r = await getJson<YtList<{ id?: string }>>(fetchImpl, `${API}/channels?part=id&mine=true`, { headers: { Authorization: `Bearer ${access}` } }, signal);
    if (r.status >= 300 || r.body.error) {
      const msg = `youtube channels.list failed: HTTP ${r.status} ${r.body.error?.message ?? ""}`.trim();
      throw new PlatformRequestError("youtube", r.status, r.body, redactToken(msg).split(access).join("***"));
    }
    const id = r.body.items?.[0]?.id;
    if (!id) throw new NonRetryableError("youtube channels.list: no channel for this account");
    return id;
  })();
  channelIdCache.set(cfg.refreshToken, p);
  p.catch(() => channelIdCache.delete(cfg.refreshToken));
  return p;
}

/**
 * YouTube comments via Data API v3. Reads cost 1 unit and work with youtube.readonly; reply and hide
 * (50 units each, youtube.force-ssl) exist only when enabled in config, so with the defaults the
 * methods are undefined and the send gate reports "no-capability". Never deletes.
 */
export function createYouTubeCommentSource(cfg: YouTubeCommentsConfig): YouTubeCommentSource {
  const fetchImpl = cfg.fetch ?? ((url, init) => fetch(url, init));
  const canReply = cfg.canReply ?? false;
  const canModerate = cfg.canModerate ?? false;
  let channelId = cfg.channelId;

  /** Before every read: without it our own replies would look like someone else's (and could be sent twice). */
  async function ownChannel(signal?: AbortSignal): Promise<string> {
    return (channelId ??= await resolveYouTubeChannelId({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: cfg.refreshToken, ...(cfg.fetch ? { fetch: cfg.fetch } : {}) }, signal));
  }

  async function token(signal?: AbortSignal): Promise<string> {
    return refreshAccessToken({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: cfg.refreshToken, fetch: fetchImpl }, signal);
  }

  function fail(what: string, status: number, body: YtError, access: string): never {
    const reasons = (body.error?.errors ?? []).map((e) => e.reason ?? "").filter(Boolean);
    const raw = `youtube ${what} failed: HTTP ${status} ${body.error?.message ?? JSON.stringify(body).slice(0, 300)}${reasons.length ? ` (${reasons.join(",")})` : ""}`;
    const msg = redactToken(raw).split(access).join("***");
    // Missing scope / disabled comments: no retry fixes these.
    const permanent = (status === 401 || status === 403) && reasons.some((r) => /insufficientPermissions|forbidden|commentsDisabled|ineligibleAccount/i.test(r));
    if (permanent || /insufficient.*scope/i.test(body.error?.message ?? "")) throw new NonRetryableError(msg);
    throw new PlatformRequestError("youtube", status, body, msg);
  }

  async function call<T extends YtError>(what: string, url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    const access = await token(signal);
    const r = await getJson<T>(fetchImpl, url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${access}` } }, signal);
    if (r.status >= 300 || r.body.error) fail(what, r.status, r.body, access);
    return r.body;
  }

  const isOurs = (c: YtComment): boolean => channelId !== undefined && c.snippet?.authorChannelId?.value === channelId;
  const own = (cs: YtComment[]) => cs.filter(isOurs).map((c) => ({ platformCommentId: c.id, text: c.snippet?.textOriginal ?? c.snippet?.textDisplay ?? "", createdAt: toIso(c.snippet?.publishedAt) }));

  function toInbound(c: YtComment, videoId: string, parentId: string | undefined, ownReplies: InboundComment["ownRepliesInThread"]): InboundComment {
    const s = c.snippet ?? {};
    return {
      platform: "youtube",
      platformCommentId: c.id,
      platformMediaId: videoId,
      ...(parentId ? { parentId } : {}),
      authorId: s.authorChannelId?.value ?? null,
      ...(s.authorDisplayName ? { authorHandle: s.authorDisplayName } : {}),
      // textOriginal is only guaranteed for the comment's author; textDisplay is the fallback.
      text: s.textOriginal ?? s.textDisplay ?? "",
      createdAt: toIso(s.publishedAt),
      isOwn: isOurs(c),
      ownRepliesInThread: ownReplies,
    };
  }

  function flattenThread(t: YtThread, replies: YtComment[]): InboundComment[] {
    const top = t.snippet?.topLevelComment;
    if (!top) return [];
    const videoId = t.snippet?.videoId ?? top.snippet?.videoId ?? "";
    const out = [toInbound(top, videoId, undefined, own(replies))];
    for (const r of replies) out.push(toInbound(r, videoId, r.snippet?.parentId ?? top.id, own(replies.filter((x) => x.id !== r.id))));
    return out;
  }

  /** Replies must target the top-level comment (snippet.parentId of a reply is its thread). */
  async function threadIdOf(id: string, signal?: AbortSignal): Promise<string | null> {
    const r = await call<YtList<YtComment>>("comment lookup", `${API}/comments?part=snippet&id=${encodeURIComponent(id)}`, {}, signal);
    const c = r.items?.[0];
    if (!c) return null;
    return c.snippet?.parentId ?? c.id;
  }

  const source: YouTubeCommentSource = {
    platform: "youtube",
    capabilities: { reply: canReply, hide: canModerate },

    async fetchRecent(cursor, opts = {}) {
      const since = commentCursorSince(cursor);
      const sinceMs = since ? Date.parse(since) : -Infinity;
      // verified 2026-11-12 docs/research.md YouTube "Comments": commentThreads.list costs 1 unit, readonly scope is enough.
      const url = `${API}/commentThreads?part=snippet,replies&allThreadsRelatedToChannelId=${encodeURIComponent(await ownChannel(opts.signal))}&maxResults=50&order=time`;
      const comments: InboundComment[] = [];
      let newest = since;
      let pageToken = "";
      for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
        const r = await call<YtList<YtThread>>("commentThreads.list", `${url}${pageToken && `&pageToken=${encodeURIComponent(pageToken)}`}`, {}, opts.signal);
        for (const t of r.items ?? []) {
          for (const c of flattenThread(t, t.replies?.comments ?? [])) {
            const at = Date.parse(c.createdAt);
            if (at < sinceMs) continue; // >=: same-second comments are kept; the DB unique key dedupes
            comments.push(c);
            if (!newest || at > Date.parse(newest)) newest = c.createdAt;
          }
        }
        const oldest = r.items?.at(-1)?.snippet?.topLevelComment?.snippet?.publishedAt;
        if (!r.nextPageToken || !moreSince(oldest, since)) break;
        pageToken = r.nextPageToken;
      }
      return { comments, cursor: newest ? { since: newest } : {} };
    },

    async fetchThread(platformCommentId, opts = {}) {
      await ownChannel(opts.signal);
      const threadId = await threadIdOf(platformCommentId, opts.signal);
      if (!threadId) return null;
      const t = await call<YtList<YtThread>>("commentThreads.list", `${API}/commentThreads?part=snippet,replies&id=${encodeURIComponent(threadId)}`, {}, opts.signal);
      const thread = t.items?.[0];
      if (!thread) return null;
      // commentThreads.replies may be a subset; comments.list?parentId is the full list (1 unit) for the existence check.
      const all = await call<YtList<YtComment>>("comments.list", `${API}/comments?part=snippet&parentId=${encodeURIComponent(threadId)}&maxResults=100`, {}, opts.signal);
      const replies = all.items ?? thread.replies?.comments ?? [];
      return flattenThread(thread, replies).find((c) => c.platformCommentId === platformCommentId) ?? null;
    },
  };

  if (!canReply) source.replyUnavailableReason = YT_REPLIES_OFF;

  if (canReply) {
    /** verified 2026-11-12 docs/research.md YouTube "Comments": comments.insert, snippet.parentId, 50 units, youtube.force-ssl. */
    source.reply = async (platformCommentId, text, opts) => {
      const parentId = await threadIdOf(platformCommentId, opts.signal);
      if (!parentId) throw new NonRetryableError(`youtube reply: comment ${platformCommentId} no longer exists`);
      const body = { snippet: { parentId, textOriginal: text } };
      assertNoLocationFields("youtube", body);
      const r = await call<YtComment & YtError>("comments.insert", `${API}/comments?part=snippet`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, opts.signal);
      if (!r.id) throw new PlatformRequestError("youtube", 200, r, "youtube comments.insert returned no id");
      return { platformReplyId: r.id };
    };
  }

  if (canModerate) {
    /** verified 2026-11-12 docs/research.md YouTube "Comments": setModerationStatus heldForReview, 50 units, youtube.force-ssl. Never rejects/bans. */
    source.hide = async (platformCommentId, opts = {}) => {
      await call<YtError>("comments.setModerationStatus", `${API}/comments/setModerationStatus?id=${encodeURIComponent(platformCommentId)}&moderationStatus=heldForReview`, { method: "POST" }, opts.signal);
    };
  }

  return source;
}
