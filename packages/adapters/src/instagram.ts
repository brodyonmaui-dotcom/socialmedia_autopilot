import { classifyFailure, NonRetryableError, type FindExistingOptions, type OutboxPost, type PlatformAdapter, type PublishOptions, type PublishResult } from "@autopilot/core";
import { assertNoLocationFields, countHashtags, getJson, PlatformRequestError, UploadAmbiguousError, type FetchLike, type JsonResult } from "./http.js";

export interface InstagramAdapterConfig {
  /** Page access token (Facebook Login, never expires; data access re-authorized every 90 days). */
  accessToken: string;
  /** The IG professional account id (IG_USER_ID from probe:connect-meta). */
  igUserId: string;
  /** Graph API version path, e.g. "v25.0" (research.md: the app runs v25.0). */
  graphVersion?: string;
  fetch?: FetchLike;
  /** Container polling, about once a minute (default 4 waits; must end inside the outbox's publishTimeoutMs). */
  pollIntervalMs?: number;
  maxPolls?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** CLAUDE.md: ≤5 hashtags on Instagram. */
  maxHashtags?: number;
}

interface GraphError {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string };
}
interface ContainerStatus extends GraphError {
  id?: string;
  status_code?: "EXPIRED" | "ERROR" | "FINISHED" | "IN_PROGRESS" | "PUBLISHED";
  status?: string;
}
interface MediaList extends GraphError {
  data?: Array<{ id: string; caption?: string; permalink?: string; timestamp?: string; media_product_type?: string }>;
  paging?: { cursors?: { after?: string }; next?: string };
}

/** Caption key for the existence check: NFC, whitespace runs collapsed to one space, trimmed, lower-cased. */
export function normaliseCaption(caption: string): string {
  return caption.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** First 60 normalised chars with hashtags removed: survives IG-added/trimmed hashtags and trailing edits. */
export function captionPrefix(caption: string): string {
  return normaliseCaption(caption.replace(/#[^\s#]+/gu, " ")).slice(0, 60).trim();
}

/** The M1 day-1 refusal (research.md): "Application does not have permission for this action" when a trial isn't allowed. */
export const IG_TRIAL_REFUSED = { code: 10, error_subcode: 2207081 } as const;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
  });
}

/**
 * For the calls that come before anything can be published: a dropped connection there posted nothing, so it becomes a
 * plain Error the outbox tries again. The outbox's own deadline (abort, timeout) goes through as is and stays "unknown".
 * The message leaves the original one out (it can name an address); the original is the cause.
 */
export async function beforePublish<T>(step: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const name = (err as { name?: string } | undefined)?.name;
    if (signal?.aborted || name === "AbortError" || name === "TimeoutError" || classifyFailure(err) !== "timeout") throw err;
    throw new Error(`${step}: the connection dropped; nothing was posted`, { cause: err });
  }
}

/**
 * Instagram Reels via the Graph API (Facebook Login), the "direct, server-fires" route:
 *   1. POST /{ig-user-id}/media  (media_type=REELS, video_url, caption, share_to_feed, thumb_offset?, trial_params?)
 *   2. GET  /{container-id}?fields=status_code  until FINISHED (poll ~1/min, ≤4 min)
 *   3. POST /{ig-user-id}/media_publish (creation_id)
 * Containers expire in 24 h, so they're only ever created at fire time (never pre-created).
 * Trial refused (code 10 / subcode 2207081) → plain reel + trialFellBack (decisions.md §5).
 * Never sets location_id; refuses captions with more than 5 hashtags (NonRetryable).
 */
