# Cloud editor: Claude edits, the app keeps the keys

He films and uploads from the phone. A Claude cloud session looks at the clips, cuts and renders a video, and hands it in. It waits in **Review**. He approves, redoes or discards on the phone. What he wants made next he puts on **Claude's list** (Review → Make an edit, or any clip in the Library → Make an edit with this). Rules: [editing-style.md](../editing-style.md). Steps for Claude: `.claude/skills/edit-videos`.

## What the session can and can't do
`/app/api/editor/*`, one token (`EDITOR_API_TOKEN`), code in `apps/web/lib/editor`:

| Can | Can't |
|---|---|
| list his clips, sounds, examples and own finished videos; get one-hour download links to them | see messages, platform tokens, settings |
| see his last 20 uploads and what the phone did during them (`GET /uploads`, `pnpm -s editor uploads`; [uploads.md](uploads.md)) | upload, retry or cancel one |
| read the queue, recent captions, his rules and words, waiting redos and requests, how his posts did | approve, schedule, post, delete |
| hand in one finished video per edit (Review only, at most 25 waiting; what he asked for always gets in) | touch a video once it's filed, except to replace one he sent back |
| keep one line per video it looked at and sound it listened to (`POST /notes`), sort his words into short rules (`POST /rules`), say how far a video is or why it can't be made (`POST /progress`), suggest moments from a long talk (`POST /moments`), keep what was said in a clip (`POST /words/save`, read back with `GET /words`) | bring back a rule he took off; change any other setting |
| add a new sound cut from audio he sent (`POST /sounds/add`) | change, replace or bring back a sound he has or archived |

Each hand-in is checked before upload (editing rules, voice and privacy lint, clip still free, no repeats) and goes through the normal ingest (all metadata stripped, location check).

## Turn it on (once)
1. Migration **0026**, before the deploy (Review reads its columns): [migrations.md](migrations.md).
2. A new token, added to the server's settings file and shown once. Run it once; paste the result only into the secret form of step 4, never into a chat.
   ```powershell
   ssh autopilot 'T=$(openssl rand -hex 32); printf ''\nEDITOR_API_TOKEN=%s\n'' $T >> /opt/autopilot/.env && echo $T'
   ```
