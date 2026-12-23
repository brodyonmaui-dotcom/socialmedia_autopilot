# State (read this instead of history; updated 2026-12-23)

**2026-12-23 (deployed, no migration, next 0027): Sounds takes many files at once, each with what it's for and a note; a session measures and describes them, and can add cuts of audio he sent (`editor add-sounds`). Trading videos: several takes in one talk, charts shown over his voice (`edl.covers`), and a "Trading edit" cut to a sound (template `montage`). Not tried on real trading footage yet: the library has none. After the deploy: 39 sound cuts, 8 rules and the first clip notes are in; three waiting gym edits were replaced by fixed ones; the editing schedule runs again, each run with a fresh agent. Waiting for the next deploy: a fix may keep the caption of the version it replaces.**

**2026-12-22 (afternoon, needs a deploy with `infra/push-setup.sh`, no migration, next 0027): phone notifications fixed end to end (server keys by script, sign-up from Review, words of `edit-ready`/`missed-slot`, last result shown); Review: sent-back videos wait in one group, Discard asks why; "What Claude remembers" = short rules made from his words; the editor learns from the right videos (style sources per format, his own finished ones first; one line per clip looked at; what worked) and starts every run with an empty memory; gym look and sound after his first verdicts (`docs/editing-style.md` v2); calendar shows every platform of a video. Details: `docs/decisions.md` → Addendum (2026-12-22, second part). One fix can now go into every edit still waiting that shows the same fault (`editor plan`, `fixOf`), and an edit's light and crop are kept for the next session. Studio (the in-app editor) removed, Sounds now under Edit styles (`/sounds`), "Save video" in Review; the renderer it was built on stays (`docs/runbooks/renderer.md`).**

**2026-12-22 (day, needs a deploy, no migration, next 0027): "Talk instead" in Review's Redo (new container `speech`, `docs/runbooks/dictation.md`); push for a finished edit (`edit-ready`) and for a missed post with the reason; talking videos: only silences over 2 s are cut, word-by-word captions (`edl.captions`, `pnpm editor captions`), versions A/B of one video (`variantOf`). After the deploy: redo the first talking video in both versions, then the recurring editing session.**

**2026-12-22 (night, needs a deploy, no migration): talking first. Recordings up to 12 GB, many shorts from one (`docs/editing-style.md`, skill `edit-videos` → Long recordings); Approve→posted proven end to end and five silent stops fixed; new job `tiktok-verify`, new alert `comments-stale`. Three edits wait in Review for the creator's verdict; the nightly editing schedule comes after it. Open points: `docs/night-logs/2026-12-22.json`.**

**2026-12-22: Claude edits in the cloud (branch `claude/eager-noether-9pn6v7`, deployed with migration 0026, next 0027): token API `/app/api/editor`, `pnpm editor` bench, hard rules in `cloud-rules.ts`, skill `edit-videos`, `docs/editing-style.md`. Turn on: `docs/runbooks/cloud-editor.md`. Then three real test edits for his OK, then a schedule. **

**2026-12-22: loudness bug fixed (needs a deploy): the measuring pass in `edl.ts` had no concat, always failed, and the failure was swallowed, so every Studio / auto edit kept its raw volume instead of -14 LUFS. Now measured properly, and an unmeasurable file gets one-pass loudnorm.**

