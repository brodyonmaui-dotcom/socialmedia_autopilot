# Approved posts didn't go out

Use this when posts were approved in the app but nothing reached TikTok, YouTube or Instagram by the time they were due. One read-only script collects everything, and its output is safe to paste into chat. If an item already shows `failed` or `unknown`, start with [failed-or-unknown-post.md](failed-or-unknown-post.md).

## 1. Run it on the VPS and paste the output
```sh
ssh autopilot
/opt/autopilot/infra/diagnose-posting.sh     # read-only; works from any directory
```
It changes nothing. `git fetch` only updates `origin/main`. Everything else is `docker compose ps/logs/inspect/exec` plus SELECTs in a read-only transaction. Paste the **whole** output into the chat.

The output never contains secrets, captions, file paths, IPs, domains or the time-zone name. Env variables show as `set`/`missing` (`DRY_RUN` shows `true`/`false`, `WORKER_LIVE` shows `1`/`not-1`). Log lines are redacted, and any value from `.env` that still shows up is replaced by `<NAME>`. All times are UTC.

Sections: 1 code, 2 containers, 3 env presence (`.env` vs the running worker), 4 worker log (24 h), 5 migrations, 6 posts in now ± 36 h with a **why not due** label per item, 7 pg-boss (`outbox-tick`), 8 open alerts. The last block is a numbered **VERDICT** list in check order. Fix the first item first, then run the script again.

## 2. What each VERDICT means and the fix
Steps marked **[changes state]** are yours to run. An agent asks first.

