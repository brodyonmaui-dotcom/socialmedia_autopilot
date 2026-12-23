# Poster frames (thumbnails)

Code: `packages/media/src/poster.ts`. (The laptop `pnpm ingest` / `ingest:ready` / `ingest:posters` commands were removed in S1.5; the worker makes posters for browser uploads, which finished edits also come in through.)
Web: `GET /app/media/poster/<mediaId>` (session-guarded, same origin; R2 is never exposed to the browser).

## What it does

Every clip in the media library gets a small poster JPEG: one frame at 1 s (or 10% of a short clip),
long side 640 px, with **all metadata stripped** (no EXIF, no GPS). It is stored in R2 as
`posters/<content hash>.jpg` and its key is saved in `media.poster_key` (migration 0010).

The worker makes the poster automatically from the clean copy. If a poster
fails, the clip still ingests and the app simply shows no thumbnail for that clip.

## Backfill

The laptop backfill (`pnpm ingest:posters`) was removed in S1.5. Clips without a poster show no thumbnail.
