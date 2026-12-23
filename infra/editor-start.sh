#!/usr/bin/env bash
# Lets the app start Claude's editing session by itself (docs/runbooks/cloud-editor.md, "Start right away").
# Asks for the scheduled task's id and token, writes them to .env, restarts the web app. The token is never shown.
# Turn it off again: infra/editor-start.sh off
set -euo pipefail
cd "$(dirname "$0")"
env_file="${ENV_FILE:-../.env}"
[ -f "$env_file" ] || { echo "No settings file at $env_file"; exit 1; }
id=""; token=""
if [ "${1:-}" != "off" ]; then
  read -rp "Task id (starts with trig_): " id
  read -rsp "Token (paste it, nothing shows): " token; echo
  [[ "$id" =~ ^trig_[A-Za-z0-9]{8,64}$ ]] || { echo "That isn't a task id. Nothing was changed."; exit 1; }
  [[ "$token" =~ ^[A-Za-z0-9_-]{20,}$ ]] || { echo "That doesn't look like a token. Nothing was changed."; exit 1; }
fi
umask 077
new="$(mktemp)"
trap 'rm -f "$new"' EXIT
grep -vE '^EDITOR_START_(ID|TOKEN)=' "$env_file" > "$new" || true
[ -z "$id" ] || printf '\nEDITOR_START_ID=%s\nEDITOR_START_TOKEN=%s\n' "$id" "$token" >> "$new"
cat "$new" > "$env_file" # same file, same rights
[ -n "${ENV_FILE:-}" ] || docker compose up -d web
if [ -n "$id" ]; then echo "Done. The app can start Claude now."; else echo "Off. The hourly runs go on."; fi
