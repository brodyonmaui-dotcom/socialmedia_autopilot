import type { OutboxAlert, OutboxPost, Platform, PlatformAdapter, PublishResult } from "../types.js";
import { CAPABILITIES } from "../capabilities.js";
import type { CadenceSettings } from "../cadence.js";
import { localClock12, localDate } from "../time.js";
import { sanitizeError, sanitizeForLog } from "../log/sanitize.js";
import { classifyFailure, decideAfterAttempt, DEFAULT_RETRY_POLICY, PublishTimeoutError, type Decision, type RetryPolicy } from "./policy.js";

/**
 * Persistence the engine needs. The worker implements it over Postgres (batch_items), simulate-week
 * and the tests over memory. Every write is keyed by the post id; `claim` must be atomic so two
 * ticks can never fire the same post.
 */
export interface OutboxStore {
  /** Posts whose status is approved, or queued with next_attempt_at <= now, ordered by scheduled_for. */
  listDue(now: Date): Promise<OutboxPost[]>;
  /** "publishing" rows last touched before `before`: a worker died mid-publish, so the outcome is unknown. */
  listStale(before: Date): Promise<OutboxPost[]>;
  /** Flip approved/queued → publishing. Returns false if someone else got there first. */
  claim(postId: string, now: Date): Promise<boolean>;
  markPublished(postId: string, result: PublishResult, attempts: number, now: Date): Promise<void>;
  markQueued(postId: string, attempts: number, nextAttemptAt: string, error: string, now: Date): Promise<void>;
  markFailed(postId: string, attempts: number, error: string, now: Date): Promise<void>;
  markUnknown(postId: string, attempts: number, error: string, now: Date): Promise<void>;
  /** Posts published (or in flight / unknown) on this platform on the given local day: the cap guard counts these. */
  countSentOn(platform: Platform, localDay: string, timeZone: string): Promise<number>;
  /**
   * Alerts are persisted by the store (so the dashboard sees them). Returns false when the same
   * (kind, post) alert already exists, so a held post doesn't page the creator every minute.
   */
  recordAlert(alert: OutboxAlert): Promise<boolean>;
  /**
   * Platform post ids already stored on OTHER rows of this platform near the post (the pg store: ±3 days, wider
   * for YouTube's upload-time window). Passed to findExisting as `excludeIds` so a caption/title match can never
   * adopt another post's id. Optional (stores without it pass nothing); a throw counts as "can't check".
   */
  knownPlatformPostIds?(post: OutboxPost): Promise<Set<string>>;
  /**
   * F26 A, the last duplicate check right before a post is handed to its adapter (create container / upload / Zernio
   * call): a reason when the same video already went out on this platform within 90 days (published, publishing,
   * unknown, or rejected as already posted), else null. A reason (or a throw: fail closed) HOLDS the post: its status
   * is left unchanged, nothing is sent, and one 'duplicate-held' alert is raised. Optional (stores without it skip it).
   */
  duplicateHold?(post: OutboxPost, now: Date): Promise<string | null>;
  /** Why this post was held before its time ran out ('cap-breach' / 'duplicate-held' alert text), else null. For the missed-slot alert's reason. */
  heldReason?(postId: string): Promise<string | null>;
}

export interface AlertSink {
  send(alert: OutboxAlert): Promise<void>;
}

