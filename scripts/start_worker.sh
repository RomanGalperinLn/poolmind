#!/usr/bin/env bash
# Pool worker (laptops B, C). Restarts the worker if its QVAC RPC server dies (exit code 70).
#   bash scripts/start_worker.sh [--name "Laptop B"] [--host 192.168.x.y] [--port 50052]
set -u
cd "$(dirname "$0")/.."
while true; do
  node --env-file-if-exists=.env scripts/start_worker.js "$@"
  code=$?
  if [ "$code" -ne 70 ]; then exit "$code"; fi
  echo "[worker] restarting in 2 s…"
  sleep 2
done