export function createInstagramAdapter(cfg: InstagramAdapterConfig): PlatformAdapter {
  const fetchImpl = cfg.fetch ?? ((url, init) => fetch(url, init));
  const version = cfg.graphVersion ?? "v25.0";
  const base = `https://graph.facebook.com/${version}`;
  const sleep = cfg.sleep ?? defaultSleep;
  const pollIntervalMs = cfg.pollIntervalMs ?? 60_000;
  // 4 waits = 4 min: a fifth would always hit the outbox's 5 min deadline, turning "not ready yet" (retried) into "unknown" (never retried).
  const maxPolls = cfg.maxPolls ?? 4;
  const maxHashtags = cfg.maxHashtags ?? 5;
  const auth = { Authorization: `Bearer ${cfg.accessToken}` };

  async function createContainer(fields: Record<string, string>, signal?: AbortSignal) {
    assertNoLocationFields("instagram", fields);
    return beforePublish("instagram container", signal, () =>
      getJson<ContainerStatus>(fetchImpl, `${base}/${cfg.igUserId}/media`, { method: "POST", headers: auth, body: new URLSearchParams(fields) }, signal),
    );
  }

  /** A refused cover ("invalid parameter") must never cost the post. Nothing exists yet, so asking again without it is safe. */
  async function createWithCover(fields: Record<string, string>, signal?: AbortSignal) {
    const r = await createContainer(fields, signal);
    if (r.body.id || r.body.error?.code !== 100 || !fields.thumb_offset) return r;
    const { thumb_offset: _cover, ...rest } = fields;
    return createContainer(rest, signal);
  }

  return {
    platform: "instagram",

    async publish(post: OutboxPost, opts: PublishOptions = {}): Promise<PublishResult> {
      const signal = opts.signal;
      if (countHashtags(post.caption) > maxHashtags) throw new NonRetryableError(`instagram: caption has more than ${maxHashtags} hashtags`);

      const baseFields: Record<string, string> = { media_type: "REELS", video_url: post.mediaUrl, caption: post.caption, share_to_feed: "true" };
      // The cover he saw in Review: thumb_offset is the frame's time in milliseconds (Meta's sample app; left out = first frame).
      const coverMs = typeof post.coverS === "number" && Number.isFinite(post.coverS) && post.coverS > 0 ? Math.round(post.coverS * 1000) : 0;
      if (coverMs > 0) baseFields.thumb_offset = String(coverMs);
      let trialFellBack = false;
      let container: string | undefined;

      if (post.trial) {
        const trial = await createWithCover({ ...baseFields, trial_params: JSON.stringify({ graduation_strategy: post.trial.graduationStrategy }) }, signal);
        if (trial.body.id) container = trial.body.id;
        else {
          const e = trial.body.error;
          const refused = e?.code === IG_TRIAL_REFUSED.code || e?.error_subcode === IG_TRIAL_REFUSED.error_subcode;
          if (!refused) throw new PlatformRequestError("instagram", trial.status, trial.body, `instagram container rejected: ${e?.message ?? JSON.stringify(trial.body)} (code ${e?.code}/${e?.error_subcode})`);
          // Nothing was made or posted. Trying again gives the same answer, so it ends here and he hears why.
          if (post.trial.only) throw new NonRetryableError("Instagram doesn't allow trial reels on this account right now. Nothing was posted: this one only goes out as a trial reel.");
          trialFellBack = true; // decided fallback: plain reel + flag; the daily re-probe handles eligibility
        }
      }
      if (!container) {
        const plain = await createWithCover(baseFields, signal);
        if (!plain.body.id) {
          const e = plain.body.error;
          throw new PlatformRequestError("instagram", plain.status, plain.body, `instagram container rejected: ${e?.message ?? JSON.stringify(plain.body)} (code ${e?.code}/${e?.error_subcode})`);
        }
        container = plain.body.id;
      }

      // Poll until FINISHED. ERROR/EXPIRED = this container is dead; a retry creates a fresh one (nothing was published).
      let status: ContainerStatus["status_code"] = "IN_PROGRESS";
      for (let i = 0; i <= maxPolls && status === "IN_PROGRESS"; i++) {
        if (i > 0) await sleep(pollIntervalMs, signal);
        const s = await beforePublish("instagram container status", signal, () =>
          getJson<ContainerStatus>(fetchImpl, `${base}/${container}?fields=status_code,status`, { headers: auth }, signal),
        );
        status = s.body.status_code ?? (s.body.error ? "ERROR" : "IN_PROGRESS");
        if (status === "ERROR" || status === "EXPIRED") throw new Error(`instagram container ${container} ${status}: ${s.body.status ?? s.body.error?.message ?? ""}`);
      }
      if (status !== "FINISHED" && status !== "PUBLISHED") throw new Error(`instagram container ${container} still ${status} after ${maxPolls} polls; will retry with a new container`);

      // A real trial container (not the fallback): trial reels may not appear in /{ig-user}/media, so a retry's
      // existence check can't be trusted. Any media_publish failure is therefore "unknown" (TimeoutError-class,
      // never resent automatically). Failures before this point published nothing and stay retryable.
      const isTrial = !!post.trial && !trialFellBack;
      let pub: JsonResult<ContainerStatus>;
      try {
        pub = await getJson<ContainerStatus>(fetchImpl, `${base}/${cfg.igUserId}/media_publish`, { method: "POST", headers: auth, body: new URLSearchParams({ creation_id: container }) }, signal);
      } catch (err) {
        if (isTrial) throw new UploadAmbiguousError("instagram", `instagram trial reel media_publish failed (${(err as Error)?.message ?? "error"}); trials may not list in /media, so the outcome is unknown`, undefined, undefined, { cause: err });
        throw err;
      }
      if (!pub.body.id) {
        const msg = `instagram media_publish rejected: ${pub.body.error?.message ?? JSON.stringify(pub.body)}`;
        if (isTrial) throw new UploadAmbiguousError("instagram", `${msg} (trial reel: may not list in /media, so the outcome is unknown)`, pub.status, pub.body);
        throw new PlatformRequestError("instagram", pub.status, pub.body, msg);
      }

      let permalink: string | undefined;
      try {
        const m = await getJson<{ permalink?: string }>(fetchImpl, `${base}/${pub.body.id}?fields=permalink`, { headers: auth }, signal);
        permalink = m.body.permalink;
      } catch {
        permalink = undefined; // best effort only
      }
      const flags = trialFellBack ? ["trial refused: posted as a regular reel"] : [];
      return { platformPostId: pub.body.id, platformPostUrl: permalink, trialFellBack, flags };
    },

    /**
     * Instagram has no idempotency key, so "does it exist?" is a caption match on the account's recent
     * media (up to 2 pages = 50 posts) within 36 h of scheduled_for. Only ever used to AVOID a resend.
     * Returns the post or null ("looked, not there"). A response that has no `data` (token/permission/API
     * error) THROWS: that is "can't check", never "not found". Media ids in `opts.excludeIds` (stored on another
     * batch_items row) are never returned, so two posts sharing a caption can't be confused.
     */
    async findExisting(post: OutboxPost, opts: FindExistingOptions = {}): Promise<PublishResult | null> {
      const exclude = opts.excludeIds ?? new Set<string>();
      // IG rewrites whitespace / Unicode form / case / adds hashtags, so compare normalised captions or the
      // 60-char hashtag-free prefix (F19 S6). OutboxPost has no first-attempt time: window stays ±36 h.
      const target = normaliseCaption(post.caption);
      const targetPrefix = captionPrefix(post.caption);
      const at = Date.parse(post.scheduledFor);
      let url = `${base}/${cfg.igUserId}/media?fields=id,caption,permalink,timestamp,media_product_type&limit=25`;
      for (let page = 0; page < 2; page++) {
        const r = await getJson<MediaList>(fetchImpl, url, { headers: auth }, opts.signal);
        const data = r.body.data;
        if (!Array.isArray(data)) {
          const e = r.body.error;
          throw new PlatformRequestError("instagram", r.status, r.body, `instagram media list unreadable (can't check): ${e?.message ?? `HTTP ${r.status}, no data`}${e ? ` (code ${e.code}/${e.error_subcode})` : ""}`);
        }
        const hit = data.find((m) => {
          if (exclude.has(m.id)) return false; // already another row's post: never adopt it
          if (m.timestamp && !(Math.abs(Date.parse(m.timestamp) - at) <= 36 * 3_600_000)) return false;
          const c = m.caption ?? "";
          if (target.length > 0 && normaliseCaption(c) === target) return true;
          return targetPrefix.length > 0 && captionPrefix(c) === targetPrefix;
        });
        if (hit) return { platformPostId: hit.id, platformPostUrl: hit.permalink };
        const after = r.body.paging?.next ? r.body.paging.cursors?.after : undefined;
        if (!after) break;
        url = `${base}/${cfg.igUserId}/media?fields=id,caption,permalink,timestamp,media_product_type&limit=25&after=${encodeURIComponent(after)}`;
      }
      return null;
    },
  };
}
