# Auto-edit (F27, F31, F33): the app edits gym sets, physique checks and talking takes

Code lives in three places:
- **`packages/media/src/`:**
  - `style.ts`: styles and their bounds (including the hook text's font, F32's ids).
  - `motion.ts`, `beats.ts`, `autoedit.ts`: the planner.
  - `periodicity.ts`: rep detection from the motion profile (F31).
  - `vision.ts`, `vision-frames.ts`: the vision labels' frames and cache shape (F31).
  - `feedback.ts`: the Redo chips, the editor rules and the no-AI reading of feedback (F31).
  - `edit-hooks.ts`, `sessions.ts`, `style-learn.ts`.
  - `auto-edit-store.ts`: the db helpers the web calls.
  - `edl-run.ts`: the piecewise render.
  - F33: `templates.ts` (the planners), `templates-pick.ts` (template auto-pick), `template-settings.ts` (template ids,
    options, parameters, the split, the talking style, the daily defaults), `template-learn.ts`, `drop.ts`,
    `silence.ts`; the exercise vocabulary is `packages/core/src/exercises.ts`.
- **`apps/worker/src/jobs/auto-edit.ts`:** the jobs.
- **`packages/research/src/auto/`:** the AI parts: `style-ai.ts`, `feedback-ai.ts` (F31), `vision-ai.ts` (F31, F33),
  `frame-text-ai.ts` (F33), `caption-ai.ts` (template captions).

Spec: [design/F27.md](../design/F27.md), [design/F30-F32.md](../design/F30-F32.md) (F31), [design/F33.md](../design/F33.md). UI interfaces: [design/F27-interfaces.md](../design/F27-interfaces.md).

> **2026-12-22:** Claude's cloud sessions are the main editor now ([cloud-editor.md](cloud-editor.md)). While `EDITOR_API_TOKEN` is set, the nightly top-up below doesn't run; everything else here still works by hand.

## What it does
Gym footage becomes finished vertical videos in the type's style. Every result lands in **Review**: lifecycle `review`, role `final`, folder "Auto edits". Nothing is scheduled, approved or posted by this feature.
- **Approve & schedule** is the creator's tap.
- The database guard (0019) refuses calendar items for a video still in review.
- Once an auto edit is posted, its raw sources become `used`.

**Which clips count as footage.** A clip must still be unsorted (lifecycle `new`) and be either:
- a **raw take** (an upload marked "Raw (auto-edit it)"), or
- a finished clip the creator **typed Workout or Physique**.

Auto-pick and the top-up also need the type to be set.

These are never footage: a clip filed Ready to post, a scheduled, posted, used or archived clip, an example video, or a clip whose only hint is the old `pillar = 'gym'` label. Migration 0019 marked every older library clip `final`, and many "gym" ones are really talking or trading clips. "Pick clips" applies the same rule and says why a clip was refused.

