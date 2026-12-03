-- 0022: Redo with feedback, an editor that learns (F31, docs/design/F30-F32.md).
-- Applied by hand on the VPS after a backup: see docs/runbooks/migrations.md and docs/runbooks/auto-edit.md.
-- Additive (three nullable columns, one check); re-running the SQL is safe.
--
-- What the creator said on the Redo sheet, stored with the redo request: their words (≤ 500 characters) and how
-- they were read ({ chips, styleChanges, rules, note, source: ai|keywords|chips, remember }).
alter table auto_edits add column if not exists feedback text;
alter table auto_edits add column if not exists feedback_parsed jsonb;
do $$ begin
  alter table auto_edits add constraint auto_edits_feedback_check check (feedback is null or char_length(feedback) <= 500);
exception when duplicate_object then null; end $$;

-- The editor rules the request is made with (packages/media/src/feedback.ts EditorRules: requireReps,
-- avoidTransitions, minRepWindowS, avoidSourceIds, notes), snapshotted at queue time like `style`. A redo without
-- "Remember" carries its own rules here only; null = none (requests queued before 0022).
-- The rules a type keeps for every later edit live in settings: editor_rules.workout / editor_rules.physique.
alter table auto_edits add column if not exists rules jsonb;
