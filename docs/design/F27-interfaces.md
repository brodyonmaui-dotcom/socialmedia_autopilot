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

## Templates (F33: split breakdown, day breakdown, gym edit, talking; examples; learning)
Status: built (engine), 2026-12-03. Spec: [F33.md](F33.md). Every template result is a normal auto edit: it lands in
Review (lifecycle `review`), Redo / Discard / Edit in Studio work as above, and nothing is scheduled or approved.

Imports:
- DB helpers: `@autopilot/media/src/auto-edit-store.js` (it re-exports everything in `template-settings.js`).
- Template ids, options, parameters, the split, the talking style and the daily defaults:
  `@autopilot/media/src/template-settings.js` (zod + core only: client components may import it). Muscle names:
  `MUSCLES` from `@autopilot/core`.

### Make edits, Review
| Function | Returns / does |
|---|---|
| `previewAutoPick(db, { timeZone, template?, limit?, now?, poolLimit? })` | `{ poolSize, edits: AutoPickPreview[], reason? }`. `template`: `"split-breakdown" \| "day-breakdown" \| "gym-edit" \| "talking" \| "montage"` (default montage = the F27 sheet). Each preview has `template`, `title` ("Push Day", "My 4-Day Workout Split", null), `exercises?` (`[{ id, name, sets, reps, label }]`) and `days?` (`[{ sessionKey, day, name, muscles, exercises }]`). `reason` says in plain words why nothing would be made. Newest footage first for every template. Day breakdown = the newest of: a session with ≥ 5 distinct exercises, or a finished full log (one finished video over 30 s with internal cuts → overlay mode). Split = the last 10 days' sessions, 3–6 days. Gym edit = the best clean set of the newest session first. Talking = one per waiting yap/trading take. |
| `queueAutoPick(db, { timeZone, template?, limit?, origin? })` | Queues those: `{ queued: [{ id, template, videoType, sourceIds, sessionKey }], errors, reason? }` |
| `queueAutoEdit(db, { videoType, sourceIds, template?, templateOptions?, talkingStyle?, origin?, seed? })` | "Pick clips" with a template. Gym templates: `videoType "workout"`; talking: `"yap" \| "trading"` (clips typed the same). A split breakdown may also use clips already `used` (a recap); the others need unsorted clips. A style example is always refused. `{ ok, id, existing } \| { ok: false, error }`. |
| `redoAutoEdit(db, mediaId)` / `redoWithFeedback(db, …)` | Same signatures; a template edit stays its template. `feedbackContext` / `redoWithFeedback` refuse a talking edit in plain words (use Redo, or change the Yap/Trading style). |
| `listReviewItems(db, { limit?, mediaIds?, order? })` | `ReviewItem` adds `template`, `templateLabel`, `templateInfo` (`TemplateInfo`: `title`, `dayName`, `muscles`, `exercises`, `days`, `exercise`, `reps`, `mode: "overlay"`, `trimmedS`, `durationS`), `captionTemplate` and `footageAt` (ISO: when its newest source clip was recorded). Default order: newest footage first (`order: "made"` = newest made first). Templates: `tiktokAsDraft` true by default; talking: false, `musicMode` from the bed. |
| `listAutoEditJobs(db)` / `autoEditStatus(db, ids)` | `AutoEditJob` adds `template`; `videoType` may be `yap` / `trading`. |

