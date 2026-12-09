import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../packages/db/src/client.js";
import { QUEUES } from "../../apps/worker/src/queue.js";
import { AUTO_EDIT_PLAN_NO_TZ_LINE } from "../../apps/worker/src/jobs/auto-edit.js";

// infra/diagnose-reels.sh (why the auto-edit pipeline made little and why little posted; run by the creator on the VPS).
// No Docker here: the SQL heredocs are extracted and run against the scratch DB (read-only / rolled back), the strings
// it greps for are checked against the source, and the whole script runs with a fake `docker` (a failing one, and one
// that routes `exec db psql` to the scratch DB).
const repo = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(repo, "infra/diagnose-reels.sh");
const script = readFileSync(SCRIPT, "utf8");
const src = (p: string) => readFileSync(join(repo, p), "utf8");

function sqlBlocks(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/<<'(SQL_[A-Z0-9_]+)'\n([\s\S]*?)\n\1\n/g)) out.set(m[1]!, m[2] ?? "");
  return out;
}
const blocks = sqlBlocks(script);

const SECRET = "SECRETVALUE1234567";
// A fake `docker compose`: ps / exec db psql (to $DATABASE_URL, or failing) / exec worker (env presence) / logs.
const FAKE_DOCKER = `#!/usr/bin/env bash
shift
case "$1" in
  ps) [ -n "$FAKE_DB" ] || exit 1; echo "db running"; echo "worker running" ;;
  exec)
    [ -n "$FAKE_DB" ] || exit 1
    shift; pg=""; while [ "$1" = -T ] || [ "$1" = -e ]; do if [ "$1" = -e ]; then pg=\${2#PGOPTIONS=}; shift 2; else shift; fi; done
    svc=$1; shift
    if [ "$svc" = db ]; then PGOPTIONS="$pg" exec psql "$FAKE_DB" -tAq -v ON_ERROR_STOP=1; fi
    shift 3; for n in "$@"; do echo "$n set"; done ;;
  logs) printf '%s\\n' "worker-1  | 2026-12-07T11:30:00.123Z [auto-edit-plan] min 4 · have 6 · queued 0 · enough" \\
        "worker-1  | 2026-12-07T11:31:00Z [auto-edit] failed 1234abcd: bad thing in /opt/x/y.mp4 token=abc ${SECRET}" ;;
esac
`;