**2026-12-08: migration 0025 (next 0026): a post added for a clip at the very moment its last post goes out (or while it is filed away / marked as a style example) is refused with AP001 instead of sitting pending on a `posted` clip. `batch_items_lifecycle_after` re-runs the guard's check right after the clip's sync, under the clip lock; the lock is deliberately NOT in the BEFORE guard (it would come before the foreign-key checks and deadlock with addItem's `FOR UPDATE` on the week row: ~300 deadlocks per 1,500 writes in a local stress run). Apply after 0024 (`docs/runbooks/migrations.md`). Same PR, app side (no migration): Mark as style example (`markExamplesTx`) locks the clips `FOR NO KEY UPDATE` after their posts and re-reads the posts, so a draft committed between the read and the archive is rejected with the mark instead of staying pending on the archived example. The PR also carries PR #43 (0024) until #43 merges.**

**2026-12-08: reels quality + flow (no migration): gym edits are never under 8 s / 4 reps (sets of 6–9 s used to make 5–7 s edits, some with 3 reps), the gym auto-pick uses the same floor; "Any sound" rotates (long enough for the edit, never the last edit's sound, least recently used first, a drop preferred for gym edits) instead of a blind random pick; a daily 09:41 `review-waiting` push says how many edits wait in Review (the `ready-for-approval` push had lost its writer in S1.5). `docs/runbooks/auto-edit.md`.**

**2026-12-07: migration 0024 (next 0025): the clip lifecycle trigger locks the clip row `FOR NO KEY UPDATE`, so two writes for one clip can't deadlock; **applied on the VPS 2026-12-08** (server-only steps in `docs/runbooks/migrations.md`). Also: the handoff skip-race tests and the 0019 re-run test no longer flake each other.**

**2026-12-07: PR #42 = Library findability (search works and looks in every chip incl. upload file names, "Show it" on duplicate uploads, Recently added sections, Raw takes chip, bogus recording dates ignored) + My split v2: each day may carry its weekday and the creator's exercise names; "Paste your program" (Styles → Workout → My split) fills the form in the browser (split-import.ts: day names, weekdays, exercise names only; sets, reps, notes, warm-ups and cooldowns dropped; the pasted text is never sent). The editor uses them: matchSplitDay scores the day's exercises, the session's weekday (+0.2) and a clip name's day word (+0.3), so two leg days are told apart; labels use the creator's names (≤ 28 chars); the split breakdown picks one session per split day. Vocabulary +22 exercises (jumps, core, shoulder health). No migration (next 0024). Never commit the creator's real program: tests use made-up ones.**

**2026-12-04: next PR = F33 (`docs/design/F33.md`): templates learned from example videos — split breakdown, day breakdown (+ overlay mode for finished full logs), gym edit, talking (yap/trading); exercise vocabulary + vision v2 (posing), rep count, drop detection, grade; template params learned from style examples; style examples (other creators' videos) locked from posting, Studio and every picker; recency first. Also the 👍 reply allowlist for compliment/emoji-only comments. Migration 0023 (next 0024), with a one-time data step. Deploy: `docs/runbooks/auto-edit.md` → Deploy (F33).**

**2026-12-03: PR #40 = F30 (past drafts: Move to next open slot, Fix past drafts, hourly auto-roll of unapproved drafts) + F31 (Redo with feedback, rep detection, editor rules learned per type; migration 0022) + F32 (Instagram-style OFL fonts) + visible ⋯ dots. Migrations through 0022 (next 0023).**

**2026-12-02: PR #39 = S1 + F27 auto-edit (/review, /styles) + F28 Instagram catch-up + F29 TikTok reach + Studio repair; migrations 0019–0021 (next 0022). Captions follow the creator-set video_type. Next: S2 (whisper transcript + frames → Haiku understanding) and yap/trading presets.**

**2026-11-29: the plan to the deadline is `docs/ROADMAP-auto-edit.md` (record → auto-edit → review → post). Automatic drafting from random library clips is paused (`settings.auto_drafts`, stop-gap).**
**S1 built (branch `claude/trusting-tesla-7v1824`, migration 0019 pending on the VPS):** clip lifecycle + role + video type enforced by DB triggers (`docs/runbooks/lifecycle.md`), direct-to-R2 typed uploads with resume, leaner ingest (2 ffmpeg + 2 ffprobe before done, shared ffmpeg gate, notify-driven), Sort your library, prune batch A. Deploy: `docs/runbooks/s1-deploy.md`. Next: S2 (transcript + Haiku understanding + captions from content).

## What it is
Single-creator tool: phone-first dashboard + always-on worker that posts approved weekly batches to Instagram, YouTube Shorts, TikTok and Snapchat, handles routine engagement, and reports what works. Not a SaaS. Deadline Jan 8, 2027.

## What exists
- Web dashboard (`apps/web`, basePath `/app`): Home, Calendar (replaced Batches), Inbox (+DMs), Library, Research, Platforms (incl. Snapchat handoff), Alerts, Notifications, Settings, passkey login.
- Worker jobs (`apps/worker/src/jobs`): health, outbox-tick, token-health, account-ingest, research-refresh, alert-push, weekly-draft (Sun 18:00 local: tops up next week, 1 library clip/uncovered day to IG+YT+TikTok, empty captions, `batch-ready` push), studio-render, engagement poll/triage/send, dm-poll.
- S1.5 prune batch A removed: reel maker, Touch-up, Analytics pages + hourly analytics-ingest, laptop ingest (`tools/ingest-agent`, `/post-ready`), weekly report, `schedule-batch` / `schedule-catchup` / `find-duplicates` / night report scripts, redirect stubs (`/batches`, `/more`, `/handoff`). Sounds moved to `/studio/sounds`.
- Packages (`packages/*`): core (scheduler, outbox, lifecycle), adapters, db (migrations 0001-0026, next 0027), media, analytics, research, engagement.

## What's deployed
VPS runs `main` (DB: migrations 0001-0026 applied, checked 2026-12-22). **Worker is LIVE since 2026-11-19** (`DRY_RUN=false`, `WORKER_LIVE=1`); YouTube/TikTok confirmed posting through the outbox. Check anytime with `./infra/diagnose-posting.sh`.

## Platform status
- Instagram: direct (Graph API). First real posts done 2026-11-12; trial reels refused (code 10 / 2207081), so regular reels with a flag.
- YouTube: direct (Data API v3). First live upload through the outbox done (private + `publishAt`).
- TikTok: Zernio. First live direct post done through the outbox.
- Snapchat: assisted (share sheet, 1 Spotlight/day). No API post.

## What's next
- **2026-11-26 (F23)**: browser upload of files or a whole folder (`/library/upload`, chunked through the server to R2 `incoming/`, worker `media-ingest` strips metadata → library with folder = parent dir; **migration 0017**), Ready to post → Approve & schedule; audit fixes (no caption reuse, findExisting excludes known post ids, IG same-caption block, missed-slot alert reopens, TikTok reply 5xx = unknown, trial reel failures after publish = unknown, add-to-calendar locks its whole horizon). **Studio** (`/studio`, F24): timeline of library clips (trim, split, reorder, speed), text overlays, sound under the original, fit/fill, cover; exact ffmpeg render in the worker → Library + Ready to post. No migration.
- **2026-11-23**: Already posted on <Platform> (reject with reason), duplicate-clip block warning + job skips, Move dialog next-open-slot chips, clip video preview (guarded `/media/clip/<id>`), library folders by week (**migration 0016**), weekly/daily jobs store their result as pg-boss output. Empty-Instagram-week diagnosis pending the creator's `infra/diagnose-week.sh` output.
- **F20 (2026-11-23, `docs/design/F20.md`)**: notifications show inbox work as grouped rows (one per platform) with actions; replies drafted on every platform without an AI key (simple praise only; never auto-sent); YouTube channel auto-resolved; TikTok comments via Zernio; Touch-up auto-queues fixes and sets unfixable clips aside; daily Instagram drafts (min 2/day, template captions); reel maker (sounds + Make a reel, **migration 0015**); trial reels alert at 200 IG followers + Settings toggle (off).
- **F19 (2026-11-20, `docs/design/F19.md`)**: per-platform approval state, clear Approve all, Approve in every card's ⋯ menu, auto-schedule missed posts (series "Day N" first, stays approved), actionable notifications, no Search/theme buttons (Dark mode in Settings), 12-hour times, Keep all fixes, Instagram check reads 50 posts and separates "can't check" from "not found". No migration.
- **Posting stopped 2026-11-19 (F18).** Cause confirmed: worker left in dry-run after the first-real-post runbook. Fixed in code: missed-slot guard (no burst of overdue posts), worker heartbeat `settings.worker_status`, "Posting is off" banner on Home/Calendar. On the VPS: `./infra/diagnose-posting.sh` → `docs/runbooks/not-posting.md`.
- F17 (run 5): his phone check of run 4; real-data shake-out of account-ingest, research-refresh, media-recheck, media-fix (`docs/prep/run-5-plan.md`).
- F14 weekly loop: built 2026-11-19 (no migration). Captions: `pnpm skill:weekly-batch pending` → `fill <file> --write`. Needs `TZ_CREATOR` in the worker env or the jobs aren't scheduled.
- Small follow-ups in run-5-plan item 4; codebase map refresh.

## Where things live
- `docs/decisions.md`, `docs/research.md` (verification log at the end), `docs/voice.md`, `docs/content-playbook.md`
- `docs/runbooks/` (deploy, migrations, first-real-post, ...), `docs/design/ui-system.md` + `F13.md`-`F15.md`
- `docs/prep/codebase-map.md`, `docs/prep/run-5-plan.md`, `docs/fable-week.json` (tracker)
- `docs/archive/` (old night logs/reports, run 2-5 prep, finished designs; see its README)

## Commands
`pnpm install` · `pnpm typecheck` · `pnpm test` · `pnpm simulate-week` · `pnpm simulate-engagement` · `node scripts/check-public-leaks.mjs`
