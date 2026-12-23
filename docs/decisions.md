# Decisions — status: **APPROVED 2026-11-09** (all recommended options)

Approval notes:
- Test on the **real** accounts (all small); no test accounts needed. The first real post per platform still needs an explicit OK.
- TikTok is a **Personal** account and must stay Personal (viral sounds). Zernio docs say the Business-API lane accepts Personal accounts (DMs need Business; posting/comments don't). Verify at connect time; if it forces a switch → fallback (Upload-Post, or assisted TikTok via share sheet).
- Domain (~$10/yr, Cloudflare) and VPS (~€6/mo) purchases **pre-approved** by the user on 2026-11-09.
- Creator time zone is set in `.env` only (`TZ_CREATOR`), never committed: the repo is **public** as of 2026-11-09, so no location-revealing values (time zone, domain, IPs) go in git.
- IG: ~<200 followers, so trials are likely ineligible for now. Ship with trial auto-detect: try trial → if refused, post as a regular reel + flag; re-probe eligibility daily.
- Existing Meta app + FB Page + token come from the user's separate socials project.

Costs are monthly USD, checked 2026-11-09 (see the verification log in `research.md`). Nothing gets bought or connected until you pick.

## 1. Hosting — rec: small VPS + R2
| Option | Cost | Notes |
|---|---|---|
| **A. VPS (rec)**: OVHcloud VPS-1 (US) or Hetzner CX23 (EU), Docker Compose (Caddy HTTPS, Next.js, worker, Postgres) | ~$5.50–7 | Always-on, public HTTPS for webhooks, pg-boss works. Backups: nightly `pg_dump` to R2 (free) plus the provider's daily backup (OVH includes one). Pick whichever is orderable at checkout. EU location is fine: nothing here is latency-sensitive. |
| B. Managed: Vercel Hobby + Neon free Postgres + Cloudflare cron pinger | ~$0 | More moving parts. Serverless timeouts break IG container polling into steps, pg-boss can't run, and Vercel Hobby is non-commercial only. |
| B2. Railway Hobby | $5 + usage, ~$10–20 | Too close to the cap. |
| Also needed | domain ~$1/mo (~$10–12/yr) | Required for R2 public URLs, TikTok domain verification and webhooks. R2 is $0 in year 1. |

## 2. TikTok — rec: Zernio (free) direct post, inbox drafts for sound-dependent posts
- **Zernio**: TikTok is 1 of 2 free accounts, so **$0**. Business-API lane: public-only direct posts, 15/day cap, comments/DMs via API, Creator Inbox drafts.
- Prove it with a **test TikTok account** first: the post must be public when viewed logged-out. Then check whether connecting changed the account to Business, which limits sounds to the Commercial Music Library. If it did, that's a stop-and-decide moment.
- Fallback 1: Upload-Post Basic, $16/mo billed yearly ($192 upfront) or $24 monthly. That breaks the budget unless paid annually.
- Fallback 2: native posting with dashboard reminders.
- A self-built inbox flow is **not** viable: TikTok's app review rejects personal-use apps, and the sandbox can't post publicly.

## 3. Snapchat — rec: assisted, 1 Spotlight/day
- No in-budget middleman works. Zernio's docs say Snapchat is blocked pending Snap approval, and Ayrshare/bundle.social cost $100+.
- Route: the dashboard prepares the file and caption, then the iOS share sheet sends it to Snapchat (Web Share API). Creative Kit's Spotlight support is iOS-native-SDK only, so a PWA can't use it.
- **Plainly: 4 manual Snapchat taps a day won't last into the semester.** Recommended cadence: **1 Spotlight a day** (5–7 a week). It's the previous 48 h's best performer on IG/TikTok, so it's proven content, sent with one push reminder at a time you pick. On skipped days nothing piles up; the queue just rolls forward.
- Location: the handoff checklist always says to keep Snap Map / location off.
- If Zernio or Snap opens access later, the adapter moves from `assisted` to `middleman` without UI changes.

## 4. AI split — rec: Haiku 5.5 always-on, everything else as Claude Code skills on your plan
- **Server (Claude API, Claude Haiku 5.5, $0.10/$0.50 per M tokens):** comment classification and reply drafting, plus DM triage and drafts. At 100 comments+DMs a day with a ~2K-token prompt that's ≈ $0.80/mo, worst case $2. Set a **$5 hard spend limit** in the Anthropic Console.
  - A refusal or low confidence counts as "flag," never "reply."
- **Claude Code skills (your plan, $0 extra):** `weekly-batch` (captions, titles, schedule), `research-brief`, `platform-check` (`weekly-report` removed in S1.5). These run when you open a session, with scripts doing the heavy lifting.

## 5. Trial reels — rec: MANUAL default, SS_PERFORMANCE as a per-post opt-in
- **MANUAL** keeps your loop: the report recommends, you approve, then you tap "share" in the IG app from the dashboard checklist. Default to it for the first ~4 weeks, so the report can learn what a "good trial" looks like for your account.
- **SS_PERFORMANCE** is better for evergreen or low-stakes posts, A/B hook variants, and weeks when you'll be busy (exams). It removes the in-app tap, and every post is already batch-approved, so there's no safety cost. The cost is that Instagram's graduation threshold is opaque and you lose the learning signal from deciding yourself.
- 2026-12-23: he chooses trial or regular per video in Review (Settings is the default). A **remake** of a posted reel goes out as a trial or not at all: it never falls back to a regular reel. Taking a trial down stays a tap in the Instagram app; deleting through the API needs `instagram_manage_contents`, which the token doesn't have.
- Plan **3 trials + 1 regular reel a day**, so followers' feeds still get fed while the account is young. If the account isn't trial-eligible, posts fall back to regular reels and get flagged.

## 6. (New) Instagram login — rec: Facebook Login for Business (one app)
- Creator tracking needs **Business Discovery, which is Facebook Login only**.
- **Option A (rec):** Facebook Login with a FB Page linked to your IG account. One app covers publishing, trials, comments, DMs, insights and Business Discovery. Setup is ~10 extra minutes to create a Page; the Page can stay empty.
- **Option B:** Instagram Login for everything except discovery, plus a second Meta app with Facebook Login just for Business Discovery. That's two apps, two token sets and twice the upkeep.
- **Option C:** Instagram Login only, with creators tracked by manual paste. Simplest, but drops automated creator tracking.

## Total (recommended picks)
VPS ~$6.5 + domain ~$1 + R2 $0 + Zernio $0 + Haiku ~$1–2 = **≈ $9–10/mo**, leaving ~$10 of headroom (for example, for Upload-Post if Zernio fails, paid annually).

## Addendum to §4 (2026-11-16): research runs itself
Decided by the lead (run 4). §4 above stands; this adds one server-side job.
- **Ideas and hooks are automatic and recurring.** The worker job `research-refresh` runs every 3 days (cron `17 5 */3 * *`, UTC) and once at worker start if it never ran, because the server is always on and the laptop isn't. Tracked creators stay manual (add / remove = set inactive).
- **Sources:** up to 10 active Instagram creators per run via Business Discovery (official, read-only GETs; a failed creator is one line in the run note; a rate limit ends the run cleanly), his own niches (evergreen prompts in `packages/research/data/niche-prompts.json`, 3 new per run, never repeated), and the yap scripts bundle (`packages/research/data/yap-2026-11-16.json`, upserted idempotently). With no Instagram credentials it still does niche + scripts and says so.
- **No AI needed, cost $0:** ranking (engagement vs. that creator's own median, recency-weighted, top 3 above 1.25× per creator) and the "what it's about / how to adapt it" text are written by code.
- **Optional AI notes** (Haiku rewrites the two notes in his voice): setting `research.aiNotes`, **default off**, plus env `RESEARCH_AI_NOTES=1`. Hard monthly budget `research.aiMonthlyTokens` (default 300 000 tokens) counted in `ai_token_usage`; at Haiku 5.5's $0.10 in / $0.50 out per M tokens (docs/research.md) that is at most $0.15/month even if every token were output. Budget used up → silent fallback to the code notes. Output that fails the privacy/voice lint or quotes more than the hook line is discarded. Turning it on is budget-affecting: needs his OK in chat.
- **No copying:** from other creators we store only the first caption line (the hook, ≤ 140 chars, privacy-linted; a line naming a place is dropped) as a quoted, attributed reference, plus the permalink. Never full captions, media files, media URLs or thumbnails. Ideas link out.
- **Dry-run:** allowed in dry-run (reads from the platform, writes only our own tables), same as analytics ingest.

## Addendum (2026-11-29): S1 of ROADMAP-auto-edit — lifecycle, direct uploads
Decided by the lead in S1 (details: docs/runbooks/lifecycle.md, docs/runbooks/s1-deploy.md).
- **The lifecycle is enforced in the database**, not only in the pickers: a `batch_items` trigger refuses a pending post for a posted / used / archived / review clip or a raw take (SQLSTATE `AP001`), and a second trigger keeps `media.lifecycle` in step with the calendar. Every path (pages, jobs, skills, scripts, hand SQL) is covered, including future ones. The same rules are pure functions in `packages/core/src/lifecycle.ts`; a DB test checks both agree on every mix of outcomes.
- **"Already posted on <Platform>" counts like a publish**, not an instant lock: with nothing else pending the clip becomes `posted`; while the same clip still has YouTube/TikTok drafts it stays `scheduled`, so cross-posting a clip goes on. (The roadmap's "→ posted on ANY platform" would have frozen those drafts.)
- **Backfill follows the same rule**: a clip published on one platform with another platform still pending is `scheduled`, not `posted` (else the pending post would be held).
- **A failed or unknown post keeps a clip `scheduled`** until it's retried or rejected; **rejecting every post sends it back to `new`** (Sort your library), never to `ready`, so a rejected clip is never re-picked automatically.
- **Automatic pickers only take `ready` clips.** Manual paths (add to calendar, Ready to post) take `new` and `ready` too: the creator chose that clip.
- **Ingest starts via `pg_notify('media_ingest', <upload id>)`** from the web's complete route (no pg-boss client in the web app); the worker LISTENs and drains every waiting upload; the minute cron stays as the fallback.
- **Direct uploads: 16 MiB parts, 4 in flight, URLs signed for 15 minutes, completion checked against R2's ListParts** (the browser's word is never trusted). Without the R2 CORS rule the browser falls back to the 8 MiB server route automatically.
- **Touch-up's auto-fix queueing is gone with Touch-up**; QA still runs (in the background, 360p / 2 fps) and stays advisory.
- **Known effect:** the cross-post backfill can't add YouTube/TikTok drafts for a clip that is already `posted`. An explicit "Cross-post to …" action is the fix if the creator still wants catch-ups.

## Addendum (2026-12-22): Claude edits in the cloud
The creator picked this over a laptop editor and over improving the in-app one.
- **A cloud Claude session is the editor**; the app keeps storage, Review, the calendar and posting. It hands in through a narrow token API that can only put videos in Review ([runbooks/cloud-editor.md](runbooks/cloud-editor.md)). Approval on the phone stays; posting without it is a later, separate decision.
- **His own style, not copies:** formats are borrowed for structure only ([editing-style.md](editing-style.md)). The checkable rules are enforced in code on both sides.
- **Order:** three real edits (a push day, a gym edit, a talking video) approved by him, then a scheduled session. No schedule before that.
- **The in-app auto-editor stands down when the token is set:** no nightly top-up; manual "Make edits" stays. Removing its code is a later clean-up.
- **"Not an example" now puts the clip back under New.** It used to stay archived, where no editor could see it.
- **Cost:** no new service. Sessions count against his Claude plan; speech-to-text runs in the session.
- **A second surface without a login:** `/app/api/editor` skips basic auth and the session, and checks its own token instead. `guarded-pages.test.ts` fails if a route there does anything before that check.
- **After the first three edits (creator, 2026-12-22):** words on screen for talking videos, in versions (A: opening line only; B: word by word). This replaces "no burned-in captions" of 2026-11-29. Talking videos keep normal pauses; only silences over 2 s go. His podcast friend agreed to be in his shorts.
- **Dictation in Redo runs on the server** (`apps/speech`, faster-whisper base.en, [runbooks/dictation.md](runbooks/dictation.md)): the browser's own speech recognition doesn't work in an installed iPhone app, and a paid service would cost money and send his voice elsewhere. The recording is never stored.
- **The phone buzzes for a finished edit and for a missed post.** Missed posts used to show on the page only.
- **Talking first (creator, 2026-12-22):** more yaps and long recordings, maybe podcasts with a friend; workouts go on, constant physique content doesn't. "The goal isn't just to be a gym influencer." The style guide, the skill and the choice of footage follow this. Long recordings are cut from storage without downloading them (`scripts/editor/source.ts`).

## Addendum (2026-12-22, second part): how the editor learns
After his first five verdicts (one talking video posted, one version discarded, two gym edits sent back).
- **Rules, not transcripts.** His words from Redo, Discard and "Tell Claude something" are kept whole with the video they were about; an editing session turns them into short rules. He sees the rules and can take any off; a removed one can't come back. Why: two pasted paragraphs were neither readable for him nor quick to follow for a session.
- **The right videos.** All nine style examples were filed as split breakdowns; three are. A session can now file an example under the format it really shows, and his own finished videos count as style sources, ahead of other creators' ones. Only a session marks those (no upload question).
- **One line per clip looked at**, so the same footage isn't looked at again every run.
- **An empty memory every run.** The scheduled editor worked inside one long session and had 268,000 tokens of footage in its memory after one run, all of it re-read on every later step. Now each run hands the work to a fresh agent; what must be remembered is in the app.
- **His numbers count.** The session sees what worked on his accounts (medians within one platform, at least five posts on both sides before it says anything).
- **Gym look:** words in the upper half, Instagram's plain letters, about 35 % gym and 65 % song by measured loudness, dark light, reps and never the weight. All but the light are checked by code.
- **Talking:** every word as he says it is the default; two versions only on a real choice.
- **Discard asks why** and works without an answer.

## Addendum (2026-12-22, third part): Studio removed
**Decision (the creator's):** the in-app editor goes; Sounds, Edit styles and the render engine stay.
- **What only it could do:** a quick fix by hand on the phone. That job moved to Redo (say it) and, for real hand work, to a proper editor: "Save video" in Review gets the file out, Library → Upload → Ready to post brings it back.
- **It made Claude's edits worse:** opening one there lost the word-by-word captions, the light and crop fixes, texts past the tenth and everything over 90 s.
- **What it cost:** next to no storage or computing while unused (one small database query a minute). The real cost was upkeep: about 2,900 lines of code and 1,000 of tests that every new editing feature had to be matched in (a new font alone touched four of its files), and one more place in the app to understand.
- **What stays from it:** `edl.ts` / `edl-run.ts` (every edit renders with them), `assets/fonts`, the history rows in `media_edits` (kind `studio`: the duplicate guard and "used" clips still count them), and videos already made with it.
- On its first start the worker stops the old export schedule and closes exports still waiting (`apps/worker/src/jobs/retired.ts`). No migration.

## Addendum (2026-12-23): sounds and trading videos
- **Audio he sends gets cut into short pieces first** (a whole quote, a build and its drop, a part without words), because whole songs left the choice of the right second to every single edit. He hears them before they go into Sounds.
- **A session may add sounds, nothing else there.** What he has, what he said it's for and what he archived can't be changed by one.
- **Trading has two forms:** he explains (his face, the chart he films, his face), or he doesn't talk and a sound carries it. One rule set for both would have been wrong for each.
- **Risk he should know:** film quotes and known songs inside the file can get a video muted, claimed or blocked. His own or royalty-free audio has no such risk; a song picked inside Instagram or TikTok has far less.

## Addendum (2026-12-23, second part): one list for Claude
After a round he mostly threw away, and "Make edits" telling him "3 unused clips" with a library full of them.
- **"Make edits" asked the old engine**, which only counts clips nobody has sorted. Nearly all of his gym clips were filed as Ready, so it saw three. The button now puts a request on Claude's list instead; the old engine's picker is out of the web app (its worker job stays off while the cloud editor is on).
- **One ordered list**, on top of Review: what he sent back and what he asked for, with the step, a bar and a time for each. He fills it from Review, from any clip in the Library, from Select mode, or by picking a moment. His list is always worked to the end; only Claude's own ideas stop when 10 wait in Review (6 before).
- **Ready means finished.** 146 clips stood there, and all but a handful are single sets out of old day logs that the daily drafts could have posted as they are. A clip he sends to be edited leaves Ready by itself; "Go through Ready" does the rest, with one button for everything that looks like a single set, and Undo on everything.
- **Moments, not finished shorts, from a long talk:** he picks what gets cut. Asked for by him; it also saves making five shorts to have one approved.
- **Every caption ends with 3 to 5 hashtags**, checked when a video is handed in; Review warns when one is missing.
- **The light:** the first "darker" went by average brightness, took the light off his muscles too and looked cheap. Now the background goes down and the highlights stay (`gymLook`), measured against what he approved.
- **Words in a gym edit** are there from the first frame or not at all.
- **Runs every hour** in the daytime instead of five a day, so something he asks for is made soon. An empty run costs next to nothing.

## Addendum (2026-12-23, third part): speed, and what grows with more footage
Measured first, then changed what the numbers pointed at.
- **Making a reel takes 2 to 3 minutes; waiting for the next hourly run took about 30.** So the gain is starting right away ("Start now", and by itself after a request or a redo), not a bigger server. Off until he sets it up (`docs/runbooks/cloud-editor.md`); every start counts toward his Claude plan, so at most one per 10 minutes and 20 a day.
- **What was said in a talk is written down once** and kept. Every session used to listen to the whole recording again.
- **Dictation writes along while he talks.** Same model, same server.
- **No loading screens.** They answered a tap 100 ms sooner than the page and broke updating after an action; the thin bar does the first without the second.
- **The next limits, in this order:** his own time to approve; storage (raw takes and replaced renders are never deleted; at 5 GB a day the $20 a month, with the server and domain in it, are passed after about five months); recordings over 12 GB, which 1080p at 30 frames avoids. A bigger server is not among them.
- **From similar apps** only two things were worth taking: the cover he saw in Review now goes to Instagram too, and the editor sees how many were gone within 3 seconds and how long people watched. Left out: templates market, virality scores, avatars, team seats, link pages, more networks.
- **The gym look takes colour out as hard as it darkens.** In a bright gym the old one turned his skin dark red.
- **A joke in two parts** ("same … 2 minutes later:") may bring its second line exactly at the cut, when he asked for it.
- **A sign or screen in a clip he asked for is hidden in the plan** (`hide`: zoom past, blur or paint over) and kept with the edit, so a later change doesn't bring it back. For a camera that stands still. Claude's own ideas still use clips without any.
