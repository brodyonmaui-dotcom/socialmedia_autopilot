-- 0020: auto-edit v1 (F27, docs/design/F27.md). The app edits raw gym sets and physique checks into finished
-- vertical videos in a per-type style; every result lands in lifecycle 'review' (nothing is scheduled or approved).
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/auto-edit.md.
-- Additive only (one new table, new nullable columns, constraints and indexes); re-running the SQL is safe.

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
