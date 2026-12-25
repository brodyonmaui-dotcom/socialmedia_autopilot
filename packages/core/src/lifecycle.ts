/**
 * Clip lifecycle (ROADMAP-auto-edit S1.1, migration 0019). Pure rules; the database enforces the same ones with
 * triggers (packages/db/migrations/0019_lifecycle.sql), and packages/db/src/__tests__/lifecycle.db.test.ts checks
 * that both agree. Keep the two in step.
 *
 *   new → review → ready → scheduled → posted        (+ archived; + used for raw takes an edit was made from)
 *
 * - The calendar drives scheduled/posted (lifecycleFromItems): any pending post → scheduled; nothing pending and
 *   something went out → posted; every post rejected → back to new.
 * - Only the creator moves a clip into ready (Approve in Review, or File away), into archived, or files one as
 *   posted (applyLifecycleEvent).
 * - posted, used and archived clips can never be scheduled (isSchedulable), by any path.
 */

export const MEDIA_ROLES = ["raw", "final"] as const;
export type MediaRole = (typeof MEDIA_ROLES)[number];

export const LIFECYCLES = ["new", "review", "ready", "scheduled", "posted", "archived", "used"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];

export const VIDEO_TYPES = ["yap", "workout", "physique", "trading"] as const;
export type VideoType = (typeof VIDEO_TYPES)[number];

export const VIDEO_TYPE_LABELS: Record<VideoType, string> = { yap: "Yap", workout: "Workout", physique: "Physique", trading: "Trading" };

export const isMediaRole = (v: unknown): v is MediaRole => typeof v === "string" && (MEDIA_ROLES as readonly string[]).includes(v);
export const isLifecycle = (v: unknown): v is Lifecycle => typeof v === "string" && (LIFECYCLES as readonly string[]).includes(v);
export const isVideoType = (v: unknown): v is VideoType => typeof v === "string" && (VIDEO_TYPES as readonly string[]).includes(v);

/** Calendar statuses that keep a clip on the calendar (not resolved yet). A failed or unknown post still holds it. */
export const PENDING_ITEM_STATUSES = ["draft", "approved", "queued", "publishing", "unknown", "failed"] as const;
const PENDING = new Set<string>(PENDING_ITEM_STATUSES);

/** No path may put these on the calendar. */
export const LOCKED_LIFECYCLES = ["posted", "used", "archived"] as const;
const LOCKED = new Set<string>(LOCKED_LIFECYCLES);
export const isLockedLifecycle = (l: Lifecycle): boolean => LOCKED.has(l);

/** Lifecycles a finished clip can be scheduled from (the database guard's rule). */
export const SCHEDULABLE_LIFECYCLES = ["new", "ready", "scheduled"] as const;
const SCHEDULABLE = new Set<string>(SCHEDULABLE_LIFECYCLES);

/** Can a new pending post be created for this clip (add to calendar, Ready to post, any picker)? */
export function isSchedulable(role: MediaRole, lifecycle: Lifecycle, exampleFor?: string | null): boolean {
  return role === "final" && SCHEDULABLE.has(lifecycle) && !isStyleExample(exampleFor);
}

/** Automatic pickers (weekly-draft, daily-instagram, slot filling) only take clips the creator marked ready. */
export function isAutoPickable(role: MediaRole, lifecycle: Lifecycle, exampleFor?: string | null): boolean {
  return role === "final" && lifecycle === "ready" && !isStyleExample(exampleFor);
}

/**
 * F33: a style example (media.example_for set) is ANOTHER CREATOR'S video. It is never footage and never posted:
 * every picker, pool and auto-edit source query carries NOT_EXAMPLE_SQL, and migration 0023's guard refuses any
 * pending post of one (AP001).
 */
export const NOT_EXAMPLE_SQL = (alias = "m"): string => `${alias}.example_for is null`;
export const isStyleExample = (exampleFor: unknown): boolean => typeof exampleFor === "string" && exampleFor !== "";

/**
 * A Redo of `x` that hasn't come back. Claude's stay open after a failed try, unless the creator took it back.
 * A correction Claude hands in by itself (origin 'cloud', fixOf) is no Redo: the video stays the creator's to decide.
 */
