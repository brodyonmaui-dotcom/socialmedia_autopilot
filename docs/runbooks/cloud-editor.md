# Cloud editor: Claude edits, the app keeps the keys

He films and uploads from the phone. A Claude cloud session looks at the clips, cuts and renders a video, and hands it in. It waits in **Review**. He approves, redoes or discards on the phone. Rules: [editing-style.md](../editing-style.md). Steps for Claude: `.claude/skills/edit-videos`.

## What the session can and can't do
`/app/api/editor/*`, one token (`EDITOR_API_TOKEN`), code in `apps/web/lib/editor`:

| Can | Can't |
|---|---|
| list his clips, sounds and examples; get one-hour download links to them | see messages, platform tokens, settings |
| read the queue, recent captions, his notes and waiting redos | approve, schedule, post, delete |
| hand in one finished video per edit (Review only, at most 25 waiting) | touch a video once it's filed, except to replace one he sent back |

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

With the token set, the app's own nightly top-up stands down, so two editors never use the same clips. "Make edits" in Review still works by hand.

## Turn it off
Empty `EDITOR_API_TOKEN` on the server and recreate web and worker (`docker compose up -d`). Every editor request is then refused, and the nightly top-up is back on (Edit styles → 0 turns that off too). If the token may have leaked: replace it on the server and in the network secret.

## When something's off
| Seen | Means |
|---|---|
| "The cloud editor is off." | no token in the web container (32+ characters) |
| "refused the token" | the network secret and the server's token differ |
| "isn't JSON … basic auth" | Caddy wasn't restarted after the deploy |
| "already shows that part" | another live edit uses those seconds; cut different ones or discard that edit |
| a Redo says "Waiting for Claude" | normal: done in the next session |

## Good to know
- **Network:** the session's environment must allow the app's host **and** the video storage host (`<bucket>.<account>.r2.cloudflarestorage.com`; exact name, no wildcard needed). For speech-to-text also `huggingface.co` and its download host.
- **Dark clips:** many Oct to Nov 2026 clips have their white at about 63 % (an old HDR conversion). The bench fixes the light while rendering (`scripts/editor/light.ts`); the clip in the library stays dark, so a Claude edit rebuilt in Studio looks darker.

## How it's stored
An `auto_edits` row, origin `cloud` or `cloud-redo` (the worker's auto-editor never claims a waiting `cloud-redo`), with the EDL, caption, title and note; `upload_id` ties it to the upload. Ingest files the media row, the `media_edits` link and the finished edit in one transaction (`finishCloudEdit`), so Studio, "used" clips and Discard work as before. His remembered notes: settings `cloud_editor_notes` (Edit styles → What Claude remembers).
