# Clip lifecycle (migration 0019, ROADMAP-auto-edit S1.1)

Every clip in the library now knows two things the app used to guess:

- **Role:** `final` (a finished video, posted as is) or `raw` (a take to edit first). Chosen at upload; everything that existed before 0019 is `final`.
- **Lifecycle:** where the clip is in its life.

| Lifecycle | Means | Who moves it there |
|---|---|---|
| `new` | In the library, not decided yet (shows in **Library → Sort your library**) | upload; every post of it rejected |
| `review` | An auto-edit waiting for your Approve (S3) | the auto-edit job |
| `ready` | You said it's good to post (shows in **Ready to post**) | you: Approve, or File away → Ready to post |
| `scheduled` | It has a post on the calendar that isn't finished (draft, approved, queued, publishing, failed, unknown) | the calendar |
| `posted` | Its posts went out and nothing is pending (or you filed it as **Posted already**) | the outbox; an "Already posted on …" reject; you |
| `archived` | Out of the way; its file leaves storage after 7 days (see below) | you: File away → Archive |
| `used` | A raw take whose edit was posted (the cloud editor may still cut talking shorts from its unused parts) | the outbox |

## Archived videos leave storage

Code: `packages/media/src/archive-clean.ts`, worker job `archive-clean` (daily), button on Library → Archived.

- **Remove them now** (after its own question) deletes the files of every archived video. That tap is also the standing yes:
  from then on the worker does the same 7 days after something is archived. Before the first tap nothing is ever deleted.
  Off again: `update settings set value = 'false' where key = 'library_auto_remove';`
- Only the file goes. The row stays with `r2_key` null (hash, fingerprint, poster, numbers), hidden in the Library, so repeats
  are still recognised. It can't be brought back; uploading the same file again gives the same clip its file back.
- **Never removed:** style examples, clips with a pending post, clips on Claude's list, and the footage of an edit that is
  being made, in Review, ready or scheduled.

## The rules (enforced by the database, not just the pages)
- **Nothing can put a posted, used or archived clip, or a raw take, on the calendar.** A trigger on `batch_items` refuses it for every path (add to calendar, Ready to post, the weekly jobs, skills, scripts, a hand-written SQL insert). The app shows "already posted, archived or a raw take" instead.
- **Automatic pickers only take clips you marked ready.** The weekly-draft and daily-instagram jobs (paused anyway, `settings.auto_drafts`) never pick a `new` clip again: no more random clips on the calendar.
- **Cross-posting still works while a clip is scheduled.** A clip that went out on Instagram with YouTube still to go stays `scheduled`; it turns `posted` when the last platform is done.
- **A failed or unknown post keeps the clip scheduled** until you retry or reject it.
- **"Already posted on <Platform>: drop it"** counts as gone out: with nothing else pending, the clip becomes `posted`.
- **Rejecting every post of a clip sends it back to `new`** (Sort your library), never straight back to ready.
- **A post added at the very moment the clip's last post goes out is refused too** (0025), as is one added while you file the clip away or mark it as a style example: the trigger checks the clip again once that change has committed, so the clip can't end up `posted` or `archived` with a pending post.
- The outbox also holds (with an alert) any due post whose clip is locked. That happens after a hand edit of the database, or for a post left pending on a locked clip before 0025 was applied. (**Mark as style example** used to miss a draft added between reading the clip's posts and archiving the clip; it now locks the clip and reads the posts again, so that draft is rejected with the mark.)

The rules live in `packages/core/src/lifecycle.ts` (pure, tested) and `packages/db/migrations/0019_lifecycle.sql` (triggers); `packages/db/src/__tests__/lifecycle.db.test.ts` checks that both agree. `media_lifecycle_sync` was replaced twice since: 0020 (auto-edit sources become used) and 0024 (it locks the clip row `FOR NO KEY UPDATE`, so two writes for one clip can't deadlock). `batch_items_lifecycle_after` was replaced once, by 0025: right after the clip's sync it runs the guard's check again under that clip lock (the guard alone read the clip before an in-flight change committed). The lock stays out of the guard on purpose: a BEFORE trigger runs before the foreign-key checks, and locking the clip there deadlocks with adding a post to a week (the week row is locked first).

## Applying 0019
Additive: new columns with defaults, the `media_analysis` table (S2), functions and triggers. Re-running it is safe.

1. **Back up**, then **migrate**, then **deploy**, as in [migrations.md](migrations.md). Deploying first breaks the library, Ready to post, the uploads and the outbox's checks until the migration is in (they read the new columns).
2. The migration **backfills** every existing clip from its calendar history:
   - `media.status = 'archived'` → `archived`;
   - a pending post → `scheduled`;
   - nothing pending and a post published (or rejected as already posted) → `posted`;
   - everything else → `new`.
3. **Check** (read-only):
   ```sql
   select role, lifecycle, count(*) from media group by 1, 2 order by 1, 2;
   ```
   Expect only `final`, and mostly `posted` / `new`, some `scheduled`.

## After deploy
- Open **Library → Sort your library** and file the `new` clips: **Posted already** (pre-ticked when the app found a post of yours with the same length, ±0.3 s, within 3 days; only YouTube reports a video's length, so a clip you posted by hand on Instagram only is never pre-ticked: file those yourself), **Ready to post**, or **Archive**. Undo is there for a mis-tap.
- Only clips you file as **Ready to post** (and new uploads) appear in Ready to post.

## Known effect
- The **cross-post backfill** skill can't catch YouTube/TikTok up on an Instagram reel whose clip is already `posted`: the database refuses the new drafts. If you still want catch-ups, a later session can add an explicit "Cross-post to …" button that allows exactly the platforms you pick for one clip.

## Undo a filing by hand (only if the app's Undo can't)
Only for a clip with no published post and nothing pending, e.g. filed as posted by mistake:
```sql
update media set lifecycle = 'new', lifecycle_at = now() where id = '<clip id>' and lifecycle in ('posted','ready','archived');
```