export const REDO_PENDING_SQL = (x = "x"): string =>
  `((${x}.status in ('queued','running') and ${x}.origin <> 'cloud') or (${x}.origin = 'cloud-redo' and ${x}.status = 'failed' and ${x}.feedback_parsed->>'cancelled' is null))`;
/** `m` (a video in Review) was sent back and its new version isn't there yet: not the creator's turn, so no badge, no nudge. */
export const SENT_BACK_SQL = (m = "m"): string =>
  `exists (select 1 from auto_edits sb_o join auto_edits sb_x on sb_x.replaces = sb_o.id where sb_o.result_media_id = ${m}.id and ${REDO_PENDING_SQL("sb_x")})`;

/** One calendar item of a clip, as the lifecycle sees it. */
export interface ClipItemFact {
  status: string;
  /** Rejected with the reason "already-posted" (the creator posted it by hand on that platform). */
  alreadyPosted: boolean;
}

export const itemWentOut = (i: ClipItemFact): boolean => i.status === "published" || (i.status === "rejected" && i.alreadyPosted);
export const itemPending = (i: ClipItemFact): boolean => PENDING.has(i.status);

/** The lifecycle after the clip's calendar items changed (the database's media_lifecycle_sync). */
export function lifecycleFromItems(current: Lifecycle, items: readonly ClipItemFact[]): Lifecycle {
  if (LOCKED.has(current)) return current;
  if (items.some(itemPending)) return "scheduled";
  if (items.some(itemWentOut)) return "posted";
  if (current === "scheduled") return "new";
  return current;
}

/** What the creator can do to a clip by hand. */
export type LifecycleEvent =
  /** Sort your library: "Posted already" / "Ready to post" / "Archive". */
  | { kind: "file"; to: "posted" | "ready" | "archived" }
  /** Undo a filing (mis-tap): back to new. Never for a clip that went out or is on the calendar. */
  | { kind: "unfile" }
  /** Review → Approve (S3). */
  | { kind: "approve" };

export interface ClipFacts {
  role: MediaRole;
  lifecycle: Lifecycle;
  /** Any pending calendar item (draft, approved, queued, publishing, unknown, failed). */
  pending: boolean;
  /** Any item published or rejected as already posted. */
  wentOut: boolean;
  /** Archived, and its file has left storage (packages/media/src/archive-clean.ts). */
  removed?: boolean;
}

export type LifecycleStep = { ok: true; lifecycle: Lifecycle; changed: boolean } | { ok: false; reason: string };

const step = (from: Lifecycle, to: Lifecycle): LifecycleStep => ({ ok: true, lifecycle: to, changed: from !== to });
const no = (reason: string): LifecycleStep => ({ ok: false, reason });

export function applyLifecycleEvent(c: ClipFacts, e: LifecycleEvent): LifecycleStep {
  const l = c.lifecycle;
  if (c.removed) return no("Its video was removed from the app. Upload it again to use it.");
  if (l === "used") return no("This raw take was already used in a posted video.");
  if (e.kind === "approve") {
    if (c.role !== "final") return no("A raw take is edited first, then approved.");
    if (l === "ready") return step(l, l);
    if (l !== "review") return no(`Only a video in review can be approved (this one is ${l}).`);
    return step(l, "ready");
  }
  if (e.kind === "unfile") {
    if (l === "new") return step(l, l);
    if (c.pending || l === "scheduled") return no("It's on the calendar: reject its posts first.");
    if (c.wentOut) return no("It went out on a platform, so it stays posted.");
    if (l !== "ready" && l !== "archived" && l !== "posted" && l !== "review") return no(`A ${l} clip can't be unfiled.`);
    return step(l, "new");
  }
  // file
  if (e.to === l) return step(l, l);
  if (c.pending || l === "scheduled") return no("It's on the calendar: reject its posts first.");
  if (e.to === "archived") {
    if (l === "posted") return no("It's posted, so it stays in the Posted folder.");
    return step(l, "archived");
  }
  if (c.role !== "final") return no("A raw take is edited first, then posted.");
  if (e.to === "posted") return step(l, "posted");
  // ready
  if (l === "posted" && c.wentOut) return no("It went out on a platform, so it stays posted.");
  return step(l, "ready");
}
