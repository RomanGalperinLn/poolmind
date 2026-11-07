#!/usr/bin/env bash
# Pool worker (laptops B, C) on macOS/Linux. Same as `npm run worker -- …`: scripts/supervise.js
# restarts the worker if its QVAC RPC server dies (exit code 70). Windows: scripts/start_worker.ps1.
#   bash scripts/start_worker.sh [--name "Laptop B"] [--host 192.168.x.y] [--port 50052] [--device CPU]
cd "$(dirname "$0")/.." && exec node scripts/supervise.js 70 scripts/start_worker.js "$@"
