-- 0023: gym templates learned from example videos (F33, docs/design/F33.md): split breakdown, day breakdown, gym
-- edit, plus the talking template for yap/trading takes; style examples (other creators' videos) can never be posted.
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/auto-edit.md.
-- Additive: one column with a constant default, four nullable columns, four checks (two of them replaced by wider
-- ones: no existing row changes), one guard trigger, and ONE data step at the end: pending posts of clips already
-- marked as style examples are rejected (with an event). Re-running the SQL is safe (the step then finds nothing).
--
-- The template a request is made with. Every row made before F33 is the F27 beat montage. The worker plans a
-- template edit with packages/media/src/templates.ts; the result is a normal EDL, so Review, Redo, editor rules and
-- Studio keep working. `talking` keeps a whole yap/trading take (dead air trimmed, voice polished, a quiet bed).
alter table auto_edits add column if not exists template text not null default 'montage';
alter table auto_edits drop constraint if exists auto_edits_template_check;
alter table auto_edits add constraint auto_edits_template_check check (template in ('montage','gym-edit','day-breakdown','split-breakdown','talking'));

-- Talking edits are made from yap and trading takes (0020 allowed workout and physique only).
alter table auto_edits drop constraint if exists auto_edits_video_type_check;
alter table auto_edits add constraint auto_edits_video_type_check check (video_type in ('workout','physique','yap','trading'));

-- The template's options the request is made with (packages/media/src/template-settings.ts TemplateOptions:
-- music, tiktokDraft, grade, outro, setsReps, subtitle, tally, lowerThird, and the template parameters), snapshotted
-- at queue time like `style`. null for a montage. Saved options live in settings template.<id>, the learned
-- parameters in template_params.<id>, a talking style in talking_style.yap / talking_style.trading.
alter table auto_edits add column if not exists template_options jsonb;

-- What the template made, written by the worker with the result: { template, title, dayName, muscles, exercises,
-- days, exercise, reps, mode, durationS } (Review card, caption pattern, preview). Labels only: exercise names from
-- the fixed vocabulary, day names from the creator's split or inferred; never a place.
alter table auto_edits add column if not exists template_info jsonb;

-- The drop of a sound (packages/media/src/drop.ts: the largest short-term energy step), cached next to its beat grid
-- the first time a gym edit uses it: { "v": 1, "t": 12.35, "stepDb": 7.2 } (t null = no clear drop).
alter table sounds add column if not exists beat_drop jsonb;

-- Style examples are OTHER CREATORS' videos: media.example_for (0020) now names the template or type the example
-- teaches. An example is never footage and never posted (every picker excludes example_for, and this guard).
alter table media drop constraint if exists media_example_for_check;
alter table media add constraint media_example_for_check check (example_for is null or example_for in
  ('workout','physique','yap','trading','montage','gym-edit','day-breakdown','split-breakdown','talking'));

-- Uploading a style example ("Style example (never posted)" on the Upload page): the choice is stored with the upload,
-- and ingest creates the library row already marked and archived (never visible as an unsorted clip).
alter table uploads add column if not exists example_for text;
alter table uploads drop constraint if exists uploads_example_for_check;
alter table uploads add constraint uploads_example_for_check check (example_for is null or example_for in
  ('workout','physique','yap','trading','montage','gym-edit','day-breakdown','split-breakdown','talking'));

-- Guard: no pending post (any status but published / rejected) for a style example, on insert or update.
-- SQLSTATE AP001 like the lifecycle guard (0019), so the app says it in plain words instead of a 500.
-- Exempt: the outcome of a post that was already going out (publishing / unknown). It may be out already, so the
-- outbox must always be able to record what happened (a timeout is "unknown", a retry, a failure).
create or replace function batch_items_example_guard() returns trigger language plpgsql as $$
begin
  if new.status in ('published','rejected') then return new; end if;
  if tg_op = 'UPDATE' and old.status in ('publishing','unknown') and new.media_id = old.media_id then return new; end if;
  if exists (select 1 from media where id = new.media_id and example_for is not null) then
    raise exception 'clip-locked: clip % is a style example (another creator''s video) and can''t be scheduled', new.media_id using errcode = 'AP001';
  end if;
  return new;
end $$;
drop trigger if exists batch_items_example_guard on batch_items;
create trigger batch_items_example_guard before insert or update of status, media_id on batch_items
  for each row execute function batch_items_example_guard();

-- One-time data step: before F33, "Learn from examples" (0020) marked examples without archiving them, so an example
-- may still have a pending post. Every draft / approved / queued post of a style example is rejected, with a reject
-- event (detail {"reason":"style-example"}), so the outbox never meets one. Posts already going out (publishing /
-- unknown) are left to the outbox, which holds an example's post (apps/worker/src/jobs/outbox.ts).
with pending as (
  select bi.id, bi.status from batch_items bi join media m on m.id = bi.media_id
   where m.example_for is not null and bi.status in ('draft','approved','queued')
   for update of bi
), rejected as (
  update batch_items b set status = 'rejected', updated_at = now() from pending p where b.id = p.id returning b.id, p.status as from_status
)
insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail)
select id, 'reject', from_status, 'rejected', '{"reason":"style-example"}'::jsonb from rejected;
