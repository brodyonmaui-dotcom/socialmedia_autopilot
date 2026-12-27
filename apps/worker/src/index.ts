import { CAPABILITIES } from "@autopilot/core";
import { createPool } from "@autopilot/db";
import { createQueue } from "./queue.js";
import { resolveRunMode } from "./run-mode.js";
import { registerHealthJob } from "./jobs/health.js";
import { registerOutboxJob } from "./jobs/register-outbox.js";
import { startupStatus, writeWorkerStatus, type HeartbeatInfo } from "./jobs/heartbeat.js";
import { registerTokenHealthJob, tokenHealthConfigFromEnv } from "./jobs/token-health.js";
import { registerTikTokVerifyJob } from "./jobs/tiktok-verify.js";
import { registerAlertPushJob } from "./jobs/alert-push.js";
import { registerServerCheckJob } from "./jobs/server-check.js";
import { accountStartupLine, analyticsSourcesFromEnv, registerAccountIngestJob } from "./jobs/account-ingest.js";
import { registerPostNumbersJob } from "./jobs/post-numbers.js";
import { registerResearchRefreshJob, researchEnvFromEnv, researchStartupLine } from "./jobs/research-refresh.js";
import { commentCredentialsFromEnv, createInstagramDmSource, credentialsFromEnv, prepareCommentSources } from "@autopilot/adapters";
import { killEnvFromEnv } from "@autopilot/engagement";
import { PgEngagementStore } from "./jobs/engagement-store.js";
import { r2StorageFromEnv, setFfmpegCrossProcessLock } from "@autopilot/media";
import { registerArchiveCleanJob } from "./jobs/archive-clean.js";
import { registerMediaFingerprintJob } from "./jobs/media-fingerprint.js";
import { retireOldJobs } from "./jobs/retired.js";
import { startEditor } from "@autopilot/media/src/editor-start.js";
import { clearLeftoverTempDirs, registerMediaIngestJob } from "./jobs/media-ingest.js";
import { registerAutoEditJobs } from "./jobs/auto-edit.js";
import { blocklistFromEnv, engagementStartupLine, registerEngagementJobs, triageClientFromEnv } from "./jobs/register-engagement.js";
import { registerDailyInstagramJob } from "./jobs/daily-instagram.js";
import { registerWeeklyDraftJob } from "./jobs/weekly-draft.js";
import { registerIgCatchupJob } from "./jobs/ig-catchup.js";
import { registerRollPastDraftsJob } from "./jobs/roll-past-drafts.js";
import { registerReviewNudgeJob } from "./jobs/review-nudge.js";
import { pgFfmpegLock } from "./jobs/ffmpeg-lock.js";

if (process.env.NODE_ENV !== "production") {
  const { existsSync } = await import("node:fs");
  if (existsSync(".env")) process.loadEnvFile(".env");
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}

const boss = createQueue(databaseUrl);
const pool = createPool(databaseUrl);
await boss.start();
await retireOldJobs(boss, pool);
await registerHealthJob(boss);

// One decision for the whole worker: live only with DRY_RUN=false AND the live key (see run-mode.ts).
const runMode = resolveRunMode(process.env, process.argv);
if (runMode.reason) console.log(runMode.reason);
const dryRun = runMode.dryRun;
const live = runMode.live;
const credentials = credentialsFromEnv(process.env);
const timeZone = process.env.TZ_CREATOR; // .env only, never committed; required for a live run
const TZ_NOTICE = "[outbox] TZ_CREATOR not set: dry-run counts cap days in UTC";
if (!timeZone) {
  if (!dryRun) {
    console.error("TZ_CREATOR is not set: refusing a live outbox (daily caps are per creator-local day)");
    process.exit(1);
  }
  console.log(TZ_NOTICE);
}
// F18 heartbeat (settings.worker_status): fixed strings only (run-mode refusal / TZ notice), never the zone itself.
const heartbeat: HeartbeatInfo = {
  dryRun,
  reason: [runMode.reason, timeZone ? null : TZ_NOTICE].filter(Boolean).join("; ") || null,
  startedAt: new Date().toISOString(),
};
await writeWorkerStatus(pool, startupStatus(heartbeat));
await registerOutboxJob(
  boss,
  pool,
  {
    dryRun,
    timeZone,
    publicMediaBase: process.env.PUBLIC_MEDIA_BASE ?? "",
    credentials,
  },
  heartbeat,
);
await registerTokenHealthJob(boss, pool, tokenHealthConfigFromEnv(process.env));
// Zernio accepting a scheduled TikTok isn't TikTok publishing it: read back what became of it (read-only, never resends).
await registerTikTokVerifyJob(boss, pool, credentials.tiktok ?? null);
const analyticsCfg = analyticsSourcesFromEnv(process.env);
// Account-wide analytics (all recent IG/YT posts, incl. ones posted by hand): read-only, every 6 h.
await registerAccountIngestJob(boss, pool, analyticsCfg, timeZone);
// Each Instagram post of the app by its id, 1 to 28 days after it went out (trial reels too): read-only, hourly.
await registerPostNumbersJob(boss, pool, analyticsCfg);
// Research refresh: ideas + hooks every 3 days (read-only on Instagram, own tables only), so it runs in dry-run too.
await registerResearchRefreshJob(boss, pool, researchEnvFromEnv(process.env)).then(() => console.log(researchStartupLine(researchEnvFromEnv(process.env))));
// Alert push (F8): private notifications to the creator, so it runs in dry-run too. No VAPID → one log line, not registered.
await registerAlertPushJob(boss, pool, process.env);
// Nightly backup too old, disk almost full: one alert each. Read-only apart from its own alerts, so in dry-run too.
await registerServerCheckJob(boss, pool, process.env);

