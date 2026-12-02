#!/usr/bin/env bash
# "Why do my TikTok posts stall" diagnosis on the VPS:  ./infra/diagnose-tiktok.sh </dev/null   (from any directory)
# Runbook: docs/runbooks/tiktok-reach.md. Paste the whole output into the chat.
#
# STRICTLY READ-ONLY, same rules as infra/diagnose-content.sh: `docker compose exec` with SELECTs in a read-only
# UTC transaction. It changes no container, file, row or job and never calls TikTok or Zernio. Output carries counts,
# short ids, UTC times, captions cut to 40 characters; platform post ids are shortened to their last 12 characters;
# no URLs, tokens, emails, IPs, zone or places. Everything goes through redact() and the env-value scrub at the end.
#
# Every SQL query is a heredoc <<'SQL_*' so scripts/__tests__/diagnose-tiktok.test.ts can run the same text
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

check_db() {
  ps=$(dc ps --all </dev/null --format '{{.Service}} {{.State}}' 2>/dev/null) || ps=""
  printf '%s\n' "$ps" | awk '$1 == "db" && $2 == "running" { f = 1 } END { exit !f }' && DB_RUNNING=yes
  if [ -z "$ps" ]; then echo "  docker compose ps: n/a (run from the VPS)"; verdict "containers: docker compose ps gave nothing (is the stack up? run from the VPS)"; fi
}

