import { isLifecycle, isMediaRole, isSchedulable, type Platform } from "../../../packages/core/src/index.js";
import { loadVideoIndex, recentVideoUse } from "../../../packages/db/src/duplicate-clip.js";
import { isPillar, lintText, type LintIssue, type Pillar } from "../../../packages/research/src/index.js";

/**
 * The file the weekly-batch skill writes (Claude drafts the text, this checks it). Times are
 * optional: slot assignment belongs to the scheduler (F1); a draft without times can be checked
 * but not created.
 */
export interface DraftPost {
  caption: string;
  /** YouTube only. */
  title?: string;
  /** ISO 8601 with offset. */
  scheduledFor?: string;
  /** TikTok: sound-dependent posts go to the Creator Inbox as drafts (CLAUDE.md routes). */
  tiktokDraft?: boolean;
}
export interface DraftItem {
  mediaId: string;
  pillar: string;
  /** What the clip is, for the summary only. */
  label?: string;
  posts: Partial<Record<Platform, DraftPost>>;
}
export interface BatchDraft {
  weekStart: string; // YYYY-MM-DD
  items: DraftItem[];
}

export interface DraftFinding extends LintIssue {
  item: number;
  platform: Platform | "item";
  field: "caption" | "title" | "scheduledFor" | "mediaId" | "pillar" | "batch";
}
export interface DraftCheck {
  ok: boolean;
  /** true when every post has a time and the batch could be written as a draft. */
  creatable: boolean;
  posts: number;
  errors: number;
  warnings: number;
  findings: DraftFinding[];
}

const PLATFORMS: Platform[] = ["instagram", "youtube", "tiktok", "snapchat"];

export function checkDraft(draft: BatchDraft, opts: { blocklist?: string[]; now?: Date } = {}): DraftCheck {
  const findings: DraftFinding[] = [];
  const now = opts.now ?? new Date();
  let posts = 0;
  let missingTimes = 0;
  const seen = new Map<string, number>(); // platform|caption → item index (no copy-paste captions within a week)

  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.weekStart ?? "")) {
    findings.push({ item: -1, platform: "item", field: "batch", rule: "batch.week", severity: "error", message: "weekStart must be YYYY-MM-DD" });
  }

  draft.items.forEach((it, idx) => {
    const pillar: Pillar | null = isPillar(it.pillar) ? it.pillar : null;
    if (!pillar) findings.push({ item: idx, platform: "item", field: "pillar", rule: "item.pillar", severity: "error", message: `unknown pillar "${it.pillar}"` });
    if (!it.mediaId) findings.push({ item: idx, platform: "item", field: "mediaId", rule: "item.media", severity: "error", message: "mediaId missing" });

    for (const platform of PLATFORMS) {
      const post = it.posts[platform];
      if (!post) continue;
      posts++;
      const add = (field: DraftFinding["field"], i: LintIssue) => findings.push({ ...i, item: idx, platform, field });
      for (const i of lintText({ text: post.caption, kind: "caption", platform, pillar, blocklist: opts.blocklist }).issues) add("caption", i);
      if (platform === "youtube") {
        if (!post.title?.trim()) add("title", { rule: "youtube.title-missing", severity: "error", message: "YouTube needs a title" });
        else for (const i of lintText({ text: post.title, kind: "title", platform, pillar, blocklist: opts.blocklist }).issues) add("title", i);
      }
      if (platform === "tiktok" && post.tiktokDraft) {
        // Stored as batch_items.trial.tiktokDraft; the worker sends it to Zernio as draft: true (TikTok inbox).
        add("caption", { rule: "tiktok.draft", severity: "warn", message: "goes to the TikTok inbox as a draft: finish the sound in the TikTok app; max 5 pending drafts per 24 h" });
      }
      if (!post.caption.trim()) add("caption", { rule: "caption.empty", severity: "error", message: "empty caption" });
      const key = `${platform}|${post.caption.trim().toLowerCase()}`;
      if (post.caption.trim() && seen.has(key)) add("caption", { rule: "caption.duplicate", severity: "warn", message: `same ${platform} caption as item ${seen.get(key)! + 1}` });
      else seen.set(key, idx);

      if (!post.scheduledFor) missingTimes++;
      else {
        const t = Date.parse(post.scheduledFor);
        if (!Number.isFinite(t) || !/([+-]\d{2}:?\d{2}|Z)$/.test(post.scheduledFor)) {
          add("scheduledFor", { rule: "time.invalid", severity: "error", message: "scheduledFor must be ISO 8601 with an offset" });
        } else if (t <= now.getTime()) {
          add("scheduledFor", { rule: "time.past", severity: "error", message: "scheduledFor is in the past" });
        }
      }
    }
  });

  if (posts === 0) findings.push({ item: -1, platform: "item", field: "batch", rule: "batch.empty", severity: "error", message: "no posts in the draft" });
  const errors = findings.filter((f) => f.severity === "error").length;
  return {
    ok: errors === 0,
    creatable: errors === 0 && missingTimes === 0,
    posts,
    errors,
    warnings: findings.length - errors,
    findings,
  };
}

