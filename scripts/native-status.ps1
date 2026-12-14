# MarketingFlow AI native runtime: one look at everything (no admin, changes nothing).
#   powershell -ExecutionPolicy Bypass -File scripts\native-status.ps1
. "$PSScriptRoot\native\common.ps1"

function Show-Row([string]$Name, [bool]$Ok, [string]$Detail) {
  $mark = if ($Ok) { "  OK  " } else { " DOWN " }
  Write-Host ("[{0}] {1,-14} {2}" -f $mark, $Name, $Detail) -ForegroundColor $(if ($Ok) { "Green" } else { "Red" })
}

Write-Host "`nMarketingFlow AI V2 - native runtime   ($(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))`n"
$d = Get-MfDockerState
Show-Row "Docker" (-not $d.DesktopRunning -and -not $d.VmRunning) $(if ($d.DesktopRunning -or $d.VmRunning) { "Docker Desktop is running (not needed)" } else { "off (not needed)" })

$task = Get-ScheduledTask -TaskName "MarketingFlow AI - native" -ErrorAction SilentlyContinue
Show-Row "Watchdog task" ([bool]$task -and $task.State -ne "Disabled") $(if ($task) { "$($task.State), every minute" } else { "not installed: scripts\native\install-native.ps1" })
if (Test-Path (Join-Path $MfRun "pause")) { Write-Host "         (paused: scripts\native-restart.ps1 -Resume)" -ForegroundColor Yellow }

$ok = Test-MfOllama
$models = if ($ok) { try { ((Invoke-RestMethod "http://127.0.0.1:11434/api/ps" -TimeoutSec 4).models | ForEach-Object { $_.name }) -join ", " } catch { "" } } else { "" }
Show-Row "Ollama" $ok $(if ($ok) { "127.0.0.1:11434, loaded: $(if ($models) { $models } else { 'none yet' })" } else { "not answering" })

foreach ($name in $MfServices.Keys) {
  $l = Get-MfPid $name; $c = Get-MfPid $name ".child"
  $healthy = [bool]$l -and (Test-MfService $name)
  $up = if ($c) { "up {0:%d}d {0:hh}h {0:mm}m" -f ((Get-Date) - $c.StartTime) } else { "" }
  $what = switch ($name) { "redis" { "127.0.0.1:6379" } "n8n" { "http://localhost:5678" } "web" { "http://127.0.0.1:3100" } "worker" { "BullMQ + schedules" } "ngrok" { $MfPublicUrl } }
  Show-Row $name $healthy "$what  $up$(if (-not $l) { '  (not running)' } elseif (-not $healthy) { '  (running, not healthy yet)' })"
}

try {
  $r = Invoke-WebRequest "$MfPublicUrl/api/health" -UseBasicParsing -TimeoutSec 15 -Headers @{ "ngrok-skip-browser-warning" = "1" }
  Show-Row "Public URL" ($r.StatusCode -eq 200) "$MfPublicUrl -> $($r.StatusCode)"
} catch { Show-Row "Public URL" $false "$MfPublicUrl -> $($_.Exception.Message)" }

try {
  $ready = Invoke-RestMethod "http://127.0.0.1:3100/api/ready" -TimeoutSec 10
  $parts = ($ready.PSObject.Properties | Where-Object { $_.Name -ne "ok" } | ForEach-Object { "$($_.Name)=$(if ($_.Value.ok -ne $null) { $_.Value.ok } else { $_.Value })" }) -join "  "
  Show-Row "App checks" ([bool]$ready.ok) $parts
} catch { Show-Row "App checks" $false "/api/ready did not answer" }

$bk = Get-ChildItem -Path (Get-MfBackupDir) -Filter "db-*" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($bk) { $h = [math]::Round(((Get-Date) - $bk.LastWriteTime).TotalHours, 1); Show-Row "Backup" ($h -lt 36) "$($bk.Name)  ($h h ago, $([math]::Round($bk.Length / 1MB, 1)) MB)" }
else { Show-Row "Backup" $false "none yet: node scripts\native\backup.js now" }

Write-Host "`nLogs: $MfLogs   Restart: scripts\native-restart.ps1 [service|-All|-Stop|-Pause|-Resume]`n"
exit 0
