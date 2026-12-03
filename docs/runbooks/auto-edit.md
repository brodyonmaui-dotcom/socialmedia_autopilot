# Auto-edit (F27, F31): the app edits gym sets and physique checks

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
- **`apps/worker/src/jobs/auto-edit.ts`:** the jobs.
- **`packages/research/src/auto/`:** the AI parts: `style-ai.ts`, `feedback-ai.ts` (F31), `vision-ai.ts` (F31).

Spec: [design/F27.md](../design/F27.md), [design/F30-F32.md](../design/F30-F32.md) (F31). UI interfaces: [design/F27-interfaces.md](../design/F27-interfaces.md).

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

The top-up only counts the queue. It never schedules or approves anything.

AI (Haiku 5.5) is used only with `ANTHROPIC_API_KEY`. It is used for:
- "Tell it what to change",
- the one-line description of a learned style,
- reading Redo feedback (F31),
- the vision labels (F31).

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

## Known limits (v1)
- Sessions group by capture time (`captured_at`, else `created_at`) per creator-local day, with a gap over 3 h starting a new session. A clip's folder wins over its day.
- Older library clips are only used once they're typed (see above). The pillar is never used as a guess.
- Music vs voice in "Learn from examples" is a heuristic: voice-band pauses. Check the proposed numbers before tapping Use these.
- Example videos (`media.example_for`) are never used as sources. They stay in the library as normal finished clips: archive them if they aren't yours.
- (F31) Rep detection from motion is a heuristic, tested on synthetic signals, not yet on the creator's footage.
  - Very slow reps (a rhythm over ~2.7 s) and sets shorter than ~5 s aren't found from motion; the vision labels cover them when the key is set.
  - A steady rhythm that isn't a lift (a pumping machine in the background, a flickering light) can read as reps.
  - Check the first edits made with "Show actual reps".
- (F31) Rules apply to both pick modes. For physique, "less walking" is useful; "only reps" usually isn't.
