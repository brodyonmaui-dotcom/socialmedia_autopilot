# Migrations

`packages/db/migrations/NNNN_name.sql`, applied in filename order by `pnpm --filter @autopilot/db migrate` (`packages/db/src/cli-migrate.ts`):
- The table `schema_migrations(id, applied_at)` records what has run; already-applied files are skipped, so re-running is safe.
- Each file runs in **one transaction** with its `schema_migrations` insert. A failure rolls that file back and stops; files before it stay applied.
- Nothing runs migrations automatically: not the worker, not `web`, not deploy.

**VPS status (checked 2026-12-08):** 0001-0024 applied, nothing pending.

## Per-file notes
A **pending** label below is from when that note was written; see the status line above.

- `0005_outbox.sql` (F1, PR #9): `batch_items.next_attempt_at`, the `alerts` table, `settings.cadence`. Check with `select id from schema_migrations order by id;`; the runner skips it if it's already there.
- `0006_auth_approval.sql` (F2): passkey/session/enrol-code/challenge/failure tables; `approved_at` on `batches` and `batch_items`; `batch_item_events` audit table; `scheduled_for` becomes nullable; a CHECK on `batch_items.status` (adds `rejected`).
  - **Order:** merge the F2 PR → back up → migrate → *then* `docker compose up -d --build`. The new worker only fires items with `approved_at` set in an `approved` batch.
  - It **backfills** `approved_at` on existing approved/queued/publishing/published/unknown/failed rows and marks their batches `approved`, so already-approved posts keep firing under the new gate.
  - After it: enrol the phone ([login.md](login.md)).
- Earlier: `0003_research.sql` (F6) and `0004_analytics.sql` (F5).
- `0008_alerts_push.sql` (F8) **pending**: `alerts.pushed_at` + `alerts.acknowledged_session`, the `push_subscriptions` table, an unpushed-alerts index. It **backfills** `pushed_at` on every existing alert so the push job never pages for history. Additive only; apply it before deploying the `/alerts` page (the page reads `acknowledged_session`). The creator applies it on the server.

- `0018_video_fingerprint.sql` (F26 A, duplicate guard v2) **pending**: two nullable columns on `media` (`fingerprint`, `fingerprint_at`) + one partial index. Additive only, re-running is safe. **Order:** back up → migrate → *then* deploy (the new worker and web read `media.fingerprint`; before the migration the calendar, the pickers and the outbox's duplicate check would error, and the outbox then HOLDS posts instead of sending them). After deploy the worker's `media-fingerprint` tick fills existing clips, 20 every 5 minutes (log line `[media-fingerprint] N fingerprinted, …`). Details: [duplicates.md](duplicates.md).

- `0019_lifecycle.sql` (S1, clip lifecycle) **pending**: `media.role/lifecycle/lifecycle_at/video_type/topic`, upload choices, the `media_analysis` table, and lifecycle guard/sync triggers on `batch_items` (a posted/used/archived or raw clip can't be scheduled, SQLSTATE AP001). It backfills the lifecycle from existing posts. **Order:** back up → migrate → *then* deploy. See [lifecycle.md](lifecycle.md) and [s1-deploy.md](s1-deploy.md).
- `0020_auto_edit.sql` (F27, auto-edit) **pending**: `sounds.beats/bpm`, `media.example_for`, the `auto_edits` table. Additive only, re-running is safe. **Order:** after 0019, before deploying the worker. See [auto-edit.md](auto-edit.md).

- `0021_ig_catchup.sql` (F28, Instagram catch-up) **pending**: two nullable columns on `media` (`source`, `ig_media_id` + a unique index) and a guard trigger that refuses any pending Instagram post for a clip that came from an Instagram reel (SQLSTATE AP001, like 0019). Additive only, re-running is safe. **Order:** back up → migrate → *then* deploy (the catch-up job writes the new columns). Nothing runs until you set the probe flag: [catchup.md](catchup.md).

- `0024_lifecycle_lock.sql` (lifecycle trigger lock) **applied on the VPS 2026-12-08** with the server-only steps below: replaces one function, `media_lifecycle_sync`, changing only how it locks the clip row (`FOR NO KEY UPDATE` instead of `FOR UPDATE`). Two transactions writing posts for the same clip at once could deadlock, and Postgres then aborted one of the writes. No table or data changes, no table locks; re-running it is safe. **Order:** any time after 0020 (back up → migrate); no code depends on it, so before or after a deploy both work. A hand re-run of 0019 or 0020 puts the old lock back: re-run 0024 after them.

- `0025_lifecycle_recheck.sql` (lifecycle re-check) applied 2026-12-22: replaces one function, `batch_items_lifecycle_after`, adding the guard's check right after the clip's sync, under the clip row lock. A post added for a clip at the very moment its last post went out (or while it was being filed away or marked as a style example) used to slip past the guard and sit pending on a `posted` clip, where the outbox held it with an alert; now the write is refused like any locked clip (SQLSTATE AP001, "already posted" in the app). No table or data changes, no table locks; re-running it is safe. **Order:** after 0024 (back up → migrate); no code depends on it, so before or after a deploy both work. Apply with the server-only steps below (`<file>` = `0025_lifecycle_recheck.sql`; the PR names the branch and commit to pin); step 3 prints `CREATE FUNCTION`, then `INSERT 0 1`. A hand re-run of 0019 puts the old function back: re-run 0024 and 0025 after it. Step 4 for 0025 (prints `t`):
  ```powershell
  ssh autopilot 'cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -d autopilot -At -c ''select prosrc ~* $q$for no key update$q$ from pg_proc where proname = $q$batch_items_lifecycle_after$q$'''
  ```
  Optional afterwards (read-only): clips that already ended up locked with a pending post, e.g. from before 0025. Nothing printed is the normal result; reject any listed post on the calendar.
  ```powershell
  ssh autopilot 'cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -d autopilot -At -c ''select m.id, m.lifecycle, count(*) from media m join batch_items bi on bi.media_id = m.id where bi.status in ($q$draft$q$,$q$approved$q$,$q$queued$q$,$q$publishing$q$,$q$unknown$q$,$q$failed$q$) and (m.role <> $q$final$q$ or m.lifecycle not in ($q$new$q$,$q$ready$q$,$q$scheduled$q$)) group by 1, 2'''
  ```

- `0026_cloud_edits.sql` (Claude's cloud editor) applied 2026-12-22: five nullable columns on `auto_edits` (`edl`, `caption`, `title`, `note`, `upload_id`), three length checks, one index. Additive only, re-running is safe. **Order:** back up → migrate → *then* deploy (Review reads the new columns; without them it can't load). See [cloud-editor.md](cloud-editor.md).

## Steps (server only: one file, no laptop setup)
Proven 2026-12-08 with 0024. The laptop needs only `ssh autopilot`: no Node, pnpm, `.env` or tunnel. The server reads the file from git at a pinned commit, and the `db` container's `psql` runs it plus its `schema_migrations` row in **one transaction**, which is exactly what the runner does for that file (the row's id is the filename, so the CLI skips the file later). Unlike the CLI it applies only the file you name, so another pending file with its own deploy steps isn't swept up.

The commands are written for Windows PowerShell. The outer `'…'` is PowerShell's; each `''` inside becomes one `'` on the server; SQL text uses `$m$…$m$` dollar quotes, so no `"` is needed (Windows PowerShell 5.1 mangles `"` inside arguments to programs like `ssh`). From a bash shell, write each `''` as `'\''`.

1. **Back up first**: step 1 of the laptop route below (that command works in both shells).
2. **Check** (changes nothing): the file's prerequisites are listed and the file itself isn't.
   ```powershell
   ssh autopilot 'cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -d autopilot -At -c ''select id from schema_migrations order by id'''
   ```
3. **Apply** **[changes state]**. Replace `<branch>` with the branch that has the file, `<rev>` with that commit's id (12+ characters) and `<file>` (twice) with the filename. If the file is already on the VPS's `main`, drop `git fetch -q origin <branch> && ` and use `HEAD` for `<rev>`.
   ```powershell
   ssh autopilot 'cd /opt/autopilot/infra && git fetch -q origin <branch> && git cat-file -e <rev>:packages/db/migrations/<file> && git show <rev>:packages/db/migrations/<file> | docker compose exec -T db psql -U autopilot -d autopilot -v ON_ERROR_STOP=1 -1 -f - -c ''insert into schema_migrations (id) values ($m$<file>$m$)'''
   ```
   Expect the file's command tags (0024: `CREATE FUNCTION`), then `INSERT 0 1`.
   - `git fetch` only downloads: the checked-out `main` that the containers run is untouched.
   - `git cat-file -e` stops the line before `psql` if the commit or file isn't there; otherwise `psql` would get an empty file and record the row for nothing.
   - `-1` with `ON_ERROR_STOP=1` rolls back the file **and** the row on any error. So `ERROR: duplicate key … schema_migrations_pkey` means it was already applied and nothing changed.
4. **Check that it took** (changes nothing). For 0024 this printed `t`:
   ```powershell
   ssh autopilot 'cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -d autopilot -At -c ''select prosrc ~* $q$for no key update$q$ from pg_proc where proname = $q$media_lifecycle_sync$q$'''
   ```

## Steps (from the laptop, through the SSH tunnel)
This is the route proven on 2026-11-11 (it needs Node, the repo's `node_modules` and a `.env` on the laptop): the laptop's `.env` `DATABASE_URL` points at local port 5433, forwarded to the VPS loopback Postgres.

1. **Back up first** **[changes state: writes one object to the R2 backups bucket]**
   ```sh
   ssh autopilot "cd /opt/autopilot/infra && docker compose exec -T backup /bin/sh /backup.sh"
   ```
   Expect `backup ok <timestamp> <size>`.
2. **Open a tunnel that closes itself** (exits once the command below disconnects):
   ```sh
   ssh -f -o ExitOnForwardFailure=yes -L 5433:127.0.0.1:5432 autopilot sleep 60
   ```
3. **Migrate** **[changes state]**, within 60 s of step 2:
   ```sh
   ./packages/db/node_modules/.bin/tsx packages/db/src/cli-migrate.ts   # run from the repo root
   ```
   Run it from the repo root. The CLI loads `.env` from the current directory, and `pnpm --filter @autopilot/db migrate` runs inside `packages/db`, where there's no `.env`, so it stops with "DATABASE_URL is not set" (seen 2026-11-12).
   Expect `applied: 0005_outbox.sql, 0006_auth_approval.sql` (or only `0006_auth_approval.sql` if 0005 was already applied, or `up to date, nothing to apply`).
4. **Deploy** the code that uses the new tables ([deploy.md](deploy.md)).
5. **Check:** `/app/login` loads on the phone after the basic-auth prompt; enrol with [login.md](login.md). Already-approved posts still show `approved` in their batch.

## If a migration fails
- The failing file is rolled back; earlier ones are kept. Read the error, fix the SQL in a PR (never edit an already-applied file), and re-run.
- To undo an applied migration: there are no down-migrations. Write a new forward migration, or restore the step-1 backup ([restore.md](restore.md)).
