#!/usr/bin/env bash
# Stops what start.sh started in this work folder.
set -uo pipefail
work=${1:?usage: stop.sh <work folder>}
for name in receiver proxy server; do
  if [[ -f "$work/$name.pid" ]]; then
    pid=$(cat "$work/$name.pid")
    pkill -TERM -P "$pid" 2>/dev/null
    kill "$pid" 2>/dev/null
    rm -f "$work/$name.pid"
  fi
done
echo "stopped"
