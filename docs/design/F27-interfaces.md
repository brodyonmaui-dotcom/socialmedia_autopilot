# F27 interfaces for the UI (/review, /styles, "Make edits")

Status: built (A1), 2026-12-01. These are the server-side functions the A2 UI calls from server actions and route
handlers. Every DB function takes a `pg` Pool (or client) as `db`. Nothing here schedules, approves or publishes.

## Imports
- DB helpers: `@autopilot/media/src/auto-edit-store.js`. No `node:*` imports, so it's safe in server actions.
- Style types and rules: `@autopilot/media/src/style.js`. It only needs zod, so client components may import it too.
- AI refinement: `@autopilot/research` (`refineStyle`).
- `TZ_CREATOR` comes from `process.env`. Pass it as `timeZone` and never store it.

## Review (`/review`)
| Function | Returns / does |
|---|---|
| `listReviewItems(db, { limit?, mediaIds? })` | `ReviewItem[]`, newest first: `{ mediaId, autoEditId, videoType, durationS, posterUrl, clipUrl, hook, musicMode, tiktokAsDraft, soundId, sourceIds, edl, createdAt, redoPending }` |
| `countReviewItems(db)` | `number` for the nav badge |
| `redoAutoEdit(db, mediaId)` | `{ ok, id, existing } \| { ok: false, error }`. Same sources, the current style, a new seed. The old video stays in Review until the new one is done, then it's archived. A double tap returns the waiting request. |
| `discardAutoEdit(db, mediaId)` | `{ ok: true } \| { ok: false, error }`. Archives the video (never deletes it) and puts its sources back in the pool. Idempotent. |
| `listAutoEditJobs(db, { failedSinceHours? })` | Edits being made (queued/running) plus the last day's failures: `AutoEditJob[]` `{ id, videoType, status, origin, error, resultMediaId, sourceCount, replaces, requestedAt, finishedAt }` |
| `autoEditStatus(db, ids)` | The same shape, for polling after a tap |

The review card fields map like this:
- **Player:** `clipUrl` (Range) and `posterUrl`.
- **Caption:** the existing `composeCaption` from `@autopilot/research`, given `videoType`, `hook` and the recent captions.
- **TikTok chip:** when `tiktokAsDraft`, show "goes to your TikTok inbox to add a sound".
- **Approve & schedule:** the existing path. `applyCreatorLifecycle(db, [mediaId], { kind: "approve" })` from `@autopilot/db` moves review → ready, then the add-to-calendar flow schedules it.
- **Edit in Studio:** open `edl`. It's also stored as `media_edits.params` (kind `'auto'`) with `result_media_id = mediaId`.

## Make edits (sheet on Review)
| Function | Returns / does |
|---|---|
| `previewAutoPick(db, { timeZone, limit? = 5 })` | `{ poolSize, edits: AutoPickPreview[] }`, where each preview is `{ sessionKey, day (YYYY-MM-DD), folder, videoType, clips: [{ mediaId, name, durationS, posterUrl }] }`. It shows what "Auto-pick from my gym clips" would make. |
| `queueAutoPick(db, { timeZone, limit? = 5 })` | Queues those edits and returns `{ queued: [{ id, videoType, sourceIds, sessionKey }], errors }` |
| `queueAutoEdit(db, { videoType: "workout" \| "physique", sourceIds, origin?, seed?, style? })` | "Pick clips" → Make an edit, 1–40 clips. Each one must be unsorted (`new`) AND either a raw take or a finished clip typed Workout/Physique (`isAutoEditSource`, sessions.js). Returns `{ ok, id, existing } \| { ok: false, error }` with the error in plain words. Use `origin: "preview"` for Styles' "Preview with my clips". |

## Styles (`/styles`)
| Function | Returns / does |
|---|---|
| `getStyles(db)` / `getStyle(db, type)` | The saved `EditStyle` per type, or `DEFAULT_STYLES[type]` |
| `setStyle(db, type, style)` | `{ ok, style, changes: StyleChange[] } \| { ok: false, error }`. Checks the bounds, the type, and that the sound exists and isn't archived. |
| `refineStyle(style, instruction, { apiKey: process.env.ANTHROPIC_API_KEY, db })` (research) | `{ style, changed, changes, source: "ai" \| "unchanged", note }`. Nothing is saved: show `changes`, then call `setStyle`. With no key, over budget, or on any failure, the style comes back unchanged and `note` says why in plain words. |
| `requestStyleLearn(db, type, mediaIds)` | Takes 1–5 uploaded finished videos (role `final`) and marks them `example_for`, so they never become sources. Queues the measurement and returns `{ ok } \| { ok: false, error }`. |
| `getStyleLearn(db, type)` | `StyleLearnState \| null`: `{ status: queued\|running\|done\|failed, proposed?, changes?, measured?, description?, error?, acceptedAt? }`. Poll it. |
| `acceptStyleProposal(db, type)` | "Use these": saves `proposed` as `style.<type>` |
| `getAutoEditMinQueue(db)` / `setAutoEditMinQueue(db, n)` | The daily top-up target, 0..20, default 4, 0 = off |

Pure helpers come from `style.js`:
- `EditStyle`, `DEFAULT_STYLES`, `STYLE_BOUNDS` (the slider limits) and `STYLE_SPEEDS`.
- `parseStyle(raw)`, which returns `{ ok, style } | { ok: false, error }` and never throws.
- `styleDiff(a, b)`, which returns `StyleChange[]` (`{ field, label, from, to }` in plain words).
- `clampStyle` and `styleKey`.

Music has three modes:
- `{ mode: "library", soundId, volume }`. `soundId: null` means "any of my sounds", and the job picks one per edit.
- `{ mode: "in-app" }` means "Add sound in TikTok instead".
- `{ mode: "none" }`.

