# PoolMind pool worker for Windows (Windows PowerShell 5.1 or PowerShell 7).
# Checks the network profile and firewall, shows the device it will use (CUDA0 with a working NVIDIA
# GPU, otherwise CPU), then runs the worker under scripts/supervise.js (restarts it on exit code 70).
#   powershell -ExecutionPolicy Bypass -File scripts\start_worker.ps1 --name "Laptop C"
#   powershell -ExecutionPolicy Bypass -File scripts\start_worker.ps1 --name "Laptop C" --device CPU
#   powershell -ExecutionPolicy Bypass -File scripts\start_worker.ps1 --host 127.0.0.1 --no-announce --name laptop-c   (tunnel mode)
Set-Location (Join-Path $PSScriptRoot '..')

$RuleName = 'PoolMind worker'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js 22.9 or newer is required: https://nodejs.org (then open a new terminal).' -ForegroundColor Red
    exit 1
}

# Arguments passed through to start_worker.js; read a few of them for the checks below.
$WorkerArgs = @($args)
function Find-Arg([string]$Name) {
    for ($i = 0; $i -lt $WorkerArgs.Count - 1; $i++) {
        if ("$($WorkerArgs[$i])" -eq $Name) { return "$($WorkerArgs[$i + 1])" }
    }
    return $null
}
$HostArg = Find-Arg '--host'
if (-not $HostArg) { $HostArg = $env:WORKER_HOST }
$PortArg = Find-Arg '--port'
if (-not $PortArg) { $PortArg = $env:WORKER_PORT }
if (-not $PortArg) { $PortArg = '50052' }
$Port = [int]$PortArg
$Loopback = ($HostArg -eq '127.0.0.1') -or ($HostArg -eq 'localhost')

if (-not $Loopback) {
    # 1. Network profile: Windows blocks inbound connections on "Public" networks.
    try {
        $profiles = @(Get-NetConnectionProfile -ErrorAction Stop)
        foreach ($p in $profiles) {
            if ("$($p.NetworkCategory)" -eq 'Public') {
                Write-Host "WARNING: network '$($p.Name)' on '$($p.InterfaceAlias)' is set to Public." -ForegroundColor Yellow
                Write-Host '  The pool host cannot reach this worker until it is Private. Either:' -ForegroundColor Yellow
                Write-Host '    Settings > Network & internet > Wi-Fi > (this network) > Network profile type: Private' -ForegroundColor Yellow
                Write-Host "    or, in an admin PowerShell:  Set-NetConnectionProfile -InterfaceAlias '$($p.InterfaceAlias)' -NetworkCategory Private" -ForegroundColor Yellow
            }
        }
    } catch {
        Write-Host 'Could not read the network profile (Get-NetConnectionProfile); make sure the hotspot network is Private.' -ForegroundColor Yellow
    }

    # 2. Firewall: allow the RPC port and the heartbeat port (port + 1) on Private networks.
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $ports = "$Port,$($Port + 1)"
    $ruleCommand = "New-NetFirewallRule -DisplayName `"$RuleName`" -Direction Inbound -Protocol TCP -LocalPort $ports -Profile Private -Action Allow"
    $rule = $null
    try { $rule = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction Stop } catch { $rule = $null }
    if (-not $rule) {
        if ($isAdmin) {
            try {
                New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Protocol TCP -LocalPort @($Port, ($Port + 1)) -Profile Private -Action Allow -ErrorAction Stop | Out-Null
                Write-Host "Added firewall rule '$RuleName' (TCP $ports inbound, Private networks)." -ForegroundColor Green
            } catch {
                Write-Host "Could not add the firewall rule: $($_.Exception.Message)" -ForegroundColor Red
            }
        } else {
            Write-Host "WARNING: no inbound firewall rule '$RuleName'. Run this once in an admin PowerShell" -ForegroundColor Yellow
            Write-Host '  (Start > type PowerShell > Run as administrator):' -ForegroundColor Yellow
            Write-Host "    $ruleCommand"
        }
    } elseif ($Port -ne 50052) {
        Write-Host "Note: firewall rule '$RuleName' exists; make sure it covers TCP $ports (you changed --port)." -ForegroundColor Yellow
    }

    # 3. A "Block" rule for node.exe / bare.exe (from clicking Cancel on the Windows Security prompt)
    #    overrides any Allow rule.
    try {
        $blocks = @(Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction Stop |
            Where-Object { $_.DisplayName -match 'node|bare' })
        foreach ($b in $blocks) {
            Write-Host "WARNING: inbound Block rule '$($b.DisplayName)' may stop the worker. Remove it in 'Windows Defender Firewall with Advanced Security' > Inbound Rules." -ForegroundColor Yellow
        }
    } catch { }
    Write-Host 'If Windows asks whether to allow Node.js or bare.exe on the network: tick Private networks and click Allow.'
}

# Device: --device / WORKER_DEVICE win; otherwise CUDA0 with a usable NVIDIA GPU, else CPU.
Write-Host -NoNewline 'Device: '
& node --env-file-if-exists=.env scripts/detect_device.js @WorkerArgs

& node scripts/supervise.js 70 scripts/start_worker.js @WorkerArgs
exit $LASTEXITCODE
