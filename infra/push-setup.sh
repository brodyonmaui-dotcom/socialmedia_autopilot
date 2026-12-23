#!/usr/bin/env bash
# Phone notifications, the one server step:  ./infra/push-setup.sh   (on the VPS, from any directory)
# Runbook: docs/runbooks/alerts-push.md.
#
# Makes the key pair this server signs its notifications with and adds the VAPID_* lines to .env. They count from the
# next `docker compose up -d`. Safe to run again: with all three set it changes nothing (a new pair would silently cut
# off every phone that already said yes). It only ever ADDS lines at the end of .env (in an env_file the last line of a
# name wins, so empty ones further up don't matter), and it never prints a key.
#
# Meant to sit in the middle of a deploy line, so a problem here never stops the deploy: it always exits 0 and says
# "NOT SET UP" with the reason.
set -u
export LC_ALL=C
ROOT=$(cd "$(dirname "$0")/.." && pwd) || exit 0
ENV_FILE="$ROOT/.env"

say() { printf 'notifications: %s\n' "$1"; }
stop() {
  say "NOT SET UP. $1"
  exit 0
}

[ -f "$ENV_FILE" ] && [ -w "$ENV_FILE" ] || stop "The settings file isn't there, or can't be written to by this login."

# The last value of a name, without quotes. Used for "is it set" and for DOMAIN; never printed.
value() { sed -n "s/^[[:space:]]*$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/[[:space:]]*$//' -e "s/^\"\(.*\)\"\$/\1/" -e "s/^'\(.*\)'\$/\1/"; }

PUB=$(value VAPID_PUBLIC_KEY)
PRIV=$(value VAPID_PRIVATE_KEY)
SUBJECT=$(value VAPID_SUBJECT)
if [ -n "$PUB" ] && [ -n "$PRIV" ] && [ -n "$SUBJECT" ]; then
  say "already set up on the server. Nothing changed."
  exit 0
fi

ADD=""
if [ -z "$PUB" ] || [ -z "$PRIV" ]; then
  # Half a pair never worked, so a new pair can't cut anyone off. Same maths as `web-push generate-vapid-keys`.
  JS='const c=require("crypto").createECDH("prime256v1");c.generateKeys();const k=c.getPrivateKey();const b=(x)=>x.toString("base64url");console.log(b(c.getPublicKey())+" "+b(Buffer.concat([Buffer.alloc(32-k.length),k])))'
  PAIR=$(cd "$ROOT/infra" && { docker compose exec -T worker node -e "$JS" </dev/null 2>/dev/null || docker compose run --rm --no-deps -T worker node -e "$JS" </dev/null 2>/dev/null; } | tr -d '\r' | tail -n 1)
  printf '%s' "$PAIR" | grep -Eq '^[A-Za-z0-9_-]{87} [A-Za-z0-9_-]{43}$' || stop "The keys couldn't be made (is Docker running?). Run this again after the app is up."
  ADD="VAPID_PUBLIC_KEY=${PAIR% *}
VAPID_PRIVATE_KEY=${PAIR#* }
"
fi
if [ -z "$SUBJECT" ]; then
  # Who Apple's push service can turn to if this server misbehaves: the site itself, so no mailbox is needed.
  DOMAIN=$(value DOMAIN)
  [ -n "$DOMAIN" ] || stop "DOMAIN is missing in the settings file."
  ADD="${ADD}VAPID_SUBJECT=https://${DOMAIN}
"
fi

BEFORE=$(wc -c <"$ENV_FILE")
START=""
[ "$BEFORE" -eq 0 ] || [ -z "$(tail -c 1 "$ENV_FILE")" ] || START=$'\n'
if ! printf '%s%s' "$START" "$ADD" >>"$ENV_FILE"; then
  stop "The settings file couldn't be written (is the disk full?)."
fi
say "set up on the server. It counts once the app has restarted (docker compose up -d --build)."
say "then on the phone: open the app from the Home Screen, go to Review, tap Turn on notifications."
exit 0