export interface EngineConfig {
  adapters: Partial<Record<Platform, PlatformAdapter>>;
  /** DRY_RUN=true (default): log what would fire, touch nothing, call no adapter. */
  dryRun: boolean;
  policy?: RetryPolicy;
  /** Daily caps come from cadence settings; the engine refuses to exceed them even if a batch does. */
  cadence: Pick<CadenceSettings, "dailyCaps">;
  timeZone: string;
  alerts?: AlertSink;
  log?: (line: string) => void;
  /** Injected clock (tests, simulate-week). */
  now?: () => Date;
  /** Native-scheduling platforms (YouTube, TikTok) are handed off this long before scheduled_for. Default 24 h. */
  nativeLeadMs?: number;
  /**
   * F18 missed-slot guard: an approved post whose scheduled_for is more than this far in the past is
   * never sent (it stays approved and raises one missed-slot alert). Default 60 min. Queued retries are exempt.
   */
  missedGraceMs?: number;
  /**
   * Last-line check right before a post is handed to its adapter (F7 C5: a caption edited after the
   * skill's lint must not slip out). Returns a reason to refuse, or null. A refusal (or a guard that
   * throws: fail closed) marks the post failed with that reason and raises a final-failure alert;
   * the adapter is never called. Core stays lint-free: the worker supplies the privacy lint.
   */
  captionGuard?: (post: OutboxPost) => string | null;
}

export interface TickResult {
  considered: number;
  published: number;
  queued: number;
  failed: number;
  unknown: number;
  /** Fired-as-recovered: the existence check found the post, nothing was resent. */
  recovered: number;
  skipped: number;
  /** F18: approved posts held by the missed-slot guard this tick (included in `considered`). */
  missed: number;
  dryRun: boolean;
  alerts: OutboxAlert[];
}

/** F18: how late an approved post may be and still go out. */
export const DEFAULT_MISSED_GRACE_MS = 60 * 60_000;
/** F18: a native-scheduling platform (YouTube publishAt, Zernio scheduledFor) is never handed a time sooner than now + this. */
export const NATIVE_MIN_LEAD_MS = 5 * 60_000;

/** F18: a post in status approved (queued retries are exempt: their lateness is the backoff) more than `graceMs` past scheduled_for. Pure. */
export function isMissed(post: OutboxPost, now: Date, graceMs: number): boolean {
  if (post.status !== "approved") return false;
  const at = Date.parse(post.scheduledFor);
  return Number.isFinite(at) && now.getTime() - at > graceMs;
}

/** What separates the miss itself from its reason in a missed-slot alert. The part before it names the platform and time, so it says "the same miss". */
export const MISSED_REASON_MARK = "): ";

/** Plain words for why an approved post never left, for the alert and the phone. A post held for a known reason says that reason. */
export function missedReason(o: { dryRun: boolean; connected: boolean; held: string | null }): string {
  if (o.dryRun) return "posting is switched off on the server (practice mode), so nothing goes out.";
  if (!o.connected) return "this platform isn't connected on the server right now.";
  if (o.held) return `it was held: ${o.held}.`;
  return "nothing is wrong with the post. The server wasn't running, or couldn't send, at that time.";
}

/**
 * F18: what the adapter is handed. YouTube/TikTok need a future time, so a post due sooner than
 * now + 5 min gets a COPY with scheduledFor = now + 5 min; the stored row (and the idempotency key)
 * are untouched. Instagram fires at once and gets the post as is.
 */
export function postForAdapter(post: OutboxPost, now: Date): OutboxPost {
  if (CAPABILITIES[post.platform].scheduling !== "native") return post;
  const floor = now.getTime() + NATIVE_MIN_LEAD_MS;
  return Date.parse(post.scheduledFor) < floor ? { ...post, scheduledFor: new Date(floor).toISOString() } : post;
}

/**
 * Which other rows' platform ids to exclude from a lookup: scheduled_for within ±3 days of the post (Instagram's
 * caption match is ±36 h). YouTube matches on upload time up to 14 days before scheduled_for, so it looks back 15.
 */
export function knownIdsWindow(platform: Platform): { beforeMs: number; afterMs: number } {
  const DAY = 86_400_000;
  return { beforeMs: (platform === "youtube" ? 15 : 3) * DAY, afterMs: 3 * DAY };
}

