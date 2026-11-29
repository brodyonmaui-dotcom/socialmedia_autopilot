-- 0019: clip lifecycle + video type (ROADMAP-auto-edit S1.1). Every clip now knows whether it is a raw take or a
-- finished video, which of the four video types it is, and where it is in its life: new → review → ready →
-- scheduled → posted (+ archived, + used for raw takes an edit was made from). Pickers, add-to-calendar and Ready to
-- post read it; a trigger makes it impossible for ANY code path to put a posted / used / archived / raw clip on the
-- calendar, and keeps the lifecycle in step with the clip's calendar items.
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/lifecycle.md.
-- Additive (new columns with defaults, one new table, functions + triggers); the backfill only sets the new columns.
-- Re-running the SQL is safe. The TypeScript mirror of the rules is packages/core/src/lifecycle.ts (parity-tested).

alter table media add column if not exists role text not null default 'final';
alter table media add column if not exists lifecycle text not null default 'new';
alter table media add column if not exists lifecycle_at timestamptz;
alter table media add column if not exists video_type text;
-- The creator's own topic at upload (e.g. the yap script); free text, never a place.
alter table media add column if not exists topic text;

do $$ begin
  alter table media add constraint media_role_check check (role in ('raw','final'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table media add constraint media_lifecycle_check check (lifecycle in ('new','review','ready','scheduled','posted','archived','used'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table media add constraint media_video_type_check check (video_type is null or video_type in ('yap','workout','physique','trading'));
exception when duplicate_object then null; end $$;
create index if not exists media_lifecycle_idx on media (lifecycle, role);

-- Uploads carry the creator's choices to the worker's ingest, which copies them onto the media row.
alter table uploads add column if not exists role text not null default 'final';
alter table uploads add column if not exists video_type text;
alter table uploads add column if not exists topic text;
-- Part size chosen at start (16 MiB for direct-to-R2 uploads; old rows used 8 MiB through the server).
alter table uploads add column if not exists part_size bigint not null default 8388608;
do $$ begin
  alter table uploads add constraint uploads_role_check check (role in ('raw','final'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table uploads add constraint uploads_video_type_check check (video_type is null or video_type in ('yap','workout','physique','trading'));
exception when duplicate_object then null; end $$;

-- What the worker understood about a clip (S2): local transcript with word timings + the frames summary.
-- One row per analysis run (newest wins); never contains EXIF, GPS or a place name (privacy lint before insert).
create table if not exists media_analysis (
  id uuid primary key default gen_random_uuid(),
  media_id uuid not null references media(id),
  transcript text,
  words jsonb,                 -- [{ "w": "word", "s": 0.12, "e": 0.40 }]
  summary jsonb,               -- zod-validated frames summary (topic, hook, exercises, on-screen text, type check)
  model text,
  cost_cents numeric(10,4) not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists media_analysis_media_idx on media_analysis (media_id, created_at desc);

-- ---------------------------------------------------------------------------------------------------------------
-- The rules (mirror: packages/core/src/lifecycle.ts lifecycleFromItems / isSchedulable).
-- Pending = still on the calendar or unresolved: draft, approved, queued, publishing, unknown, failed.
-- Went out = published, or rejected as "Already posted on <Platform>" (it is out there; posted by hand).
--   pending            → scheduled
--   else went out      → posted   (and the raw takes it was edited from → used)
--   else was scheduled → new      (every post was rejected: the creator decides again)
--   posted / used / archived never change here (only the creator's File away moves a clip out of archived).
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
    -- The raw takes this finished video was edited from (touch-up parent, Studio clips, reel source) are used up.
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
  end if;
end $$;

-- Guard: a pending post can only be created (or a rejected one revived, or moved to another clip) for a finished
-- clip that is new, ready or scheduled. Recording history (inserting 'published' / 'rejected' rows) is allowed.
-- SQLSTATE AP001 so the app can say "This clip is already posted" instead of a 500.
create or replace function batch_items_lifecycle_guard() returns trigger language plpgsql as $$
declare
  r text;
  l text;
begin
  if new.status in ('published','rejected') then return new; end if;
  if tg_op = 'UPDATE' and new.media_id = old.media_id and old.status <> 'rejected' then return new; end if;
  select role, lifecycle into r, l from media where id = new.media_id;
  if r is null then return new; end if; -- the foreign key reports a missing clip
  if r <> 'final' or l not in ('new','ready','scheduled') then
    raise exception 'clip-locked: clip % is % (%) and can''t be scheduled', new.media_id, l, r using errcode = 'AP001';
  end if;
  return new;
end $$;

create or replace function batch_items_lifecycle_after() returns trigger language plpgsql as $$
begin
  perform media_lifecycle_sync(new.media_id);
  if tg_op = 'UPDATE' and old.media_id <> new.media_id then perform media_lifecycle_sync(old.media_id); end if;
  return null;
end $$;

-- The "already-posted" reason lives on the reject event, written after the status change: re-sync on it.
create or replace function batch_item_events_lifecycle_after() returns trigger language plpgsql as $$
begin
  if new.kind = 'reject' then
    perform media_lifecycle_sync((select bi.media_id from batch_items bi where bi.id = new.batch_item_id));
  end if;
  return null;
end $$;

drop trigger if exists batch_items_lifecycle_guard on batch_items;
create trigger batch_items_lifecycle_guard before insert or update of status, media_id on batch_items
  for each row execute function batch_items_lifecycle_guard();
drop trigger if exists batch_items_lifecycle_after on batch_items;
create trigger batch_items_lifecycle_after after insert or update of status, media_id on batch_items
  for each row execute function batch_items_lifecycle_after();
drop trigger if exists batch_item_events_lifecycle_after on batch_item_events;
create trigger batch_item_events_lifecycle_after after insert on batch_item_events
  for each row execute function batch_item_events_lifecycle_after();

-- ---------------------------------------------------------------------------------------------------------------
-- Backfill (first run only: rows still at the defaults). Everything that exists today is a finished video
-- (uploads, Studio and reel renders, touch-up copies, laptop ingest): role 'final'. Then:
--   media.status = 'archived'                        → archived
--   otherwise, from its calendar items (rule above)  → scheduled / posted / new
-- Clips posted by hand outside the app are filed by the creator in Library → Sort your library (S1.2).
-- ---------------------------------------------------------------------------------------------------------------
update media set lifecycle = 'archived', lifecycle_at = now() where status = 'archived' and lifecycle = 'new';
do $$
declare r record;
begin
  for r in select distinct bi.media_id from batch_items bi join media m on m.id = bi.media_id where m.lifecycle = 'new' loop
    perform media_lifecycle_sync(r.media_id);
  end loop;
end $$;
-- "Posted on" for the Posted folder: when its last post went out, not the day of this migration.
update media m set lifecycle_at = x.at
  from (select media_id, max(coalesce(scheduled_for, updated_at)) as at from batch_items where status = 'published' group by media_id) x
 where x.media_id = m.id and m.lifecycle = 'posted';
