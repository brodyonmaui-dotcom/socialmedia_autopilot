-- 0025: a post added for a clip at the very moment its last post goes out is refused (AP001), instead of leaving the
-- clip 'posted' with a pending post. One function replaced, batch_items_lifecycle_after: after the clip's sync it
-- checks the clip again, under the clip row lock. No table changes, no data step.
--
-- The race. Transaction U publishes a clip's last pending post: its sync turns the clip 'posted' and holds the clip
-- row lock until it commits. Meanwhile transaction T adds a draft for the same clip. T's guard (0019, a BEFORE
-- trigger) reads the committed lifecycle, still 'scheduled', and lets it through; T's sync then waits for U's lock,
-- sees 'posted' and returns, since posted never changes. The clip ended up posted with a pending post, which the
-- outbox held with a confusing alert. The same happened when a post was added while the creator's File away, or a
-- Mark as style example, was archiving the clip.
--
-- The fix. The guard's own check runs a second time right after the sync of the clip, which has just taken the clip
-- row lock (FOR NO KEY UPDATE, 0024). After waiting for U, it sees U's committed result and refuses with the guard's
-- error. It checks exactly the rows the guard checks: a pending post being added, a rejected post being revived, or a
-- post moved onto another clip. The guard's exemptions stay: a published / rejected row is history, and a status
-- change of a post already pending on its clip (draft → approved, queued → publishing, ...) can't be missed by a
-- concurrent sync, which already counts that post as pending and keeps the clip 'scheduled'.
--
-- Why not lock in the guard itself. A BEFORE trigger runs before the foreign-key checks, so the clip lock would come
-- before the FOR KEY SHARE on the week's batches row. Adding a post to a week (apps/web/lib/batches/pg-store.ts
-- addItem) locks that week's row FOR UPDATE, then inserts: a concurrent insert for the same clip and week would hold
-- the clip lock while waiting for the week, and addItem would wait for the clip, so Postgres reports a deadlock
-- (verified on Postgres 16). Here, after the foreign-key checks, the locks and their order are exactly 0024's.
--
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md. Takes no table locks (a function swap),
-- so it can go in before or after a deploy; no code depends on it. Re-running it is safe. A hand re-run of 0019
-- would put the old function back: re-run 0025 after it (and 0024, for the sync).
-- The body is 0019's, plus the guard's check (packages/db/src/__tests__/migration-0025.test.ts pins both).
create or replace function batch_items_lifecycle_after() returns trigger language plpgsql as $$
declare
  r text;
  l text;
begin
  perform media_lifecycle_sync(new.media_id);
  -- 0025: the guard's check again, under the clip row lock. A transaction that was turning this clip posted (or
  -- archived) has committed by now, so its result is what we read. The foreign key has already reported a missing
  -- clip, so r is never null here.
  if not (new.status in ('published','rejected') or (tg_op = 'UPDATE' and new.media_id = old.media_id and old.status <> 'rejected')) then
    select role, lifecycle into r, l from media where id = new.media_id for no key update;
    if r <> 'final' or l not in ('new','ready','scheduled') then
      raise exception 'clip-locked: clip % is % (%) and can''t be scheduled', new.media_id, l, r using errcode = 'AP001';
    end if;
  end if;
  if tg_op = 'UPDATE' and old.media_id <> new.media_id then perform media_lifecycle_sync(old.media_id); end if;
  return null;
end $$;