/** findExisting with the other rows' platform ids excluded (see OutboxStore.knownPlatformPostIds). */
async function lookupExisting(store: OutboxStore, adapter: PlatformAdapter, post: OutboxPost, signal: AbortSignal): Promise<PublishResult | null> {
  const excludeIds = store.knownPlatformPostIds ? await store.knownPlatformPostIds(post) : undefined;
  const found = await adapter.findExisting!(post, excludeIds ? { signal, excludeIds } : { signal });
  // Belt and braces: an adapter that ignores excludeIds still can't hand back another row's id.
  if (found && excludeIds?.has(found.platformPostId)) return null;
  return found;
}

function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctl = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ctl.abort();
      reject(new PublishTimeoutError(ms));
    }, ms);
    run(ctl.signal).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Instagram fires at scheduled_for (server holds the clock). YouTube/TikTok hold their own clock, so we hand off ahead of time. Snapchat is assisted: never fired. */
export function isDueNow(post: OutboxPost, now: Date, nativeLeadMs: number): boolean {
  const cap = CAPABILITIES[post.platform];
  if (cap.scheduling === "none") return false;
  const at = Date.parse(post.scheduledFor);
  if (!Number.isFinite(at)) return false;
  if (post.status === "queued") return !post.nextAttemptAt || Date.parse(post.nextAttemptAt) <= now.getTime();
  const lead = cap.scheduling === "native" ? nativeLeadMs : 0;
  return at - lead <= now.getTime();
}

/**
 * One scheduler tick. For each due post: missed-slot guard → duplicate hold (F26 A) → cap guard → claim → (retry? existence check) → publish
 * under a deadline → record the decision → alert on final failure / unknown.
 */
