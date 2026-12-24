# Start the Nexus gateway (Phase 0) if not already listening.
$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$guardLog = Join-Path $logDir "guard.log"

$envFile = Join-Path $root ".env"
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $idx = $line.IndexOf("=")
    if ($idx -gt 0) {
      $k = $line.Substring(0, $idx).Trim()
      $v = $line.Substring($idx + 1).Trim()
      [Environment]::SetEnvironmentVariable($k, $v, "Process")
    }
  }
}
$port = if ($env:NEXUS_PORT) { [int]$env:NEXUS_PORT } else { 8091 }

# Ensure the LAN proxy forwarder (0.0.0.0:17897 -> local Clash 127.0.0.1:7897) is running for remote peers.
$forwarderScript = Join-Path $PSScriptRoot "clash-forwarder.mjs"
$forwarderPort = 17897
$fwdAlive = $false
try {
  $c = New-Object System.Net.Sockets.TcpClient
  $ar = $c.BeginConnect("127.0.0.1", $forwarderPort, $null, $null)
  if ($ar.AsyncWaitHandle.WaitOne(500)) { $c.EndConnect($ar); $fwdAlive = $true }
  $c.Close()
} catch {}
if (-not $fwdAlive -and (Test-Path $forwarderScript)) {
  $nodeFwd = "C:\Program Files\nodejs\node.exe"
  if (-not (Test-Path $nodeFwd)) { $nodeFwd = (Get-Command node -ErrorAction SilentlyContinue).Source }
  if ($nodeFwd) {
    $fwdLog = Join-Path $logDir "proxy-forward.log"
    Start-Process $nodeFwd -ArgumentList $forwarderScript -WorkingDirectory "C:\Users\pc\.config\nexus" -WindowStyle Hidden -RedirectStandardOutput $fwdLog -RedirectStandardError (Join-Path $logDir "proxy-forward.err.log")
    Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] proxy forwarder started on port $forwarderPort"
  }
}

Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] nexus guard run"

$alive = $false
try {
  $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/api/v1/health" -TimeoutSec 4
  if ($r.StatusCode -eq 200) { $alive = $true }
} catch {}
if ($alive) { exit 0 }

$nodeExe = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $nodeExe)) { $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $nodeExe) { Add-Content $guardLog "node not found"; exit 1 }

$stdout = Join-Path $logDir "nexus.out.log"
$stderr = Join-Path $logDir "nexus.err.log"
Start-Process $nodeExe -ArgumentList '--import','tsx','apps/gateway/src/main.ts' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] nexus started on port $port"
exit 0
