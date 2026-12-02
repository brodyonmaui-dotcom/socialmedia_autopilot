-- 0021: Instagram catch-up (F28). Reels the creator posted on Instagram (mostly by hand in Edits) become TikTok and
-- YouTube DRAFTS without a manual download; the clip is recorded as already published on Instagram, so nothing ever
-- re-posts it there.
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/catchup.md.
-- Additive (two nullable columns, one unique index, one guard function + trigger); re-running the SQL is safe.

-- Where a media row came from: 'ig-catchup' = downloaded from the creator's own Instagram reel by the catch-up job.
-- null = everything else (uploads, Studio, laptop ingest). Free text, never a place.
alter table media add column if not exists source text;
-- The Instagram media id the clip was downloaded from. Unique: re-running the catch-up never makes a second row.
-- The media_url itself is NEVER stored anywhere (it is downloaded in the same run and dropped).
alter table media add column if not exists ig_media_id text;
create unique index if not exists media_ig_media_id_key on media (ig_media_id);

-- Guard (belt and braces next to the duplicate guard and the 0019 lifecycle trigger): a clip that came from an
-- Instagram reel is already on Instagram, so no pending Instagram post may ever exist for it, at any age (the
-- duplicate guard only blocks within 90 days). Recording history (published / rejected rows) stays allowed.
-- SQLSTATE AP001, like the lifecycle guard, so the app says "already posted" instead of a 500.
create or replace function batch_items_ig_catchup_guard() returns trigger language plpgsql as $$
begin
  if new.platform <> 'instagram' or new.status in ('published','rejected') then return new; end if;
  if exists (select 1 from media m where m.id = new.media_id and m.ig_media_id is not null) then
    raise exception 'clip-locked: clip % is already on Instagram (catch-up) and can''t be scheduled there', new.media_id using errcode = 'AP001';
  end if;
  return new;
end $$;

drop trigger if exists batch_items_ig_catchup_guard on batch_items;
create trigger batch_items_ig_catchup_guard before insert or update of status, media_id, platform on batch_items
  for each row execute function batch_items_ig_catchup_guard();