# ------------------------------------------------------------------------------------------ 1. Posts
section_posts() {
  echo "== 1. TikTok posts the app published (newest 30; time = scheduled UTC; views and For You % from the latest stored snapshot)"
  check_db
  out=$(psql_ro <<'SQL_POSTS'
with p as (
  select bi.id, bi.scheduled_for, bi.platform_post_id, bi.media_id, bi.caption,
         (select pm.metrics from post_metrics pm where pm.batch_item_id = bi.id order by pm.captured_at desc limit 1) as metrics
    from batch_items bi where bi.platform = 'tiktok' and bi.status = 'published'
)
select line from (
  select 1 as part, null::timestamptz as k, format('TOTAL %s first=%s last=%s', count(*),
           coalesce(to_char(min(scheduled_for) at time zone 'UTC', 'YYYY-MM-DD'), '-'),
           coalesce(to_char(max(scheduled_for) at time zone 'UTC', 'YYYY-MM-DD'), '-')) as line from p
  union all
  select 2, scheduled_for,
         format('POST %s %s id=%s tt=%s views=%s foryou=%s cap="%s"',
           to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD HH24:MI'), left(id::text, 8),
           left(media_id::text, 8),
           case when platform_post_id is null then '-' when length(platform_post_id) > 23 then '…' || right(platform_post_id, 12) else platform_post_id end,
           coalesce(metrics->>'views', '-'),
           case when metrics ? 'forYouShare' then round((metrics->>'forYouShare')::numeric * 100) || '%' else '-' end,
           left(regexp_replace(caption, '\s+', ' ', 'g'), 40))
    from (select * from p order by scheduled_for desc limit 30) r
) x
order by part, k desc nulls last, line;
SQL_POSTS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  posts: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: posts query failed"; return; fi
  echo "  published on TikTok: $(count_of "$out" TOTAL)"
  echo "  time item clip platform-post-id views for-you% caption[:40] (foryou '-' = not reported: developer-app connection or under 24-48 h old):"
  show "$out" POST 240
  nrep=$(printf '%s\n' "$out" | grep -c '^POST .* foryou=[0-9]')
  nall=$(printf '%s\n' "$out" | grep -c '^POST ')
  if [ "$nall" -gt 0 ] && [ "$nrep" = 0 ]; then verdict "posts: no For You % stored for any of the newest $nall posts (needs the TikTok for Business connection; see the runbook)"; fi
  low=$(printf '%s\n' "$out" | sed -n 's/^POST .* foryou=\([0-9]*\)%.*/\1/p' | awk '$1 < 5' | wc -l | tr -d ' ')
  [ "$low" = 0 ] || verdict "posts: $low of the newest 30 have a For You share under 5 % (no For You reach; see the runbook)"
}

# ------------------------------------------------------------------------------------ 2. Same video twice
section_families() {
  echo "== 2. Same video posted more than once on TikTok (not rejected; lineage = touch-up / Studio copies of one clip, fingerprint = same picture)"
  out=$(psql_ro <<'SQL_FAMILIES'
with recursive root as (
  select m.id, m.id as root_id from media m where m.derived_from is null
  union all
  select c.id, r.root_id from media c join root r on c.derived_from = r.id
), items as (
  select bi.id, bi.status, bi.scheduled_for, bi.platform_post_id, bi.media_id,
         coalesce(r.root_id, bi.media_id) as root_id, m.fingerprint
    from batch_items bi
    join media m on m.id = bi.media_id
    left join root r on r.id = bi.media_id
   where bi.platform = 'tiktok' and bi.status in ('published', 'approved', 'queued', 'publishing', 'unknown')
), lin as (
  select 'LINEAGE' as kind, left(root_id::text, 8) as fam, count(*) as n, count(distinct media_id) as clips,
         string_agg(to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD') || ':' || status || ':' ||
           case when platform_post_id is null then '-' when length(platform_post_id) > 23 then '…' || right(platform_post_id, 12) else platform_post_id end,
           ' ' order by scheduled_for) as detail
    from items group by root_id having count(*) > 1
), fp as (
  select 'FINGERPRINT' as kind, left(fingerprint, 8) as fam, count(*) as n, count(distinct media_id) as clips,
         string_agg(to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD') || ':' || status || ':' ||
           case when platform_post_id is null then '-' when length(platform_post_id) > 23 then '…' || right(platform_post_id, 12) else platform_post_id end,
           ' ' order by scheduled_for) as detail
    from items where fingerprint is not null group by fingerprint having count(*) > 1
)
select line from (
  select 1 as part, -n as o, format('FAMILY %s %s posts=%s clips=%s %s', kind, fam, n, clips, detail) as line from lin
  union all
  select 2, -n, format('FAMILY %s %s posts=%s clips=%s %s', kind, fam, n, clips, detail) from fp
) x
order by part, o, line
limit 40;
SQL_FAMILIES
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  families: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: families query failed"; return; fi
  fam=$(show "$out" FAMILY 300)
  if [ -z "$fam" ]; then echo "  none found"; else
    echo "  kind family(8) posts clips date:status:platform-post-id ... (delete in the TikTok app only if you decide to; the app never deletes):"
    printf '%s\n' "$fam" | indent
    nf=$(printf '%s\n' "$out" | grep -c '^FAMILY ')
    verdict "families: $nf same-video group(s) posted more than once on TikTok (TikTok may treat repeats as unoriginal; see the runbook decision)"
  fi
}

# --------------------------------------------------------------------------------------- 3. Posts per day
section_perday() {
  echo "== 3. Posts per day, last 30 days (UTC; published + still planned, not rejected)"
  out=$(psql_ro <<'SQL_PERDAY'
select line from (
  select to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD') as d,
         format('DAY %s published=%s planned=%s', to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD'),
           count(*) filter (where status = 'published'),
           count(*) filter (where status in ('approved', 'queued', 'publishing', 'unknown'))) as line
    from batch_items
   where platform = 'tiktok' and status in ('published', 'approved', 'queued', 'publishing', 'unknown')
     and scheduled_for >= now() - interval '30 days' and scheduled_for < now() + interval '2 days'
   group by 1
) x
order by d desc;
SQL_PERDAY
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  per day: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: per-day query failed"; return; fi
  days=$(show "$out" DAY)
  if [ -z "$days" ]; then echo "  no TikTok posts in the last 30 days"; else printf '%s\n' "$days"; fi
  burst=$(printf '%s\n' "$out" | sed -n 's/^DAY [^ ]* published=\([0-9]*\) planned=\([0-9]*\)$/\1 \2/p' | awk '$1 + $2 > 2' | wc -l | tr -d ' ')
  [ "$burst" = 0 ] || verdict "cadence: $burst day(s) in the last 30 had more than 2 TikTok posts (the new default cap is 2 a day; Zernio plans 1-2)"
}

# --------------------------------------------------------------------------------------- 4. Hashtags
section_hashtags() {
  echo "== 4. Caption hashtag counts (published TikTok posts, last 30 days; the voice guide says 3-5)"
  out=$(psql_ro <<'SQL_HASHTAGS'
with c as (
  select (select count(*) from regexp_matches(caption, '#[[:alnum:]_]+', 'g')) as tags
    from batch_items
   where platform = 'tiktok' and status = 'published' and scheduled_for >= now() - interval '30 days'
)
select line from (
  select tags as o, format('TAGS %s=%s posts', tags, count(*)) as line from c group by tags
) x
order by o;
SQL_HASHTAGS
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  hashtags: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: hashtag query failed"; return; fi
  t=$(show "$out" TAGS)
  if [ -z "$t" ]; then echo "  no published TikTok posts in the last 30 days"; else echo "  hashtags=posts:"; printf '%s\n' "$t"; fi
  out_of_range=$(printf '%s\n' "$out" | sed -n 's/^TAGS \([0-9]*\)=.*/\1/p' | awk '$1 < 3 || $1 > 5' | wc -l | tr -d ' ')
  [ "$out_of_range" = 0 ] || verdict "hashtags: some posts have fewer than 3 or more than 5 hashtags (see the counts above)"
}

# --------------------------------------------------------------------------------------------- 5. For You
section_foryou() {
  echo "== 5. For You share (stored from Zernio impressionSources; Business-app connections only)"
  out=$(psql_ro <<'SQL_FORYOU'
with l as (
  select bi.id, bi.scheduled_for,
         (select pm.metrics from post_metrics pm where pm.batch_item_id = bi.id order by pm.captured_at desc limit 1) as metrics
    from batch_items bi where bi.platform = 'tiktok' and bi.status = 'published'
), r as (
  select scheduled_for, (metrics->>'forYouShare')::numeric as fy from l where metrics ? 'forYouShare'
)
select line from (
  select 1 as part, format('STORED %s of %s published posts have a For You share', (select count(*) from r), (select count(*) from l)) as line
  union all
  select 2, format('AVG %s%% median %s%% under5pct=%s',
           coalesce(round(avg(fy) * 100)::text, '-'),
           coalesce(round((percentile_cont(0.5) within group (order by fy)) * 100)::text, '-'),
           count(*) filter (where fy < 0.05)) from r
  union all
  select 3, format('LATEST %s %s%%', to_char(scheduled_for at time zone 'UTC', 'YYYY-MM-DD'), round(fy * 100))
    from (select * from r order by scheduled_for desc limit 5) n
) x
order by part, line;
SQL_FORYOU
)
  rc=$?
  if [ $rc -ne 0 ]; then echo "  for you: n/a ($(first_err "$out"))"; [ "$DB_RUNNING" = yes ] && verdict "db unreadable: For You query failed"; return; fi
  show "$out" STORED
  show "$out" AVG
  echo "  newest 5 with a share:"; l=$(show "$out" LATEST); if [ -n "$l" ]; then printf '%s\n' "$l" | indent; else echo "    none"; fi
}

print_verdict() {
  echo "== VERDICT (observations; fix or ignore in order)"
  if [ -z "$VERDICTS" ]; then echo "  ok: nothing obviously wrong was found"; return; fi
  printf '%s' "$VERDICTS" | awk 'NF { print "  " ++i ". " $0 }'
}

main() {
  echo "diagnose-tiktok · $(date -u +%Y-%m-%dT%H:%MZ) · read-only"
  section_posts
  section_families
  section_perday
  section_hashtags
  section_foryou
  print_verdict
}

main 2>&1 | scrub_env_values
exit 0
