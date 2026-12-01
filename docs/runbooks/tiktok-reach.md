# TikTok reach: posts stuck at a few views

Symptom: many TikTok posts end near 20 views while the same content works on Instagram. TikTok's own words: low views do not necessarily mean a rule was broken. These are the likely causes and what to check. Nothing here posts or deletes anything.

## What the app changed (F29)
- **Posting 2 a day at most** on TikTok by default (was 7). Zernio's own guidance is 1 to 2 a day. Your saved limit in Settings still wins; change it under Settings, Daily posts.
- **Duet and Stitch are now allowed** (they were off).
- **Cover frame:** when a clip has a Studio cover time, TikTok uses that frame. Otherwise TikTok's default (1 second).
- **Reach check** on the TikTok page: your last 20 posts with views, the For You share and the post time. A post gets the badge "No For You reach" when under 5 % of its views came from For You, 48 hours or more after posting. When 3 of the last 5 posts have it, a banner suggests the Account check below.
- The same video can no longer go out twice (lineage and fingerprint guard, deployed 2026-11-28).

## For You numbers need the Business connection
Zernio only reports where views came from (For You, Follow, Search, Profile, Sound) for accounts connected through the **TikTok for Business** app, and only 24 to 48 hours after posting, for posts from the last 7 days. If the card says "Not reported", the account is on the developer connection: reconnect it in Zernio (ask first: connecting accounts needs your OK).

## Checks in the TikTok app
Menu names are from third-party guides and **may differ by app version**.
1. **Account check:** Profile, menu (three lines), Settings and privacy, Account check. It lists videos TikTok made ineligible for For You and any account-level limit. Screenshot it and tell me what it says.
2. **Per video:** open a video, tap the stats or View analytics, then Traffic source. For You near 0 % on every video, after a day or two, is the same signal the Reach check shows.
3. **Account type:** Settings and privacy, Account, Switch to Business or Personal. The Reach check numbers work for a Personal or Business account only when it was connected through the TikTok for Business app.

## The duplicates decision
Two videos were posted twice (an original and its touch-up copy). TikTok treats repeated or reproduced content as ineligible for For You, and repeated cases can make the whole account temporarily ineligible.
1. On the VPS run `./infra/diagnose-tiktok.sh </dev/null` and paste it. Section 2 lists each same-video group with dates and platform post ids.
2. You decide. Deleting the older copy in the TikTok app may help, or may not: there is no official rule on counts. The app never deletes anything itself.
3. Do not re-upload deleted videos.

## Other likely causes (the diagnostic shows them)
- Raw clips with no hook and template captions. The Studio and auto-edit make each post different.
- Posting bursts (section 3 of the diagnostic shows posts per day).
- Hashtags outside 3 to 5 (section 4).

Rolling back: set the TikTok limit back in Settings. Duet/Stitch are code defaults in `packages/adapters/src/tiktok.ts`.
