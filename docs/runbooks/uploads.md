# Uploads: laptop or phone → Library (F23)

**One didn't work?** `pnpm -s editor uploads` (any cloud session with the editor's secret) shows the last 20 uploads and what
the phone did, line by line. Start there, not with a guess.

Code, in the browser (`apps/web/lib/library/`): the queue and its rules `upload-engine.ts` (tested without a browser), the
browser's side of it `upload-world.ts`, sending `direct-upload.ts`, making smaller `shrink/`, what survives a reload
`upload-kept.ts`, the diary `upload-diary.ts`; page `components/library/Uploader.tsx` + `UploadQueue.tsx`, the bar on the other
pages `UploadBar.tsx`. On the server: `apps/web/lib/uploads/` (rules `validate.ts`, data layer `data.ts`, route cores
`http.ts`), routes under `apps/web/app/media/upload/` (check / start / sign / parts / part / complete / abort / status / ask /
diary), in `packages/media/src/` the storage (`storage.ts`, R2 multipart), where the diary is kept (`upload-diary.ts`) and the
colour check (`true-colors.ts`), worker `apps/worker/src/jobs/media-ingest.ts` (`media-ingest-tick`). Migration
`0017_uploads.sql`.

## What it does

1. The Upload page asks which picked files are **already in** (same file name + size as an upload that
   finished as done/duplicate) and skips those.
2. **Made smaller on the phone** (`apps/web/lib/library/shrink/`): a long 4K or high-bitrate take becomes 1080p before it is
   sent, a quarter of the size or less (footage 10 Mbps at 30 a second, talking 8, finished videos 14 and only when they are
   larger than 1080p; HDR three quarters of that). The phone's own video chip does it (WebCodecs through `mediabunny`, in a
   worker, written to the browser's private disk space; where there is none, up to 400 MB in memory). The next file is made
   smaller while the current one goes up.
   - **HDR** (what an iPhone films) stays HDR: the pictures go from the decoder straight to the encoder (HEVC 10 bit, then
     8 bit, then H.264), because drawing them would flatten the colours.
   - **An iPhone labels every copy as ordinary colour**, HDR or not. Taken at its word, such a copy comes out grey and flat in
     an edit. So three untouched pictures of the original go along in a second video track (about half a MB each, language
     code `qhd`), and the server puts the label right (step 4).
   - **Every copy is checked before it goes up:** length, shape, sound, and a few moments drawn next to the original
     (`looksRight`, at most 6 of 255 apart). Another colour label is fine as long as the original's pictures go along.
   - **The original goes instead** when the file is under 60 MB, not readable by this browser, would hardly shrink, when it
     would take longer than it saves on this connection, when anything fails or doesn't look right, or on "Skip this". Rules
     in `plan.ts`; what the phone can't do never costs an upload.
   - **A phone that shuts the page down on it** (short of memory): after two times, videos go up at full size for 12 hours.
3. Each file (mp4/mov/m4v, up to **12 GB**, `MAX_UPLOAD_BYTES` in `packages/core`; up to **200 per batch**) goes **straight to
   R2** in 16 MB parts, four at a time, over short-lived signed links, into a private multipart upload at
   `incoming/<uploadId>.<ext>`. **Each part is read into memory first, checked for its size, then sent:** newer iPhones can
   send a picked file's own slices empty (WebKit bug 319985). A failed part is sent again; one that hasn't moved for 45 s has
   a dead connection and is sent again on a new one. The page shows the speed and the time left. Only when R2 refuses the
   browser (no CORS rule) do the parts go through our server, 8 MB at a time.
