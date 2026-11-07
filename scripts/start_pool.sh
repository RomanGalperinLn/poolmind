#!/usr/bin/env bash
# Pool host (laptop A). Same as `npm run pool`: scripts/supervise.js restarts the host whenever it
# exits with code 75 (a worker dropped or generation failed), so it re-discovers the workers that
# are still online and re-splits the model. Windows: scripts/start_pool.ps1.
#   POOL_MODEL=qwen3-8b bash scripts/start_pool.sh
cd "$(dirname "$0")/.." && exec node scripts/supervise.js 75 server/coordinator.js "$@"
