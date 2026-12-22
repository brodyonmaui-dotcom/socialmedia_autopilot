# Roadmap: record → auto-edit → review → post

Status: plan, 2026-11-29. Deadline: **Jan 8, 2027** (≈ 6 weeks, planned as 6 working sessions + buffer). Owner of the plan: the lead (Opus). Built by subagents per step (tier noted). Each session ends with tests, `simulate-week`, a phone demo checklist, and a PR the creator merges and deploys.

## Where we are (audit 2026-11-29, five read-only agents)
**Why wrong and repeated posts happen** (all confirmed in code):
- **The jobs pick clips with no context.** `daily-instagram` (daily 17:00) and `weekly-draft` (Sunday 18:00) pick library clips with no lifecycle ("this clip is done") and no knowledge of what's in them. Eligibility is only "no non-rejected item in the last 28 days" plus the F26 same-platform 90-day block.
- **Earlier posts are invisible to the guard:**
  - Posts made by hand or before the app (`account_posts`) are never consulted.
  - A plain reject frees the clip at once.
  - After 28 or 90 days a clip is eligible again.
  - `weekly-draft` still sends an IG-blocked clip to YouTube and TikTok.
- **Captions come from `media.pillar` plus the file or folder name.** Nothing reads the video.
  - Phone uploads get `pillar = null`.
  - Laptop ingest roots assign a pillar per folder without validating it.
  - The trading skip only matches the exact pillar strings `trade-recap`/`trading`.
  - The Sunday trading clip must therefore carry a gym pillar in the DB, most likely from a misfiled laptop folder.
- **Stop-gap shipped today:** both auto-draft jobs are paused unless `settings.auto_drafts = true`. Creator-driven paths still work: Upload → Ready to post, Add to calendar, Studio.

**Why uploads are slow: not the library size** (nothing on the path scales with clip count).
- The bytes travel 4 times: phone → VPS → R2 → worker → R2.
- Parts go one at a time, 8 MiB each, and each part is fully buffered on the server before it goes to R2.
- Processing waits up to 60 s for the next minute tick, one file per tick.
- Ingest runs about 7 ffmpeg/ffprobe passes, including two full-audio loudness decodes whose results ingest ignores, and a full-video QA decode.
- Other ffmpeg jobs (fingerprint backfill, recheck, fix, renders) compete for CPU with no shared limit.
- Estimate for a 300 MB clip: 5–9 min from drop to done.

**What exists that we keep building on:**
- Studio's EDL renderer (`packages/media/src/edl.ts`): trims, speed, text, sound mix, loudnorm. Auto-edit generates EDLs, so every automatic edit stays editable in Studio.
- The duplicate guard plus fingerprints (F26).
- The judge.
- The outbox and adapters.
- The calendar and approval flow.

**Creator decisions (2026-11-29):**
- Video types to automate: all four, built in the order Yap → Workout sets + voiceover → Physique check → Trading recap.
- Capture: the iPhone Camera app, then Upload in the app on the phone.
- AI: Haiku 5.5 with a $5/month cap, covering both video understanding and captions.
- No burned-in captions. (Changed 2026-12-22: talking videos get words on screen, see decisions.md.)
- Keep Research.
- Remove the reel maker and Touch-up, the Analytics pages and the laptop CLI ingest. Removal happens in git only; no stored media or posts are deleted.

## Production findings (`infra/diagnose-content.sh`, 2026-11-29); these adjust S1/S2
- **Pillar labels are meaningless.** 417 of 431 clips are `gym`, the default from the laptop ingest root. Trading and talking clips carry `gym` too, which is the direct cause of the gym captions. `folder` is null on every row.
  - S1.2 adds a type picker to Sort-your-library.
  - S2.5 backfills a suggested type for the 377 never-used clips through the analysis job: one-time ≈ $0.60, inside the cap, plus ≈ 1.5 h of whisper CPU at a low priority. The creator confirms.
- **Instagram is mostly posted by hand.** account_posts has 151 IG posts, and only 5 are linked to the app; the app published 7 distinct IG clips. TikTok and YouTube are where the app posts (49 and 44 clips).
  - The hand-posted IG content is talking/mindset videos and a trading series ("Day 20 of documenting my journey…"). That makes **Yap the main IG format**, and the trading preset needs **series day numbering**.
- **Linking hand posts.** Unlinked IG posts have no duration stored. S1.2 links them by fingerprint:
  - Read the reel's `media_url` from the Graph API. The lead verifies at build time that the current scopes cover it, and asks first if not.
  - Fingerprint the download, then mark the matching library clip `posted`.
  - TikTok has no account-post ingest (Zernio), so TikTok hand posts are filed away manually.