### Styles
| Function | Returns / does |
|---|---|
| `getGymSplit(db)` / `setGymSplit(db, split, { placeSafe })` | "My split": `{ split: [{ name, muscles: Muscle[] }] }` in training order, ≤ 7 days, names ≤ 24 characters, 1–6 muscles. Pass `placeSafe` from `@autopilot/research`. Settings audit. `{ split: [] }` = none (names inferred). |
| `getTemplateOptions(db, t)` / `getAllTemplateOptions(db)` / `setTemplateOptions(db, t, options)` | Per gym template: `TemplateOptions { music, tiktokDraft, grade, outro, setsReps, subtitle, tally, lowerThird }`. Settings audit. |
| `getTemplateParams(db, t)` / `setTemplateParams(db, t, params)` | The numbers a template follows (`TemplateParamsMap[t]`, defaults = the spec, `TEMPLATE_PARAM_BOUNDS`, `TEMPLATE_PARAM_LABELS`; `t` = a gym template or `"talking"`). Set forces the bounds and returns `{ ok, params, changes }`. Settings audit. |
| `requestTemplateLearn(db, t, mediaIds)` | "Learn from examples" for a template: 1–5 videos are marked as its examples (archived, never posted or used) and the measurement is queued. `{ ok } \| { ok: false, error }`. |
| `getTemplateLearn(db, t)` | `TemplateLearnState \| null`: `{ status, exampleIds, proposed?, changes? ([{ field, label, from, to }]), measured?, error?, acceptedAt? }`. Poll it. |
| `acceptTemplateProposal(db, t)` | "Use these": saves `proposed` as `template_params.<t>`. |
| `getTalkingStyle(db, "yap" \| "trading")` / `setTalkingStyle(db, type, style)` | Yap / Trading tabs: `TalkingStyle { bed: { mode: "library", soundId \| null } \| { mode: "none" }, bedDb (−45..−18, default −30), trim (default on), hookText (default off) }`. Default bed: none. Settings audit. |
| `getAutoEditDaily(db)` / `setAutoEditDaily(db, daily)` | What the 03:30 top-up makes: `{ dayBreakdown, gymEdit, splitWeekly, talking, montage }`, default `{ true, true, true, true, false }`. `auto_edit_min_queue` (0 = off) still gates it. |

### Style examples (other creators' videos; Library "Use as style example", Styles lists them)
| Function | Returns / does |
|---|---|
| `markAsExample(db, mediaIds, exampleFor)` | `exampleFor`: a template or a type (`EXAMPLE_FOR`). 1–20 videos: `example_for` set, archived (one already posted stays posted), pending posts rejected with an event; renders made from them archived with their pending posts rejected; queued auto edits of them stopped. Refused while a post of one (or of a render) is publishing / unknown. `{ ok, marked, rejectedPosts, derivedArchived } \| { ok: false, error }`. Settings audit. Migration 0023's guard refuses any new post of an example (AP001). |
| `POST /app/media/upload/start` `{ …, exampleFor? }` (web; was `startUploadAction`) | "Style example (never posted)": stored with the upload; ingest creates the row already marked and archived. `markUploadedExampleAction` stays as a no-op fallback. |
| `unmarkExample(db, mediaIds)` | Clears `example_for` (the video stays archived). `{ ok, unmarked }`. |
| `listExamples(db, exampleFor?)` | `ExampleItem[]`: `{ mediaId, exampleFor, name, durationS, posterUrl, lifecycle, markedAt }`, newest first. |

`requestStyleLearn` (F27) now marks its examples the same way (archived). Every picker and pool carries the shared
predicate `NOT_EXAMPLE_SQL` (`@autopilot/core`, inside `SCHEDULABLE_SQL` / `AUTO_PICKABLE_SQL` from `@autopilot/db`).

Pure helpers (`template-settings.js`): `EDIT_TEMPLATES`, `GYM_TEMPLATES`, `LEARNABLE_TEMPLATES`, `TALKING_TYPES`,
`TEMPLATE_LABELS`, `isEditTemplate`, `DEFAULT_TEMPLATE_OPTIONS`, `parseTemplateOptions`, `DEFAULT_TEMPLATE_PARAMS`,
`TEMPLATE_PARAM_BOUNDS`, `TEMPLATE_PARAM_LABELS`, `clampTemplateParams`, `templateParamsDiff`, `DEFAULT_TALKING_STYLE`,
`TALKING_BOUNDS`, `parseTalkingStyle`, `GYM_SPLIT_BOUNDS`, `parseGymSplit`, `DEFAULT_AUTO_EDIT_DAILY`.

Captions: pass `template: item.captionTemplate` to `composeTemplateCaption` (`@autopilot/core`) or `composeCaption`
(`@autopilot/research`). Split → "My current four-day split…", day → "Push day, full workout…", gym edit → a hook
line; talking → null (the type's usual captions).

Studio: EDL v1 gains `grade?: "none" | "moody"`, `long?: true` (a kept take up to 180 s: overlay mode and talking) and
`audio?: "voice"` (voice polish + a ducked bed); missing = as before. `EDL_LIMITS.maxTexts` is now 60. Studio's own
editor limits (`apps/web/lib/studio/editor-state.ts` `LIMITS.maxTexts` 10, `maxS` 90) are unchanged: opening a
split breakdown there drops its texts past the tenth, and a 90–180 s take can't be re-exported from Studio; Studio's
`toEdl` should also carry `grade` / `long` / `audio` through.