4. **Complete** → status `uploaded`, and the web app sends `select pg_notify('media_ingest', <upload id>)`.
   The worker listens on that channel (its own connection, reconnecting with backoff) and **drains**: it takes
   every `uploaded` row one after another until none are left. The once-a-minute tick is the fallback (a missed
   notify, a restart). One drain loop at a time per process; a notify during a drain makes it run once more.
   Per file: download → **one remux** with **all metadata and chapters dropped** (GPS / QuickTime location
   included) → **one ffprobe** of the clean file = duration/size **and** the location/device-tag check (any
   survivor → **refuse**) → sha256 → upload `library/<sha256>.mp4` while **one ffmpeg** makes the poster + the
   fingerprint → a Library clip (status **done**; role / video type / topic from the upload are copied onto it).
   - **The colours of a phone's HDR copy** (`packages/media/src/true-colors.ts`, before the remux): the original's pictures
     that came along are laid next to the copy's. The same numbers (within 2.5 of 255) = the copy holds the original's colours
     and gets its label back during the remux; other numbers = it was really converted and its own label stands. The extra
     track is dropped with everything else. One log line, and a `colors` line in the diary.
   - **QA runs afterwards, in the background** (360p / 2 fps copy of the video inside ffmpeg's filter graph; the
     file is untouched). Until it lands the clip's QA is a placeholder (`qa.pending`, `qa_checked_at` null); a
     failed QA never fails the upload (the clip is left for the slower full-size re-check job). The touch-up
     auto-fix is queued when the QA result asks for it.
   - Timings: the worker logs one line per file, e.g.
     `[media-ingest] done ab12cd34 · 312 MB · remux 14s · probe 1s · hash 2s · poster+fp 3s · total 20s`
     (failures: `failed ab12cd34 · ... · step <name> · <plain reason>`). Before: about 7 ffmpeg/ffprobe passes
     and 5-9 min for 300 MB; now 2 ffmpeg + 2 ffprobe before done.
   - **`FFMPEG_CONCURRENCY`** (worker env, default **1**, clamped 1..4): how many heavy ffmpeg jobs the worker runs
     at once (ingest remux, poster+fingerprint, background QA, fingerprint backfill; the app's own edits use
     the same gate). Waiting ingest work always starts before waiting background work. Raise it only if the VPS
     has spare cores; it never interrupts a running job.
   - Only the **file name** is kept (never the laptop path). A folder pick labels the clip with the file's
     **parent folder name** (e.g. "Upper body"); names folder rules refuse (over 60 chars, control
     characters) leave it unlabelled.
   - Same clean bytes as a clip already in the Library → status `duplicate`, pointing at that clip.
   - Touch-up auto-fix (if on) queues the usual default fix for a newly flagged clip.
5. The raw `incoming/` object is **deleted** right after done/duplicate, and when an upload is cancelled.
   After a **failure** it's kept 24 h (to look into it), then the worker deletes it. An upload left
   untouched for 24 h (no part sent, no part link asked for) is closed (`aborted`, "The upload was never finished.") and its parts dropped.

### What an upload survives
The queue belongs to the open app, not to the Upload page.
| What happens | What the app does |
|---|---|
| Another page of the app | Goes on; a bar on every page shows how far it is |
| The screen locks, another app | iOS stops the page; it goes on by itself when he's back. While something is on its way the screen stays on (Wake Lock; not in Low Power Mode, then the page asks him to keep it on) |
| No connection | Tries again after 10 s, 30 s, 1 min, 2 min, then every 5 min, and at once when the connection or the page is back |
| Signed out | Says so; signing in stays in the same page and it goes on |
| Reload, app closed | A smaller copy that was finished is still on the phone's disk and goes up by itself. Otherwise the row asks for the video again and only the missing parts are sent |
| Storage forgot the upload (a day later) | It starts over by itself, once |

### "Tell Claude what to make"
Each raw video has a field for it on its row (type or talk, with the styles). Saved with the upload (`settings.upload_asks`,
`packages/media/src/upload-asks.ts`), also while it's still going up; once the clip is in the Library the worker puts it on
Claude's list as a request and starts a session when "Start right away" is set up. Say nothing, and a long talk is listened to
for moments as before.

### Picking videos on an iPhone
Two buttons:
- **Choose from Files** (first, for long videos): the original arrives at once. The input accepts
  `application/octet-stream`, which makes iOS open Files instead of asking.
- **Choose from Photos** (short clips): iOS converts every picked video, one after another, **before the page hears of any
  of them**, and drops the whole pick without a word when one fails (WebKit, `WKFileUploadPanel.mm`, read 2026-12-24). The page
  can't speed that up; it counts along next to the button and says what to do when nothing came.

Into Files: Photos → the video → Share → Save to Files → On My iPhone. A talk filmed in 4K at 60 a second is 1.5 to 2 GB; the
page suggests 1080p at 30 (Settings → Camera → Record Video) when it sees one: about seven times smaller from the start.

### Long recordings (podcasts, long talking takes)
- **Disk:** before downloading, the worker wants free temp space of **2.2x the file**. Too little → that upload
  fails with "Not enough free space on the server for this 9 GB recording…"; others go on, nothing retries.
- **Storage:** files over 100 MB go to `library/` in 16 MB parts (one PUT stops at 5 GiB); a failure drops the parts.
- **Time:** the remux limit grows with the size (15 min, about 29 min for 12 GB); the tick may run 6 h. A running file
  renews its claim every 20 s, so it counts as interrupted once its worker has been silent for 3 min. A server update in
  the middle of a file therefore costs it about 4 minutes, not the file.
