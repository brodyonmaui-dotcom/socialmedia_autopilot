# Instagram catch-up: TikTok + YouTube drafts from your Instagram reels (F28, migration 0021)

Instagram is ahead of TikTok and YouTube. This takes your own Instagram reels and turns them into TikTok and YouTube **drafts**, with no manual download. You approve them on the phone like every other post. Nothing is ever posted to Instagram again: each reel is recorded as already published there, and the database refuses an Instagram post for these clips.

Spec: `docs/design/F28.md`. Facts: `docs/research.md` (verification log, 2026-12-01). Pace: `docs/backfill.md`.

## What it does with each reel
| Class | Means | What happens |
|---|---|---|
| `fetchable` | Instagram gives the file, original sound | TikTok and YouTube drafts |
| `music-url` | Instagram gives the file, music track | not downloaded (only original-sound reels are, your 2026-12-01 rule): TikTok is under **Needs your file**, no YouTube (Content ID). With the music flag on (below): a TikTok **inbox draft** (you add the sound in the app) |
| `no-file` | Instagram gives no file (licensed audio, including the IG audio library, or flagged) | listed under **Needs your file** |
| `already-elsewhere` | Already on TikTok/YouTube, matched by caption, length (YouTube) or the video fingerprint | nothing |
| `check` | Could already be there (weak match), or older than the TikTok/YouTube history reaches | listed under **Check by hand**; never drafted |
| `skip` | Trading posts older than 30 days (series episodes stay), reels you excluded, reels the app posted itself | nothing |

- **Series** ("Day N") go strictly in order on each platform. If an episode can't be drafted (check, needs your file, failed), the later episodes wait on that platform (`waits` in the table). Done is tracked **per platform**: a reel drafted for YouTube while TikTok waited gets its TikTok draft from the same library clip on a later run (no new download), as long as the clip can still be scheduled; if it is already posted or archived by then, it is listed under Check.
- **Pace:** TikTok at most 2 catch-up posts a day, YouTube 3, TikTok inbox drafts 3 (TikTok allows 5 pending). Your cadence caps still hold. Oldest first. Drafts start at least 2 hours from now.
- **Captions:** your Instagram caption's first line, adapted: YouTube title ≤ 60 characters and 3 hashtags, TikTok ≤ 5 hashtags, "Not financial advice." on trading. A line that names a place is dropped; if nothing is left, the caption stays empty ("needs a caption").
- **The file:** downloaded once to a temp file, all metadata stripped (location re-checked; a clip that still carries location is not kept), then stored in the library like an upload. The download link is never stored.

## 1. Deploy and migrate (once)
1. **[changes state]** Back up, apply `0021_ig_catchup.sql`, then deploy, as in [migrations.md](migrations.md) and [deploy.md](deploy.md). The worker image must be rebuilt (`docker compose up -d --build`): the commands below run inside it.

## 2. Probe (read-only)
```sh
ssh autopilot
cd /opt/autopilot && ./infra/probe.sh ig-media
```
It lists your first 5 reels (id, product type, audio type, shared to feed, file yes/no), downloads ONE reel to a temp file, prints resolution, bitrate and length, and the corner brightness stats used to spot a watermark, then deletes the file. It writes nothing to the database or storage.

