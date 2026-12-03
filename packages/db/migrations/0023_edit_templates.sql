-- 0023: three gym templates learned from example videos (F33, docs/design/F33.md): split breakdown, day breakdown,
-- gym edit. Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/auto-edit.md.
-- Additive (one column with a constant default, three nullable columns, one check); re-running the SQL is safe.
--
-- The template a request is made with. Every row made before F33 is the F27 beat montage. The worker plans a
-- template edit with packages/media/src/templates.ts; the result is a normal EDL, so Review, Redo, editor rules and
-- Studio keep working.
alter table auto_edits add column if not exists template text not null default 'montage';
do $$ begin
  alter table auto_edits add constraint auto_edits_template_check check (template in ('montage','gym-edit','day-breakdown','split-breakdown'));
exception when duplicate_object then null; end $$;

-- The template's options the request is made with (packages/media/src/template-settings.ts TemplateOptions:
-- music, tiktokDraft, grade, outro, setsReps, subtitle, tally, lowerThird), snapshotted at queue time like `style`.
-- null for a montage. A template's saved options live in settings: template.gym-edit / .day-breakdown / .split-breakdown.
alter table auto_edits add column if not exists template_options jsonb;

-- What the template made, written by the worker with the result: { template, title, dayName, muscles, exercises,
-- days, exercise, reps, durationS } (Review card, caption pattern, preview). Labels only: exercise names from the
-- fixed vocabulary, day names from the creator's split or inferred; never a place.
alter table auto_edits add column if not exists template_info jsonb;

-- The drop of a sound (packages/media/src/drop.ts: the largest short-term energy step), cached next to its beat grid
-- the first time a gym edit uses it: { "v": 1, "t": 12.35, "stepDb": 7.2 } (t null = no clear drop).
alter table sounds add column if not exists beat_drop jsonb;