- **Upload time is dominated by processing, not the network.**
  - 22–55 MB files took 160–371 s from start to done; a 1 GB file took 18 min.
  - One 30 MB upload has been stuck in `uploading` for 2.3 h, most likely the phone going to the background.
  - S1.4 (one-pass ingest, immediate start, an ffmpeg semaphore) comes before S1.3's direct-to-R2. S1.3 adds a stale-upload resume or clean-up after 1 h.
- **The duplicate hold works.** Three `duplicate-held` alerts (Nov 28) stopped re-posts on IG, TikTok and YouTube. Held items stay `approved` and clutter the calendar. S1.1 moves a held item to `rejected` with reason `duplicate`. The alert is kept, and the creator can undo the rejection.
- **Worker noise:**
  - Seven one-minute ticks (≈ 10k pg-boss jobs/day).
  - `media-fix`/`media-recheck` run for nothing: there are 82 fix-derived copies, and recheck runs 143×/day.
  - S1.5 removes those jobs and moves the remaining ticks to event-driven `boss.send`, or to 5 min where they're idle.
- **Settings now:** trial reels **on**; engagement live on TikTok and YouTube; `instagram_daily_min` at its default (paused by the stop-gap).

## Target flow (what "done" looks like)
1. **Upload (phone).** The creator records with the Camera app, then in the app taps **New video**, picks a type (Yap · Workout · Physique · Trading), adds an optional topic (Yap: pick one of the 20 scripts), chooses **Raw (auto-edit it)** or **Finished (post as is)**, and picks files from Photos. The upload goes straight to R2 in parallel parts, resumes after the screen locks, and shows a progress bar.
2. **Ingest (worker, starts immediately).** One ffmpeg pass strips metadata (location boundary), makes the poster and the fingerprint. QA runs afterwards in the background at low resolution.
3. **Understand.**
   - **Transcript:** local whisper.cpp produces it with word timestamps; it is free and the audio never leaves the VPS.
   - **Frames:** 8 frames at 720 px plus the transcript go to Haiku 5.5. It returns: summary, topic, on-screen text, exercises shown, hook line, and a "trading or not" check against the chosen type.
   - **Mismatches** between the chosen type and the analysis are flagged and never guessed.
4. **Auto-edit (raw only).** The type's preset generates an EDL, which the Studio renderer turns into an output file. The creator's per-type style settings apply.
5. **Review.** The rendered video, a caption written from the transcript and frames (in `docs/voice.md` voice, with judge checks and niche hashtags), the chosen platforms and the next open slots. The creator then taps one of:
   - **Approve & schedule**
   - **Edit in Studio**, which opens the EDL pre-filled
   - **Redo**
   - **Discard**

   Nothing posts without this tap.
6. **Post and file away.** The outbox posts. When all of a video's platforms are published, its lifecycle becomes **posted**. It moves to the **Posted** folder and no picker can touch it again. Raw sources are marked **used**.
7. **Keep the queue full.** A morning alert shows the count, e.g. "3 videos ready for next week · 2 open slots: record more". The app never fills a slot with a random clip.

## Data model (migration 0019, session 1)
- `media.role`: `raw` | `final`. Uploads choose the role, and auto-edit and Studio outputs are `final`.
- `media.lifecycle`: `new` → `review` → `ready` → `scheduled` → `posted` (+ `archived`, plus `used` for raw sources).
  - Transitions are pure functions in core, tested.
  - Only the creator moves a clip into `ready`, through Approve or File-away.
  - The outbox's publish moves a clip to `posted`.
  - An "Already posted" reject on ANY platform moves it to `posted`.
- `media.video_type`: `yap` | `workout` | `physique` | `trading`, chosen at upload. It replaces the guessed `pillar` for captions and presets; `pillar` is kept for old rows.
- `media_analysis` holds `media_id`, transcript with words, frames summary JSON, model, cost in cents, `created_at`.
- `settings`:
  - `style.<type>` (JSON preset parameters)
  - `ai_spend_<YYYY-MM>`: the shared cap for understanding and captions
  - `auto_drafts` (stays off)

## Sessions

### S1: Stop the bleeding, fast typed uploads, first clean-up
- **1.1 Lifecycle + type** (Opus): migration 0019 with a backfill.
  - Clips with a published item become `posted`; clips with only a rejected `already-posted` become `posted`.
  - Studio and reel outputs become `final`; everything else becomes `final` + `new`.
  - Every picker, add-to-calendar and Ready to post reads lifecycle. Nothing schedules a `posted`, `used` or `archived` clip.
  - The outbox moves a clip to `posted` on its last platform. Tests cover every transition, plus a DB test that a posted clip can't be redrafted on any platform.