3. Deploy web and worker ([deploy.md](deploy.md)) **and** `docker compose restart caddy` (new rule: this one path skips basic auth, because the token uses the same header).
4. In the cloud environment: a network secret for the app's host (header `Authorization`, prefix `Bearer`) and the variable `EDITOR_API_BASE=https://<the app's host>`. The session never sees the token.
5. Check from a cloud session: `pnpm -s editor state`.

With the token set, the app's own nightly top-up stands down, so two editors never use the same clips.

## Turn it off
Empty `EDITOR_API_TOKEN` on the server and recreate web and worker (`docker compose up -d`). Every editor request is then refused, and the nightly top-up is back on (Edit styles → 0 turns that off too). If the token may have leaked: replace it on the server and in the network secret.

## What it learns from, and where that lives
`pnpm -s editor state` prints all of it. Settings rows, so nothing here needs a migration.

| What | Where | Who writes it |
|---|---|---|
| **His words**: a Redo with Remember on, a Discard's reason, "Tell Claude something" | `cloud_editor_notes`, until a session has read them; the full words also stay with the edit (`auto_edits.feedback_parsed`) | he does, in Review and on Edit styles |
| **Rules**: short pieces of those words | `cloud_editor_rules`; shown on Edit styles → What Claude remembers, each with Remove (a removed one can't come back) | the session (`editor rules <file>`), at most 40 |
| **One line per video** it looked at: footage, finished (a style source) or set aside | `cloud_editor_clips` | the session (`editor notes <file>`) |
| **Style sources** per format: his own finished videos first, then examples he marked | the lines above plus `media.example_for`; `editor notes` can file an example under the right format | he marks them, the session files them |
| **What worked**: best posts and the clear differences of the last 180 days | `account_posts` + snapshots (the Analytics data) | the worker, every 6 hours |

A finished video of his or a clip that was set aside is refused as footage (a redo of an edit already made from it is fine).

## The list and the times on it
- **What's on it:** his Redos (`auto_edits`, origin `cloud-redo`) and his requests (`cloud_editor_queue`, one settings row; code `packages/media/src/cloud-queue.ts`). Order: the one marked "Do this first", redos, requests. No limit on how many get made; Claude's own ideas stop at 10 waiting in Review (`REVIEW_TARGET` in `scripts/editor/state.ts`).
- **The bar:** `editor plan`, `render` and `submit` report the step by themselves. A session that hasn't been heard of for 15 minutes counts as gone; `editor leave` says so right away.
- **The times** come from how long the last ones took (per format, the middle of the last eight), before that from fixed guesses. Nobody at work: counted from the next scheduled run.
- **Moments:** talks (yap or trading from 75 s, unsorted clips from 3 min) are listened to once; he taps "Make this" or "Skip" in Review. `cloud_editor_moments`.
- **New to a session** is a clip filmed in the last 60 days. Talks, and anything uploaded in the last two weeks, count by the upload instead, so old footage he sends up now is seen.

## The schedule
Every hour at :48 from 8 to 21 o'clock, his time. The app can't read the schedule, so it's written down twice: here in the scheduled task, and as `EDITOR_RUNS` in `packages/media/src/cloud-queue.ts` (the times on his list hang on it). Change both together.

One scheduled task ("Video editor runs (fresh chat)") in the editor's own environment, **a new session per run**. It clones the repo, runs `pnpm install`, then `pnpm -s editor todo`, and stops there when redos, requests, long talks, new words and clips nobody looked at are all 0. The line can still say "work to do" then, because old unused clips are left; those alone don't start an edit. They're looked at again when something else is waiting, or when he taps **Start now**. Anything above 0: that same session follows the skill from start to end. What must be remembered is in `state`, the skill and the style guide.

Until 2026-12-25 one long session ("EDITOR") did every check. Its memory grew with each one: an empty check re-read about 489,000 tokens, against about 63,000 in a new session. After the night it had to be loaded again in full, about $1.50 at list price; an empty check in a new session is $0.12 to $0.14. The old task is switched off, not deleted. Leave it off: two tasks would check twice.

## Start right away (optional)
Without this, a request waits for the next full run: half an hour on average, over night until the morning. The edit itself takes a few minutes. With it, the app starts a session as soon as he asks for a video, sends one back or taps **Start now** in Review. Code: `packages/media/src/editor-start.ts`; official API: <https://platform.claude.com/docs/en/api/claude-code/routines-fire> (marked experimental there; if it stops working, the hourly runs go on as before).

1. A second scheduled task **without a schedule**, in the editor's own environment, a new session per run. Prompt: "Editing run, started from the app. Follow `.claude/skills/edit-videos/SKILL.md` from start to end: `git pull origin main`, `pnpm install`, then `pnpm -s editor todo`. Nothing to do: one line and stop. Only hand videos in to Review: never approve, schedule, post, delete, change settings, commit or push."
2. Sign in at <https://claude.ai/login> first, with the account the task belongs to (signed out, the link ends on the pricing page). Then <https://claude.ai/code/scheduled> → that task → the menu next to its title → **Edit** → under Trigger the **+** → **API** → **Generate token**. No repository has to be picked. The token is shown once and can start this one task, nothing else.
3. On the server. It asks for the task's id and the token (typed in, so neither is kept in a history):
   ```powershell
   ssh -t autopilot '/opt/autopilot/infra/editor-start.sh'
   ```

**Limits:** never while a session is at work, on its way, or due within 5 minutes; 10 minutes apart; 20 a day (`claimStart` in `cloud-queue.ts`). Each run counts toward his Claude plan like any session. **Off:** `ssh autopilot '/opt/autopilot/infra/editor-start.sh off'`.

**Two sessions at once** can't both edit: each has a name of its own, and the second one hears from `todo` that it should stop.

## What was said is kept
Listening to a talk takes about 12 minutes an hour. The first session keeps the words with their times (`media_analysis.words`, tied to that very file); every later session reads them in a second.

## When something's off
| Seen | Means |
|---|---|
| "The cloud editor is off." | no token in the web container (32+ characters) |
| "refused the token" | the network secret and the server's token differ |
| "isn't JSON … basic auth" | Caddy wasn't restarted after the deploy |
| "already shows that part" | another live edit uses those seconds; cut different ones or discard that edit |
| a video on the list says "Starts around …" | normal: that's the next session |
| "Claude should have started at …" | the scheduled run didn't come or couldn't reach the app: look at the task's last run |
| "finished video of his" / "was set aside" | an earlier session noted that clip; correct it with `editor notes` if it's wrong |
| "took this off the list" | he removed that rule on Edit styles |

## Good to know
- **Network:** the session's environment must allow the app's host **and** the video storage host (`<bucket>.<account>.r2.cloudflarestorage.com`; exact name, no wildcard needed). For speech-to-text also `huggingface.co` and its download host.
- **Dark clips:** many Oct to Nov 2026 clips have their white at about 63 % (an old HDR conversion). The bench fixes the light while rendering (`scripts/editor/light.ts`), a little short of full white; the clip in the library stays dark. Gym videos then get one curve per clip, worked out from how light its cuts are (`gymLook`): the background goes down, the highlights stay, a little less colour. `"light": "darker"` or `"brighter"` moves it one step; `gamma` (0.6 to 1.8 per clip) and `grade` are by hand and turn it off. Measured on what he approved and sent back: the average alone isn't enough, dimming a whole clip took the muscles away.
- **One fix, several videos:** his words about one edit often fit another still waiting in Review. `editor plan <id>` writes any edit (or Redo) back as a plan file with its light and crop; handed in with `fixOf` it takes that edit's place (the old one is archived). Refused once he approved it, discarded it or sent it back himself, also when that happens while the new one is uploading.
- **Sounds:** he adds them on the Sounds page, as many as he likes in one go (mp3, m4a, wav, aac, or a saved video: only its sound is used; 60 MB each), and says what they're for. That choice and his note sit in one settings row (`cloud_editor_sounds`), like the clip lines; length, tempo and drop in the `sounds` table. A sound for talking videos can't go under a gym edit, or the other way round. The upload is a route of its own (`POST /media/sound`) that the middleware skips: Next cuts a body off after 10 MB there.
- **Tempo and drop** (`beats.ts`, `drop.ts`): the tempo has to fit the song's own repeats, and a drop is where the bass comes in, or else the biggest step in loudness. When the finder changes, `BEAT_GRID_V` / `DROP_V` go up: the app's own editor then measures a sound again when it uses it, but what `editor sounds` shows stays old until a session runs `editor listen <sound ids>`, after the deploy. Over speech the tempo is still a guess.
- **Something shown over his voice:** `covers` in the EDL (`packages/media/src/edl.ts`), up to 12. The picture of another clip lies over the talk, silent, under the captions. Its footage counts as used like any other cut.
- **Trading edit** is stored as template `montage` (the database only knows five names); Review calls it "Trading edit" when Claude made it.
- **Gym sound:** `"gymShare"` in the plan (0.25 to 0.4, normally 0.3) is how much of what you hear is the gym. `render` measures both sounds and works out the two volumes; with `"audio": "gym"` a compressor holds down grunts and dropped plates.

## How it's stored
An `auto_edits` row, origin `cloud` or `cloud-redo` (the worker's auto-editor never claims a waiting `cloud-redo`), with the EDL, caption, title and note; `upload_id` ties it to the upload. Ingest files the media row, the `media_edits` link and the finished edit in one transaction (`finishCloudEdit`), so "used" clips and Discard work as before.
