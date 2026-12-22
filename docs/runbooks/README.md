# Runbooks (M6)

Short, step-by-step procedures built from facts already in the repo (`CLAUDE.md`, `infra/`, `packages/db`, `docs/research.md`). Every step that changes server state is marked **[changes state]**. Per CLAUDE.md, an agent asks before running those; you run them.

| Runbook | When |
|---|---|
| [deploy.md](deploy.md) | A PR merged to `main` and should go live |
| [migrations.md](migrations.md) | A new `packages/db/migrations/*.sql` landed (see the runbook for the applied list) |
| [token-renewal.md](token-renewal.md) | Meta data access before **2027-02-08**, YouTube or Zernio auth failing |
| [duplicates.md](duplicates.md) | "This video was already posted…" in the calendar, a `duplicate-held` alert, or a clip that is wrongly treated as a repeat |
| [failed-or-unknown-post.md](failed-or-unknown-post.md) | A batch item shows `failed` or `unknown` |
| [not-posting.md](not-posting.md) | Approved posts didn't go out: run `infra/diagnose-posting.sh` (read-only), paste the output, fix the first VERDICT |
| [weekly-loop.md](weekly-loop.md) | Sunday "batch ready" push, captioning next week |
| [uploads.md](uploads.md) | Upload videos or a whole folder from the laptop browser; Approve & schedule |
| [restore.md](restore.md) | Backup drill, or the database is lost or corrupted |
| [dashboard-password.md](dashboard-password.md) | Set or change the /app basic-auth password (first layer) |
| [login.md](login.md) | Add a device (passkey), lost phone, how batch approval gates the worker |
| [snapchat-handoff.md](snapchat-handoff.md) | Sharing the day's Snapchat clip from the phone (assisted route), Skip vs Drop |
| [tiktok-reach.md](tiktok-reach.md) | TikTok posts stuck at a few views: Reach check card, Account check, same-video repeats, `infra/diagnose-tiktok.sh` |
| [engagement.md](engagement.md) | Comment replies / DM drafts: shadow vs live modes, kill switch, inbox, limits |
| [analytics.md](analytics.md) | A `metrics-health` alert (account-ingest), re-running the metrics probes |
| [alerts-push.md](alerts-push.md) | The `/alerts` page, turning on phone notifications (VAPID keys, Home-Screen install), which kinds push |
| [dictation.md](dictation.md) | "Talk instead" in Review's Redo doesn't work, or the server is short on memory |
| [first-real-post.md](first-real-post.md) | Going live: the first IG reel and YT upload, preflight, run-mode switch, switch back |
| [catchup.md](catchup.md) | TikTok/YouTube behind Instagram: probe → probe flag → plan → apply (drafts only) → approve; the daily auto toggle; the "Needs your file" list |

Conventions: `ssh autopilot` is the server alias (the IP is never in git). The repo lives in `/opt/autopilot` and tracks `main`. Secrets live in `.env` only.
