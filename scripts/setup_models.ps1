# Download and cache the QVAC local model (see scripts/setup_models.js), for Windows.
#   .\scripts\setup_models.ps1
#   (or: powershell -ExecutionPolicy Bypass -File scripts\setup_models.ps1)
Set-Location (Join-Path $PSScriptRoot '..')
& node --env-file-if-exists=.env scripts/setup_models.js @args
exit $LASTEXITCODE
