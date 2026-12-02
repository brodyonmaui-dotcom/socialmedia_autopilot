-- 0020: auto-edit v1 (F27, docs/design/F27.md). The app edits raw gym sets and physique checks into finished
-- vertical videos in a per-type style; every result lands in lifecycle 'review' (nothing is scheduled or approved).
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/auto-edit.md.
-- Additive (one new table, new nullable columns, constraints and indexes) plus a replaced media_lifecycle_sync
-- (0019's rules + auto-edit sources become used; see the end of the file). Re-running the SQL is safe.

-- The beat grid of a sound (packages/media/src/beats.ts), cached by the auto-edit job the first time a sound is used:
-- { "v": 1, "bpm": 128, "beats": [0.45, 0.919, ...], "confidence": 0.93 }.
alter table sounds add column if not exists beats jsonb;
alter table sounds add column if not exists bpm numeric;

-- Example videos for "Learn from examples" (Styles page): the type whose style they teach. Never auto-edit sources.
alter table media add column if not exists example_for text;
do $$ begin
  alter table media add constraint media_example_for_check check (example_for is null or example_for in ('workout','physique'));
exception when duplicate_object then null; end $$;

-- One row per auto edit asked for (auto-pick, the daily top-up, "Pick clips", Redo, "Preview with my clips").
-- The worker's auto-edit job claims queued rows one at a time: sources → motion → plan (EDL) → render → a media row
-- (role 'final', lifecycle 'review') + a media_edits row (kind 'auto', params = the EDL) so Studio can open it and the
-- lifecycle marks the sources used when the edit is posted. A source of a non-failed row is held (not auto-picked
-- again) until its result is archived (Discard).
create table if not exists auto_edits (
  id uuid primary key default gen_random_uuid(),
  video_type text not null,
  source_ids uuid[] not null,
  style jsonb not null,               -- the EditStyle snapshot used (packages/media/src/style.ts)
  seed int not null,
  status text not null default 'queued',
  result_media_id uuid references media(id),
  error text,
  origin text not null default 'manual', -- manual | auto-pick | top-up | redo | preview
  replaces uuid references auto_edits(id), -- Redo: the edit this one replaces (archived once this one is done)
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
do $$ begin
  alter table auto_edits add constraint auto_edits_status_check check (status in ('queued','running','done','failed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table auto_edits add constraint auto_edits_video_type_check check (video_type in ('workout','physique'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table auto_edits add constraint auto_edits_sources_check check (cardinality(source_ids) between 1 and 40);
exception when duplicate_object then null; end $$;
create index if not exists auto_edits_queued_idx on auto_edits (requested_at) where status = 'queued';
create index if not exists auto_edits_result_idx on auto_edits (result_media_id);
create index if not exists auto_edits_sources_idx on auto_edits using gin (source_ids);

-- ---------------------------------------------------------------------------------------------------------------
-- Lifecycle sync, F27 version: exactly 0019's rules, plus: when an AUTO edit is posted, every one of its sources
-- (media_edits kind 'auto': source_media_id + the EDL's clips) that is still new / ready / review becomes 'used',
-- whatever its role. 0019 backfilled older footage as role 'final', and the creator may type such unsorted clips
-- Workout/Physique for auto-edit; once an edit of them is out, they must never be picked or scheduled again.
-- (Mirror: packages/core/src/lifecycle.ts; tests: lifecycle.db.test.ts, migration-0020.test.ts, auto-edit.db.test.ts.)
-- ---------------------------------------------------------------------------------------------------------------
create or replace function media_lifecycle_sync(mid uuid) returns void language plpgsql as $$
declare
  cur text;
  nxt text;
  pending boolean;
  went_out boolean;
begin
  -- Row lock: two transactions finishing the same clip's last posts can't both read the other as still pending.
  select lifecycle into cur from media where id = mid for update;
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
