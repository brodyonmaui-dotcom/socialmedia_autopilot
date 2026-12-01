# Auto-edit (F27): the app edits gym sets and physique checks

Code lives in three places:
- **`packages/media/src/`:**
  - `style.ts`: styles and their bounds.
  - `motion.ts`, `beats.ts`, `autoedit.ts`: the planner.
  - `edit-hooks.ts`, `sessions.ts`, `style-learn.ts`.
  - `auto-edit-store.ts`: the db helpers the web calls.
  - `edl-run.ts`: the piecewise render.
- **`apps/worker/src/jobs/auto-edit.ts`:** the jobs.
- **`packages/research/src/auto/style-ai.ts`:** the AI parts.

Spec: [design/F27.md](../design/F27.md). UI interfaces: [design/F27-interfaces.md](../design/F27-interfaces.md).

## What it does
Raw workout and physique clips become finished vertical videos in the type's style. Every result lands in **Review**: lifecycle `review`, role `final`, folder "Auto edits". Nothing is scheduled, approved or posted by this feature.
- **Approve & schedule** is the creator's tap.
- The database guard (0019) refuses calendar items for a video still in review.
- Once an auto edit is posted, its raw sources become `used`.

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

## Deploy
1. **Back up, then migrate `0020_auto_edit.sql`** ([migrations.md](migrations.md) steps) **[changes state]**. It's additive only:
   - `sounds.beats`, `sounds.bpm`.
   - `media.example_for` plus a check.
   - The `auto_edits` table, its checks and 3 indexes.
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

The top-up only counts the queue. It never schedules or approves anything.

AI (Haiku 5.5) is used only with `ANTHROPIC_API_KEY`, for "Tell it what to change" and the one-line description of a learned style. It's counted in `ai_caption_spend_<YYYY-MM>`. Without the key, the Styles page still works with its sliders.

## How to turn it off
- **Stop the daily top-up:** `insert into settings (key, value) values ('auto_edit_min_queue', '0') on conflict (key) do update set value = excluded.value;` **[changes state]**. Manual "Make an edit" still works.
- **Stop all auto editing:**
  1. Set the top-up to 0 (above).
  2. Mark anything still waiting failed **[changes state]**: `update auto_edits set status = 'failed', error = 'Stopped by hand', finished_at = now() where status = 'queued';`.
  3. Don't queue new ones.

  The minute tick then has nothing to do.
- **Undo a bad batch of edits:** Discard them in Review. This archives them (nothing is deleted) and frees their sources.

## When an edit fails (reason on the card / `auto_edits.error`)
| Reason | Cause / fix |
|---|---|
| "These clips are too short for this style…" | Pick more clips, or lower the style's length. |
| "…were used, archived or removed meanwhile" | A source was posted or archived after the request. Make a new edit. |
| "Auto edits are paused: Storage (R2) is not set up…" or "…ffmpeg is not installed…" | A config alert. Fix the env or the image, then Redo. |
| "The auto edit was interrupted" | The worker restarted mid-render (a row stays `running` for over 2 h). Tap Redo. |
| "Location details survived" | Should never happen. Nothing was kept. Report it. |

## Known limits (v1)
- Sessions group by capture time (`captured_at`, else `created_at`) per creator-local day, with a gap over 3 h starting a new session. A clip's folder wins over its day.
- Old library clips with `video_type` null and pillar `gym` are treated as workout. Some of them are really talking or trading clips (pillar labels are unreliable). Discard those in Review, and set the clip's type in Sort your library.
- Music vs voice in "Learn from examples" is a heuristic: voice-band pauses. Check the proposed numbers before tapping Use these.
- Example videos (`media.example_for`) are never used as sources. They stay in the library as normal finished clips: archive them if they aren't yours.