function runWhole(env: Record<string, string>, copy = false): { out: string; status: number | null } {
  const dir = mkdtempSync(join(tmpdir(), "diag-reels-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/docker"), FAKE_DOCKER);
    chmodSync(join(dir, "bin/docker"), 0o755);
    mkdirSync(join(dir, "root/infra"), { recursive: true });
    writeFileSync(join(dir, "root/infra/docker-compose.yml"), "");
    writeFileSync(join(dir, "root/.env"), `TZ_CREATOR=Pacific/Honolulu\nR2_SECRET_ACCESS_KEY=${SECRET}\n`);
    let file = SCRIPT;
    if (copy) {
      file = join(dir, "copy.sh");
      copyFileSync(SCRIPT, file);
    }
    const r = spawnSync("bash", [file], {
      input: "",
      encoding: "utf8",
      cwd: dir,
      env: { PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`, AUTOPILOT_ROOT: join(dir, "root"), ...env },
      timeout: 120_000,
    });
    return { out: r.stdout + r.stderr, status: r.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("diagnose-reels.sh (static)", () => {
  it("parses with bash -n, never aborts early, always exits 0, ends with a VERDICT", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(script).not.toMatch(/^\s*set -[a-z]*e/m);
    expect(script.trimEnd().endsWith("exit 0")).toBe(true);
    expect(script).toContain("== 9. VERDICT");
  });

  it("is read-only: psql in a read-only UTC session, no write statements, /dev/null on non-SQL compose calls", () => {
    expect(script).toContain("default_transaction_read_only=on -c TimeZone=UTC");
    for (const [name, sql] of blocks) expect(sql, name).not.toMatch(/\b(insert|update|delete|drop|alter|truncate|create|grant|copy)\s/i);
    for (const line of script.split("\n").filter((l) => /\bdc (ps|logs|exec)\b/.test(l) && !l.trim().startsWith("#") && !l.includes("PGOPTIONS"))) {
      expect(line, line).toContain("</dev/null");
    }
    expect(script).not.toMatch(/\bgit (pull|reset|checkout|push|fetch)\b/);
  });

  it("has every SQL block the sections use and reads no secrets or full paths", () => {
    expect([...blocks.keys()].sort()).toEqual(["SQL_EDITS", "SQL_FOOTAGE", "SQL_JOBS", "SQL_POSTS", "SQL_QUEUE", "SQL_SETTINGS", "SQL_SOUNDS"].sort());
    for (const [name, sql] of blocks) expect(sql, name).not.toMatch(/\b(r2_key|source_path|content_hash|permalink|caption|endpoint|p256dh|feedback)\b/);
    expect(script).toContain("redact()");
    expect(script).toContain("scrub_env_values");
  });

  it("falls back to /opt/autopilot when run from a copy outside the repo, and honours AUTOPILOT_ROOT", () => {
    expect(script).toContain('[ -n "${AUTOPILOT_ROOT:-}" ]');
    expect(script).toContain("ROOT=/opt/autopilot");
  });

  it("matches the worker: queue names, log lines, settings keys, defaults, the 'have' count and env names", () => {
    const autoEdit = src("apps/worker/src/jobs/auto-edit.ts");
    const store = src("packages/media/src/auto-edit-store.ts");
    const tmpl = src("packages/media/src/template-settings.ts");
    expect(QUEUES.autoEdit).toBe("auto-edit");
    expect(QUEUES.autoEditPlan).toBe("auto-edit-plan");
    for (const p of ["[auto-edit] done ", "[auto-edit] failed ", "[auto-edit] vision"]) expect(autoEdit, p).toContain(p);
    expect(autoEdit).toContain("[auto-edit-plan] min ");
    expect(script).toContain(AUTO_EDIT_PLAN_NO_TZ_LINE.replace("[auto-edit-plan] ", ""));
    expect(src("apps/worker/src/jobs/weekly-draft.ts")).toContain("auto-drafts: paused");
    expect(src("packages/research/src/auto/vision-ai.ts")).toContain("over the monthly AI budget");
    expect(autoEdit).toContain("Auto edits are paused");
    // The skipped reasons the verdict reads from the plan output and log line.
    expect(autoEdit).toMatch(/skipped: null \| "off" \| "enough" \| "no-clips"/);
    // Settings keys and defaults.
    expect(store).toMatch(/AUTO_EDIT_MIN_QUEUE_KEY = "auto_edit_min_queue"/);
    expect(store).toMatch(/AUTO_EDIT_MIN_QUEUE_DEFAULT = 4\b/);
    expect(store).toMatch(/AUTO_EDIT_MIN_QUEUE_MAX = 20\b/);
    expect(script).toContain("least((value #>> '{}')::int, 20)");
    expect(script).toContain("from s where key = 'auto_edit_min_queue'), 4)");
    expect(tmpl).toContain('AUTO_EDIT_DAILY_KEY = "auto_edit_daily"');
    expect(tmpl).toContain('GYM_SPLIT_KEY = "gym_split"');
    expect(tmpl).toContain("DEFAULT_AUTO_EDIT_DAILY: AutoEditDaily = { dayBreakdown: true, gymEdit: true, splitWeekly: true, talking: true, montage: false }");
    expect(tmpl).toContain("templateKey = (t: GymTemplate): string => `template.${t}`");
    expect(tmpl).toContain("talkingStyleKey = (t: TalkingType): string => `talking_style.${t}`");
    expect(src("packages/media/src/style.ts")).toContain("styleKey = (type: StyleType): string => `style.${type}`");
    expect(src("apps/worker/src/jobs/weekly-draft.ts")).toContain('AUTO_DRAFTS_KEY = "auto_drafts"');
    const cap = src("packages/research/src/auto/caption-ai.ts");
    expect(cap).toContain("AI_CAPTION_BUDGET_CENTS = 500");
    expect(cap).toContain("ai_caption_spend_${now.toISOString().slice(0, 7)}");
    // The top-up's "have" (autoEditQueueCount, 2026-12-09) is what section 3 counts: Review, editor-made Ready, the queue.
    expect(autoEdit).toContain("m.role = 'final' and m.status <> 'archived'");
    expect(autoEdit).toContain("(m.lifecycle = 'review' or (m.lifecycle = 'ready' and exists (select 1 from media_edits e where e.result_media_id = m.id)))");
    expect(autoEdit).toContain("auto_edits a where a.status in ('queued','running')");
    expect(blocks.get("SQL_QUEUE")).toContain("m.role = 'final' and m.lifecycle in ('review', 'ready') and m.status <> 'archived'");
    expect(blocks.get("SQL_QUEUE")).toContain("exists (select 1 from media_edits e where e.result_media_id = m.id) as edited");
    expect(blocks.get("SQL_QUEUE")).toContain("(select count(*) from f where lifecycle = 'review' or edited)");
    for (const n of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_MEDIA"]) expect(src("packages/media/src/storage.ts"), n).toContain(n);
    expect(src("apps/worker/src/index.ts")).toContain("process.env.ANTHROPIC_API_KEY");
  });

  it("without docker or a DB: every section still prints, n/a where needed, exit 0, no .env value", () => {
    for (const copy of [false, true]) {
      const { out, status } = runWhole({ FAKE_DB: "" }, copy);
      expect(status).toBe(0);
      for (let i = 1; i <= 9; i++) expect(out).toContain(`== ${i}. `);
      expect(out).toContain("docker compose ps: n/a");
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain("Honolulu");
    }
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("diagnose-reels.sh SQL (scratch DB, read-only / rolled back)", () => {
  let pool: ReturnType<typeof createPool>;
  let client: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(): void };
  let hasPgboss = false;
  const lines = async (name: string) => (await client.query(blocks.get(name)!)).rows.map((r) => String(Object.values(r)[0]));
  // The pg-boss tables the script reads (v10 columns it uses), only when the scratch DB has none.
  const standInPgboss = async () => {
    if (hasPgboss) return;
    await client.query("create schema pgboss");
    for (const t of ["job", "archive"]) {
      await client.query(`create table pgboss.${t} (name text, state text, created_on timestamptz default now(), completed_on timestamptz, output jsonb)`);
    }
    await client.query("create table pgboss.schedule (name text primary key, cron text, timezone text, data jsonb, options jsonb)");
  };

  beforeAll(async () => {
    pool = createPool(url ?? "");
    client = await pool.connect();
    hasPgboss = (await client.query("select to_regclass('pgboss.job') is not null and to_regclass('pgboss.schedule') is not null as ok")).rows[0].ok;
  });
  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it("every block parses and runs in a read-only transaction (SQL_JOBS against a stand-in when pgboss is absent)", async () => {
    for (const [name, sql] of blocks) {
      if (name === "SQL_JOBS" && !hasPgboss) {
        await client.query("begin");
        try {
          await standInPgboss();
          expect(Array.isArray((await client.query(sql)).rows), name).toBe(true);
        } finally {
          await client.query("rollback");
        }
        continue;
      }
      await client.query("begin transaction read only");
      try {
        expect(Array.isArray((await client.query(sql)).rows), name).toBe(true);
      } finally {
        await client.query("rollback");
      }
    }
  });

  it("seeded rows: jobs, settings, queue, sounds, edits, footage and posts (rolled back)", async () => {
    await client.query("begin");
    try {
      await standInPgboss();
      await client.query("delete from pgboss.schedule where name in ('auto-edit', 'auto-edit-plan')");
      await client.query("insert into pgboss.schedule (name, cron, timezone) values ('auto-edit', '* * * * *', null), ('auto-edit-plan', '30 3 * * *', 'Pacific/Honolulu')");
      await client.query(
        `insert into pgboss.archive (name, state, created_on, completed_on, output) values
           ('auto-edit-plan', 'completed', now() - interval '1 hour', now() - interval '1 hour', '{"min":4,"have":6,"queued":0,"skipped":"enough"}'),
           ('auto-edit-plan', 'completed', now() - interval '25 hours', now() - interval '25 hours', '{"min":4,"have":1,"queued":2,"skipped":null,"byTemplate":{"gym-edit":1,"day-breakdown":1}}'),
           ('auto-edit', 'completed', now() - interval '2 minutes', now() - interval '2 minutes', null)`,
      );
      await client.query(
        `insert into settings (key, value) values ('auto_edit_min_queue', '3'), ('auto_edit_daily', '{"gymEdit": false}'), ('auto_drafts', 'true'),
           ('gym_split', '{"split": [{"name": "Push"}, {"name": "Pull"}]}'), ('ai_caption_spend_' || to_char(now() at time zone 'UTC', 'YYYY-MM'), '512.25')
         on conflict (key) do update set value = excluded.value`,
      );
      const snd = async (name: string, archived: boolean) =>
        (await client.query(`insert into sounds (name, r2_key, duration_s, beats, bpm, beat_drop, archived_at) values ($1, 'sounds/' || gen_random_uuid(), 31.24, '{"v":1,"bpm":120,"beats":[0.5,1,1.5]}', 120.4, '{"t":8}', $2) returning id`, [name, archived ? new Date() : null])).rows[0].id as string;
      const s1 = await snd("A very long sound name that goes past thirty chars", false);
      await snd("old", true);
      await client.query("insert into settings (key, value) values ('template.gym-edit', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ music: { mode: "library", soundId: s1, volume: 0.8 } })]);
      await client.query("insert into settings (key, value) values ('template.day-breakdown', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ music: { mode: "none" } })]);

      const media = async (role: string, lifecycle: string, vt: string | null, extra: { at?: string } = {}) =>
        (await client.query(
          `insert into media (content_hash, source_path, status, role, lifecycle, lifecycle_at, video_type, duration_s, r2_key, captured_at)
           values ('diagr-' || gen_random_uuid(), '/home/SECRETUSER/clip.mp4', 'ready', $1, $2, $3::timestamptz, $4, 12.3, 'library/' || gen_random_uuid(), now() - interval '2 days') returning id`,
          [role, lifecycle, extra.at ?? null, vt],
        )).rows[0].id as string;
      const raw1 = await media("raw", "new", "workout");
      const raw2 = await media("raw", "new", null);
      await media("raw", "new", "workout");
      const out = await media("final", "review", "workout", { at: new Date(Date.now() - 30 * 3_600_000).toISOString() });
      await client.query(`insert into media_analysis (media_id, summary, model) values ($1, $2, 'x')`, [raw1, JSON.stringify({ motion: { v: 1 }, vision: { v: 2, key: "k", at: new Date().toISOString(), frames: [{ t: 1, exercise: "bench-press" }] } })]);
      await client.query(`insert into media_analysis (media_id, summary, model) values ($1, $2, 'x')`, [raw2, JSON.stringify({ motion: { v: 1 }, vision: { v: 2, frames: [1, { t: 2 }] } })]);
      const ae = async (template: string, origin: string, status: string, result: string | null, error: string | null) =>
        (await client.query(
          `insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, error, origin, template, requested_at)
           values ('workout', $1::uuid[], '{}', 1, $2, $3, $4, $5, $6, now() - interval '3 hours') returning id`,
          [[raw1, raw2], status, result, error, origin, template],
        )).rows[0].id as string;
      await ae("gym-edit", "top-up", "done", out, null);
      await ae("day-breakdown", "top-up", "failed", null, `No exercises recognised in   the clips token=abc ${"x".repeat(120)}`);
      await ae("montage", "manual", "queued", null, null);
      await client.query(`insert into media_edits (kind, source_media_id, sound_id, params, status, result_media_id) values ('auto', $1, $2, '{"clips":[]}', 'done', $3)`, [raw1, s1, out]);

      const b = (await client.query("insert into batches (week_start) values (current_date) returning id")).rows[0].id as string;
      const fin = await media("final", "new", null);
      await client.query(`insert into batch_items (batch_id, media_id, platform, caption, status, scheduled_for) values ($1, $2, 'instagram', 'c', 'draft', now() + interval '2 days')`, [b, fin]);

      const jobs = await lines("SQL_JOBS");
      expect(jobs).toContain("SCHED auto-edit cron=* * * * * tz=n");
      expect(jobs).toContain("SCHED auto-edit-plan cron=30 3 * * * tz=y");
      const plan = jobs.filter((l) => l.startsWith("PLAN "));
      expect(plan[0]).toMatch(/ completed done=\S+ min=4 have=6 queued=0 skipped=enough by=-$/);
      expect(plan[1]).toContain("by=day-breakdown:1,gym-edit:1");
      expect(jobs.some((l) => /^TICK24 completed=1 last=/.test(l))).toBe(true);
      expect(jobs.join("\n")).not.toContain("Honolulu");

      const set = await lines("SQL_SETTINGS");
      expect(set).toContain("MINQ raw=3 effective=3");
      expect(set).toContain("DAILY gymEdit=false");
      expect(set).toContain("DAILY dayBreakdown=true (default)");
      expect(set).toContain("DRAFTS on");
      expect(set).toContain(`MUSIC gym-edit mode=library pinned=y ${s1.slice(0, 8)}`);
      expect(set).toContain("MUSIC day-breakdown mode=none pinned=n");
      expect(set).toContain("MUSIC talking-yap mode=none (default) pinned=n");
      expect(set).toContain("SPLIT present=y days=2");
      expect(set.find((l) => l.startsWith("AISPEND "))).toMatch(/ cents=512\.3$/);

      const q = await lines("SQL_QUEUE");
      expect(q.find((l) => l.startsWith("REVIEW "))).toMatch(/^REVIEW n=[1-9]\d* auto=[1-9]\d* oldest_h=\d+ over24h=[1-9]/);
      expect(q.find((l) => l.startsWith("EDITS "))).toMatch(/^EDITS queued=[1-9]/);
      expect(q.some((l) => /^HAVE [1-9]/.test(l))).toBe(true);

      const so = await lines("SQL_SOUNDS");
      expect(so.find((l) => l.startsWith("COUNT "))).toMatch(/active=[1-9]\d* archived=[1-9]/);
      const mine = so.find((l) => l.startsWith(`SOUND ${s1.slice(0, 8)} `))!;
      expect(mine).toBe(`SOUND ${s1.slice(0, 8)} "A very long sound name that go" dur=31.2 beats=3 bpm=120 drop=y used30d=1`);

      const ed = await lines("SQL_EDITS");
      const gym = ed.find((l) => / gym-edit top-up done /.test(l))!;
      expect(gym).toMatch(/clips=2 out=12\.3s sound=[0-9a-f]{8} now=review err=-$/);
      const failed = ed.find((l) => / day-breakdown top-up failed /.test(l))!;
      expect(failed).toContain("err=No exercises recognised in the clips token=abc");
      expect(failed.split("err=")[1]!.length).toBe(80);
      expect(ed).toContain("TOTAL day-breakdown failed=1");
      expect(ed.some((l) => /^ORIGIN top-up=[2-9]/.test(l))).toBe(true);
      expect(ed.some((l) => /^RESULT review=[1-9]/.test(l))).toBe(true);
      expect(ed.join("\n")).not.toContain("SECRETUSER");

      const ft = await lines("SQL_FOOTAGE");
      expect(ft.find((l) => l.startsWith("CLIPS raw workout "))).toMatch(/n=[2-9]\d* newest=\d{4}-\d{2}-\d{2} motion=[1-9]\d* label=[1-9]\d* in_edit=[1-9]/);
      expect(ft.find((l) => l.startsWith("CLIPS raw untyped "))).toMatch(/motion=[1-9]\d* label=\d+ in_edit=[1-9]/);
      expect(ft.some((l) => /^UNTYPED_RAW [1-9]/.test(l))).toBe(true);
      expect(ft.some((l) => /^POOL gym=[1-9]\d* free=[1-9]\d* labelled=\d+$/.test(l))).toBe(true);
      expect(ft.some((l) => /^LASTLABEL \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z n=[1-9]/.test(l))).toBe(true);
      expect(ft.join("\n")).not.toContain("SECRETUSER");

      const po = await lines("SQL_POSTS");
      expect(po.some((l) => /^ITEMS next7 instagram draft=[1-9]/.test(l))).toBe(true);
      expect(po.find((l) => l.startsWith("GATE next7 "))).toMatch(/draft=[1-9]\d* .*from_auto_edit=\d+ batch_not_approved=\d+$/);
    } finally {
      await client.query("rollback");
    }
  });

  it("the whole script against the scratch DB (fake docker): all sections, verdicts, exit 0, nothing from .env", () => {
    const { out, status } = runWhole({ FAKE_DB: url ?? "" });
    expect(status).toBe(0);
    for (let i = 1; i <= 9; i++) expect(out).toContain(`== ${i}. `);
    expect(out).toContain("containers: db=yes worker=yes");
    expect(out).toMatch(/TZ_CREATOR\s+set\s+set/);
    expect(out).toContain("have ");
    expect(out).toContain("would tonight's top-up run?");
    expect(out).toContain("[auto-edit] failed 1234abcd: bad thing in <path> token=<redacted>");
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("Honolulu");
    expect(out).not.toMatch(/\/opt\/|\/home\//);
    expect(out).toMatch(/== 9\. VERDICT[^\n]*\n {2}1\. /);
  });
});
