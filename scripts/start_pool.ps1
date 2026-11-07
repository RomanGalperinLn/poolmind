# PoolMind pool host for Windows (Windows PowerShell 5.1 or PowerShell 7). Normally the MacBook is
# the pool host; this exists for symmetry. Restarts the host on exit code 75 (worker dropped).
#   powershell -ExecutionPolicy Bypass -File scripts\start_pool.ps1
#   $env:POOL_MODEL='llama-1b'; powershell -ExecutionPolicy Bypass -File scripts\start_pool.ps1
Set-Location (Join-Path $PSScriptRoot '..')
& node scripts/supervise.js 75 server/coordinator.js @args
exit $LASTEXITCODE
