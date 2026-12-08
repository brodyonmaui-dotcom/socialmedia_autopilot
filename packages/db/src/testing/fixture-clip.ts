/**
 * Test-only (never imported by app code; not exported from the package index). Shared by the db tests of every
 * workspace: vitest runs test files in parallel against one dev DB, so a file must not borrow another file's clip.
 */

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/**
 * The test file's own clip, found or created by a fixed content_hash (`test-<key>`), so re-runs reuse it.
 *
 * Why not "the oldest clip with an r2_key": that is one clip for every file. The F26 duplicate check (outbox
 * duplicateHold → recentVideoUse) holds a due post when the same clip already went out on that platform within 90
 * days, so a post another file published of a shared clip holds this file's post. And a clip that went out is filed
 * `posted` (migration 0019), after which no new post of it can be written (`clip-locked`); on an unseeded DB the
 * oldest clip can even be another test's clip that its own tests drive to `posted`.
 *
 * Archived, like the F11 and duplicate-guard fixtures, so no library job or picker takes it; its file name is unique
 * (the duplicate check also matches by name). Healed to lifecycle `new`: a post an earlier run (or an earlier test in
 * the file) published left it `posted`. So call it AFTER rejecting the file's fixture rows, and before arming rows.
 * Rows reused from earlier runs (found by caption or ingest_key) must be re-pointed at it (`media_id`): they may still
 * name the clip an older version of the test borrowed.
 */
export async function fixtureClip(db: Queryable, key: string): Promise<string> {
  const hash = `test-${key}`;
  const { rows } = await db.query(
    `insert into media (content_hash, source_path, r2_key, duration_s, width, height, pillar, status) values ($1, $2, $3, 14, 1080, 1920, 'gym', 'archived')
     on conflict (content_hash) do update set status = 'archived', lifecycle = 'new', lifecycle_at = now(), updated_at = now() returning id`,
    [hash, `${hash}-fixture.mp4`, `library/${hash}.mp4`],
  );
  return rows[0].id as string;
}
