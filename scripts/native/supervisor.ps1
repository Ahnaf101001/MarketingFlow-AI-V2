# MarketingFlow AI native runtime: the watchdog. The scheduled task "MarketingFlow AI - native" runs it at sign-in and
# every minute (hidden, as the signed-in user, no admin). Each run:
#   1. (Ollama is not started or checked: switched off for good on 16 Dec 2026)
#   2. every service whose launcher is not running is started (redis, n8n, web, worker, ngrok; launch.js restarts a
#      crashed service by itself within seconds)
#   3. a service that runs but fails its health check 3 runs in a row (after its start-up grace time) is restarted
#   4. the daily encrypted backup starts (scripts\native\backup.js) when the newest is older than a day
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

  # 4. the daily encrypted backup (scripts\native\backup.js): when the newest is older than a day and none runs
  $bdir = Get-MfBackupDir
  $newest = Get-ChildItem -Path $bdir -Filter "db-*" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $running = Test-Path (Join-Path $bdir ".backup.lock")
  if (-not $running -and (-not $newest -or ((Get-Date) - $newest.LastWriteTime).TotalHours -ge 24)) {
    $log = Join-Path $MfLogs "backup.log"
    $id = Start-MfHidden "cmd.exe /c `"`"$MfNode`" `"$(Join-Path $MfRepo 'scripts\native\backup.js')`" due >> `"$log`" 2>&1`"" $MfRepo
    Write-MfLog "backup: started (process $id)" -Quiet
  }
} finally { Remove-Item -Force -ErrorAction SilentlyContinue $lock }
