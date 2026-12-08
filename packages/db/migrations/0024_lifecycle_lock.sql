-- 0024: media_lifecycle_sync locks the clip row FOR NO KEY UPDATE instead of FOR UPDATE. One function replaced,
-- nothing else: no table changes, no data step.
--
-- Why. Writing a post (insert, or a media_id change) first runs the foreign-key check, which takes FOR KEY SHARE on
-- the clip's media row; then the lifecycle trigger (0019) calls this function, which asked for FOR UPDATE on that
-- same row. FOR UPDATE conflicts with FOR KEY SHARE, so two transactions writing posts for the same clip at once
-- could each hold the key-share lock and wait for the other's: Postgres aborted one with "deadlock detected" (seen
-- in the worker outbox db tests, three files inserting posts for one seeded clip). FOR NO KEY UPDATE does not
-- conflict with FOR KEY SHARE but does conflict with itself, so two syncs of one clip still run one at a time, which
-- is what the lock is for. The update that follows never changes a key column, so it takes the same mode.
--
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md. Takes no table locks (a function swap),
-- so it can go in before or after a deploy; no code depends on it. Re-running it is safe. A hand re-run of 0019 or
-- 0020 would put FOR UPDATE back: re-run 0024 after them.
-- The body is 0020's, unchanged but for that one lock clause (packages/db/src/__tests__/migration-0024.test.ts).
create or replace function media_lifecycle_sync(mid uuid) returns void language plpgsql as $$
declare
  cur text;
  nxt text;
  pending boolean;
  went_out boolean;
begin
  -- Row lock: two transactions finishing the same clip's last posts can't both read the other as still pending.
  -- 0024: FOR NO KEY UPDATE, not FOR UPDATE: it still serialises two syncs of one clip, but no longer waits for the
  -- FOR KEY SHARE lock that another transaction's foreign-key check holds on the same row (see the header).
  select lifecycle into cur from media where id = mid for no key update;
  if cur is null or cur in ('posted','used','archived') then return; end if;
  select coalesce(bool_or(bi.status in ('draft','approved','queued','publishing','unknown','failed')), false),
         coalesce(bool_or(bi.status = 'published' or (bi.status = 'rejected' and
           (select e.detail->>'reason' from batch_item_events e
             where e.batch_item_id = bi.id and e.kind = 'reject' order by e.at desc, e.id desc limit 1) = 'already-posted')), false)
    into pending, went_out
    from batch_items bi where bi.media_id = mid;
  nxt := case when pending then 'scheduled' when went_out then 'posted' when cur = 'scheduled' then 'new' else cur end;
  if nxt = cur then return; end if;
  update media set lifecycle = nxt, lifecycle_at = now(), updated_at = now() where id = mid;
  if nxt = 'posted' then
    -- 0019: the raw takes this finished video was edited from (touch-up parent, Studio clips, reel source) are used up.
    update media p set lifecycle = 'used', lifecycle_at = now(), updated_at = now()
     where p.role = 'raw' and p.lifecycle not in ('used','archived')
       and p.id in (
         select m.derived_from from media m where m.id = mid and m.derived_from is not null
         union select e.source_media_id from media_edits e where e.result_media_id = mid
         union select (c->>'mediaId')::uuid
                 from media_edits e
                 cross join lateral jsonb_array_elements(case when jsonb_typeof(e.params->'clips') = 'array' then e.params->'clips' else '[]'::jsonb end) c
                where e.result_media_id = mid
                  and c->>'mediaId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
    -- F27: every source of a posted AUTO edit, any role, while it is still new / ready / review.
    update media p set lifecycle = 'used', lifecycle_at = now(), updated_at = now()
     where p.id <> mid and p.lifecycle in ('new','ready','review')
       and p.id in (
         select e.source_media_id from media_edits e where e.result_media_id = mid and e.kind = 'auto'
         union select (c->>'mediaId')::uuid
                 from media_edits e
                 cross join lateral jsonb_array_elements(case when jsonb_typeof(e.params->'clips') = 'array' then e.params->'clips' else '[]'::jsonb end) c
                where e.result_media_id = mid and e.kind = 'auto'
                  and c->>'mediaId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
  end if;
end $$;
