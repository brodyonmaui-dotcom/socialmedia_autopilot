# Alerts page + phone notifications (F8)

`/app/alerts` lists what needs you: Open (default) and Acknowledged (last 30 days), filtered by kind chips. "Acknowledge" stamps the time and your session; nothing is ever deleted. The home page shows a red badge with the open count.

The worker job `alert-push` runs every minute. It pushes each new urgent alert to your phone **once**, bundled into one notification. It runs in dry-run too: it's a private notification to you, not a public action.

- **Pushed by default:** `engagement-kill`, `unknown-outcome`, `final-failure`, `token-health`, `auth`, `ready-for-approval`, `reply-ready`, `auto-scheduled`, `batch-ready`, `edit-ready`, `missed-slot`. Everything else (`cap-breach`, `duplicate`, `engagement-failure`, `engagement-unknown`, `engagement-mode`, `metrics-health`, `comments-stale`, `config`, `settings-change`, `report-ready`) is page-only.
- **`edit-ready`** ("New edit ready"): a finished edit, or the new version of one you sent back, is in Review. The tap opens Review. It closes itself once you have approved, redone or discarded it.
- **`missed-slot`** ("A post missed its time"): the post didn't go out when it should have. Nothing is lost: it waits until you move it. The alert says why when the app knows (the server was off, posting was off, the login ended…).
- **Weekly loop (F14):** `batch-ready` ("Next week drafted", Sunday 18:00 creator-local) says how many clips the weekly-draft job added to next week and how many posts need captions; it opens that calendar week. `report-ready` ("Weekly report", Monday 08:00, page-only) appears only when something was published last week and opens `/analytics?days=7`. Both hold counts and the week date only; a re-run never raises a second one.
- **A `config` alert** (page-only, "Configuration") means the worker is misconfigured: today, `PUBLIC_MEDIA_BASE` is unset or not an absolute https URL. The outbox skips every tick (nothing is marked failed) until it is fixed in `.env` and the worker restarted; then acknowledge it. One open alert at most.
- **What a notification says:** "N new alerts" plus the kind names (e.g. "Failed · Login"). Never the alert text, captions, comments, ids or links: push travels through Apple's servers. A tap opens `/app/alerts` (`/app/review` for a new edit).
- **Once only:** each alert is marked `pushed_at` *before* sending. If a send fails, it isn't retried (no double pages); the alert is still on the page.
- **Only fresh alerts:** anything older than 24 h is never pushed. Migration 0008 marks every existing alert as already pushed, so turning this on doesn't flood the phone.
- **A daily token-health alert** pushes once a day while the problem lasts. That's intended: a reminder until it's fixed.

## Before you start
- Migration `0008_alerts_push.sql` applied ([migrations.md](migrations.md)).
- iPhone on **iOS 16.4 or later** (Web Push works only for web apps added to the Home Screen; see the verification log in `docs/research.md`).

## 1. The server step (once) **[changes state: adds lines to `.env`]**
Part of a normal deploy line; `push-setup.sh` makes the key pair and writes the three `VAPID_*` names itself. It prints no key, only ever adds lines, changes nothing when all three are there, and never stops the deploy.
```powershell
ssh autopilot 'cd /opt/autopilot && git pull && ./infra/push-setup.sh && cd infra && docker compose up -d --build'
```
Look for one `notifications:` line: "set up on the server" or "already set up". "NOT SET UP" says what was in the way; run it again after fixing that.

The contact address push services can use is the site itself (`https://<domain>`). For a mailbox instead, add `VAPID_SUBJECT=mailto:<address>` at the end of `.env`.

## 2. The phone step (once per device)
1. In Safari open `https://<your domain>/app`, log in, then **Share → Add to Home Screen**.
2. Open the app **from the Home Screen icon** (push doesn't work in a Safari tab).
3. **Review** shows "Get a buzz when an edit is ready": tap **Turn on**, then **Allow**. A test arrives within a minute. (Same switch, with a test button: Settings → Push notifications.)

The app keeps it on by itself: every time it opens it checks that the server still knows this device and signs it up again when Apple had dropped it (`PushKeeper`). "Turn off on this device" is respected.

If **Turn on** fails right after the basic-auth prompt, the service worker script may be blocked by basic auth (F8 OQ5). Tell the agent: the fallback is a Caddyfile change that serves `/app/sw.js` without basic auth. Ask first; after a Caddyfile change, `docker compose restart caddy`.

## It didn't buzz
Settings → Push notifications says which of these it is; a cloud session sees the same in `pnpm -s editor state` → `phone:`.

| It says | Means | Do |
|---|---|---|
| "One step on the server is still missing" | the `VAPID_*` names are empty or incomplete | step 1 |
| "0 devices signed up", or the Review card is there | nobody tapped Turn on, or on another device | step 2 |
| "The last one … had nowhere to go: your phone had dropped the app" | Apple ended the subscription | open the app once; it signs up again |
| "The last one … didn't get through (error 4xx)" | the push service refused it (403 = the keys changed) | turn off and on again on that device |
| "Last one sent …" but nothing came | it left the server: a Focus mode, or notifications off for the app in the phone's settings | phone settings |

(2026-12-22, why this part exists: it stayed silent, there was no record of step 1 ever having been done, and nothing in the app said so. `edit-ready` and `missed-slot` would also have gone out without their words.)

## Change which kinds push
Set the optional setting `alert_push` (re-read every minute, no restart). For example, to also push `engagement-unknown`, on the server **[changes state]**:
```sh
cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c \
  "insert into settings (key, value) values ('alert_push', '{\"kinds\": [\"engagement-kill\",\"unknown-outcome\",\"final-failure\",\"token-health\",\"auth\",\"engagement-unknown\"]}') on conflict (key) do update set value = excluded.value"
```
`{"kinds": []}` pushes nothing. Unknown kind names are ignored.

## Lost phone
`Log out everywhere` on the home page, or on the server `docker compose run --rm worker pnpm auth:revoke-all` **[changes state]**. Both sign out every device, revoke every passkey **and revoke every push subscription**, so the lost phone stops getting notifications. Re-enrol ([login.md](login.md)), then turn them on again on the new phone (step 2).

## Turn push off
- For one device: **Turn off on this device** under Settings → Push notifications.
- For everything: empty the three `VAPID_*` values in `.env`, then `docker compose up -d` **[changes state]**.

## Logs
Counts only, never an endpoint, key or alert text: `[alert-push] claimed 2 · sent 1 · revoked 0 · failed 0`. A failed send logs `[alert-push] failed n=…`. A `revoked` count means Apple reported a subscription as gone (HTTP 404/410); it's marked revoked, never deleted. The last result (time, counts, error codes) is kept in settings `alert_push_last` for the page.