/** One connection (pg PoolClient), not a Pool: the begin/commit must run on the same connection. */
export interface InsertClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/**
 * Writes the draft as ONE batch with status 'draft' and its items with status 'draft'.
 * Never approves anything: approval is the creator's tap on the phone (non-negotiable 2).
 * Media must exist in the library. Callers run checkDraft first; this re-checks creatable.
 * Duplicate-clip guard (the shared predicate in packages/db): a post whose clip is already on that platform
 * (another non-rejected item within ±7 days, or published in the last 14) is skipped and counted in
 * `skipped`; if every post is skipped nothing is written. This is the cross-post backfill's create path too.
 */
export async function createDraftBatch(
  pool: InsertClient,
  draft: BatchDraft,
  opts: { blocklist?: string[]; now?: Date } = {},
): Promise<{ batchId: string; items: number; skipped: number }> {
  const check = checkDraft(draft, opts);
  if (!check.creatable) throw new Error(`draft not creatable: ${check.errors} error(s)${check.ok ? ", missing times" : ""}`);
  const mediaIds = [...new Set(draft.items.map((i) => i.mediaId))];
  const { rows: found } = await pool.query("select id, status, role, lifecycle, example_for from media where id = any($1)", [mediaIds]);
  const missing = mediaIds.filter((id) => !found.some((r) => r.id === id));
  if (missing.length) throw new Error(`${missing.length} mediaId(s) not in the library`);
  // Archived = the source master is gone (kept in R2 for the record): never schedulable.
  const archived = found.filter((r) => r.status === "archived").length;
  if (archived) throw new Error(`${archived} mediaId(s) are archived (source file missing), pick other clips`);
  // Lifecycle (0019): a posted / used / archived clip or a raw take never goes on the calendar again (the database
  // refuses it too); say so before writing anything.
  const locked = found.filter((r) => !isSchedulable(isMediaRole(r.role) ? r.role : "final", isLifecycle(r.lifecycle) ? r.lifecycle : "new", r.example_for)).length;
  if (locked) throw new Error(`${locked} mediaId(s) are already posted, archived or raw takes, pick other clips`);

  await pool.query("begin");
  try {
    const { rows } = await pool.query("insert into batches (week_start, status) values ($1, 'draft') returning id", [draft.weekStart]);
    const batchId = rows[0].id as string;
    let items = 0;
    let skipped = 0;
    const now = opts.now ?? new Date();
    const videoIndex = await loadVideoIndex(pool);
    for (const it of draft.items) {
      for (const platform of PLATFORMS) {
        const post = it.posts[platform];
        if (!post) continue;
        const at = new Date(post.scheduledFor!).toISOString();
        // Duplicate guard v2 (F26 A): the same video on this platform within 90 days (this draft's earlier rows included).
        if ((await recentVideoUse(pool, { mediaId: it.mediaId, platform, at, now, index: videoIndex })).level === "block") {
          skipped++;
          continue;
        }
        await pool.query(
          `insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, trial, status)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft')`,
          [
            batchId,
            it.mediaId,
            platform,
            post.caption,
            platform === "youtube" ? (post.title ?? null) : null,
            post.scheduledFor,
            platform === "tiktok" && post.tiktokDraft ? JSON.stringify({ tiktokDraft: true }) : null,
          ],
        );
        items++;
      }
    }
    if (items === 0) throw new Error(`every post is already on its platform (${skipped} duplicate clip(s)), nothing created`);
    await pool.query("commit");
    return { batchId, items, skipped };
  } catch (err) {
    await pool.query("rollback");
    throw err;
  }
}

export function formatFindings(check: DraftCheck): string {
  return check.findings
    .map((f) => `${f.severity.toUpperCase()} item ${f.item + 1} ${f.platform} ${f.field}: ${f.message} [${f.rule}]`)
    .join("\n");
}