export async function runOutboxTick(store: OutboxStore, cfg: EngineConfig): Promise<TickResult> {
  const policy = cfg.policy ?? DEFAULT_RETRY_POLICY;
  const now = cfg.now?.() ?? new Date();
  // F7 B2/B3: every log line, last_error and alert message goes through one sanitiser.
  const rawLog = cfg.log ?? (() => {});
  const log = (line: string): void => rawLog(sanitizeForLog(line));
  const guardRefusal = (post: OutboxPost): string | null => {
    if (!cfg.captionGuard) return null;
    try {
      const reason = cfg.captionGuard(post);
      return reason ? sanitizeForLog(reason) : null;
    } catch (err) {
      return `caption guard errored (refusing to publish): ${sanitizeError(err)}`;
    }
  };
  const nativeLeadMs = cfg.nativeLeadMs ?? 24 * 3_600_000;
  const missedGraceMs = cfg.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
  const result: TickResult = { considered: 0, published: 0, queued: 0, failed: 0, unknown: 0, recovered: 0, skipped: 0, missed: 0, dryRun: cfg.dryRun, alerts: [] };

  const raise = async (raw: OutboxAlert): Promise<void> => {
    // The time it's raised, not the start of the tick (minutes earlier when posts take long): "Acknowledge all" goes by it.
    const alert: OutboxAlert = { ...raw, at: (cfg.now?.() ?? new Date()).toISOString(), message: sanitizeForLog(raw.message) };
    const isNew = await store.recordAlert(alert);
    if (!isNew) return;
    result.alerts.push(alert);
    if (cfg.alerts) await cfg.alerts.send(alert);
  };

  // Crashed attempts first: a row stuck in "publishing" is an unknown outcome until the platform says otherwise.
  const stale = await store.listStale(new Date(now.getTime() - policy.publishTimeoutMs));
  for (const post of stale) {
    const adapter = cfg.adapters[post.platform];
    let found: PublishResult | null = null;
    if (adapter?.findExisting && !cfg.dryRun) {
      try {
        found = await withTimeout((signal) => lookupExisting(store, adapter, post, signal), policy.lookupTimeoutMs);
      } catch {
        found = null;
      }
    }
    // The crashed attempt counts (claim doesn't bump attempts): a row left at 0 would skip the
    // existence check if a human re-queued it later (F7 A8).
    const attempts = post.attempts + 1;
    if (found) {
      await store.markPublished(post.id, found, attempts, now);
      result.recovered++;
      result.published++;
      log(`[outbox] recovered ${post.platform} ${post.id} after a crashed attempt: on the platform as ${found.platformPostId}; not resent`);
    } else if (!cfg.dryRun) {
      const message = "worker stopped mid-publish; platform lookup found nothing (or isn't available)";
      await store.markUnknown(post.id, attempts, message, now);
      result.unknown++;
      log(`[outbox] UNKNOWN ${post.platform} ${post.id}: ${message}`);
      await raise({ kind: "unknown-outcome", platform: post.platform, postId: post.id, idempotencyKey: post.idempotencyKey, message, at: now.toISOString() });
    }
  }

  const due = (await store.listDue(now)).filter((p) => isDueNow(p, now, nativeLeadMs));
  result.considered = due.length;
  // Dry-run persists nothing, so count would-be sends here; live sends are counted by the store (claimed rows).
  const sentThisTick = new Map<string, number>();

  for (const post of due) {
    // F18 missed-slot guard: first, in dry-run and live alike. Pure check; the row is not touched.
    // Counted, not logged per item (this repeats every minute until the post is moved); the alert dedupes per item.
    if (isMissed(post, now, missedGraceMs)) {
      result.missed++;
      const at = new Date(post.scheduledFor);
      const held = await store.heldReason?.(post.id).catch(() => null);
      const why = missedReason({ dryRun: cfg.dryRun, connected: !!cfg.adapters[post.platform], held: held ?? null });
      await raise({
        kind: "missed-slot",
        platform: post.platform,
        postId: post.id,
        idempotencyKey: post.idempotencyKey,
        message: `post missed its time (${post.platform}, ${localClock12(at, cfg.timeZone)} ${localDate(at, cfg.timeZone)}${MISSED_REASON_MARK}${why}`,
        at: now.toISOString(),
      });
      continue;
    }
    const adapter = cfg.adapters[post.platform];
    if (!adapter) {
      result.skipped++;
      continue;
    }
    // F26 A duplicate hold: before the cap, the claim and any platform call; dry-run and live alike (a read only).
    if (store.duplicateHold) {
      let held: string | null;
      try {
        held = await store.duplicateHold(post, now);
      } catch (err) {
        held = `duplicate check failed, so the post is held (not sent): ${sanitizeError(err)}`;
      }
      if (held) {
        result.skipped++;
        log(`[outbox] held ${post.platform} ${post.id}: same video already went out (${held}); not sent`);
        await raise({ kind: "duplicate-held", platform: post.platform, postId: post.id, idempotencyKey: post.idempotencyKey, message: held, at: now.toISOString() });
        continue;
      }
    }
    const day = localDate(new Date(post.scheduledFor), cfg.timeZone);
    const capKey = `${post.platform}|${day}`;
    const cap = cfg.cadence.dailyCaps[post.platform];
    const already = (await store.countSentOn(post.platform, day, cfg.timeZone)) + (sentThisTick.get(capKey) ?? 0);
    if (already >= cap) {
      result.skipped++;
      log(`[outbox] cap: ${post.platform} already has ${already}/${cap} on ${day}; holding ${post.id}`);
      await raise({ kind: "cap-breach", platform: post.platform, postId: post.id, idempotencyKey: post.idempotencyKey, message: `daily cap ${cap} reached on ${day}; post held`, at: now.toISOString() });
      continue;
    }

    if (cfg.dryRun) {
      const refusal = guardRefusal(post);
      if (refusal) {
        result.skipped++;
        log(`[outbox] dry-run: would refuse ${post.platform} ${post.id}: ${refusal}`);
        continue;
      }
      log(`[outbox] dry-run: would publish ${post.platform} ${post.id} (scheduled_for ${post.scheduledFor}, attempt ${post.attempts + 1})`);
      sentThisTick.set(capKey, (sentThisTick.get(capKey) ?? 0) + 1);
      continue;
    }

    if (!(await store.claim(post.id, now))) {
      result.skipped++;
      continue;
    }

    // Retry path: before resending, ask the platform whether the post already exists.
    if (post.attempts > 0 && adapter.findExisting) {
      let found: PublishResult | null | undefined;
      try {
        found = await withTimeout((signal) => lookupExisting(store, adapter, post, signal), policy.lookupTimeoutMs);
      } catch (err) {
        // The lookup sends nothing, so waiting and looking again is always safe. It still counts as an attempt (bounded).
        const message = `existence check failed: ${sanitizeError(err)}`;
        const d = decideAfterAttempt({ kind: "failure", cls: "rejected" }, post.attempts, now, policy);
        await applyDecision(store, post, d, message, now, raise, result, log);
        continue;
      }
      if (found) {
        await store.markPublished(post.id, found, post.attempts, now);
        result.recovered++;
        result.published++;
        log(`[outbox] recovered ${post.platform} ${post.id}: already on the platform as ${found.platformPostId}; not resent`);
        continue;
      }
    }

    // C5: the caption is checked again right before it leaves; a refusal is permanent (no retry fixes it).
    const refusal = guardRefusal(post);
    if (refusal) {
      const d = decideAfterAttempt({ kind: "failure", cls: "permanent" }, post.attempts, now, policy);
      await applyDecision(store, post, d, refusal, now, raise, result, log);
      continue;
    }

    // Only the platform call is inside the try: a store failure after a successful publish must NOT
    // look like a rejection (that would queue a resend). It propagates, the row stays "publishing",
    // and the stale-row path above settles it through the existence check.
    let published: PublishResult | undefined;
    let decision: Decision;
    let message = "";
    try {
      const handoff = postForAdapter(post, now);
      published = await withTimeout((signal) => adapter.publish(handoff, { signal }), policy.publishTimeoutMs);
      decision = decideAfterAttempt({ kind: "success" }, post.attempts, now, policy);
    } catch (err) {
      message = sanitizeError(err);
      decision = decideAfterAttempt({ kind: "failure", cls: classifyFailure(err) }, post.attempts, now, policy);
    }
    if (published) {
      await store.markPublished(post.id, published, decision.attempts, now);
      result.published++;
      log(`[outbox] published ${post.platform} ${post.id} -> ${published.platformPostUrl ?? published.platformPostId}`);
      continue;
    }
    await applyDecision(store, post, decision, message, now, raise, result, log);
  }
  return result;
}

