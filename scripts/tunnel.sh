#!/usr/bin/env bash
# Hypertele tunnel over Hyperswarm (see scripts/tunnel.js for details). Windows: scripts/tunnel.ps1.
#   bash scripts/tunnel.sh worker laptop-b
#   bash scripts/tunnel.sh host laptop-b laptop-c
cd "$(dirname "$0")/.." && exec node --env-file-if-exists=.env scripts/tunnel.js "$@"