- **1.2 File away** (Sonnet designer): a Library "Sort your library" mode with one card per unsorted clip and big buttons: **Posted already** · **Ready to post** · **Archive**, plus bulk select.
  - Posts the app finds in `account_posts` that match a clip (by fingerprint, falling back to duration ±0.3 s within the publish date ±3 days) are pre-ticked as Posted.
  - This is the "clear out what's been used" tool.
- **1.3 Fast upload** (Opus for signing, Sonnet for UI):
  - Browser → R2 presigned multipart: the server signs each part, keys stay on the server, and 4 parts go in flight at 16 MiB each.
  - Resumable through ListParts, with re-presigning before expiry.
  - The `/complete` route triggers ingest immediately (`boss.send`).
  - A wake-lock hint ("keep this screen open") and a type picker on the upload page.
  - **Creator step:** add one R2 CORS rule in the Cloudflare dashboard (exact JSON in the runbook).
- **1.4 Leaner ingest** (Sonnet implementer):
  - One remux pass.
  - Drop the ignored loudness decodes and keep one location check.
  - Poster and fingerprint in one ffmpeg process.
  - QA at 360p / 2 fps in the background after `done`.
  - A shared ffmpeg semaphore across ingest, fingerprint, fix and render; ingest gets priority.
  - Target: a 300 MB clip done in under 2 min after upload.
- **1.5 Prune batch A** (Sonnet implementer, the lead reviews the diff):
  - Remove the reel maker and its page (sounds move into Studio), Touch-up (page, media-fix, media-recheck), the Analytics pages, the laptop ingest-agent, the `post-ready` skill and the laptop cron.
  - Also remove `schedule-batch`/`schedule-catchup`/`find-duplicates`/`night`/`build-yap-data`, the redirect stubs, and the weekly-report job and skill.
  - Keep the data jobs that other features use: account-ingest for File-away matching and follower count, and token-health.
  - The `analytics-ingest` hourly job goes with the pages. All tests stay green, and every removed path is listed in the PR.
- **Done when:**
  - On the phone, a 300 MB clip uploads with a visible progress bar and appears in Review/Library typed correctly.
  - Sort-your-library files away 20 clips in a minute.
  - Nothing random shows up on the calendar.

- **Status (2026-11-29, branch `claude/trusting-tesla-7v1824`):** built; deploy with [runbooks/s1-deploy.md](runbooks/s1-deploy.md) (migrate 0019 → R2 CORS rule → deploy).
  - Changes from the plan, with reasons in [decisions.md](decisions.md) (S1 addendum): an "Already posted" reject counts as gone out (a clip still scheduled on other platforms keeps cross-posting); the backfill uses the same rule; the lifecycle is enforced by database triggers; ingest is woken by `pg_notify`.
  - Not as planned: Sort pre-ticks only come from YouTube (Instagram reports no video length); measured ingest on a synthetic 60 s 1080p clip 24 s → 7 s, the 300 MB phone timing is the creator's check.
  - Left for later: the cross-post backfill can't add drafts for a `posted` clip (needs an explicit "Cross-post to …" action if wanted); `infra/diagnose-week.sh` still counts eligibility without the lifecycle.

### S2: Understand the video, write real captions
- **2.1 Transcription** (Opus):
  - Build whisper.cpp in a multi-stage worker image with the **`base.en`** model (≈ 390 MB RAM; ≈ 15–25 s per 60 s clip on this VPS, an estimate), 2 threads.
  - Store word timestamps.
  - **VPS (2026-11-29): 2 vCPU, 3.7 GiB RAM, ≈ 1.4 GiB available, no swap.** `small.en` (≈ 850 MB) is not safe next to a 1080p render, so whisper shares the one-heavy-job-at-a-time semaphore (S1.4). The 377-clip backfill runs overnight at low priority.
  - **Creator step before S2:** add a 2 GB swap file (runbook), so a memory spike can't kill Postgres.
- **2.2 Frames → Haiku** (Sonnet implementer, Opus reviews the prompt and the guard):
  - 8 frames at 720 px plus the transcript; output JSON validated with zod.
  - About $0.001–0.002 per clip, counted against the shared $5 cap.
  - Location boundary: the prompt forbids places, and the output goes through the existing privacy lint. No EXIF is ever sent; frames are rendered from the stripped file.
- **2.3 Captions from content** (Sonnet):
  - `composeCaption` takes the analysis and transcript, the type, voice.md and the recent captions, and the judge checks the result.
  - Trading captions never get gym tags; their hashtag banks are separate.
  - The template fallback uses `video_type`, never a guessed pillar, and is left empty when the type is unknown.
  - The `recaption` skill uses this path.
