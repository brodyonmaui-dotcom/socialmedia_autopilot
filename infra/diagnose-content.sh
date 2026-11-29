#!/usr/bin/env bash
# "What is in the library and how is it used" diagnosis on the VPS:  ./infra/diagnose-content.sh </dev/null   (from any directory)
# Runbook: docs/runbooks/not-posting.md ("Diagnose content"). Paste the whole output into the chat.
#
# STRICTLY READ-ONLY, same rules as infra/diagnose-week.sh / diagnose-replies.sh: `docker compose exec` with
# SELECTs in a read-only UTC transaction. It changes no container, file, row or job. Output carries counts, short
# ids, clip names as BASENAMES only (never a path), captions cut to 40-50 characters, UTC times; no URLs, tokens,
# emails, IPs, zone or places. Everything goes through redact() and the env-value scrub at the end.
#
# Every SQL query is a heredoc <<'SQL_*' so scripts/__tests__/diagnose-content.test.ts can run the same text
# against the scratch DB. Each section survives the failure of the others (no `set -e`); exit 0 always.

export LC_ALL=C TZ=UTC
HERE=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || HERE=$(dirname "$0")
ROOT=$(cd "$HERE/.." 2>/dev/null && pwd) || ROOT="$HERE/.."
ENV_FILE="$ROOT/.env"

