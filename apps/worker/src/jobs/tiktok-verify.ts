/**
 * Did the TikTok really go out? (2026-12-22) The outbox marks a TikTok post published when Zernio accepts the schedule,
 * up to 24 h early; a refusal by TikTok after that reached nobody. After a post's time this job READS Zernio's post
 * list (never publishes, reschedules or retries anything) at most five times per post:
 *  - published → noted on the row (batch_items.trial.tiktokCheck, jsonb), with the public link when the row has none;
 *  - failed → the alert a final publish failure raises (pushed), saying to post it by hand;
 *  - anything else → left alone and looked at again: TikTok may process a post for up to 48 h (Zernio's own types,
 *    research.md 2026-12-22). Still not out at the last look → the same alert, but telling him NOT to post it by hand
 *    yet: Zernio may still send it.
 * The row stays `published` either way: no legal way back exists, and a resend could double-post.
 * Drafts (sent to his TikTok inbox) are skipped: he finishes those himself.
 */
import { sanitizeError, sanitizeForLog, TIKTOK_REFUSED_LATER } from "@autopilot/core";
import { fetchZernioPostStates, type ZernioPostState } from "@autopilot/adapters";
import { QUEUES } from "../queue.js";
import type { CronBoss, Queryable } from "./weekly-draft.js";

export const TIKTOK_VERIFY_CRON = "*/10 * * * *";
/** Minutes after the post's time at which it is looked up (each once). */
export const TIKTOK_CHECK_AFTER_MIN = [10, 60, 240, 24 * 60, 49 * 60] as const;
/** After a worker outage the overdue checks aren't used up back to back. */
const MIN_GAP_MIN = 30;
/** Older posts are never looked up (also keeps history from before this job quiet). */
const WINDOW_HOURS = 72;

export type FetchPostStates = (ids: string[]) => Promise<Map<string, ZernioPostState>>;
export interface TikTokVerifyResult {
  checked: number;
  published: number;
  failed: number;
  unknown: number;
}

interface Row {
  id: string;
  platform_post_id: string;
  due_at: Date | string;
  checks: number;
  last_check: string | null;
}

// A late approval is handed over for "now + 5 min" (engine NATIVE_MIN_LEAD_MS) while scheduled_for keeps the old time.
// A TikTok video id (all digits) instead of Zernio's own id means it was live at hand-off: nothing to ask.
const CANDIDATES_SQL = `
  select id, platform_post_id, greatest(scheduled_for, updated_at + interval '5 minutes') as due_at,
         coalesce((trial->'tiktokCheck'->>'n')::int, 0) as checks, trial->'tiktokCheck'->>'at' as last_check
    from batch_items
   where platform = 'tiktok' and status = 'published'
     and scheduled_for > $1::timestamptz - make_interval(hours => ${WINDOW_HOURS}) and scheduled_for <= $1::timestamptz
     and coalesce(platform_post_id, '') <> '' and platform_post_id !~ '^[0-9]{15,20}$'
     and coalesce(trial->>'tiktokDraft', '') <> 'true'
     and coalesce(trial->'tiktokCheck'->>'state', 'unknown') = 'unknown'
     and coalesce((trial->'tiktokCheck'->>'n')::int, 0) < ${TIKTOK_CHECK_AFTER_MIN.length}
   order by scheduled_for`;

const dueNow = (r: Row, now: Date): boolean =>
  now.getTime() >= new Date(r.due_at).getTime() + TIKTOK_CHECK_AFTER_MIN[r.checks]! * 60_000 && (!r.last_check || now.getTime() - Date.parse(r.last_check) >= MIN_GAP_MIN * 60_000);

export function tiktokRefusedMessage(reason?: string): string {
  const why = reason ? sanitizeForLog(reason).replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return `${TIKTOK_REFUSED_LATER}${why ? `: "${why}"` : " (it gave no reason)"}. It won't be sent again. Check your TikTok profile; if it isn't there, post the clip by hand in the TikTok app.`;
}

export const tiktokStuckMessage = (status: string): string =>
  `${TIKTOK_REFUSED_LATER}. Two days later Zernio still lists it as "${sanitizeForLog(status).slice(0, 40)}", so it may still go out: look at it in Zernio before you post the clip by hand.`;

export async function runTikTokVerifyOnce(db: Queryable, fetchStates: FetchPostStates, opts: { now?: Date; log?: (l: string) => void } = {}): Promise<TikTokVerifyResult> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? ((l: string) => console.log(l));
  const out: TikTokVerifyResult = { checked: 0, published: 0, failed: 0, unknown: 0 };
  const rows = ((await db.query(CANDIDATES_SQL, [now.toISOString()])).rows as Row[]).filter((r) => dueNow(r, now));
  if (!rows.length) return out;
  let states = new Map<string, ZernioPostState>();
  try {
    states = await fetchStates(rows.map((r) => r.platform_post_id));
  } catch (err) {
    log(`[tiktok-verify] could not read Zernio: ${sanitizeError(err)}`); // counts as a check: the number of calls stays bounded
  }
  for (const r of rows) {
    const s: ZernioPostState = states.get(r.platform_post_id) ?? { state: "unknown" };
    out.checked++;
    out[s.state]++;
    const stuck = s.state === "unknown" && s.status && r.checks + 1 === TIKTOK_CHECK_AFTER_MIN.length ? tiktokStuckMessage(s.status) : null;
    if (s.state === "failed" || stuck) {
      // An earlier, handled failure of the same post (reset, approved again) must not swallow this one: it reopens.
      await db.query(
        `insert into alerts (kind, batch_item_id, platform, message, created_at) values ('final-failure', $1, 'tiktok', $2, $3)
         on conflict (kind, batch_item_id) do update set message = excluded.message, created_at = excluded.created_at,
           acknowledged_at = null, acknowledged_session = null, pushed_at = null
         where alerts.message is distinct from excluded.message`,
        [r.id, stuck ?? tiktokRefusedMessage(s.state === "failed" ? s.reason : undefined), now.toISOString()],
      );
    }
    // updated_at stays: it dates the hand-off (due_at above).
    await db.query(
      `update batch_items set trial = coalesce(trial, '{}'::jsonb) || jsonb_build_object('tiktokCheck', $2::jsonb),
              platform_post_url = coalesce(nullif(platform_post_url, ''), $3)
        where id = $1 and status = 'published'`,
      [r.id, JSON.stringify({ state: s.state, n: r.checks + 1, at: now.toISOString() }), s.state === "published" ? (s.url ?? null) : null],
    );
  }
  log(`[tiktok-verify] checked ${out.checked}: ${out.published} live · ${out.failed} failed · ${out.unknown} not confirmed`);
  return out;
}

/** Read-only toward Zernio, own tables only, so it runs in dry-run too. No Zernio keys → not scheduled. */
export async function registerTikTokVerifyJob(boss: CronBoss, db: Queryable, zernio: { apiKey: string; accountId: string; baseUrl?: string } | null, log: (l: string) => void = console.log): Promise<boolean> {
  if (!zernio) return false;
  await boss.createQueue(QUEUES.tiktokVerify);
  await boss.work(QUEUES.tiktokVerify, async () => await runTikTokVerifyOnce(db, (ids) => fetchZernioPostStates(zernio, ids), { log }));
  await boss.schedule(QUEUES.tiktokVerify, TIKTOK_VERIFY_CRON);
  return true;
}
