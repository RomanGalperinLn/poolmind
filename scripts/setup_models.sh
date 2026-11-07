#!/usr/bin/env bash
# Download and cache every model PoolMind needs (see scripts/setup_models.js). Windows: scripts/setup_models.ps1.
#   bash scripts/setup_models.sh [--pool] [--langs es,zh]
cd "$(dirname "$0")/.." && exec node --env-file-if-exists=.env scripts/setup_models.js "$@"
