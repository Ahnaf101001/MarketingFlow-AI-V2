# MarketingFlow AI native runtime: the watchdog. The scheduled task "MarketingFlow AI - native" runs it at sign-in and
# every minute (hidden, as the signed-in user, no admin). Each run:
#   1. Ollama (the tray app) answers, or it is started
#   2. every service whose launcher is not running is started (redis, n8n, web, worker, ngrok; launch.js restarts a
#      crashed service by itself within seconds)
#   3. a service that runs but fails its health check 3 runs in a row (after its start-up grace time) is restarted
# Runtime\run\pause (made by native-restart.ps1 -Pause) = do nothing. Log: Runtime\logs\supervisor.log
. "$PSScriptRoot\common.ps1"

$lock = Join-Path $MfRun "supervisor.lock"
if ((Test-Path $lock) -and ((Get-Date) - (Get-Item $lock).LastWriteTime).TotalMinutes -lt 10) { exit 0 }
Set-Content -Path $lock -Value $PID
try {
  if (Test-Path (Join-Path $MfRun "pause")) { exit 0 }
  $stateFile = Join-Path $MfRun "health.json"
  $fails = @{}
  if (Test-Path $stateFile) { try { (Get-Content $stateFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $fails[$_.Name] = [int]$_.Value } } catch {} }

  Start-MfOllama

  foreach ($name in $MfServices.Keys) {
    $launcher = Get-MfPid $name
    if (-not $launcher) { Start-MfService $name; $fails[$name] = 0; continue }
    $child = Get-MfPid $name ".child"
    $age = if ($child) { ((Get-Date) - $child.StartTime).TotalSeconds } else { 0 }
    if (-not $child -or $age -lt $MfServices[$name].Grace) { continue } # still starting (or launch.js is restarting it)
    if (Test-MfService $name) { $fails[$name] = 0; continue }
    $fails[$name] = [int]$fails[$name] + 1
    Write-MfLog "${name}: health check failed ($($fails[$name])/3)" -Quiet
    if ($fails[$name] -ge 3) {
      Write-MfLog "${name}: restarting" -Quiet
      Stop-MfService $name
      Start-MfService $name
      $fails[$name] = 0
    }
  }
  $fails | ConvertTo-Json | Set-Content -Path $stateFile -Encoding utf8
} finally { Remove-Item -Force -ErrorAction SilentlyContinue $lock }
