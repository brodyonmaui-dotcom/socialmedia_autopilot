# Deploying S1 (lifecycle, fast typed uploads, Sort your library, prune A)

One-time steps for the S1 PR of [ROADMAP-auto-edit](../ROADMAP-auto-edit.md). Each step that changes something is marked **[changes state]**. Order matters: migrate before deploy.

## 1. Merge the PR on GitHub

## 2. Back up and migrate (migration 0019) **[changes state]**
Follow [migrations.md](migrations.md) steps 1–3 (backup → tunnel → `cli-migrate.ts`). Expect `applied: 0019_lifecycle.sql`.
Then check, read-only:
```sql
select role, lifecycle, count(*) from media group by 1, 2 order by 1, 2;
```
Only `final`; mostly `posted` and `new`, some `scheduled`. What the states mean: [lifecycle.md](lifecycle.md).

## 3. Add the R2 CORS rule (Cloudflare dashboard) **[changes state]**
Uploads now go from the phone straight to R2 in 16 MiB parts, 4 at a time. R2 only accepts that from your app's origin once this rule exists. Without it, uploads still work, through the server, the slower way (the upload page says so).

Cloudflare dashboard → **R2 object storage** → **Overview** → your media bucket → **Settings** → under **CORS Policy** click **Add CORS policy** (or Edit) → **JSON** tab → paste, with your real app origin (scheme + domain, no path, no trailing slash) → **Save** (path checked against Cloudflare's R2 CORS docs 2026-11-29):
```json
[
  {
    "AllowedOrigins": ["https://YOUR-APP-DOMAIN"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```
Only `PUT` is allowed and only from your origin; the URLs the server signs are valid 15 minutes for one part of one upload, and the bucket stays private (no public read, no listing).

## 4. Deploy **[changes state]**
As in [deploy.md](deploy.md): on the VPS in `/opt/autopilot`, `git pull`, then in `infra/` `docker compose up -d --build`. The Caddyfile didn't change.

Optional worker env (`.env`): `FFMPEG_CONCURRENCY` (default 1; 2 on a 4-vCPU box) — how many ffmpeg jobs run at once across ingest, fingerprints, QA and the app's own edits. Ingest always goes first.

## 5. Check on the phone
1. **Upload:** Library → Upload → pick a type (Yap · Workout · Physique · Trading), Finished, pick a ~300 MB clip from Photos. A progress bar moves; keep the screen open. It should say Done within about 2 minutes of reaching 100 %.
2. The clip shows in **Ready to post** and in the Library with its type.
3. **Raw:** upload one take as Raw. It lands in the Library as a raw take and can't be scheduled (auto-edit arrives in S3).
4. **Sort your library:** Library → Sort your library. File 20 clips (Posted already / Ready to post / Archive) in about a minute; pre-ticked ones match a YouTube post of yours by length and date (Instagram doesn't report lengths, so Instagram-only posts are never pre-ticked). Undo a mis-tap.
5. **Calendar:** nothing new appears by itself (automatic drafting stays paused). Add a clip you filed as Ready to post from Ready to post → Approve & schedule.
6. **Gone pages:** Analytics, Touch-up and the reel maker are gone; Sounds live under Edit styles (Studio went on 2026-12-22).

## If something's off
- Upload stuck at 0 % with "goes through the server": the CORS rule is missing or the origin doesn't match exactly (`https://`, no trailing slash).
- A post was held with "this clip is filed as posted": someone changed the database by hand; see [lifecycle.md](lifecycle.md).
- Worker logs: `docker compose logs --since 30m worker | grep media-ingest` shows one line per file with the time of each step.
