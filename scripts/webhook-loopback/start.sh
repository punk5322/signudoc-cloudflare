#!/usr/bin/env bash
# Starts the loopback webhook harness: SignuDoc's production build, the egress
# proxy and, for the self-test, the synthetic receiver, all on 127.0.0.1. See
# README.md. Run `npx next build` in the checkout first.
#
#   DATABASE_URL=postgres://...@127.0.0.1:<port>/<name with "loopback"> \
#     scripts/webhook-loopback/start.sh <work folder> selftest|cms
#
# selftest forwards to the synthetic receiver on 127.0.0.1:47433; cms forwards
# to the CMS receiver on 127.0.0.1:3598. scripts/webhook-loopback/stop.sh
# <work folder> stops what this started.
set -euo pipefail

work=${1:?usage: start.sh <work folder> selftest|cms}
mode=${2:?usage: start.sh <work folder> selftest|cms}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
base=http://127.0.0.1:3300

case "$mode" in
  selftest) target=127.0.0.1:47433 ;;
  cms) target=127.0.0.1:3598 ;;
  *) echo "Mode must be selftest or cms." >&2; exit 2 ;;
esac

database_name=$(node -e 'console.log(new URL(process.argv[1]).pathname.slice(1))' "${DATABASE_URL:?Set DATABASE_URL.}")
database_host=$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$DATABASE_URL")
if [[ "$database_name" != *loopback* || "$database_host" != 127.0.0.1 ]]; then
  echo "Use a disposable database on 127.0.0.1 with \"loopback\" in its name." >&2
  exit 2
fi

mkdir -p "$work"/{outbox,storage,logs,kept}
chmod 700 "$work"
secrets="$work/secrets"
mkdir -p "$secrets" && chmod 700 "$secrets"
"$here/make-certs.sh" "$work/certs" >/dev/null

( umask 077
  [[ -f "$secrets/auth-secret" ]] || openssl rand -hex 32 > "$secrets/auth-secret"
  [[ -f "$secrets/setup-token" ]] || openssl rand -hex 16 > "$secrets/setup-token" )

(cd "$repo" && node db/migrate.mjs >/dev/null)

node "$here/egress-proxy.mjs" --certs "$work/certs" --target "$target" \
  --fail-first completed --log "$work/logs/proxy.jsonl" >/dev/null 2>"$work/logs/proxy.err" &
echo $! > "$work/proxy.pid"

# The server's environment. Its only route out is the proxy: HTTPS_PROXY
# sends every https request there, and the proxy tunnels 203.0.113.10:443
# alone. NO_PROXY keeps the server's calls to itself local. No email leaves:
# EMAIL_DRIVER=capture writes each message to the outbox folder.
(
  cd "$repo"
  export APP_URL=$base BETTER_AUTH_URL=$base
  BETTER_AUTH_SECRET=$(cat "$secrets/auth-secret")
  SETUP_TOKEN=$(cat "$secrets/setup-token")
  export BETTER_AUTH_SECRET SETUP_TOKEN
  export EMAIL_DRIVER=capture EMAIL_CAPTURE_DIR="$work/outbox"
  export STORAGE_DRIVER=local STORAGE_LOCAL_DIR="$work/storage"
  export NEXT_TELEMETRY_DISABLED=1 PASSWORD_BREACH_CHECK=off
  export NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:47432
  export NO_PROXY=127.0.0.1,localhost NODE_EXTRA_CA_CERTS="$work/certs/ca.pem"
  unset RESEND_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY HTTP_PROXY http_proxy https_proxy
  exec npx next start -H 127.0.0.1 -p 3300
) >"$work/logs/server.log" 2>&1 &
echo $! > "$work/server.pid"

for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "$base/login" 2>/dev/null && break
  sleep 1
done

if [[ ! -f "$secrets/setup.json" ]]; then
  BETTER_AUTH_SECRET=$(cat "$secrets/auth-secret") SETUP_TOKEN=$(cat "$secrets/setup-token") \
    node "$here/setup.mjs" --base "$base" \
    --repo "$repo" --secrets "$secrets" --outbox "$work/outbox" \
    --webhook-url https://203.0.113.10/api/webhooks/signudoc
fi

if [[ "$mode" == selftest ]]; then
  node "$here/receiver.mjs" --secret-file "$secrets/firm-a-webhook-secret" \
    --keep "$work/kept" --log "$work/logs/receiver.jsonl" >/dev/null 2>"$work/logs/receiver.err" &
  echo $! > "$work/receiver.pid"
fi

echo "running: SignuDoc at $base, proxy on 127.0.0.1:47432 forwarding to $target"