VERDICTS=""
verdict() { VERDICTS="${VERDICTS}${1}
"; }

tmo() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
dc() { (cd "$ROOT/infra" 2>/dev/null && tmo 60 docker compose "$@"); }
# Every dc call that sends no SQL must read /dev/null (see diagnose-replies.sh). SQL on stdin, one text column per line.
psql_ro() {
  dc exec -T -e PGOPTIONS='-c default_transaction_read_only=on -c TimeZone=UTC' db \
    psql -U autopilot -d autopilot -tAq -v ON_ERROR_STOP=1 2>&1
}
indent() { sed 's/^/  /'; }
first_err() { printf '%s\n' "$1" | head -1 | redact | cut -c1-160; }

# Untrusted text (clip names, captions, error messages) goes through this before it is printed.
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

# Last net over the whole output: any env-file value (and URL host, TZ city, PRIVACY_BLOCKLIST term) -> <NAME>.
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

DB_RUNNING=no
count_of() { printf '%s\n' "$1" | sed -n "s/^$2 //p" | head -1; }
# Prints query output lines with the given tag prefix ("TAG ") stripped, redacted and cut.
show() { printf '%s\n' "$1" | sed -n "s/^$2 //p" | redact | cut -c1-"${3:-200}" | indent; }

# ---------------------------------------------------------------------------------------------- 1. Library
section_library() {
  echo "== 1. Library (media rows; sizes only exist for browser uploads)"
  ps=$(dc ps --all </dev/null --format '{{.Service}} {{.State}}' 2>/dev/null) || ps=""
  printf '%s\n' "$ps" | awk '$1 == "db" && $2 == "running" { f = 1 } END { exit !f }' && DB_RUNNING=yes
  if [ -z "$ps" ]; then echo "  docker compose ps: n/a (run from the VPS)"; verdict "containers: docker compose ps gave nothing (is the stack up? run from the VPS)"; fi
  out=$(psql_ro <<'SQL_LIBRARY'
with m as (
  select m.id, m.status, m.pillar, m.folder, m.fingerprint, m.created_at,
         case when m.derived_from is not null then 'fix-derived'
              when exists (select 1 from media_edits e where e.result_media_id = m.id) then 'reel-or-studio'
              when exists (select 1 from uploads u where u.media_id = m.id) then 'upload'
              else 'laptop-ingest-or-other' end as source
    from media m
)
select line from (
  select 1 as part, 0 as n, format('TOTAL %s', count(*)) as line from m
  union all
  select 2, -count(*), format('STATUS %s=%s', status, count(*)) from m group by status
  union all
  select 3, -count(*), format('PILLAR %s=%s', coalesce(pillar, '(null)'), count(*)) from m group by pillar
  union all
  select 4, -f.c, format('FOLDER %s=%s', coalesce(left(regexp_replace(f.folder, '\s+', ' ', 'g'), 30), '(null)'), f.c)
    from (select folder, count(*) as c from m group by folder order by count(*) desc, folder limit 20) f
  union all
  select 5, -count(*), format('SOURCE %s=%s', source, count(*)) from m group by source
  union all
  select 6, 0, format('FINGERPRINT with=%s without=%s', count(*) filter (where fingerprint is not null), count(*) filter (where fingerprint is null)) from m
  union all
  select 7, 0, format('BYTES upload-sized-clips=%s total_mb=%s (media has no size column; uploads.size_bytes of linked clips)',
           count(*), coalesce(round(sum(u.size_bytes) / 1048576.0, 1), 0))
    from (select distinct on (media_id) media_id, size_bytes from uploads where media_id is not null order by media_id, created_at desc) u
  union all
  select 8, 0, format('RANGE oldest=%s newest=%s',
           coalesce(to_char(min(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-'),
           coalesce(to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-')) from m
) x
order by part, n, line;
SQL_LIBRARY
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  library: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: library query failed"; return; fi
  echo "  media rows: $(count_of "$out" TOTAL)"
  echo "  by status:";   show "$out" STATUS | indent
  echo "  by pillar:";   show "$out" PILLAR | indent
  echo "  by folder (top 20):"; show "$out" FOLDER 80 | indent
  echo "  by source (derived_from / media_edits / uploads; the rest = laptop ingest or older):"; show "$out" SOURCE | indent
  echo "  fingerprint:"; show "$out" FINGERPRINT | indent
  show "$out" BYTES 160
  show "$out" RANGE
  nf=$(printf '%s\n' "$out" | sed -n 's/^FINGERPRINT with=[0-9]* without=//p' | head -1)
  case "$nf" in ''|0|*[!0-9]*) ;; *) verdict "library: $nf clip(s) without a fingerprint (the duplicate guard can't compare them; the worker's media-fingerprint tick backfills)" ;; esac
  np=$(printf '%s\n' "$out" | sed -n 's/^PILLAR (null)=//p' | head -1)
  case "$np" in ''|0|*[!0-9]*) ;; *) verdict "library: $np clip(s) have no pillar (daily/weekly picking and caption groups may skip or mis-group them)" ;; esac
}

# ------------------------------------------------------------------------------------------------ 2. Usage
section_usage() {
  echo "== 2. Usage (non-rejected batch_items per media; published / scheduled=approved,queued,publishing / drafted=draft)"
  out=$(psql_ro <<'SQL_USAGE'
with u as (
  select bi.media_id, bi.platform, bi.status, bi.scheduled_for
    from batch_items bi where bi.status <> 'rejected'
), per as (
  select media_id,
         count(*) as n,
         count(distinct platform) as plats,
         max(scheduled_for) as last_sched
    from u group by media_id
)
select line from (
  select 1 as part, 0::bigint as n, format('PLAT %s published=%s scheduled=%s drafted=%s other=%s', platform,
           count(distinct media_id) filter (where status = 'published'),
           count(distinct media_id) filter (where status in ('approved', 'queued', 'publishing')),
           count(distinct media_id) filter (where status = 'draft'),
           count(distinct media_id) filter (where status in ('failed', 'unknown'))) as line
    from u group by platform
  union all
  select 2, 0, format('NEVER_USED %s of %s', (select count(*) from media m where not exists (select 1 from u where u.media_id = m.id)), (select count(*) from media))
  union all
  select 3, 0, format('MULTI_PLATFORM %s', count(*)) from per where plats >= 2
  union all
  select 4, -p.n, format('TOP %s %s pillar=%s total=%s ig=%s yt=%s tt=%s sc=%s last=%s',
           left(m.id::text, 8),
           left(coalesce(nullif(regexp_replace(coalesce(m.source_path, ''), '^.*[\\/]', ''), ''), '(no name)'), 40),
           coalesce(m.pillar, '-'), p.n,
           (select count(*) from u where u.media_id = m.id and u.platform = 'instagram'),
           (select count(*) from u where u.media_id = m.id and u.platform = 'youtube'),
           (select count(*) from u where u.media_id = m.id and u.platform = 'tiktok'),
           (select count(*) from u where u.media_id = m.id and u.platform = 'snapchat'),
           coalesce(to_char(p.last_sched at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), '-'))
    from (select * from per order by n desc, last_sched desc nulls last limit 15) p
    join media m on m.id = p.media_id
) x
order by part, n, line;
SQL_USAGE
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  usage: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: usage query failed"; return; fi
  echo "  per platform (distinct media):"; show "$out" PLAT | indent
  echo "  never used: $(count_of "$out" NEVER_USED) · used on 2+ platforms: $(count_of "$out" MULTI_PLATFORM)"
  echo "  top 15 most-reused (id name pillar total per-platform last scheduled):"; show "$out" TOP 220 | indent
  top=$(printf '%s\n' "$out" | sed -n 's/^TOP [^ ]* .* total=\([0-9]*\) .*/\1/p' | head -1)
  case "$top" in ''|*[!0-9]*) ;; *) [ "$top" -lt 4 ] || verdict "usage: one clip has $top non-rejected posts (heavy reuse; see the TOP list)" ;; esac
}

# ---------------------------------------------------------------------------------------------- 3. Upcoming
section_upcoming() {
  echo "== 3. Upcoming (next 14 days, non-rejected, UTC; 'elsewhere' = other non-rejected posts of the same clip since 90 days ago)"
  out=$(psql_ro <<'SQL_UPCOMING'
with b as (
  select bi.id, bi.platform, bi.status, bi.scheduled_for, bi.media_id, bi.caption, bi.origin, bi.ingest_key
    from batch_items bi
   where bi.status <> 'rejected' and bi.scheduled_for >= now() and bi.scheduled_for < now() + interval '14 days'
)
select line from (
  select 1 as part, b.scheduled_for as k,
         format('ITEM %s %s %s %s %s [%s] job=%s elsewhere=%s cap="%s"',
           to_char(b.scheduled_for at time zone 'UTC', 'YYYY-MM-DD HH24:MI'),
           b.platform, b.status, left(b.id::text, 8),
           left(coalesce(nullif(regexp_replace(coalesce(m.source_path, ''), '^.*[\\/]', ''), ''), '(no name)'), 36),
           coalesce(m.pillar, '-'),
           coalesce(b.origin, '-') || '/' ||
             case when b.ingest_key is null then '-'
                  when b.ingest_key ~ '^(reel|daily|weekly|auto|library):' then split_part(b.ingest_key, ':', 1)
                  else 'key' end,
           (select count(*) from batch_items o
             where o.media_id = b.media_id and o.id <> b.id and o.status <> 'rejected'
               and o.scheduled_for >= now() - interval '90 days'),
           left(regexp_replace(b.caption, '\s+', ' ', 'g'), 50)) as line
    from b join media m on m.id = b.media_id
  union all
  select 2, null::timestamptz, format('DAYCOUNT %s=%s', to_char(b.scheduled_for at time zone 'UTC', 'YYYY-MM-DD'), count(*))
    from b group by 2, to_char(b.scheduled_for at time zone 'UTC', 'YYYY-MM-DD')
) x
order by part, k nulls last, line;
SQL_UPCOMING
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  upcoming: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: upcoming query failed"; return; fi
  items=$(printf '%s\n' "$out" | sed -n 's/^ITEM //p')
  if [ -z "$items" ]; then echo "  nothing scheduled in the next 14 days"; verdict "upcoming: nothing scheduled in the next 14 days"; else
    echo "  day time platform status id name [pillar] job=origin/key-kind elsewhere caption[:50] (job '-/-' = not recorded)"
    printf '%s\n' "$items" | redact | cut -c1-260 | indent
    rep=$(printf '%s\n' "$items" | grep -vc 'elsewhere=0 ')
    [ "$rep" = 0 ] || echo "  items whose clip also appears elsewhere in the last 90 days: $rep of $(printf '%s\n' "$items" | grep -c .)"
  fi
}

# ------------------------------------------------------------------------------------------ 4. account_posts
section_account_posts() {
  echo "== 4. account_posts (posts seen on the accounts; linked = matched to a batch item)"
  out=$(psql_ro <<'SQL_ACCOUNT_POSTS'
select line from (
  select 1 as part, null::timestamptz as k,
         format('COUNT %s total=%s linked=%s unlinked=%s', platform, count(*),
           count(*) filter (where batch_item_id is not null), count(*) filter (where batch_item_id is null)) as line
    from account_posts group by platform
  union all
  select 2, published_at,
         format('UNLINKED %s %s dur=%s cap="%s"', platform,
           to_char(published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'),
           coalesce(round(duration_s, 1)::text, '-'),
           left(regexp_replace(coalesce(caption, ''), '\s+', ' ', 'g'), 40))
    from (select * from account_posts where batch_item_id is null order by published_at desc limit 10) u
) x
order by part, k desc nulls last, line;
SQL_ACCOUNT_POSTS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  account_posts: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: account_posts query failed"; return; fi
  echo "  per platform:"; show "$out" COUNT | indent
  echo "  newest 10 unlinked (platform published duration caption[:40]):"
  un=$(show "$out" UNLINKED 200); if [ -n "$un" ]; then printf '%s\n' "$un" | indent; else echo "    none"; fi
}

# --------------------------------------------------------------------------------------------- 5. Uploads
section_uploads() {
  echo "== 5. Uploads (last 30; the 'uploaded' moment is not stored: updated_at is overwritten when processing starts, so total = created to finished)"
  out=$(psql_ro <<'SQL_UPLOADS'
with last30 as (
  select * from uploads order by created_at desc limit 30
), t as (
  select *, extract(epoch from (finished_at - created_at)) as total_s
    from last30
)
select line from (
  select 1 as part, created_at as k,
         format('ROW %s %s mb=%s total_s=%s since_update_s=%s err=%s',
           left(id::text, 8), status, round(size_bytes / 1048576.0, 1),
           coalesce(round(total_s)::text, '-'),
           round(extract(epoch from (now() - updated_at))),
           coalesce(nullif(left(regexp_replace(error, '\s+', ' ', 'g'), 40), ''), '-')) as line
    from t
  union all
  select 2, null::timestamptz,
         format('AVG n=%s done=%s avg_mb=%s avg_total_s=%s mb_per_s=%s',
           count(*), count(*) filter (where status = 'done'),
           coalesce(round(avg(size_bytes) / 1048576.0, 1)::text, '-'),
           coalesce(round(avg(total_s) filter (where status = 'done'))::text, '-'),
           coalesce(round((sum(size_bytes) filter (where status = 'done' and total_s > 0) / 1048576.0
                           / nullif(sum(total_s) filter (where status = 'done' and total_s > 0), 0))::numeric, 2)::text, '-'))
    from t
  union all
  select 3, null, format('STATUS %s=%s', status, count(*)) from uploads group by status
) x
order by part, k desc nulls last, line;
SQL_UPLOADS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  uploads: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: uploads query failed"; return; fi
  echo "  id status size total(created->finished) seconds-since-last-update error[:40] (newest 30):"; show "$out" ROW 200
  echo "  averages (last 30; MB/s = done MB / done seconds, includes worker processing):"; show "$out" AVG
  echo "  all uploads by status:"; show "$out" STATUS | indent
  stuck=$(printf '%s\n' "$out" | grep -E '^ROW [^ ]+ (uploading|uploaded|processing) ' | sed -n 's/.*since_update_s=\([0-9]*\).*/\1/p' | awk '$1 > 3600' | wc -l | tr -d ' ')
  [ "$stuck" = 0 ] || verdict "uploads: $stuck of the last 30 sit in uploading/uploaded/processing for over an hour (uploads runbook)"
  nfail=$(printf '%s\n' "$out" | grep -c -E '^ROW [^ ]+ failed ')
  [ "$nfail" = 0 ] || verdict "uploads: $nfail of the last 30 failed (see the error classes above)"
}

# ---------------------------------------------------------------------------------------------- 6. Worker
section_worker() {
  echo "== 6. Worker (pg-boss 24 h, alerts)"
  out=$(psql_ro <<'SQL_WORKER'
with t as (
  select name, state::text as state, created_on, completed_on, output from pgboss.job
  union all
  select name, state::text, created_on, completed_on, output from pgboss.archive
), r as (
  select * from t where coalesce(completed_on, created_on) > now() - interval '24 hours'
)
select line from (
  select 1 as part, r.name as k, format('QUEUE %s %s=%s', r.name, r.state, count(*)) as line from r group by r.name, r.state
  union all
  select 2, r.name, format('FAILEDBY %s=%s', r.name, count(*)) from r where r.state = 'failed' group by r.name
  union all
  select 3, null, format('ACTIVE_DEPTH %s created=%s retry=%s active=%s',
           name, count(*) filter (where state = 'created'), count(*) filter (where state = 'retry'), count(*) filter (where state = 'active'))
    from pgboss.job where state in ('created', 'retry', 'active') group by name
) x
order by part, k nulls last, line;
SQL_WORKER
)
  rc=$?
  if [ $rc -ne 0 ]; then
    echo "  pgboss: unreadable ($(first_err "$out"))"
    [ "$DB_RUNNING" = yes ] && verdict "pgboss unreadable: the job tables could not be read (worker never started against this DB?)"
  else
    echo "  jobs by queue and state, last 24 h:"; show "$out" QUEUE | indent
    echo "  queue depth now (created/retry/active):"; d=$(show "$out" ACTIVE_DEPTH); if [ -n "$d" ]; then printf '%s\n' "$d" | indent; else echo "    empty"; fi
    echo "  failed jobs by name (24 h):"; f=$(show "$out" FAILEDBY); if [ -n "$f" ]; then printf '%s\n' "$f" | indent; verdict "worker: failed jobs in the last 24 h (see FAILED by name)"; else echo "    none"; fi
  fi
  aout=$(psql_ro <<'SQL_ALERTS'
select line from (
  select 1 as part, null::timestamptz as k, format('OPEN %s=%s', kind, count(*)) as line
    from alerts where acknowledged_at is null group by kind
  union all
  select 2, created_at,
         format('DUP %s %s %s ack=%s %s', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"'), platform, left(coalesce(batch_item_id::text, '-'), 8),
           case when acknowledged_at is null then 'no' else 'yes' end, left(regexp_replace(message, '\s+', ' ', 'g'), 100))
    from (select * from alerts where kind = 'duplicate-held' order by created_at desc limit 10) d
) x
order by part, k desc nulls last, line;
SQL_ALERTS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  alerts: n/a ($(first_err "$aout"))"; return; fi
  echo "  open alerts by kind:"; o=$(show "$aout" OPEN); if [ -n "$o" ]; then printf '%s\n' "$o" | indent; else echo "    none"; fi
  echo "  last 10 duplicate-held alerts (time platform item acked message[:100]):"; dd=$(show "$aout" DUP 220); if [ -n "$dd" ]; then printf '%s\n' "$dd" | indent; else echo "    none"; fi
  no=$(printf '%s\n' "$aout" | grep -c '^OPEN ')
  [ "$no" = 0 ] || verdict "alerts: $no kind(s) with open alerts (list above)"
}

# -------------------------------------------------------------------------------------------- 7. Settings
section_settings() {
  echo "== 7. Settings (keys of interest; booleans and small numbers only; secrets are never read)"
  out=$(psql_ro <<'SQL_SETTINGS'
select line from (
  select 1 as part, s.key as k,
         format('SET %s=%s', s.key, case when jsonb_typeof(s.value) in ('boolean', 'number') then s.value::text else '(' || jsonb_typeof(s.value) || ')' end) as line
    from settings s
   where s.key in ('instagram_daily_min', 'touchup_autofix', 'ig_trial_reels', 'trial_reels_min_followers', 'trial_reels_alerted')
  union all
  select 2, s.key || '.' || e.key,
         format('ENGAGEMENT %s=%s', e.key,
           case when jsonb_typeof(e.value) = 'boolean' or (jsonb_typeof(e.value) = 'number' and e.value::text ~ '^[0-9]{1,4}$') then e.value::text
                when jsonb_typeof(e.value) = 'object' then (select string_agg(m.key || ':' || case when jsonb_typeof(m.value) = 'string' then left(m.value #>> '{}', 12) else jsonb_typeof(m.value) end, ',' order by m.key) from jsonb_each(e.value) m)
                when jsonb_typeof(e.value) = 'string' then left(e.value #>> '{}', 12)
                else '(' || jsonb_typeof(e.value) || ')' end)
    from settings s, jsonb_each(s.value - 'pools') e
   where s.key = 'engagement' and e.key !~* 'token|secret|key|password|reason'
  union all
  select 3, 'cadence', 'CADENCE keys=' || coalesce((select string_agg(e.key, ',' order by e.key) from settings s, jsonb_object_keys(s.value) e(key) where s.key = 'cadence' and jsonb_typeof(s.value) = 'object'), '(none)')
) x
order by part, k;
SQL_SETTINGS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  settings: n/a ($(first_err "$out"))"; return; fi
  for k in instagram_daily_min touchup_autofix ig_trial_reels trial_reels_min_followers; do
    v=$(printf '%s\n' "$out" | sed -n "s/^SET $k=//p" | head -1)
    echo "  $k: ${v:-not set (code default)}"
  done
  echo "  engagement (modes per platform / small values):"; show "$out" ENGAGEMENT 160 | indent
  show "$out" CADENCE
  return 0
}

print_verdict() {
  echo "== VERDICT (observations; fix or ignore in order)"
  if [ -z "$VERDICTS" ]; then echo "  ok: nothing obviously wrong was found"; return; fi
  printf '%s' "$VERDICTS" | awk 'NF { print "  " ++i ". " $0 }'
}

main() {
  echo "diagnose-content · $(date -u +%Y-%m-%dT%H:%MZ) · read-only"
  section_library
  section_usage
  section_upcoming
  section_account_posts
  section_uploads
  section_worker
  section_settings
  print_verdict
}

main 2>&1 | scrub_env_values
exit 0