| VERDICT starts with | Meaning | Fix |
|---|---|---|
| `worker not running` / `worker restarting` | The worker container is down or crash-looping | `cd /opt/autopilot/infra && docker compose logs --tail 80 worker`, then paste the redacted error. A common cause is a missing `TZ_CREATOR` in a live run |
| `db not running` | Postgres is down, so every DB check is `n/a` | `docker compose logs --tail 50 db`. Don't touch the volume. See [restore.md](restore.md) only if data is lost |
| `code behind origin/main` / `worker older than code` | A fix is merged but not deployed, or the image wasn't rebuilt | [deploy.md](deploy.md): `git pull`, then `cd infra && docker compose up -d --build` **[changes state]** |
| `DRY_RUN not false` / `WORKER_LIVE not 1` / `worker running dry-run` / `live refused` / `dry-run would publish` | The worker runs dry-run. It logs "would publish" and sends nothing. Two keys are needed | Set `DRY_RUN=false` **and** `WORKER_LIVE=1` in `.env`, then `cd infra && docker compose up -d worker` **[changes state]**. Check that the startup line says `dry_run=false`. The first real post per platform needs the creator's OK ([first-real-post.md](first-real-post.md)) |
| `worker env differs from .env` | `.env` was edited but the worker wasn't recreated, so it still has the old values | `cd infra && docker compose up -d worker` **[changes state]** (a `restart` keeps the old env) |
| `TZ_CREATOR missing` | A live worker refuses to start without it (daily caps use the creator's local day) | Add it to `.env` (never to git), then recreate the worker **[changes state]** |
| `PUBLIC_MEDIA_BASE missing` / `media base invalid` | Every outbox tick is skipped and one `config` alert is raised | Set an absolute `https://` base in `.env`, then recreate the worker **[changes state]** |
| `<platform> credentials missing` | Due items exist but that platform has no adapter, so they're skipped silently, not failed | [token-renewal.md](token-renewal.md): put the names from section 3 into `.env` (not only `.secrets/`), then recreate the worker |
| `token/auth errors` | 401/403, `invalid_grant`, an expired token or similar in the worker log | [token-renewal.md](token-renewal.md) for the platform shown |
| `migrations missing` | The code expects tables or columns the DB doesn't have | [migrations.md](migrations.md) (back up first) |
| `batch not approved` / `item not approved` / `no approved_at` | The approval gate: the worker only fires items that are approved, have `approved_at` set and sit in an `approved` batch | Approve the items, or Approve all, in the app (batch page) |
| `media has no r2_key` | The clip has no clean (metadata-stripped) file in storage, so it's never sent | Upload the clip again from the Library (Upload page) so the worker makes a clean copy ([uploads.md](uploads.md)) |
| `in backoff` | A retry is waiting for `next_attempt_at` | Wait. Read the item's `err=` code/class in section 6 |
| `post failed` / `post unknown` / `outbox FAILED/UNKNOWN` / `open alerts` | The engine tried and gave up, or can't tell whether the post exists | [failed-or-unknown-post.md](failed-or-unknown-post.md). Look on the platform first, never resend blindly |
| `in flight (publishing)` | Claimed by a tick that didn't finish. The next tick settles it through the existence check | Wait 10 min (a row stuck over 5 min is settled on the next tick). If it becomes `unknown`, use [failed-or-unknown-post.md](failed-or-unknown-post.md) |
| `due but not sent` | The item passes the gate but wasn't sent. Usually a dry-run mode, a missing adapter, a daily cap or a stopped tick (see the other verdicts and the `cap hold` count in section 4) | Fix the run-mode / adapter / pg-boss verdicts first |
| `outbox-tick not scheduled` / `never completed` / `not completing` / `backlog` / `jobs failing` / `pgboss unreadable` | The every-minute tick isn't running, or it throws | `docker compose logs --tail 80 worker`. The worker creates the queue and schedule at startup (`apps/worker/src/jobs/register-outbox.ts`). A recreate **[changes state]** re-registers them |
| `no posts scheduled within 36 h` | Nothing in the window: the items have no time, or sit in another week | Check the batch in the app. "Fill missing times", then approve |

YouTube and TikTok are handed off up to 24 h before `scheduled_for` and hold their own clock. Instagram fires at `scheduled_for`. Snapchat is assisted and never fired by the worker (`timing=` in section 6).

## Diagnose content (library, reuse, upcoming, uploads)

To see what is in the library and how clips are reused (for a redesign, or when the same clip keeps coming back), run **`./infra/diagnose-content.sh </dev/null`** on the VPS and paste it. Read-only (SELECTs in a read-only UTC transaction), no zone name, no paths (clip names are basenames), captions cut to 40-50 characters, no URLs or tokens. Sections: 1 library (status, pillar, folder, source, fingerprint coverage, upload sizes, oldest/newest), 2 usage per platform and the 15 most-reused clips, 3 the next 14 days with the job that created each item and how often the clip appears elsewhere in 90 days, 4 `account_posts` linked vs unlinked, 5 the last 30 uploads (the "uploaded" moment is not stored, so times are created to finished), 6 pg-boss job states and open / duplicate-held alerts, 7 a few settings (no secrets). The `VERDICT` list at the end is observations, not necessarily faults.

## Diagnose reels (auto edits made little, little posted)

When the overnight auto-edit top-up made few or no reels, or reels sit unposted, run **`./infra/diagnose-reels.sh </dev/null`** on the VPS and paste the output. To run it before it is merged, use the one-line PowerShell command from its pull request: it fetches the branch, writes the pinned file to a temp file and runs that. The script uses `/opt/autopilot` when the copy isn't inside the repo, and `AUTOPILOT_ROOT` overrides the location. It is read-only: SELECTs in a read-only UTC transaction plus `docker compose ps/logs/exec`. The output has env names as `set`/`missing` only, short ids, sound names cut to 30 characters, errors cut to 80 and redacted, and no paths, URLs or zone name. Any `.env` value that still shows up is replaced by `<NAME>`.

Sections: 1 env (`TZ_CREATOR`, `ANTHROPIC_API_KEY`, `R2_*`; `.env` vs worker), the pg-boss schedules for `auto-edit` / `auto-edit-plan`, the last 7 top-up runs (min, have, queued, skipped, per template). 2 settings (`auto_edit_min_queue`, `auto_edit_daily`, `auto_drafts`, music mode and pinned sound per template, `gym_split`, AI spend this month). 3 the queue now: Review / Ready / queued edits, have vs min, and **would tonight's top-up run?** 4 sounds and how often each was used in 30 days. 5 auto edits in 14 days, with totals per template × status and where the finished edits are now. 6 lifecycle-`new` footage by role × type, with motion and vision-label coverage. 7 posts in the last and next 7 days by platform × status, plus the approval gate. 8 worker log lines for 72 h. 9 a **VERDICT** list, most blocking first.

| Verdict starts with | Fix |
|---|---|
| `top-up not registered` | Set `TZ_CREATOR` in `.env`, then `cd infra && docker compose up -d worker` **[changes state]** |
| `top-up skipped` / `edit(s) waiting in Review` | Open Review: Approve & schedule or discard. The top-up only makes new edits while Review + editor-made Ready + queued < `auto_edit_min_queue` (uploaded or imported Ready videos don't count since 2026-12-09) |
| `no vision labels` / `ANTHROPIC_API_KEY missing` / `AI budget used up` | Day and split breakdowns need recognised exercises. Gym edits still work. Adding the key or raising the budget is budget-affecting: ask first |
| `raw clip(s) have no type` / `no unused typed gym footage` / `no new footage` | Upload footage and set its type (Workout or Physique) in the Library |
| `only N sounds` / `no active sounds` | Add sounds on the Sounds page |
| `still drafts` / `batch that isn't approved` / `auto drafting paused` | Approve on the batch page. `auto_drafts` is off by design (stop-gap), so Ready clips need scheduling by hand |

## Empty week / duplicates / stuck drafts

If next week has nothing on Instagram, or the same clip shows up twice, or drafts won't go forward, run **`./infra/diagnose-week.sh </dev/null`** on the VPS and paste it. It is read-only (SELECTs only) and prints UTC times, captions cut to 40 characters and no zone name. It shows next week's batches and items, the next 8 days one line per item, the last 5 `weekly-draft` / `daily-instagram` runs and the schedule rows, `batch-ready` alerts (14 days), how many library clips the jobs can still pick (eligible, not used in the last 28 days), per-day caps, duplicate clip pairs and stuck drafts. The `VERDICT:` list at the end names the likely cause. The job handlers return nothing, so a run's `output` is usually `-`: read the `MADE` lines (items the jobs created) instead.

| Verdict | Meaning | Fix |
|---|---|---|
| `no eligible unused clips` | Every eligible clip already has a non-rejected post in the last 28 days or in the future (`backfill used N` = clips used by items created in the last 7 days), so the jobs have nothing to pick | Add clips, or reject the surplus items so those clips are free again |
| `weekly-draft last result: skipped covered` / `no-clips` | Every day of next week already has a post, or the library had nothing to pick | See the counts in sections 2 and 6 |
| `<job> never ran` / `not scheduled` | The worker registers the cron at startup and needs `TZ_CREATOR` | [not-posting.md](not-posting.md) worker / `TZ_CREATOR` rows above |
| `Instagram cap reached on <day>` | The day is full for Instagram (`cadence.dailyCaps`) | Move an item or raise the cap in settings (budget-affecting: ask first) |
| `N duplicate clip pairs` | The same clip twice on one platform within 7 days | Reject one item in the calendar |
| `N stuck drafts are already posted on that platform` | Empty-caption drafts of a clip already published there | Reject them |
