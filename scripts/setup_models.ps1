# Download and cache every model PoolMind needs (see scripts/setup_models.js), for Windows.
#   powershell -ExecutionPolicy Bypass -File scripts\setup_models.ps1 [--langs es,zh]
Set-Location (Join-Path $PSScriptRoot '..')
& node --env-file-if-exists=.env scripts/setup_models.js @args
exit $LASTEXITCODE
