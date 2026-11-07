#!/usr/bin/env bash
# Download and cache the QVAC local model, plus the pool model with --pool (see scripts/setup_models.js).
# Windows: scripts/setup_models.ps1.
#   bash scripts/setup_models.sh [--pool]
cd "$(dirname "$0")/.." && exec node --env-file-if-exists=.env scripts/setup_models.js "$@"