- **Tries:** cut short by a restart, storage or the network → up to two more tries by itself (after 5, then 10 min), then
  "failed". A file refused for what it is fails at once. A transfer without a byte for 60 s is given up and tried again.
- **Order:** Claude's finished edits go before the files he uploads himself.
- **QA:** a raw take over 10 min isn't decoded end to end: three 20 s sound samples (is the mic dead?) + the file's facts.
- **Many shorts from one take:** a raw talking take stays usable in the cloud editor after it turns `used`, but only
  footage no earlier video showed (posted, in Review or made in Studio). Discarded edits give theirs back.

**Nothing is posted.** New clips appear in the Library like any other; posting goes through the calendar /
Approve & schedule as usual.

## Setup (one time)

1. **Back up, then apply migration 0017** (adds the `uploads` table; additive only, re-running is safe).
   Follow [migrations.md](migrations.md): back up → tunnel → migrate. Expect `applied: 0017_uploads.sql`.
   Until it's applied, the Upload page errors and the worker's ingest tick logs a failed query each minute.
2. **R2 env** on **both** services (same names as Touch-up / reels, `.env` only, never committed):
   `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA`.
   - **web** now writes the multipart uploads (it already needed R2 for sounds). Missing → "Storage (R2)
     isn't set up on the server, so uploads are off."
   - **worker** reads `incoming/`, writes `library/` + `posters/`, deletes `incoming/`. Missing → uploads
     wait in `uploaded` (not failed) with one "Uploads are waiting" config alert.
   - Both read the shared `../.env` (`env_file` in `infra/docker-compose.yml`). The key needs
     read/write/delete on the media bucket only (multipart is part of write).
3. **Deploy** ([deploy.md](deploy.md)). No Caddy change: Caddy has no body-size limit by default, and an
   8 MB part is under Next's 10 MB middleware body buffer (`middlewareClientMaxBodySize`), so
   `next.config.mjs` is unchanged.
4. **Disk:** the worker needs free temp space of **2.2× the largest file** (raw copy + clean copy, the
   raw copy is removed as soon as the clean one exists): about 28 GB for a 12 GB recording. Check: `df -h /`.

## If something's off

| Symptom | Cause | Fix |
|---|---|---|
| "uploads are off" on the Upload page | R2 env missing on web | Add the four R2 vars, redeploy |
| "Uploads are waiting: Storage (R2) is not set up in the worker" | R2 env missing on the worker | Add the R2 vars, redeploy; waiting uploads continue by themselves |
| "Uploads are waiting: ffmpeg is not installed" | Worker image without ffmpeg | Rebuild the worker image |
| Failed "Not enough free space on the server…" | Temp disk under 2.2x the file | Free space (`df -h /`, old Docker images), then upload it again |
| Failed "Location details survived the clean-up" | A tag the strip couldn't drop | Export the clip again without location (or screen-record it), re-upload |
| Failed "Processing was interrupted" | The worker stopped mid-file three times | Check the worker's log, then upload it again |
| Failed "Processing failed (storage error or a damaged file)" | R2 hiccup or an unreadable file | Upload it again; if it repeats, check the file plays on the laptop |
| Picked from Photos, and nothing shows up for minutes | The iPhone is converting them first (see above) | Go through Files |
| "Making it smaller" is slow or odd | An older phone | Tap **Skip this, send all …** on that file |
| "Your iPhone closed the app twice while it made a video smaller" | The phone ran short of memory | Nothing: they go up at full size for 12 hours. The diary says what kind of video it was |
| A row says the video is needed again | iOS cleared its temporary copy away | Tap the button on it and pick the same video: only the missing parts go |
| Stuck for another reason | | `pnpm -s editor uploads`: `held` = the connection (with the reason), `refused` = the server said no, `file gone` = iOS took the file away, `smaller … to` nothing = no copy, with `why` ("looks different": `look` says how) |
| An edit of a phone upload looks grey and flat, or too bright | The copy carries the wrong colour label | `pnpm -s editor uploads`, line `colors`: `label` = what the server set, `same` = how far the numbers are from the original's (untouched is under 2), `converted` = how far from an ordinary-colour version, `pictures 0` = nothing could be compared. `smaller … look` has what the phone itself saw |
| A file shows "already in" but isn't in the Library | It was a duplicate of another clip | Look for the clip it points at |
