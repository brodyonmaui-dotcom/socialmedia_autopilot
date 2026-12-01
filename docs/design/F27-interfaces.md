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
