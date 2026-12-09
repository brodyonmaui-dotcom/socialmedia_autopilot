#!/usr/bin/env bash
# "Why did the auto-edit (reel) pipeline make so little, and why did almost nothing post" diagnosis on the VPS:
#   ./infra/diagnose-reels.sh </dev/null      (from any directory; or a copy anywhere: see the runbook)
# Runbook: docs/runbooks/not-posting.md ("Diagnose reels"). Paste the whole output into the chat.
#
# STRICTLY READ-ONLY, same rules as infra/diagnose-content.sh / diagnose-week.sh / diagnose-posting.sh: presence
# (never values) of env names in .env and in the running worker, `docker compose ps/logs/exec` (every non-SQL call
# reads /dev/null), and SELECTs in a read-only UTC transaction. It changes no container, file, row or job.
# Output is safe for a PUBLIC chat: counts, short ids, sound names cut to 30 characters, errors cut to 80, UTC
# times; env names only as set|missing; no paths, URLs, IPs, emails, tokens or time-zone names. Everything goes
# through redact() and, as a last net, every .env value is replaced by <NAME> in the whole output.
#
# Root: $AUTOPILOT_ROOT, else the checkout this file sits in, else /opt/autopilot (a copy run from a temp file
# before the branch is merged). Every SQL query is a heredoc <<'SQL_*' so scripts/__tests__/diagnose-reels.test.ts
# can run the same text against the scratch DB. Each section survives the failure of the others (no `set -e`);
# exit 0 always.
#
# What it reads (apps/worker/src/jobs/auto-edit.ts): the `auto-edit` minute tick drains auto_edits; the 03:30
# creator-local `auto-edit-plan` top-up (registered only with TZ_CREATOR) queues per settings auto_edit_daily when
# Review + editor-made Ready + queued/running edits < auto_edit_min_queue (default 4; uploaded or imported Ready videos
# don't count since 2026-12-09, autoEditQueueCount). Edits land as media role 'final',
# lifecycle 'review', and post only after Approve & schedule.

export LC_ALL=C TZ=UTC
if [ -n "${AUTOPILOT_ROOT:-}" ]; then
  ROOT=$AUTOPILOT_ROOT
else
  HERE=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || HERE=$(dirname "$0")
  ROOT=$(cd "$HERE/.." 2>/dev/null && pwd) || ROOT="$HERE/.."
  [ -f "$ROOT/infra/docker-compose.yml" ] || ROOT=/opt/autopilot
fi
ENV_FILE="$ROOT/.env"

# Env names the reel pipeline needs (names only; values are never read into the shell or printed).
# TZ_CREATOR: the top-up is scheduled only with it. ANTHROPIC_API_KEY: vision exercise labels. R2_*: storage.
ENV_NAMES="TZ_CREATOR ANTHROPIC_API_KEY R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET_MEDIA"
# The shared monthly AI cap in cents (packages/research/src/auto/caption-ai.ts AI_CAPTION_BUDGET_CENTS).
AI_BUDGET_CENTS=500

# verdict [priority] "text": 1 = blocks everything ... 9 = cosmetic (default 5). Printed by priority, then check order.
VERDICTS=""
verdict() {
  if [ $# -ge 2 ]; then _vp=$1; shift; else _vp=5; fi
  VERDICTS="${VERDICTS}${_vp}|${1}
"
}

tmo() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
dc() { (cd "$ROOT/infra" 2>/dev/null && tmo 60 docker compose "$@"); }
# Every dc call that sends no SQL must read /dev/null: with the terminal as stdin, `docker compose exec` (run under timeout, in a background process group) blocks on it.
# SQL on stdin, one text column per line. Read-only transaction, UTC session. stderr is kept (first line shown on failure).
psql_ro() {
  dc exec -T -e PGOPTIONS='-c default_transaction_read_only=on -c TimeZone=UTC' db \
    psql -U autopilot -d autopilot -tAq -v ON_ERROR_STOP=1 2>&1
}
indent() { sed 's/^/  /'; }
first_err() { printf '%s\n' "$1" | head -1 | redact | cut -c1-160; }
kv() { printf '%s\n' "$1" | sed -n "s/^$2 //p" | head -1; }
# Prints query output lines with the given tag prefix ("TAG ") stripped, redacted and cut.
show() { printf '%s\n' "$1" | sed -n "s/^$2 //p" | redact | cut -c1-"${3:-200}" | indent; }
# field "k=v k2=v2" k -> v
field() { printf '%s\n' "$1" | tr ' ' '\n' | sed -n "s/^$2=//p" | head -1; }
isnum() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }

# Untrusted text (sound names, error messages, log lines, job output) goes through this before it is printed.
redact() {
  sed -E \
    -e 's/([0-9a-fA-F]{8})-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/\1/g' \
    -e 's/"((access_|refresh_|id_)?token|api_?key|key|secret|client_secret|password|authorization)"[[:space:]]*:[[:space:]]*"[^"]*"/"\1":"<redacted>"/Ig' \
    -e 's/((access_|refresh_|id_)?token|api[_-]?key|key|secret|client_secret|password|passwd|signature|sig)=[^[:space:]&"'"'"',;)]*/\1=<redacted>/Ig' \
    -e 's/(Bearer|Basic)[[:space:]]+[^[:space:]"'"'"',;]+/\1 <redacted>/Ig' \
    -e 's/(Authorization:)[[:space:]]*[^"'"'"',;]+/\1 <redacted>/Ig' \
    -e 's#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]"'"'"'<>)]*#<url>#g' \
    -e 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/<email>/g' \
    -e 's/[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/<ip>/g' \
    -e 's/([0-9a-fA-F]{1,4}:){4,}[0-9a-fA-F]{1,4}/<ip>/g' \
    -e 's#(/[A-Za-z0-9._@~+-]+){2,}/?#<path>#g' |
    awk 'BEGIN { c = "[A-Za-z0-9+/=_-]"; r = c; for (i = 1; i < 24; i++) r = r c; r = r c "*" }
    {
      # >= 24-char hex/base64 runs -> …, unless the run is an ALL_CAPS or snake_case name (no digit, single case).
      out = ""; s = $0
      while (match(s, r)) {
        tok = substr(s, RSTART, RLENGTH)
        rep = (tok ~ /[0-9]/ || (tok ~ /[a-z]/ && tok ~ /[A-Z]/)) ? "…" : tok
        out = out substr(s, 1, RSTART - 1) rep; s = substr(s, RSTART + RLENGTH)
      }
      print out s
    }'
}

# Last net over the whole output: any .env value (and URL host, TZ city, PRIVACY_BLOCKLIST term) -> <NAME>.
# Values stay inside awk; they are never printed or put in a shell variable.
scrub_env_values() {
  if [ ! -r "$ENV_FILE" ]; then cat; return; fi
  awk -v sq="'" '
    function add(nm, x, min,   lx) {
      if (length(x) < min) return
      lx = tolower(x)
      if (lx == "true" || lx == "false" || lx == "autopilot" || lx == "production" || lx == "development") return
      n++; key[n] = nm; val[n] = x
    }
    FNR == NR {
      line = $0; sub(/^[ \t]+/, "", line); sub(/^export[ \t]+/, "", line)
      eq = index(line, "="); if (eq < 2 || substr(line, 1, 1) == "#") next
      nm = substr(line, 1, eq - 1); v = substr(line, eq + 1); sub(/^[ \t]+/, "", v)
      if (substr(v, 1, 1) == "\"") { v = substr(v, 2); p = index(v, "\""); if (p) v = substr(v, 1, p - 1) }
      else if (substr(v, 1, 1) == sq) { v = substr(v, 2); p = index(v, sq); if (p) v = substr(v, 1, p - 1) }
      else { sub(/[ \t]+#.*$/, "", v); sub(/[ \t]+$/, "", v) }
      add(nm, v, 6)
      h = v
      if (h ~ /^[A-Za-z][A-Za-z0-9+.-]*:\/\//) {
        sub(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "", h); sub(/[\/?#].*$/, "", h); sub(/^.*@/, "", h); sub(/:[0-9]+$/, "", h)
        add(nm, h, 4)
      }
      if (nm == "TZ_CREATOR") { t = v; sub(/^.*\//, "", t); add(nm, t, 4); gsub(/_/, " ", t); add(nm, t, 4) }
      if (nm == "PRIVACY_BLOCKLIST") {
        m = split(v, parts, ",")
        for (i = 1; i <= m; i++) { p2 = parts[i]; sub(/^[ \t]+/, "", p2); sub(/[ \t]+$/, "", p2); add(nm, p2, 4) }
      }
      next
    }
    {
      s = $0
      for (i = 1; i <= n; i++) {
        out = ""
        while ((p = index(s, val[i])) > 0) { out = out substr(s, 1, p - 1) "<" key[i] ">"; s = substr(s, p + length(val[i])) }
        s = out s
      }
      print s
    }' "$ENV_FILE" -
}

# Prints only a classification of NAME in .env: set|missing (unreadable when there is no .env).
env_file_state() {
  [ -r "$ENV_FILE" ] || { echo unreadable; return; }
  awk -v want="$1" -v sq="'" '
    {
      line = $0; sub(/^[ \t]+/, "", line); sub(/^export[ \t]+/, "", line)
      eq = index(line, "="); if (eq < 2 || substr(line, 1, 1) == "#") next
      if (substr(line, 1, eq - 1) != want) next
      v = substr(line, eq + 1); found = 1
    }
    END {
      sub(/^[ \t]+/, "", v)
      if (substr(v, 1, 1) == "\"") { v = substr(v, 2); p = index(v, "\""); if (p) v = substr(v, 1, p - 1) }
      else if (substr(v, 1, 1) == sq) { v = substr(v, 2); p = index(v, sq); if (p) v = substr(v, 1, p - 1) }
      else { sub(/[ \t]+#.*$/, "", v); sub(/[ \t]+$/, "", v) }
      if (want == "DRY_RUN") { if (!found || v == "") print "missing"; else if (v == "true" || v == "false") print v; else print "other" }
      else if (want == "WORKER_LIVE") { print (v == "1") ? "1" : "not-1" }
      else print (found && v != "") ? "set" : "missing"
    }' "$ENV_FILE"
}

# ------------------------------------------------------------------------------------- 1. Env and jobs
DB_RUNNING=no
WORKER_RUNNING=no
TZ_EFF=n/a
AI_EFF=n/a
PLAN_SCHED=n/a
LAST_PLAN=""
section_env_jobs() {
  echo "== 1. Env and jobs (names only: set|missing; .env file vs the running worker)"
  ps=$(dc ps --all </dev/null --format '{{.Service}} {{.State}}' 2>/dev/null) || ps=""
  if [ -z "$ps" ]; then
    echo "  docker compose ps: n/a (run from the VPS)"
    verdict 1 "containers: docker compose ps gave nothing (is the stack up? run this on the VPS)"
  else
    printf '%s\n' "$ps" | awk '$1 == "db" && $2 == "running" { f = 1 } END { exit !f }' && DB_RUNNING=yes
    printf '%s\n' "$ps" | awk '$1 == "worker" && $2 == "running" { f = 1 } END { exit !f }' && WORKER_RUNNING=yes
    echo "  containers: db=$DB_RUNNING worker=$WORKER_RUNNING (running)"
    [ "$WORKER_RUNNING" = yes ] || verdict 1 "worker not running: nothing is edited or posted (docker compose logs --tail 80 worker)"
    [ "$DB_RUNNING" = yes ] || verdict 1 "db not running: every DB section below is n/a"
  fi
  wenv=""
  if [ "$WORKER_RUNNING" = yes ]; then
    # shellcheck disable=SC2016,SC2086
    wenv=$(dc exec -T worker sh -c 'for n in "$@"; do eval "v=\${$n-}"; if [ -n "$v" ]; then echo "$n set"; else echo "$n missing"; fi; done' sh $ENV_NAMES </dev/null 2>/dev/null) || wenv=""
  fi
  [ -r "$ENV_FILE" ] || echo "  .env: unreadable or missing at the repo root"
  printf '  %-22s %-11s %s\n' NAME .env worker
  for n in $ENV_NAMES; do
    f=$(env_file_state "$n")
    w=$(printf '%s\n' "$wenv" | awk -v n="$n" '$1 == n {print $2}')
    [ -n "$w" ] || w=n/a
    printf '  %-22s %-11s %s\n' "$n" "$f" "$w"
    eff=$w; [ "$eff" != n/a ] || eff=$f
    case "$n" in TZ_CREATOR) TZ_EFF=$eff ;; ANTHROPIC_API_KEY) AI_EFF=$eff ;; esac
    if [ "$w" != n/a ] && [ "$f" != unreadable ] && [ "$f" != "$w" ]; then
      verdict 2 "worker env differs from .env for $n (recreate: cd infra && docker compose up -d worker)"
    fi
    case "$n" in R2_*) [ "$eff" != missing ] || verdict 1 "$n missing: auto edits are paused (no storage)" ;; esac
  done
  [ "$TZ_EFF" != missing ] || verdict 1 "top-up not registered: TZ_CREATOR missing, so the 03:30 auto-edit-plan never runs (only manual edits are made)"
  [ "$AI_EFF" != missing ] || verdict 3 "ANTHROPIC_API_KEY missing: no vision exercise labels, so day/split breakdowns can't be made (only gym edits)"

  out=$(psql_ro <<'SQL_JOBS'
with j as (
  select name, state::text as state, created_on, completed_on, output from pgboss.job where name in ('auto-edit', 'auto-edit-plan')
  union all
  select name, state::text, created_on, completed_on, output from pgboss.archive where name in ('auto-edit', 'auto-edit-plan')
), p as (
  select j.*, row_number() over (order by created_on desc) as rn from j where name = 'auto-edit-plan'
)
select line from (
  select 1 as part, s.name as k,
         format('SCHED %s cron=%s tz=%s', s.name, s.cron,
           case when coalesce(to_jsonb(s)->>'timezone', '') = '' then 'n' else 'y' end) as line
    from pgboss.schedule s where s.name in ('auto-edit', 'auto-edit-plan', 'weekly-draft', 'daily-instagram')
  union all
  select 2, lpad(p.rn::text, 3, '0'),
         format('PLAN %s %s done=%s min=%s have=%s queued=%s skipped=%s by=%s',
           to_char(p.created_on at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), p.state,
           coalesce(to_char(p.completed_on at time zone 'UTC', 'HH24:MI"Z"'), '-'),
           case when jsonb_typeof(p.output) = 'object' then coalesce(p.output->>'min', '-') else '-' end,
           case when jsonb_typeof(p.output) = 'object' then coalesce(p.output->>'have', '-') else '-' end,
           case when jsonb_typeof(p.output) = 'object' then coalesce(p.output->>'queued', '-') else '-' end,
           case when jsonb_typeof(p.output) = 'object' then coalesce(left(p.output->>'skipped', 12), '-') else '-' end,
           case when jsonb_typeof(p.output->'byTemplate') = 'object'
                then coalesce((select string_agg(left(e.key, 16) || ':' || left(e.value::text, 4), ',' order by e.key) from jsonb_each(p.output->'byTemplate') e), '-')
                else '-' end)
    from p where p.rn <= 7
  union all
  select 3, j.state,
         format('TICK24 %s=%s last=%s', j.state, count(*),
           coalesce(to_char(max(coalesce(j.completed_on, j.created_on)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-'))
    from j where j.name = 'auto-edit' and coalesce(j.completed_on, j.created_on) > now() - interval '24 hours'
   group by j.state
) x order by part, k, line;
SQL_JOBS
)
  rc=$?
  if [ $rc -ne 0 ]; then
    echo "  pgboss: unreadable ($(first_err "$out"))"
    [ "$DB_RUNNING" = yes ] && verdict 2 "pgboss unreadable: the auto-edit job tables could not be read"
    return
  fi
  echo "  schedules (pg-boss; tz=y means a creator-local zone is stored, never printed):"
  s=$(show "$out" SCHED); if [ -n "$s" ]; then printf '%s\n' "$s" | indent; else echo "    none"; fi
  echo "  auto-edit minute tick, last 24 h (state=count last):"
  t=$(show "$out" TICK24); if [ -n "$t" ]; then printf '%s\n' "$t" | indent; else echo "    no runs"; fi
  echo "  last 7 auto-edit-plan runs (created UTC state completed min have queued skipped by-template):"
  pl=$(show "$out" PLAN 220); if [ -n "$pl" ]; then printf '%s\n' "$pl" | indent; else echo "    none"; fi
  if printf '%s\n' "$out" | grep -q '^SCHED auto-edit-plan '; then PLAN_SCHED=yes; else PLAN_SCHED=no; fi
  printf '%s\n' "$out" | grep -q '^SCHED auto-edit ' || verdict 1 "auto-edit tick not scheduled: queued edits are never made (the worker registers it at startup; recreate the worker)"
  LAST_PLAN=$(kv "$out" PLAN)
  if [ "$PLAN_SCHED" = no ] && [ "$TZ_EFF" != missing ]; then
    verdict 1 "top-up not registered: no auto-edit-plan schedule row (the worker registers it at startup when TZ_CREATOR is set; recreate the worker)"
  fi
  if [ "$PLAN_SCHED" = yes ] && [ -z "$LAST_PLAN" ]; then verdict 2 "top-up scheduled but has never run (it runs at 03:30 creator-local)"; fi
  case "$LAST_PLAN" in
    *" failed "*) verdict 2 "last top-up run failed (docker compose logs --tail 80 worker, look for auto-edit-plan)" ;;
    *"skipped=enough"*) verdict 2 "last top-up skipped: $(field "$LAST_PLAN" have) videos counted as waiting (min $(field "$LAST_PLAN" min)); before 2026-12-09 every Ready video counted, see section 3 for today's count" ;;
    *"skipped=no-clips"*) verdict 3 "last top-up queued nothing: no usable footage for any template (section 6)" ;;
    *"skipped=off"*) verdict 1 "last top-up was off (auto_edit_min_queue 0)" ;;
  esac
  fl=$(printf '%s\n' "$out" | sed -n 's/^TICK24 failed=\([0-9]*\) .*/\1/p' | head -1)
  isnum "$fl" && [ "$fl" -gt 0 ] && verdict 2 "auto-edit tick failed $fl time(s) in 24 h (see section 8)"
}

# ------------------------------------------------------------------------------------------- 2. Settings
MINQ=4
DRAFTS=off
SPLIT=n
section_settings() {
  echo "== 2. Settings (booleans, small numbers and modes only)"
  out=$(psql_ro <<'SQL_SETTINGS'
with s as (select key, value from settings),
d(k, def) as (values ('dayBreakdown', true), ('gymEdit', true), ('splitWeekly', true), ('talking', true), ('montage', false)),
mus(name, skey, path, def) as (values
  ('gym-edit', 'template.gym-edit', 'music', 'library'),
  ('day-breakdown', 'template.day-breakdown', 'music', 'library'),
  ('split-breakdown', 'template.split-breakdown', 'music', 'library'),
  ('montage-workout', 'style.workout', 'music', 'library'),
  ('montage-physique', 'style.physique', 'music', 'library'),
  ('talking-yap', 'talking_style.yap', 'bed', 'none'),
  ('talking-trading', 'talking_style.trading', 'bed', 'none')),
m as (
  select mus.name, mus.def, s.value is not null as saved,
         case when jsonb_typeof(s.value->mus.path) = 'object' then s.value->mus.path->>'mode' end as mode,
         case when jsonb_typeof(s.value->mus.path) = 'object' then lower(s.value->mus.path->>'soundId') end as sound_id
    from mus left join s on s.key = mus.skey
)
select line from (
  select 1 as part, '' as k,
         format('MINQ raw=%s effective=%s',
           coalesce((select case when jsonb_typeof(value) in ('number', 'string') then left(value #>> '{}', 8) else jsonb_typeof(value) end from s where key = 'auto_edit_min_queue'), 'unset'),
           coalesce((select case when (value #>> '{}') ~ '^[0-9]{1,6}$' then least((value #>> '{}')::int, 20) end from s where key = 'auto_edit_min_queue'), 4)) as line
  union all
  select 2, d.k,
         format('DAILY %s=%s%s', d.k,
           case when jsonb_typeof(s.value->d.k) = 'boolean' then s.value->>d.k else d.def::text end,
           case when s.value is null or not (s.value ? d.k) then ' (default)' else '' end)
    from d left join s on s.key = 'auto_edit_daily'
  union all
  select 3, '', format('DRAFTS %s', case when (select value from s where key = 'auto_drafts') = 'true'::jsonb then 'on' else 'off' end)
  union all
  select 4, m.name,
         format('MUSIC %s mode=%s pinned=%s%s', m.name, coalesce(left(m.mode, 10), m.def || (case when m.saved then '' else ' (default)' end)),
           case when m.sound_id is null then 'n'
                when exists (select 1 from sounds so where so.id::text = m.sound_id and so.archived_at is null) then 'y ' || left(m.sound_id, 8)
                when exists (select 1 from sounds so where so.id::text = m.sound_id) then 'y ' || left(m.sound_id, 8) || ' (archived: a random sound is used)'
                else 'y (sound gone: a random sound is used)' end,
           '')
    from m
  union all
  select 5, '', format('SPLIT present=%s days=%s',
           case when jsonb_typeof((select value from s where key = 'gym_split')->'split') = 'array'
                     and jsonb_array_length((select value from s where key = 'gym_split')->'split') > 0 then 'y' else 'n' end,
           coalesce((select case when jsonb_typeof(value->'split') = 'array' then jsonb_array_length(value->'split') end from s where key = 'gym_split'), 0))
  union all
  select 6, '', format('AISPEND month=%s cents=%s',
           to_char(now() at time zone 'UTC', 'YYYY-MM'),
           coalesce((select case when (value #>> '{}') ~ '^[0-9]+(\.[0-9]+)?$' then round((value #>> '{}')::numeric, 1)::text else '0' end
                       from s where key = 'ai_caption_spend_' || to_char(now() at time zone 'UTC', 'YYYY-MM')), '0'))
) x order by part, k, line;
SQL_SETTINGS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  settings: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: settings query failed"; return; fi
  mq=$(kv "$out" MINQ); MINQ=$(field "$mq" effective); isnum "$MINQ" || MINQ=4
  echo "  auto_edit_min_queue: $(field "$mq" raw) (effective $MINQ; 0 = top-up off)"
  echo "  auto_edit_daily (what the top-up makes):"; show "$out" DAILY | indent
  DRAFTS=$(kv "$out" DRAFTS)
  echo "  auto_drafts (weekly/daily drafting from Ready clips): $DRAFTS"
  echo "  music per template (pinned = a fixed sound; n = a sound picked per edit from Sounds):"; show "$out" MUSIC | indent
  sp=$(kv "$out" SPLIT); SPLIT=$(field "$sp" present)
  echo "  gym_split: present=$SPLIT days=$(field "$sp" days)"
  ai=$(kv "$out" AISPEND); cents=$(field "$ai" cents)
  echo "  AI spend this month (shared cap, vision labels included): ${cents:-0} of $AI_BUDGET_CENTS cents"
  c=${cents%%.*}; isnum "$c" && [ "$c" -ge "$AI_BUDGET_CENTS" ] && verdict 3 "AI budget used up this month (${cents} of $AI_BUDGET_CENTS cents): no new vision labels until next month, so day/split breakdowns starve"
  [ "$MINQ" != 0 ] || verdict 1 "top-up off: auto_edit_min_queue is 0 (Styles / settings), so nothing is made overnight"
  if printf '%s\n' "$out" | grep -qE '^DAILY (dayBreakdown|gymEdit|splitWeekly|talking|montage)=true'; then :; else verdict 1 "auto_edit_daily has every template off: the top-up queues nothing"; fi
  [ "$DRAFTS" = on ] || verdict 6 "auto drafting paused (settings auto_drafts is off): Ready clips only reach the calendar by hand (Approve & schedule on a review video still works)"
  printf '%s\n' "$out" | grep -qE '^MUSIC (gym-edit|day-breakdown|split-breakdown|montage-[a-z]+) mode=none' && verdict 7 "a template has music off (mode none): its edits get no beat-cut bed (see the music list)"
  printf '%s\n' "$out" | grep -qE '^MUSIC .*(archived|sound gone)' && verdict 7 "a pinned sound is archived or gone: those edits fall back to a random sound"
  [ "$SPLIT" = y ] || verdict 8 "no gym_split saved: split breakdowns infer the days (Styles, My split)"
}

# ----------------------------------------------------------------------------------------- 3. Queue now
HAVE=""
REVIEW=0
REVIEW_OLD=0
section_queue() {
  echo "== 3. Queue right now (what the top-up counts as 'have')"
  out=$(psql_ro <<'SQL_QUEUE'
with f as (
  select m.lifecycle, coalesce(m.lifecycle_at, m.created_at) as since,
         exists (select 1 from media_edits e where e.result_media_id = m.id and e.kind = 'auto') as auto,
         exists (select 1 from media_edits e where e.result_media_id = m.id) as edited
    from media m
   where m.role = 'final' and m.lifecycle in ('review', 'ready') and m.status <> 'archived'
)
select line from (
  select 1 as part, format('REVIEW n=%s auto=%s oldest_h=%s over24h=%s', count(*), count(*) filter (where auto),
           coalesce(round(extract(epoch from now() - min(since)) / 3600)::text, '-'),
           count(*) filter (where since < now() - interval '24 hours')) as line
    from f where lifecycle = 'review'
  union all
  select 2, format('READY n=%s auto=%s edited=%s oldest_h=%s', count(*), count(*) filter (where auto), count(*) filter (where edited),
           coalesce(round(extract(epoch from now() - min(since)) / 3600)::text, '-'))
    from f where lifecycle = 'ready'
  union all
  select 3, format('EDITS queued=%s running=%s oldest_queued_min=%s',
           count(*) filter (where status = 'queued'), count(*) filter (where status = 'running'),
           coalesce(round(extract(epoch from now() - min(requested_at) filter (where status = 'queued')) / 60)::text, '-'))
    from auto_edits
  union all
  select 4, format('HAVE %s',
           (select count(*) from f where lifecycle = 'review' or edited)
           + (select count(*) from auto_edits where status in ('queued','running')))
) x order by part;
SQL_QUEUE
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  queue: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: queue query failed"; return; fi
  r=$(kv "$out" REVIEW); rd=$(kv "$out" READY); e=$(kv "$out" EDITS); HAVE=$(kv "$out" HAVE)
  REVIEW=$(field "$r" n); REVIEW_OLD=$(field "$r" over24h)
  echo "  Review: $(field "$r" n) (auto edits $(field "$r" auto); oldest waiting $(field "$r" oldest_h) h; over 24 h: $REVIEW_OLD)"
  echo "  Ready:  $(field "$rd" n) (auto edits $(field "$rd" auto); made by an editor $(field "$rd" edited), the only ones the top-up counts; oldest $(field "$rd" oldest_h) h)"
  echo "  edits: queued $(field "$e" queued), running $(field "$e" running) (oldest queued $(field "$e" oldest_queued_min) min)"
  echo "  have $HAVE vs min $MINQ"
  run=n/a; why=""
  if [ "$MINQ" = 0 ]; then run=no; why="min is 0 (off)"
  elif [ "$TZ_EFF" = missing ] || [ "$PLAN_SCHED" = no ]; then run=no; why="the top-up is not scheduled"
  elif isnum "$HAVE" && [ "$HAVE" -ge "$MINQ" ]; then run=no; why="have >= min"
  elif isnum "$HAVE"; then run=yes; why="have < min (it still needs unused footage, section 6)"; fi
  echo "  would tonight's top-up run? $run${why:+ ($why)}"
  if isnum "$HAVE" && [ "$MINQ" != 0 ] && [ "$HAVE" -ge "$MINQ" ]; then
    verdict 2 "top-up skipped: $HAVE edits already waiting in Review, Ready (editor-made) or the queue (min $MINQ). Approve & schedule or discard them so new edits are made"
  fi
  isnum "$REVIEW_OLD" && [ "$REVIEW_OLD" -gt 0 ] && verdict 2 "$REVIEW_OLD edit(s) waiting in Review for > 24 h: nothing posts until you tap Approve & schedule"
  q=$(field "$e" oldest_queued_min); isnum "$q" && [ "$q" -gt 30 ] && verdict 2 "an edit has been queued for $q min: the minute tick isn't draining (worker down, or ffmpeg/storage paused; section 8)"
}

# -------------------------------------------------------------------------------------------- 4. Sounds
SOUNDS_ACTIVE=""
section_sounds() {
  echo "== 4. Sounds"
  out=$(psql_ro <<'SQL_SOUNDS'
with u as (
  select e.sound_id, count(*) as n from media_edits e
   where e.kind = 'auto' and e.requested_at > now() - interval '30 days' group by e.sound_id
)
select line from (
  select 1 as part, null::timestamptz as k,
         format('COUNT active=%s archived=%s', count(*) filter (where archived_at is null), count(*) filter (where archived_at is not null)) as line
    from sounds
  union all
  select 2, s.created_at,
         format('SOUND %s "%s" dur=%s beats=%s bpm=%s drop=%s used30d=%s',
           left(s.id::text, 8),
           left(regexp_replace(coalesce(s.name, ''), '\s+', ' ', 'g'), 30),
           coalesce(round(s.duration_s, 1)::text, '-'),
           case when jsonb_typeof(s.beats->'beats') = 'array' then jsonb_array_length(s.beats->'beats')::text
                when jsonb_typeof(s.beats) = 'array' then jsonb_array_length(s.beats)::text
                else '-' end,
           coalesce(round(s.bpm)::text, '-'),
           case when s.beat_drop is null or jsonb_typeof(s.beat_drop) = 'null' then 'n' else 'y' end,
           coalesce((select u.n from u where u.sound_id = s.id), 0))
    from sounds s where s.archived_at is null
  union all
  select 3, null, format('NOSOUND30D %s', coalesce((select u.n from u where u.sound_id is null), 0))
) x order by part, k, line;
SQL_SOUNDS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  sounds: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: sounds query failed"; return; fi
  c=$(kv "$out" COUNT); SOUNDS_ACTIVE=$(field "$c" active)
  echo "  active $SOUNDS_ACTIVE · archived $(field "$c" archived) · auto edits with no sound (30 d): $(kv "$out" NOSOUND30D)"
  echo "  active sounds (id name[:30] duration beats bpm drop used-by-auto-edits-30d):"
  s=$(show "$out" SOUND 160); if [ -n "$s" ]; then printf '%s\n' "$s" | indent; else echo "    none"; fi
  if isnum "$SOUNDS_ACTIVE"; then
    if [ "$SOUNDS_ACTIVE" = 0 ]; then verdict 4 "no active sounds: edits get no music bed and no beat cuts (upload sounds on the Sounds page)"
    elif [ "$SOUNDS_ACTIVE" -lt 5 ]; then verdict 5 "only $SOUNDS_ACTIVE sound(s): the same few repeat (add more on the Sounds page)"; fi
  fi
  nb=$(printf '%s\n' "$out" | grep -c '^SOUND .* beats=- ')
  [ "$nb" = 0 ] || echo "  $nb sound(s) without a measured beat grid yet (measured the first time an edit uses them)"
}

# ------------------------------------------------------------------------------------ 5. Auto edits 14 d
EDITS_14=0
section_edits() {
  echo "== 5. Auto edits, last 14 days (UTC; newest first, max 60)"
  out=$(psql_ro <<'SQL_EDITS'
with a as (
  select a.*, r.duration_s as out_s, r.lifecycle as result_life,
         (select left(e.sound_id::text, 8) from media_edits e where e.result_media_id = a.result_media_id and e.kind = 'auto' order by e.requested_at desc limit 1) as sound
    from auto_edits a left join media r on r.id = a.result_media_id
   where a.requested_at > now() - interval '14 days'
)
select line from (
  select 1 as part, -extract(epoch from a.requested_at) as k,
         format('EDIT %s %s %s %s %s clips=%s out=%s sound=%s now=%s err=%s',
           to_char(a.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), left(a.id::text, 8),
           a.template, a.origin, a.status, cardinality(a.source_ids),
           coalesce(round(a.out_s, 1)::text || 's', '-'), coalesce(a.sound, '-'), coalesce(a.result_life, '-'),
           coalesce(nullif(left(regexp_replace(coalesce(a.error, ''), '\s+', ' ', 'g'), 80), ''), '-')) as line
    from (select * from a order by requested_at desc limit 60) a
  union all
  select 2, 0, format('TOTAL %s %s=%s', template, status, count(*)) from a group by template, status
  union all
  select 3, 0, format('ORIGIN %s=%s', origin, count(*)) from a group by origin
  union all
  select 4, 0, format('RESULT %s=%s', coalesce(result_life, '(none)'), count(*)) from a where status = 'done' group by result_life
  union all
  select 5, 0, format('N14 %s', count(*)) from a
  union all
  select 6, 0, format('EVER total=%s last=%s', count(*),
           coalesce(to_char(max(requested_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-')) from auto_edits
) x order by part, k, line;
SQL_EDITS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  auto_edits: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: auto_edits query failed"; return; fi
  EDITS_14=$(kv "$out" N14)
  echo "  in 14 days: $EDITS_14 · ever: $(kv "$out" EVER)"
  echo "  requested id template origin status clips output sound now=result-lifecycle err[:80]:"
  e=$(show "$out" EDIT 260); if [ -n "$e" ]; then printf '%s\n' "$e" | indent; else echo "    none"; fi
  echo "  totals template status=count:"; t=$(show "$out" TOTAL); [ -z "$t" ] || printf '%s\n' "$t" | indent
  echo "  by origin:"; o=$(show "$out" ORIGIN); [ -z "$o" ] || printf '%s\n' "$o" | indent
  echo "  where finished edits are now (media lifecycle):"; rr=$(show "$out" RESULT); [ -z "$rr" ] || printf '%s\n' "$rr" | indent
  [ "$EDITS_14" != 0 ] || verdict 4 "no auto edits were even requested in 14 days (see the top-up verdicts above)"
  nf=$(printf '%s\n' "$out" | sed -n 's/^TOTAL [^ ]* failed=\([0-9]*\)$/\1/p' | awk '{ s += $1 } END { print s + 0 }')
  [ "$nf" = 0 ] || verdict 3 "$nf auto edit(s) failed in 14 days (reasons in section 5)"
  topup=$(printf '%s\n' "$out" | sed -n 's/^ORIGIN top-up=//p' | head -1)
  isnum "$EDITS_14" && [ "$EDITS_14" -gt 0 ] && [ -z "$topup" ] && verdict 4 "no top-up edits in 14 days: every edit was requested by hand"
  arch=$(printf '%s\n' "$out" | sed -n 's/^RESULT archived=//p' | head -1)
  isnum "$arch" && [ "$arch" -gt 0 ] && echo "  note: $arch finished edit(s) were discarded or replaced (archived)"
}

# -------------------------------------------------------------------------------------------- 6. Footage
section_footage() {
  echo "== 6. Footage (lifecycle 'new', not archived, not a style example, not itself an edit)"
  out=$(psql_ro <<'SQL_FOOTAGE'
with c as (
  select m.id, m.role, coalesce(m.video_type, 'untyped') as vt, coalesce(m.captured_at, m.created_at) as rec,
         exists (select 1 from media_analysis x where x.media_id = m.id and x.summary ? 'motion') as motion,
         exists (select 1 from media_analysis x
                  cross join lateral jsonb_array_elements(case when jsonb_typeof(x.summary->'vision'->'frames') = 'array' then x.summary->'vision'->'frames' else '[]'::jsonb end) f
                  where x.media_id = m.id and coalesce(f->>'exercise', '') <> '') as label,
         exists (select 1 from auto_edits a where m.id = any(a.source_ids) and a.status <> 'failed') as in_edit
    from media m
   where m.lifecycle = 'new' and m.status <> 'archived' and m.example_for is null
     and not exists (select 1 from media_edits e where e.result_media_id = m.id)
), v as (
  select case when x.summary->'vision'->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}' then (x.summary->'vision'->>'at')::timestamptz end as at
    from media_analysis x where x.summary ? 'vision'
)
select line from (
  select 1 as part, c.role || c.vt as k,
         format('CLIPS %s %s n=%s newest=%s motion=%s label=%s in_edit=%s', c.role, c.vt, count(*),
           coalesce(to_char(max(c.rec) at time zone 'UTC', 'YYYY-MM-DD'), '-'),
           count(*) filter (where c.motion), count(*) filter (where c.label), count(*) filter (where c.in_edit)) as line
    from c group by c.role, c.vt
  union all
  select 2, '', format('POOL gym=%s free=%s labelled=%s',
           count(*) filter (where vt in ('workout', 'physique')),
           count(*) filter (where vt in ('workout', 'physique') and not in_edit),
           count(*) filter (where vt in ('workout', 'physique') and not in_edit and label))
    from c
  union all
  select 3, '', format('UNTYPED_RAW %s', count(*)) from c where role = 'raw' and vt = 'untyped'
  union all
  select 4, '', format('NEWEST_ANY %s', coalesce(to_char(max(coalesce(m.captured_at, m.created_at)) at time zone 'UTC', 'YYYY-MM-DD'), '-'))
    from media m where m.example_for is null and not exists (select 1 from media_edits e where e.result_media_id = m.id)
  union all
  select 5, '', format('ADDED7D %s', count(*)) from media m
   where m.created_at > now() - interval '7 days' and m.example_for is null and not exists (select 1 from media_edits e where e.result_media_id = m.id)
  union all
  select 6, '', format('LASTLABEL %s n=%s', coalesce(to_char(max(at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-'), count(at)) from v
) x order by part, k, line;
SQL_FOOTAGE
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  footage: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: footage query failed"; return; fi
  echo "  role type n newest-recorded(UTC date) motion-measured vision-labelled used-by-an-edit:"
  cl=$(show "$out" CLIPS); if [ -n "$cl" ]; then printf '%s\n' "$cl" | indent; else echo "    none"; fi
  p=$(kv "$out" POOL)
  echo "  gym pool (typed workout/physique): $(field "$p" gym) · not yet used by an edit: $(field "$p" free) · of those with an exercise label: $(field "$p" labelled)"
  echo "  newest clip recorded (any lifecycle): $(kv "$out" NEWEST_ANY) · clips added in 7 days: $(kv "$out" ADDED7D)"
  ll=$(kv "$out" LASTLABEL)
  echo "  vision labels: last $(printf '%s' "$ll" | awk '{print $1}') · clips labelled ever: $(field "$ll" n)"
  newest=$(kv "$out" NEWEST_ANY); add=$(kv "$out" ADDED7D)
  if [ "$add" = 0 ]; then verdict 3 "no new footage in 7 days (newest clip recorded $newest): the top-up has nothing fresh to cut"; fi
  free=$(field "$p" free); lab=$(field "$p" labelled)
  isnum "$free" && [ "$free" = 0 ] && verdict 3 "no unused typed gym footage: every workout/physique clip is already in an edit, or none is typed"
  ut=$(kv "$out" UNTYPED_RAW); isnum "$ut" && [ "$ut" -gt 0 ] && verdict 3 "$ut raw clip(s) have no type: auto-pick only takes clips typed Workout or Physique (set the type in the Library)"
  if isnum "$free" && [ "$free" -gt 0 ] && [ "$lab" = 0 ]; then
    verdict 3 "no vision labels on the unused gym footage: day/split breakdowns can't be made, only gym edits${AI_EFF:+ (ANTHROPIC_API_KEY $AI_EFF)}"
  fi
}

# ---------------------------------------------------------------------------------------------- 7. Posts
section_posts() {
  echo "== 7. Posts (batch_items scheduled in the last 7 and next 7 days, UTC)"
  out=$(psql_ro <<'SQL_POSTS'
with w as (
  select bi.platform, bi.status, bi.approved_at, b.status as batch_status,
         case when bi.scheduled_for < now() then 'last7' else 'next7' end as win,
         exists (select 1 from media_edits e where e.result_media_id = bi.media_id and e.kind = 'auto') as from_edit
    from batch_items bi join batches b on b.id = bi.batch_id
   where bi.scheduled_for >= now() - interval '7 days' and bi.scheduled_for < now() + interval '7 days'
)
select line from (
  select 1 as part, win || platform || status as k, format('ITEMS %s %s %s=%s', win, platform, status, count(*)) as line
    from w group by win, platform, status
  union all
  select 2, win, format('GATE %s approved=%s draft=%s rejected=%s published=%s from_auto_edit=%s batch_not_approved=%s', win,
           count(*) filter (where status in ('approved', 'queued', 'publishing') and approved_at is not null),
           count(*) filter (where status = 'draft'),
           count(*) filter (where status = 'rejected'),
           count(*) filter (where status = 'published'),
           count(*) filter (where from_edit and status <> 'rejected'),
           count(*) filter (where status in ('approved', 'queued') and batch_status <> 'approved'))
    from w group by win
) x order by part, k, line;
SQL_POSTS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  posts: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict 2 "db unreadable: posts query failed"; return; fi
  echo "  window platform status=count:"
  it=$(show "$out" ITEMS); if [ -n "$it" ]; then printf '%s\n' "$it" | indent; else echo "    none"; fi
  echo "  approval gate:"; g=$(show "$out" GATE 200); [ -z "$g" ] || printf '%s\n' "$g" | indent
  l=$(kv "$out" "GATE last7"); n=$(kv "$out" "GATE next7")
  [ -n "$l" ] || verdict 5 "nothing was scheduled in the last 7 days"
  [ -n "$n" ] || verdict 4 "nothing is scheduled for the next 7 days"
  for win in last7 next7; do
    gl=$(kv "$out" "GATE $win"); [ -n "$gl" ] || continue
    d=$(field "$gl" draft); a=$(field "$gl" approved); bn=$(field "$gl" batch_not_approved)
    if isnum "$d" && [ "$d" -gt 0 ]; then
      verdict 4 "$d item(s) in $win are still drafts (only approved items post: approve them on the batch page)"
    fi
    isnum "$bn" && [ "$bn" -gt 0 ] && verdict 4 "$bn approved item(s) in $win sit in a batch that isn't approved (Approve all on the batch page)"
    [ "$a" != 0 ] || [ "$win" != next7 ] || verdict 4 "no approved posts in the next 7 days"
  done
  fe=$(field "$n" from_auto_edit)
  [ "$fe" != 0 ] || [ -z "$n" ] || echo "  note: none of next week's posts comes from an auto edit"
}

# ----------------------------------------------------------------------------------------- 8. Worker log
section_logs() {
  echo "== 8. Worker log (last 72 h, UTC, redacted, newest 40 matching lines)"
  if [ "$WORKER_RUNNING" != yes ]; then echo "  logs: n/a (worker not running)"; return; fi
  logs=$(dc logs --since 72h --no-color --timestamps worker </dev/null 2>/dev/null |
    sed -E 's/^[^|]*\| ?//; s/^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?Z /\1Z /')
  if [ -z "$logs" ]; then echo "  logs: n/a (no output in 72 h)"; return; fi
  cnt() { printf '%s\n' "$logs" | grep -cF -- "$1"; }
  echo "  counts: top-up lines $(cnt '[auto-edit-plan]') · edits done $(cnt '[auto-edit] done ') · edits failed $(cnt '[auto-edit] failed ') · vision skipped $(cnt '[auto-edit] vision') · vision-ai calls $(cnt 'vision-ai:') · over AI budget $(cnt 'over the monthly AI budget') · drafting paused $(cnt 'auto-drafts: paused')"
  m=$(printf '%s\n' "$logs" | grep -F -e '[auto-edit-plan]' -e 'auto-drafts' -e '[auto-edit] failed ' -e 'Auto edits are paused' \
        -e '[auto-edit] vision' -e 'over the monthly AI budget' | tail -n 40 | redact | cut -c1-240)
  if [ -n "$m" ]; then printf '%s\n' "$m" | indent | indent; else echo "    none"; fi
  lp=$(printf '%s\n' "$logs" | grep -F '[auto-edit-plan] min ' | tail -n 1)
  if [ -z "$LAST_PLAN" ] && [ -n "$lp" ]; then
    case "$lp" in
      *"· enough") verdict 2 "last top-up (log) skipped: enough edits already waiting (section 3). Approve & schedule or discard them" ;;
      *"· no-clips") verdict 3 "last top-up (log) queued nothing: no usable footage for any template (section 6)" ;;
    esac
  fi
  [ "$(cnt 'TZ_CREATOR not set: the daily top-up is not scheduled')" = 0 ] || verdict 1 "top-up not registered: the worker logged 'TZ_CREATOR not set' at startup"
  [ "$(cnt 'over the monthly AI budget')" = 0 ] || verdict 3 "vision labels stopped: the worker hit the monthly AI budget"
  [ "$(cnt 'Auto edits are paused')" = 0 ] || verdict 1 "auto edits paused (storage or ffmpeg missing in the worker; see the log lines above)"
}

print_verdict() {
  echo "== 9. VERDICT (observations, most blocking first; fix the first, then run again)"
  if [ -z "$VERDICTS" ]; then echo "  ok: nothing obviously wrong was found"; return; fi
  printf '%s' "$VERDICTS" | awk 'NF' | sort -t'|' -k1,1n -s | cut -d'|' -f2- | awk 'NF && !seen[$0]++ { print "  " ++i ". " $0 }'
}

main() {
  echo "diagnose-reels · $(date -u +%Y-%m-%dT%H:%MZ) · read-only"
  section_env_jobs
  section_settings
  section_queue
  section_sounds
  section_edits
  section_footage
  section_posts
  section_logs
  print_verdict
}

main 2>&1 | scrub_env_values
exit 0