// Weekly loop (F14): Sunday 18:00 top-up of next week's drafts (empty captions, never approved; paused by settings.auto_drafts)
// in TZ_CREATOR via pg-boss `tz`. Own tables only, so it runs in dry-run too. No zone → not scheduled.
await registerWeeklyDraftJob(boss, pool, timeZone);

// Daily Instagram top-up (F20 D): 17:00 creator-local, tops tomorrow up to the daily minimum with template-captioned drafts
// (never approved). Own tables only, so it runs in dry-run too. No zone → not scheduled.
await registerDailyInstagramJob(boss, pool, timeZone);

// F30 roll-past-drafts: hourly, drafts (status 'draft' only) more than 15 min past their time move to the next open
// slots and STAY drafts (never approved); one 'drafts-rolled' alert per run that moved anything. Paused by
// settings.roll_past_drafts = false (default on). Own tables only, so it runs in dry-run too. No zone → not scheduled.
await registerRollPastDraftsJob(boss, pool, timeZone);

// Review nudge (2026-12-08): daily 09:41 creator-local, one 'review-waiting' alert (pushed) when edits wait in Review,
// or when nothing was made in 2 days. Never approves or makes anything. Own tables only, so it runs in dry-run too.
await registerReviewNudgeJob(boss, pool, timeZone);

// Own media tables only (nothing is published), so these run in dry-run too.
const mediaStorage = r2StorageFromEnv(process.env);
clearLeftoverTempDirs(); // a restart keeps the container's /tmp; before any media job starts
// F28: heavy ffmpeg runs also take a SHARED Postgres lock, so a one-off catch-up CLI container (EXCLUSIVE) never overlaps them.
setFfmpegCrossProcessLock(pgFfmpegLock(pool, { exclusive: false }));
// F26 A: duplicate guard v2 fingerprints for clips that have none yet (20 per tick, one ffmpeg at a time).
await registerMediaFingerprintJob(boss, { db: pool, storage: mediaStorage });
// The files of videos he archived a week ago leave storage, once he has said so on Library → Archived.
await registerArchiveCleanJob(boss, { db: pool, storage: mediaStorage });
console.log(`[media] storage=${mediaStorage ? "r2" : "not set (media jobs fail with a config alert)"}`);

// Browser upload (F23): an 'uploaded' file → metadata stripped, location re-checked → a Library clip; the raw
// incoming/ object is deleted afterwards. Own tables only, nothing is published, so it runs in dry-run too.
await registerMediaIngestJob(boss, {
  db: pool,
  storage: mediaStorage,
  connectionString: databaseUrl,
  ...(timeZone ? { startEditor: () => startEditor(pool, { env: process.env, timeZone, later: (f) => void f() }) } : {}),
});

// F27 auto-edit: queued auto edits → finished videos in REVIEW (never scheduled or approved), one at a time under the
// ffmpeg gate; 03:30 creator-local top-up while Review + Ready is short (settings.auto_edit_min_queue, 0 = off).
// Own tables + R2 only, so it runs in dry-run too. No zone → the top-up is not scheduled (the tick still runs).
await registerAutoEditJobs(boss, { db: pool, storage: mediaStorage, blocklist: blocklistFromEnv(process.env), anthropicKey: process.env.ANTHROPIC_API_KEY?.trim() || undefined }, timeZone);

// F28 Instagram catch-up: daily 04:10 creator-local, OFF unless settings.ig_catchup_auto = true AND the probe flag
// settings.ig_catchup_probe_ok = true. New Instagram reels → TikTok / YouTube DRAFTS only (never Instagram, never
// approved); own tables + R2 + read-only platform calls, so it runs in dry-run too. No zone → not scheduled.
await registerIgCatchupJob(boss, {
  db: pool,
  storage: mediaStorage,
  instagram: credentials.instagram ? { accessToken: credentials.instagram.accessToken, igUserId: credentials.instagram.igUserId, graphVersion: credentials.instagram.graphVersion } : null,
  zernio: credentials.tiktok ? { apiKey: credentials.tiktok.apiKey, accountId: credentials.tiktok.accountId } : null,
  timeZone,
});

// Engagement (F3): same run mode as the outbox.
const commentCreds = commentCredentialsFromEnv(process.env);
// YouTube without YT_CHANNEL_ID: the channel id is looked up once (channels.list?mine=true), again at the next poll if that fails; TikTok via Zernio when its keys exist.
const commentSources = await prepareCommentSources(commentCreds);
const dmSource = commentCreds.instagram ? createInstagramDmSource(commentCreds.instagram) : null;
const triage = triageClientFromEnv(process.env, pool);
await registerEngagementJobs(boss, pool, {
  sources: commentSources,
  dmSource,
  igUserId: commentCreds.instagram?.igUserId ?? null,
  triage,
  dmTriage: process.env.ANTHROPIC_API_KEY?.trim() ? triage : null,
  blocklist: blocklistFromEnv(process.env),
  dryRun,
  live,
});
const engagementSettings = await new PgEngagementStore(pool).loadSettings();

const configured = (["instagram", "youtube", "tiktok"] as const).filter((p) => credentials[p]);
console.log(`worker started · dry_run=${dryRun} · platforms=${Object.keys(CAPABILITIES).join(",")} · adapters=${configured.join(",") || "none"}`);
console.log(accountStartupLine(analyticsCfg));
console.log(`${engagementStartupLine(engagementSettings, live, killEnvFromEnv(process.env))} · comment sources=${[...commentSources.keys()].map((p) => (p === "tiktok" && commentCreds.tiktok === true ? "tiktok(stub: no Zernio keys)" : p)).join(",") || "none"} · dm=${dmSource ? "read-only" : "none"}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await boss.stop();
    await pool.end();
    process.exit(0);
  });
}
