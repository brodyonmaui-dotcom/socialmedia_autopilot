#!/usr/bin/env bash
# Run a probe on the VPS inside a throwaway Node container:  ./infra/probe.sh ig [--creator=name]
set -euo pipefail
cd "$(dirname "$0")/.."
# F28 Instagram catch-up (docs/runbooks/catchup.md): these need ffmpeg, the database and R2, so they run in the worker
# image (same code and .env; rebuild it after a pull: cd infra && docker compose up -d --build):
#   ./infra/probe.sh ig-media                                 read-only probe gate (one temp download, nothing stored)
#   ./infra/probe.sh catchup --plan [--since YYYY-MM-DD]      read-only plan table
#   ./infra/probe.sh catchup --apply [--max N]                drafts only; refuses until settings.ig_catchup_probe_ok = true
case "${1:-}" in
  ig-media) cd infra && exec docker compose run --rm --no-deps -T worker pnpm -s catchup ig-media ;;
  catchup) shift; cd infra && exec docker compose run --rm --no-deps -T worker pnpm -s catchup "$@" ;;
esac
docker run --rm -it -v "$PWD":/app -w /app --env-file .env -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 node:22-alpine \
  sh -c "corepack enable >/dev/null 2>&1 && pnpm install --frozen-lockfile --silent && pnpm -s probe:$*"