async function applyDecision(
  store: OutboxStore,
  post: OutboxPost,
  d: Decision,
  message: string,
  now: Date,
  raise: (a: OutboxAlert) => Promise<void>,
  result: TickResult,
  log: (line: string) => void,
): Promise<void> {
  message = sanitizeForLog(message);
  const base = { platform: post.platform, postId: post.id, idempotencyKey: post.idempotencyKey, at: now.toISOString() };
  switch (d.status) {
    case "queued":
      await store.markQueued(post.id, d.attempts, d.nextAttemptAt, message, now);
      result.queued++;
      log(`[outbox] queued ${post.platform} ${post.id} for retry at ${d.nextAttemptAt} (attempt ${d.attempts}): ${message}`);
      return;
    case "failed":
      await store.markFailed(post.id, d.attempts, message, now);
      result.failed++;
      log(`[outbox] FAILED ${post.platform} ${post.id} after ${d.attempts} attempts: ${message}`);
      await raise({ ...base, kind: "final-failure", message: `gave up after ${d.attempts} attempts: ${message}` });
      return;
    case "unknown":
      await store.markUnknown(post.id, d.attempts, message, now);
      result.unknown++;
      log(`[outbox] UNKNOWN ${post.platform} ${post.id}: ${message} — check the platform by hand; the engine will not resend`);
      await raise({ ...base, kind: "unknown-outcome", message: `timed out; outcome unknown: ${message}` });
      return;
    case "published":
      return; // handled inline
  }
}
