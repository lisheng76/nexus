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