- **2.4 Mismatch guard:** if the analysis disagrees with the chosen type (e.g. trading content uploaded as Workout), Review shows "This looks like a trading recap. Change type?" and the post can't be approved until it's resolved.
- **Done when:**
  - 3 real clips of each type get correct, specific captions.
  - The month's AI spend is visible in Settings.

### S3: Auto-edit engine + Yap preset + Review queue
- **3.1 Preset engine** (Opus): a pure function `presetEdl(type, style, analysis, probe) → Edl` in `packages/media`.
  - Its output goes through the existing `parseEdl` and `runEdl`, and the job writes a `final` media row in lifecycle `review`.
  - Golden-file tests on synthetic transcripts.
- **3.2 Yap preset:**
  - Cut silences over 0.35 s (silencedetect), cross-checked with word gaps.
  - Remove filler words and false starts, the ones the transcript marks as repeated within 2 s.
  - Keep 0.06 s pads, and alternate 100% / 108% punch-ins to hide the jump cuts.
  - Add hook text (the analysis hook line, top safe zone, first 2.5 s, with the creator's text style from F25).
  - An optional music bed from Sounds at −22 LUFS, ducked under the voice.
  - Loudnorm −14, a cover frame on the hook, and a 90 s cap. No burned-in captions (creator's choice).
- **3.3 Review queue** (Sonnet designer):
  - A Review page: player, caption (editable), platforms, next slots, and Approve & schedule / Edit in Studio / Redo / Discard.
  - The Home badge shows the count.
  - Studio can open a review video's EDL, and its export replaces that review item.
- **Done when:** a raw yap take recorded on the phone becomes a reviewed, scheduled post with only the Approve tap.

### S4: Workout, Physique, Trading presets + style settings
- **4.1 Workout sets + voiceover:**
  - Trim dead time at the start and end (motion plus silence).
  - Keep the voiceover, and use set or exercise labels from the analysis as short text (top safe zone, 2 s each).
  - An optional 1.25× speed on rest gaps, and the music bed ducked.
- **4.2 Physique check:** pick the steadiest 6–12 s (lowest motion window), add a short text, music, and a cover frame at the best-lit frame (luma).
- **4.3 Trading recap:**
  - Trim, keep the voice, add hook text.
  - Use the trading caption lane, never gym tags, and no money claims (the existing trading lint).
- **4.4 Styles page** (Sonnet designer): per type, toggles and sliders for music (on/off, which sound, volume), punch-in strength, hook text on/off plus its style, max length and silence threshold. A **Preview with my last clip** button.
- **Done when:** 2 real clips of each type come out postable without touching Studio.

### S5: Scheduling from the ready queue + end-to-end on real footage
- **5.1 Slot filling:** Approve schedules into the next open slots per platform, in the existing add-to-calendar path. Delete the weekly-draft and daily-instagram jobs (the stop-gap becomes permanent). A "queue running low" alert.
- **5.2 Real-footage validation:**
  - Fingerprint thresholds on the creator's real re-uploads.
  - Upload timing on phone over Wi-Fi and cellular.
  - iPhone Safari Studio drag/trim/text.
  - Inline playback.
- **5.3 Engagement ticks** go from 1 to 5 min, and the alert, push and notification text is updated for the new flow.
- **Done when:** a full week has been produced from a single recording day with zero wrong or repeated posts.

### S6 (buffer, before Jan 8): Hardening
- Fix whatever S5 found.
- Docs and runbooks.
- `platform-check` skill run (re-verify API facts).
- Backup/restore drill.
- STATE.md refreshed.

## Creator to-do (in order)
1. Run `infra/diagnose-content.sh` on the VPS (read-only) and paste the output. It gives real numbers: library by type, reuse counts, upload timings, worker failures.
2. ~~Report the VPS's `nproc` and `free -h`~~ Done: 2 vCPU / 3.7 GiB / no swap → `base.en`, one heavy job at a time. Add a 2 GB swap file before S2.
3. Add `ANTHROPIC_API_KEY` to the server `.env` with a spend limit set on the key in the Anthropic console, then rebuild.
4. In S1: one R2 CORS rule in the Cloudflare dashboard.
5. Upload 3 raw test takes of each type, so presets are tuned on real footage.

## Risks
- **VPS CPU and RAM.** whisper.cpp plus renders on a small box. Mitigation: one ffmpeg or whisper job at a time, and Groq turbo (≈ $0.04/hr of audio) as an opt-in fallback that needs the creator's OK.
- **iOS Safari stops uploads when the app goes to the background.** Mitigation: resumable parts and a "keep screen open" hint.
- **The AI misreads a clip.** Mitigation: the mismatch guard, the creator's Approve, and an empty caption over a wrong one.
- **Pruning breaks hidden imports.** Mitigation: one prune PR per batch, full tests plus a build, and the lead reviews the diff.
