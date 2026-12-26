# Start the Nexus personal-WeChat bridge if it is not already answering.
# Pure ASCII on purpose: Windows PowerShell 5.1 reads BOM-less files as GBK.
$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $root "data\wechat-bridge"
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$logDir = Join-Path $root "logs"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$guardLog = Join-Path $logDir "wechat-bridge-guard.log"
Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] bridge guard run"

$port = 18090
$alive = $false
try {
  $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/health" -TimeoutSec 3
  if ($r.StatusCode -eq 200) { $alive = $true }
} catch {}
if ($alive) { exit 0 }

$python = Join-Path $dataDir "venv\Scripts\python.exe"
if (-not (Test-Path $python)) { $python = "python" }
$script = Join-Path $PSScriptRoot "bridge.py"
$wechatCli = Join-Path $dataDir "wechat-cli\bin\wechat.exe"
$configDir = Join-Path $dataDir "wechat-cli-state"
if (-not (Test-Path $wechatCli)) {
  Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] wechat-cli binary missing: $wechatCli"
  exit 1
}
$stdout = Join-Path $logDir "wechat-bridge.out.log"
$stderr = Join-Path $logDir "wechat-bridge.err.log"
$argsList = @(
  $script,
  "--host", "0.0.0.0",
  "--port", "$port",
  "--token-file", (Join-Path $dataDir "bridge-token.txt"),
  "--state-file", (Join-Path $dataDir "state.json"),
  "--wechat-cli", $wechatCli,
  "--config-dir", $configDir,
  "--profile", "tablet",
  "--log-file", (Join-Path $dataDir "bridge.log")
)
Start-Process -FilePath $python -ArgumentList $argsList -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Add-Content $guardLog "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] bridge started on port $port"
exit 0