Look at:
- **file yes/no** and **audio**: reels made with the IG audio library show `file no`.
- **ffprobe**: compare the resolution and bitrate with your Edits export (1080x1920, a few Mbps is fine).
- **watermark**: "no still, bright corner" is good. "possible watermark" means look at a downloaded clip before going on.
- **recent**: if you posted more reels in the last 30 days than it lists, trial reels are missing from the list (they won't be caught up).

## 3. Set the probe flag (your call)
Only after the probe looks right. **[changes state]**
```sh
cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c \
  "insert into settings (key, value) values ('ig_catchup_probe_ok', 'true') on conflict (key) do update set value = excluded.value, updated_at = now()"
```
Without it, `--apply` and the daily job refuse.

## 4. Plan (read-only)
```sh
cd /opt/autopilot && ./infra/probe.sh catchup --plan
```
One table: IG date, class, YouTube and TikTok plan (with the planned date), topic. Then **Check by hand** and **Needs your file**. Optional `--since YYYY-MM-DD` (default: 120 days back). Length and fingerprint are only checked at apply (they need the file).

## 5. Apply (drafts only)
**[changes state: media rows, R2 files, draft posts]**
```sh
cd /opt/autopilot && ./infra/probe.sh catchup --apply --max 10
```
Downloads, ingests and drafts up to `--max` reels (default 25), oldest first, one at a time. Run it again for the rest ("not reached … run again"). A re-run never makes a second copy (`ig_media_id` is unique).

**Run it (and `ig-media`) at a quiet time if you can**, not while you're uploading: it runs in its own container next to the worker on a small box (2 vCPU, no swap). Each ffmpeg step takes a database lock the worker's ffmpeg steps share, so the two never run ffmpeg at the same time; the uploads just wait a little. A `--since YYYY-MM-DD` that starts after the daily job's last point doesn't move that point (the daily job still reads the gap).

## 6. Approve on the phone
The drafts are on the calendar and in **Approve all** (a catch-up batch per week). Nothing goes out until you approve it. TikTok inbox drafts land in your TikTok inbox: add the sound from your saved sounds and post; clear them daily.

## Daily auto (optional, default off)
Every day at 04:10 your time the worker applies the reels posted since its last run (up to 10 a day), so every new Instagram reel becomes TikTok and YouTube drafts to approve. **[changes state]** to turn it on:
```sh
cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c \
  "insert into settings (key, value) values ('ig_catchup_auto', 'true') on conflict (key) do update set value = excluded.value, updated_at = now()"
```
Off again: the same with `'false'`. It also needs the probe flag. Log line: `[ig-catchup] N drafts from N reels · …`.

## Music reels (your call, default off)
Only original-sound reels are downloaded. If you also want reels that Instagram tags as music (and still gives a file for) to go to TikTok as inbox drafts, where you add the sound in the app, turn this on. YouTube never gets them. **[changes state]**
```sh
cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c \
  "insert into settings (key, value) values ('ig_catchup_music_inbox', 'true') on conflict (key) do update set value = excluded.value, updated_at = now()"
```

## "Needs your file"
Reels Instagram gives no file for (licensed or IG-library audio, or flagged), music reels while the music flag is off (TikTok only), plus reels whose download failed 3 runs in a row or still carried location after the clean-up. Those are remembered (`settings.ig_catchup_state`) and never downloaded again. Upload your own export of each (Upload, then **Add to calendar** for TikTok/YouTube only). Don't add Instagram: it's already there. The list prints at the end of `--plan` and `--apply`; the last run's list is also in `settings.ig_catchup_state`.

## Excluding a reel
**[changes state]** Add its id or the code from its link (`instagram.com/reel/<code>/`):
```sh
cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c \
  "insert into settings (key, value) values ('ig_catchup_exclude', '[\"<code>\"]') on conflict (key) do update set value = excluded.value, updated_at = now()"
```
(That replaces the list; include the earlier codes too.)

## If something looks wrong
- `refused: run ./infra/probe.sh ig-media …`: the probe flag isn't set (step 3).
- `skipped: another catch-up run is in progress`: the daily job is running; try again in a few minutes.
- `instagram listing stopped early (rate-limit …)`: Instagram asked to slow down; the next run continues.
- A `check` row: open both links. If it IS already on TikTok/YouTube, do nothing. If not, upload your export and use Add to calendar for that platform.
- Undo a catch-up draft: reject it in the calendar. With every draft of a clip rejected, the clip is filed as posted (it is on Instagram), and Instagram stays blocked for it.