Once an auto edit is posted, all of its sources become `used`, whatever their role (0020's `media_lifecycle_sync`), so they're never picked or scheduled again.

Per edit, the worker:
1. Downloads the sources.
2. Measures each clip's motion profile. This is one ffmpeg pass at 160 px / 10 fps, cached in `media_analysis.summary.motion`.
3. Reads the sound's beat grid, cached in `sounds.beats` / `sounds.bpm`.
4. Plans an EDL, with a hook line from the bank.
5. Renders it with Studio's `runEdl`. All metadata is dropped, and the output is refused if a location tag survived.
6. Runs QA, then makes the poster at the cover frame and the fingerprint.
7. Adds the media row plus a `media_edits` row (kind `auto`, the EDL), so **Edit in Studio** opens it.

Load on the server:
- All ffmpeg work runs under the shared ffmpeg gate, one heavy job at a time. Uploads being ingested go first.
- Edits with more than 4 pieces render **piecewise**: each piece is cut on its own, then the pieces are joined and finished in one pass. Peak memory stays at one decoder plus one encoder, whatever the piece count. Studio exports with more than 4 clips use the same path.

## Redo with feedback, and what the editor learns (F31)
**Redo** on a Review card opens "What should be different?":
- a box for plain words (up to 500 characters),
- quick chips: Show actual reps · Less walking between machines · Faster cuts · Slower cuts · No text · Different song · Shorter · Longer,
- **Remember this for future edits** (on by default).

Tapping Redo queues a new version: the same clips, a new seed. The old video stays in Review until the new one is done, and nothing is approved or scheduled. The words and chips are stored with the request (`auto_edits.feedback`, `auto_edits.feedback_parsed`).

How the feedback is read:
| Situation | Reading |
|---|---|
| `ANTHROPIC_API_KEY` set, under the monthly cap | Haiku 5.5, JSON only, checked against the style bounds and the rule bounds. Counted in `ai_caption_spend_<YYYY-MM>`, also when the reply can't be used. |
| No key, or this month's cap is used up | Keywords plus chips ("reps" → only reps, "walking" → less walking, "faster" → shorter shots, "no text", "different song" → the next sound in Sounds, "shorter"/"longer" → the length). |
| The AI call fails or its answer is unusable or out of bounds | The tapped chips only. The style never changes on a failure. |
| Chips without words | The chips only; no AI call. |

The chips the creator tapped always hold, whatever the AI says.

**Remember on:** the style changes are saved to `style.<type>` and the rules to `editor_rules.<type>`. This happens in the same transaction as the queued redo, with one settings audit row ("Workout edit style changed by Redo feedback (…)"; never the creator's words). One exception: "Different song" on a style set to "any of my sounds" stays "any".
**Remember off:** the changes apply to this redo only (its `auto_edits.style` / `auto_edits.rules`).

**Editor rules** (per type, settings `editor_rules.workout` / `editor_rules.physique`; absent = none). Every request snapshots them in `auto_edits.rules`, so later edits follow them too:
- `requireReps`: only windows that look like reps.
- `avoidTransitions`: no windows of walking between machines or moving the camera.
- `minRepWindowS` (1–6, default 2): how long a stretch of reps must last.
- `avoidSourceIds` (≤ 200): clips never to use. Only the AI sets these, when the creator points at a shot.
- `notes` (the last 20): the creator's notes, shown on Styles. A note that names a place, an address, coordinates or a `PRIVACY_BLOCKLIST` term is dropped before it is stored.

**Styles → What the editor has learned** lists the rules as sentences plus the notes. Each one can be removed, and "Reset what it learned" forgets them all; both write the settings audit. The style sliders stay as they are.

**Rep detection:**
- **Motion rhythm (always).** The cached motion profile (10 fps) is scored with an autocorrelation peak in the 0.8–5 s lag band. The windows are 8 s and 5 s; three periods must fit in a window, so rhythms up to about 2.7 s are measured.
  - Rep samples sit in rhythmic, moving, rising-and-falling stretches that repeat period to period, last at least `minRepWindowS`, and lose 0.5 s at each end.
  - Transitions are high motion with no rhythm, widened by 0.5 s.
- **Vision labels (only with the key, only when a rule needs them).** Six frames per clip at 360 px are taken from the library file, which is already stripped of metadata; the frames are bare JPEGs. They are grabbed under the ffmpeg gate. Haiku labels each frame rep / rest / walking / setup / other, plus a short exercise name, which is linted and dropped if it looks like a place.
  - The labels are cached in `media_analysis.summary.vision` with cost and model, per file (`r2_key`). The same file is never asked twice; an unusable answer is cached too, an outage is not.
  - The worker labels them lazily when an edit needs them. While a type's rules need windows, it also labels up to 2 pool clips per idle minute in the background, and pauses 30 min after a failed call.
  - Typical cost: about 2 000 input tokens per clip, counted in the shared cap.
- **The planner.**
  - `requireReps`: the windows must be rep samples, or within a second of a frame labelled "rep". They must never touch a frame labelled walking or setup.
  - `avoidTransitions`: drops transition samples and frames labelled walking.
  - Too little allowed footage makes the edit shorter, down to the style's shortest length. Below that, the request fails in plain words. It never pads with walking.

## Templates (F33)
The old beat montage ("Beat montage (old)") stays available; the templates are what the top-up makes now. Each one
plans a normal EDL, so Review, Redo, Discard and Studio keep working. Results land in Review only.

| Template | What it makes |
|---|---|
| **Gym edit** (`gym-edit`) | One clip, one continuous stretch of 4–10 clean reps, 8–12 s (cap 20), in on a rep start, out on a lockout. **Never under 8 s or 4 reps** (2026-12-08; 0.5 s slack for the lockout): a shorter set is refused in plain words, and learned lengths can raise the floor but not lower it. No speed change, no text (an optional small caps line). The sound's **drop** lands at ~35 % of the clip (measured once per sound, cached in `sounds.beat_drop`). Moody grade on by default. |
| **Day breakdown** (`day-breakdown`) | One session: a 3–4 s pose (or the hardest rep) under "<Day> Day" from frame 0, then one continuous 6–8 s set per exercise (4–7 exercises) labelled 0.3 s after each cut with the name and "S × R", an optional pose outro. 35–60 s. |
| **Split breakdown** (`split-breakdown`) | The last 10 days' training days (3–6): "My N-Day Workout Split" over a 2-shot hook, then per day "Day N" + a white muscle pill, 2–5 flashes of 1.2–2 s, and a running "N – CHEST" tally (the day's real set counts). 25–32 s for 6 days. |
| **Talking** (`talking`, yap / trading) | The whole take: dead air at the head and tail cut to ≤ 0.3 s, the voice polished (highpass ~80 Hz, gentle compression, −14 LUFS), an optional very quiet ambient bed from Sounds (−30 dB under the voice, ducked; default none). No other cuts. Optional hook text, off by default. Up to 3 minutes. |

**Rules every template keeps:** working shots are only clean reps (never walking or setup, whatever the editor rules
say; the rules' left-out clips and rep-stretch length still apply). Labels come from the exercise vocabulary or the
creator's split, and every text is linted for places before the render. Classic bold text, white, soft shadow or
outline; the split's pill is a white box with black text.

**Understanding the clips:**
- **Exercises** come from the vision labels (Haiku picks one of ~65 exercises, or nothing; with `ANTHROPIC_API_KEY`),
  else from the clip or folder name ("Bench press 2.MOV"). Without either, day and split breakdowns fail in plain words.
- **Vision labels version 2** (exercise ids, the new "posing" activity): labels cached before F33 read as missing, so
  clips are labelled again lazily. While the top-up makes templates, the minute tick labels 2 waiting workout clips per
  idle minute (about 0.02 cents each, in the shared cap), so auto-pick can see which sessions have 5 exercises.
- **Rep counts** are the periods in a clip's longest clean rep stretch (motion rhythm). The "R" in "S × R" is the
  median over the exercise's clips; "S" is the session's clips of that exercise (including ones already posted).
- **Sessions** are the capture day, a gap over 3 h starting a new one.

**Day names:** the creator's split (Styles → My split, settings `gym_split`: `{ split: [{ name, muscles }] }`) names
the day the session's muscles fit best; without it the name is inferred (Push, Pull, Leg, Arm, Upper Body, Lower Body,
Full Body, Abs, or a pair like "Back & Biceps").

**Finished full logs (overlay mode):** a day breakdown whose only source is one clip over 30 s with internal cuts (a
finished workout log with a voiceover) keeps the whole video and its sound: head and tail trimmed, the title from
frame 0 (until the first cut, at most 5 s), an exercise label over each segment (a vision label per segment; S × R
when the rhythm gives R). These may run **up to 180 s** (EDL `long`; every other edit stays ≤ 90 s). Instagram Reels
and YouTube Shorts take up to 3 minutes and TikTok more, so a log over 3 minutes fails: trim it in Studio first.
Studio's own editor still stops at 90 s.

**Recency:** every auto-pick prefers the newest footage, and Review lists the newest footage first (`footageAt`).

**Daily top-up (03:30):** while Review + Ready hold fewer than `auto_edit_min_queue` (0 = off), it makes what
`auto_edit_daily` says: 1 day breakdown and 1 gym edit a day when there is footage (the gym edit shows another set
than the day breakdown's), a split breakdown once a week, 1 talking edit a day when a yap/trading take waits; the old
montage only if `montage` is on.

**Captions:** Review passes `captionTemplate`: split "My current four-day split…", day "Push day, full workout…",
gym edit a hook line, talking the type's usual captions. TikTok goes to the inbox as a draft for the templates (a
trending sound added there), unless the template's option is off.

## Style examples are other creators' videos (F33)
The creator uploaded example videos as normal library clips. They are **never posted and never used as footage**:
- **Upload → "Style example (never posted)"**: the choice is stored with the upload (`uploads.example_for`) and ingest
  creates the library row already marked and archived, in the same insert: it is never an unsorted clip, even if the
  page closes before Done. The same bytes already in the library as an ordinary clip get marked too.
- **Library → Use as style example** (`markAsExample`): `media.example_for` names the template or type it teaches; the
  clip is archived (one already posted stays posted, as history); its pending posts (draft, approved, queued, failed)
  are rejected with an event. Renders made from it before (Studio, auto edits, touch-ups) are archived and their pending
  posts rejected ("contains-style-example"); queued auto edits of it stop. While a post of it (or of a render) is going
  out (publishing, or outcome unknown) it refuses: check the calendar, then mark it.
- **Migration 0023's guard** refuses any pending post of an example (SQLSTATE AP001, "clip-locked: … is a style
  example"), on insert and on update; only the outcome of a post already going out (publishing / unknown) can still be
  recorded. The outbox holds an example's post (a "duplicate-held" alert, never claimed), so the rest of the tick
  goes out. Every picker (weekly, daily, catch-up, Sort, Ready to post, add to calendar, past drafts, Studio, auto-edit
  pools and the job's re-check) excludes `example_for` with the shared `NOT_EXAMPLE_SQL`; Studio also skips clips the
  creator archived.
- **Learn from examples** (style or template) marks its examples the same way. Examples stay usable as learning input
  while archived. "Not an example" (`unmarkExample`) clears the mark; the clip stays archived.
- To find them: `select id, example_for, lifecycle from media where example_for is not null;`.

**Learning a template from examples** (Styles → a template → Learn from examples): 1–5 examples are measured
(length, cuts → shot lengths, music vs voice; with the key Haiku also reads where text sits in frames at the cuts:
positions only, never the words) and mapped onto bounded template parameters (`template_params.<template>`; defaults =
the spec's numbers), shown with a diff; "Use these" saves them. The planners follow the saved parameters.

## Deploy (F33)
1. **Back up, then migrate `0023_edit_templates.sql`** ([migrations.md](migrations.md) steps) **[changes state]**.
   - It adds `auto_edits.template` (default `montage` for every existing row, checked), `auto_edits.template_options`,
     `auto_edits.template_info`, `sounds.beat_drop`.
   - It widens three checks (no row changes): `auto_edits` templates (+ `talking`), `auto_edits.video_type`
     (+ `yap`, `trading`), `media.example_for` (+ the templates and yap/trading).
   - It adds the example guard trigger `batch_items_example_guard` (AP001) and `uploads.example_for` (checked).
   - **One data step:** every draft / approved / queued post of a clip already marked as an example (F27's "Learn from
     examples" marked without archiving) is rejected with a reject event (`{"reason":"style-example"}`). Posts going out
     are left to the outbox, which holds them. Check before: `select bi.id, bi.status from batch_items bi join media m on
     m.id = bi.media_id where m.example_for is not null and bi.status in ('draft','approved','queued');`.
   - Re-running it is safe (the data step then finds nothing). Expect `applied: 0023_edit_templates.sql`.
   - It has to come first: the new worker and web read these columns, and the pools filter on `auto_edits.template`.
2. Deploy (`git pull`, then `docker compose up -d --build` in `infra/`). The worker logs `[auto-edit-plan] … queued 2
   (day 1, gym 1)` after 03:30.
3. **Mark the 9 example videos** (Library → Use as style example, choosing the template each one teaches) before the
   next top-up, so none of them is ever picked.
4. **Check:** Review → Make edits → Day breakdown shows a session with its exercises and labels; make one; it lands in
   Review titled "<Day> Day".

## Deploy (F31)
1. **Back up, then migrate `0022_editor_feedback.sql`** ([migrations.md](migrations.md) steps) **[changes state]**.
   - It adds `auto_edits.feedback` (≤ 500 characters, checked), `auto_edits.feedback_parsed` and `auto_edits.rules`.
   - It is additive, and re-running it is safe. Expect `applied: 0022_editor_feedback.sql`.
   - It has to come first: the new Review and Styles pages and the worker read these columns. The editor rules themselves live in `settings`, so nothing else is needed.
2. Deploy (`git pull`, then `docker compose up -d --build` in `infra/`).
3. **Check:** on a Review card, tap Redo, tick "Show actual reps", leave Remember on, then tap Redo. The card says "Making a new version…". Styles → What the editor has learned shows "Only uses moments where you're doing reps."

## Deploy (F27)
1. **Back up, then migrate `0020_auto_edit.sql`** ([migrations.md](migrations.md) steps) **[changes state]**. What it adds and changes:
   - `sounds.beats`, `sounds.bpm`.
   - `media.example_for` plus a check.
   - The `auto_edits` table, its checks and 3 indexes.
   - `media_lifecycle_sync` is replaced: 0019's rules are kept, and the sources of a posted auto edit become `used`.
   - Re-running is safe.
   - Expect `applied: 0020_auto_edit.sql`.
2. Deploy (`git pull`, then `docker compose up -d --build` in `infra/`). The worker logs `[auto-edit] …` lines. Without `TZ_CREATOR` it logs one line: `[auto-edit-plan] TZ_CREATOR not set: the daily top-up is not scheduled`.
3. **Check:** queue one edit from Library → select clips → Make an edit (or Styles → Preview with my clips). Within a few minutes it shows in Review. A failure shows on the card in plain words.

The migration has to come first: the new worker and web read `auto_edits` and `media.example_for`, and the auto-edit tick fails every minute until the table exists.

## Settings (table `settings`)
| Key | Meaning | Default |
|---|---|---|
| `style.workout`, `style.physique` | The `EditStyle` JSON (Styles page) | absent = the defaults in `style.ts` |
| `auto_edit_min_queue` | Daily top-up at **03:30 creator-local**: while Review + Ready (+ edits being made) hold fewer videos than this, auto-pick queues edits up to it. Range 0..20. | 4 |
| `style_learn.workout`, `style_learn.physique` | State of the last "Learn from examples" request | absent |
| `ai_caption_spend_<YYYY-MM>` | The shared monthly AI cap with captions ($5) | |
| `editor_rules.workout`, `editor_rules.physique` | F31: what the editor learned from Redo feedback (Styles → What the editor has learned) | absent = no rules |
| `gym_split` | F33: the creator's training split `{ split: [{ name, muscles }] }` (names the days, orders the split breakdown) | absent = names inferred |
| `template.gym-edit`, `template.day-breakdown`, `template.split-breakdown` | F33: per-template toggles and sound (`TemplateOptions`) | absent = defaults (moody grade on for the gym edit, TikTok as inbox draft) |
| `template_params.<template>` | F33: the numbers a template follows (learned from examples or set by hand; bounded) | absent = the spec's numbers |
| `template_learn.<template>` | F33: state of the last "Learn from examples" for a template | absent |
| `talking_style.yap`, `talking_style.trading` | F33: the talking template's bed, its level, trim, hook text | bed none, −30 dB, trim on, no text |
| `auto_edit_daily` | F33: what the top-up makes `{ dayBreakdown, gymEdit, splitWeekly, talking, montage }` | all on but montage |

The top-up only counts the queue. It never schedules or approves anything.

**Same set in two edits (2026-12-08):** the top-up gives tonight's gym edit another set than the one it expects the day
breakdown to show, but that is a guess: every set of 8 s or more scores the same for a day shot and the pick among
ties is seeded. So the day breakdown itself keeps off any clip a live gym edit (not failed, not discarded) shows, and
uses it only when the exercise has no other set.

**Sound for "Any sound" (2026-12-08, `packages/media/src/sound-pick.ts`):** no longer a blind random pick. It keeps to
sounds long enough for the edit (gym edit 12 s, day breakdown 35 s, split 25 s; a shorter one would loop), never reuses
the sound the last edit used while another is available, prefers sounds no recent edit used (the last 30 edits, Studio's
included), and for a gym edit leans to a sound with a measured drop. A sound pinned on Styles is used as is. More
sounds = more variety: with 5 sounds each comes back every 5th edit.

**Review nudge (2026-12-08, `apps/worker/src/jobs/review-nudge.ts`):** daily at 09:41 creator-local, one
`review-waiting` alert (pushed) when edits wait in Review ("3 edits are waiting in Review…"), or when none wait and
nothing was made for 2 days (it says why: the edits failed, Claude's cloud editor is on, or it needs new clips). At most one a day; it never approves or makes anything. Needs `TZ_CREATOR` like the top-up.

AI (Haiku 5.5) is used only with `ANTHROPIC_API_KEY`. It is used for:
- "Tell it what to change",
- the one-line description of a learned style,
- reading Redo feedback (F31),
- the vision labels (F31; F33 adds the exercise vocabulary and "posing"),
- the text positions of examples when learning a template (F33),
- template captions (F33).

It's all counted in `ai_caption_spend_<YYYY-MM>`. Without the key, the Styles page still works with its sliders, Redo reads feedback by keywords and chips, and rep detection uses the motion rhythm alone.

## Getting footage typed (nothing is auto-picked until clips are)
With `auto_edit_min_queue` = 4 the top-up runs every night. Until clips are typed it finds nothing and logs `queued 0 · no-clips`.
- **New footage:** upload with **New video → Workout / Physique → Raw (auto-edit it)**. It's typed at upload.
- **Older library clips:** in **Library → Sort your library**, pick Workout or Physique on each card. The type picker is one tap per clip. The Select bar only files (Posted already / Ready to post / Archive); a bulk "Set type" is still to be built. Don't bulk-type by pillar: many `gym` clips are talking or trading clips.
- **One-off edits** need no typing: Library → select clips → **Make an edit** (raw takes, or clips already typed).
- **Make the top-up do nothing at all:** set `auto_edit_min_queue` to 0 (next section).

## How to turn it off
- **Stop the daily top-up:** `insert into settings (key, value) values ('auto_edit_min_queue', '0') on conflict (key) do update set value = excluded.value;` **[changes state]**. Manual "Make an edit" still works.
- **Stop all auto editing:**
  1. Set the top-up to 0 (above).
  2. Mark anything still waiting failed **[changes state]**: `update auto_edits set status = 'failed', error = 'Stopped by hand', finished_at = now() where status = 'queued';`.
  3. Don't queue new ones.

  The minute tick then has nothing to do.
- **Undo a bad batch of edits:** Discard them in Review. This archives them (nothing is deleted) and frees their sources.
- **Make the editor forget what it learned (F31):** Styles → What the editor has learned → Reset what it learned (per type). By hand **[changes state]**: `update settings set value = '{}'::jsonb where key in ('editor_rules.workout','editor_rules.physique');`. Edits already queued keep the rules they were queued with.

## When an edit fails (reason on the card / `auto_edits.error`)
| Reason | Cause / fix |
|---|---|
| "These clips are too short for this style…" | Pick more clips, or lower the style's length. |
| "…were used, archived or removed meanwhile" | A source was posted or archived after the request. Make a new edit. |
| "Auto edits are paused: Storage (R2) is not set up…" or "…ffmpeg is not installed…" | A config alert. Fix the env or the image, then Redo. |
| "The auto edit was interrupted" | The worker restarted mid-render (a row stays `running` for over 2 h). Tap Redo. |
| "Location details survived" | Should never happen. Nothing was kept. Report it. |
| "Not enough reps found in these clips for a N-second edit…" (F31) | The type requires reps, and the clips hold too little rhythmic rep footage. Add clips with longer sets, lower the style's shortest length, or remove "Only uses moments where you're doing reps" on Styles. |
| "Not enough footage left once the walking between machines is cut out…" (F31) | The same, for "less walking". |
| "Every clip here is one you asked the editor to leave out" (F31) | All the request's clips are in the type's left-out list. Remove that rule on Styles, or pick other clips. |
| "None of these clips has a clean set of at least 4 reps…" (F33 gym edit) | No 4+ rep stretch without walking/setup. Pick a clip with a full set. |
| "The sets in these clips are too short for a gym edit…" (2026-12-08) | Every set is under ~8 s once cut on rep boundaries (e.g. 4 quick hyperextensions). Film a longer set, or use the clip in a day breakdown. |
| "A day breakdown needs at least 4 different exercises…" / "Couldn't tell which exercises these clips show…" (F33) | Too few recognised exercises. With the AI key the labels come in the background; without it, name clips after the exercise. |
| "A split breakdown needs at least 3 training days…" (F33) | Fewer than 3 sessions with 2+ recognised exercises in the clips. |
| "This take runs m:ss, longer than the 3 minutes…" (F33 talking / overlay) | Trim it in Studio first. |
| "This video has no cuts between exercises…" (F33 overlay) | Make a day breakdown from the separate clips instead. |
| "A clip you picked is a style example (another creator's video), never footage." (F33) | Pick your own clips. |

## Known limits (v1)
- (F33) Rep counts come from the motion rhythm. A frame-difference signal can read one rep as two (the bar moves up and
  down), and rhythms over ~2.7 s aren't measured: check the "S × R" labels on the first edits and fix them in Studio.
  In overlay mode R often reads low (the segment edges cost a rep or two).
- (F33) Day and split breakdowns need exercise names: without `ANTHROPIC_API_KEY` only clip/folder names give them.
- (F33) Studio's editor still allows 10 texts and 90 s: a split breakdown opened there loses texts past the tenth, and
  a 90–180 s take can't be re-exported from Studio.
- Sessions group by capture time (`captured_at`, else `created_at`) per creator-local day, with a gap over 3 h starting a new session. A clip's folder wins over its day.
- Older library clips are only used once they're typed (see above). The pillar is never used as a guess.
- Music vs voice in "Learn from examples" is a heuristic: voice-band pauses. Check the proposed numbers before tapping Use these.
- Example videos (`media.example_for`) are never used as sources. They stay in the library as normal finished clips: archive them if they aren't yours.
- (F31) Rep detection from motion is a heuristic, tested on synthetic signals, not yet on the creator's footage.
  - Very slow reps (a rhythm over ~2.7 s) and sets shorter than ~5 s aren't found from motion; the vision labels cover them when the key is set.
  - A steady rhythm that isn't a lift (a pumping machine in the background, a flickering light) can read as reps.
  - Check the first edits made with "Show actual reps".
- (F31) Rules apply to both pick modes. For physique, "less walking" is useful; "only reps" usually isn't.
