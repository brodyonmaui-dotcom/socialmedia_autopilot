#!/bin/sh
# Nightly: pg_dump → gzip → check → R2 (S3 API) → note the time in settings.last_backup_at (the worker raises an
# alert when that gets old). Keeps 30 daily copies via R2 lifecycle rule. One-line summary.
set -eu
set -o pipefail # the container's sh (busybox ash) knows it: a pg_dump that dies halfway must stop the script
dir=${TMPDIR:-/tmp}
rm -f "$dir"/autopilot-*.sql.gz # from a run that was cut off
ts=$(date -u +%Y%m%dT%H%M%SZ)
f=$dir/autopilot-$ts.sql.gz
step="pg_dump"
trap 'code=$?; rm -f "$f"; [ "$code" -eq 0 ] || echo "backup FAIL $ts at: $step"' EXIT
pg_dump --no-owner --format=plain | gzip -9 > "$f"
step="check (the dump is incomplete)"
gunzip -c "$f" | tail -n 10 | grep "PostgreSQL database dump complete" >/dev/null
step="upload"
AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION=auto \
  aws s3 cp "$f" "s3://$R2_BUCKET_BACKUPS/db/autopilot-$ts.sql.gz" \
  --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" --only-show-errors
step="noting the time (the upload itself worked)"
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
psql -q -v ON_ERROR_STOP=1 -c "insert into settings (key, value, updated_at) values ('last_backup_at', to_jsonb('$now'::text), now()) on conflict (key) do update set value = excluded.value, updated_at = now()"
echo "backup ok $ts $(du -h "$f" | cut -f1)"
