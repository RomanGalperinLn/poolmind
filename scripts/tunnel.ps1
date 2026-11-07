# Hypertele tunnel over Hyperswarm for Windows (see scripts/tunnel.js).
#   powershell -ExecutionPolicy Bypass -File scripts\tunnel.ps1 worker laptop-c
#   powershell -ExecutionPolicy Bypass -File scripts\tunnel.ps1 host laptop-b laptop-c
Set-Location (Join-Path $PSScriptRoot '..')
& node --env-file-if-exists=.env scripts/tunnel.js @args
exit $LASTEXITCODE
