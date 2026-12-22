-- 0026: edits made by Claude in a cloud session (docs/runbooks/cloud-editor.md). The session cuts and renders a
-- video, then hands it in through /app/api/editor; it goes through the same ingest as any upload (metadata stripped,
-- location check) and lands in Review. Nothing here schedules, approves or publishes.
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md.
-- Additive (five nullable columns, three checks, one index); re-running the SQL is safe.
--
-- A cloud edit is an auto_edits row with origin 'cloud' (handed in) or 'cloud-redo' (the creator tapped Redo on one:
-- it waits as 'queued' for the next session; the worker's own auto-editor never claims it).
-- edl: the edit decision list it was rendered from (Studio opens it; its clips become used once the edit is posted).
alter table auto_edits add column if not exists edl jsonb;
-- The caption and YouTube title it suggests (the creator edits them in Review), and one line on why it was cut so.
alter table auto_edits add column if not exists caption text;
alter table auto_edits add column if not exists title text;
alter table auto_edits add column if not exists note text;
-- The upload carrying the rendered video; the worker's ingest finds the edit through it.
alter table auto_edits add column if not exists upload_id uuid references uploads(id);
do $$ begin
  alter table auto_edits add constraint auto_edits_caption_check check (caption is null or char_length(caption) <= 2200);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table auto_edits add constraint auto_edits_title_check check (title is null or char_length(title) <= 100);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table auto_edits add constraint auto_edits_note_check check (note is null or char_length(note) <= 300);
exception when duplicate_object then null; end $$;
create unique index if not exists auto_edits_upload_idx on auto_edits (upload_id) where upload_id is not null;