## Pure engine (for tests and previews)
These come from `@autopilot/media`:
- `planAutoEdit({ style, clips, beats?, soundId?, hook?, seed }) → Edl`. It throws `AutoEditPlanError` in plain words.
- `hookFor(type, seed, recent)` and `HOOK_BANK`.
- `groupSessions`, `autoPickRequests` and `loadAutoEditPool`.
- `edlCutTimes`.

## Templates (F33: split breakdown, day breakdown, gym edit)
Status: built (engine), 2026-12-03. Spec: [F33.md](F33.md). Every template result is a normal auto edit: it lands in
Review (lifecycle `review`), Redo / Redo with feedback / Discard / Edit in Studio work as above, and nothing is
scheduled or approved.

Imports:
- DB helpers: `@autopilot/media/src/auto-edit-store.js` (it re-exports everything in `template-settings.js`).
- Template ids, options, the split and the daily defaults: `@autopilot/media/src/template-settings.js` (zod + core
  only: client components may import it). Muscle names: `MUSCLES` from `@autopilot/core`.

| Function | Returns / does |
|---|---|
| `previewAutoPick(db, { timeZone, template?, limit?, now? })` | `{ poolSize, edits: AutoPickPreview[], reason? }`. `template`: `"split-breakdown" \| "day-breakdown" \| "gym-edit" \| "montage"` (default montage = the F27 sheet). Each preview now has `template`, `title` ("Push Day", "My 4-Day Workout Split", null), `exercises?` (`[{ id, name, sets, reps, label }]`: the day's exercises and the label each gets, "Lat Pulldown\n4 × 10") and `days?` (`[{ sessionKey, day, name, muscles, exercises }]` in split order). `reason` says in plain words why nothing would be made. Day breakdown = the latest session with ≥ 5 distinct exercises (1 edit); split breakdown = the last 10 days' sessions, 3–6 days (1 edit); gym edit = the best single clips not used yet (up to `limit`). |
| `queueAutoPick(db, { timeZone, template?, limit?, origin? })` | Queues those: `{ queued: [{ id, template, videoType, sourceIds, sessionKey }], errors, reason? }` |
| `queueAutoEdit(db, { videoType: "workout", sourceIds, template?, templateOptions?, origin?, seed? })` | "Pick clips" with a template. Templates are Workout edits. A split breakdown may also use clips that are already `used` (a recap); the others need unsorted clips as before. Returns `{ ok, id, existing } \| { ok: false, error }`. |
| `redoAutoEdit(db, mediaId)` / `redoWithFeedback(db, …)` | Unchanged signatures; a template edit is redone as the same template with the template's current options ("Different song" also reaches its sound). |
| `listReviewItems(db, …)` | `ReviewItem` adds `template`, `templateLabel` ("Day breakdown"), `templateInfo` (`TemplateInfo`: `title`, `dayName`, `muscles`, `exercises`, `days`, `exercise`, `reps`, `durationS`; null for a montage) and `captionTemplate`. For templates `tiktokAsDraft` is true by default (the TikTok post goes to the inbox to add a trending sound) and `musicMode` comes from the template's options. |
| `listAutoEditJobs(db)` / `autoEditStatus(db, ids)` | `AutoEditJob` adds `template`. |
| `getGymSplit(db)` / `setGymSplit(db, split, { placeSafe })` | "My split" on Styles: `{ split: [{ name, muscles: Muscle[] }] }` in training order, ≤ 7 days, names ≤ 24 characters, 1–6 muscles. Pass `placeSafe` from `@autopilot/research`: a name that names a place is refused. `{ ok, split } \| { ok: false, error }`, settings audit. `{ split: [] }` = none (day names are inferred). |
| `getTemplateOptions(db, template)` / `getAllTemplateOptions(db)` / `setTemplateOptions(db, template, options)` | Per-template toggles and sound: `TemplateOptions { music, tiktokDraft, grade, outro, setsReps, subtitle, tally, lowerThird }` (each planner reads its own: gym edit grade + lowerThird; day breakdown subtitle + setsReps + outro + grade; split tally + grade). `music` is the `EditStyle` music union. Settings audit. |
| `getAutoEditDaily(db)` / `setAutoEditDaily(db, daily)` | What the 03:30 top-up makes: `{ dayBreakdown, gymEdit, splitWeekly, montage }`, default `{ true, true, true, false }`. `auto_edit_min_queue` (0 = off) still gates it. |

Pure helpers (`template-settings.js`): `EDIT_TEMPLATES`, `GYM_TEMPLATES` (picker order), `TEMPLATE_LABELS`,
`isEditTemplate`, `DEFAULT_TEMPLATE_OPTIONS`, `parseTemplateOptions`, `GYM_SPLIT_BOUNDS`, `parseGymSplit`,
`DEFAULT_AUTO_EDIT_DAILY`.

Captions: pass `template: item.captionTemplate` to `composeTemplateCaption` (`@autopilot/core`) or `composeCaption`
(`@autopilot/research`). Split → "My current four-day split…", day → "Push day, full workout…", gym edit → a hook line;
the hashtags as before.

Studio: EDL v1 gains `grade?: "none" | "moody"` (missing = none; a moody EDL keeps its grade when re-exported only if
Studio passes the field through) and `EDL_LIMITS.maxTexts` is now 60 (a split breakdown carries up to ~37 texts).
Studio's own editor limit (`apps/web/lib/studio/editor-state.ts` `LIMITS.maxTexts`) is still 10: raise it to
`EDL_LIMITS.maxTexts`, or opening a split breakdown in Studio drops its texts past the tenth.
