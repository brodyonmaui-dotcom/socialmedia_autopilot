# Recorded response shapes

Hand-written from the shapes documented in `docs/research.md` (verification log) and seen by the M0/M1
probes. Ids are fake. When a live call shows a different shape, update the fixture AND research.md.

| File | Source |
|---|---|
| `ig-*.json` | Meta Graph API v25.0: container create / status / media_publish / media list / debug_token (research.md M0 Instagram + M1 day 1 + connect-meta) |
| `yt-*.json` | Google OAuth token endpoint + `videos.insert` resumable upload (research.md YouTube + M0 result) |
| `zernio-*.json` | Zernio `/v1/posts` and `/v1/accounts` (research.md Zernio addendum + M1 day 1: `platformPostUrl` empty right after posting) |
| `ig-comments-list.json`, `ig-comment-replies.json`, `ig-comment-reply-ok.json`, `ig-comment-hide-ok.json` | IG comments list / replies / reply / hide (research.md, Instagram section). Shape from docs 2026-11-12, unverified by a live probe |
| `ig-conversations.json`, `ig-conversation-messages.json` | IG Conversations API, read only (research.md, Instagram DMs). Shape from docs 2026-11-12, unverified by a live probe |
| `yt-comment-threads.json`, `yt-comment-insert-ok.json` | YouTube `commentThreads.list` + `comments.insert` (research.md, YouTube comments). Shape from docs 2026-11-12, unverified by a live probe |
| `ig-media-list-normalised.json` | Same media list shape; caption with IG-style rewritten whitespace, case and NFD accents (F7 A3 normalisation test). Hand-made |
| `yt-channels-mine.json`, `yt-uploads-playlist.json` | YouTube `channels.list?part=contentDetails&mine=true` + `playlistItems.list?part=snippet,status` on the uploads playlist (F13 T3). Field names from Google's API discovery document (rev 20261112); the live probe confirmed the channels → uploads → playlistItems path (`yt.video_stats_shape` PASS 2026-11-14) but not this `part=snippet,status` shape. Item 2 is an NFD/whitespace/case variant (normalisation test). Hand-made, fake ids |
| `zernio-tt-commented-posts.json`, `zernio-tt-post-comments.json`, `zernio-tt-reply-ok.json`, `zernio-tt-platform-limitation.json` | Zernio Comments API for TikTok: `GET /v1/inbox/comments`, `GET /v1/inbox/comments/{postId}`, `POST /v1/inbox/comments/{postId}`, 400 `PLATFORM_LIMITATION` (research.md 2026-11-22, F20 B). Shape from docs, unverified by a live probe; the list row `id` = the TikTok video id = the thread/reply `postId` (re-checked 2026-11-25). Hand-made, fake ids |
| `ig-catchup-media.json` | F28 own-media list `GET /{ig-user-id}/media?fields=id,caption,media_type,media_product_type,media_audio_type,is_shared_to_feed,timestamp,permalink,thumbnail_url,media_url` (research.md 2026-12-01): an ORIGINAL_SOUND reel with `media_url`, a MUSIC reel with `media_url`, a licensed-audio reel WITHOUT `media_url`, and a feed photo. Shape from docs, unverified until `./infra/probe.sh ig-media`. Hand-made, fake ids and `.invalid` links |
