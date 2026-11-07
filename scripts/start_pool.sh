#!/usr/bin/env bash
# Pool host (laptop A). Restarts the host whenever it exits with code 75 (a worker dropped or
# generation failed), so it re-discovers the workers that are still online and re-splits the model.
#   POOL_MODEL=qwen3-8b bash scripts/start_pool.sh
set -u
cd "$(dirname "$0")/.."
while true; do
  node --env-file-if-exists=.env server/pool-host.js
  code=$?
  if [ "$code" -ne 75 ]; then
    echo "[pool] host exited with code $code — not restarting"
    exit "$code"
  fi
  echo "[pool] restarting in 2 s…"
  sleep 2
done
