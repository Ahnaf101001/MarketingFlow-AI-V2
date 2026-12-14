# MarketingFlow AI native runtime: restart one service or all of them (no admin).
#   powershell -ExecutionPolicy Bypass -File scripts\native-restart.ps1 web        one of: redis n8n web worker ngrok ollama
#   powershell -ExecutionPolicy Bypass -File scripts\native-restart.ps1 -All       everything, in order
#   powershell -ExecutionPolicy Bypass -File scripts\native-restart.ps1 -Stop      stop everything and pause the watchdog
#   powershell -ExecutionPolicy Bypass -File scripts\native-restart.ps1 -Pause / -Resume   watchdog off / on
param([string]$Service = "", [switch]$All, [switch]$Stop, [switch]$Pause, [switch]$Resume)
. "$PSScriptRoot\native\common.ps1"
$pauseFile = Join-Path $MfRun "pause"

if ($Resume) { Remove-Item -Force -ErrorAction SilentlyContinue $pauseFile; Write-MfLog "watchdog resumed"; & "$PSScriptRoot\native\supervisor.ps1"; exit 0 }
if ($Pause) { Set-Content $pauseFile (Get-Date); Write-MfLog "watchdog paused (services keep running)"; exit 0 }
if ($Stop) {
  Set-Content $pauseFile (Get-Date)
  foreach ($n in @($MfServices.Keys)[($MfServices.Count - 1)..0]) { Stop-MfService $n; Write-MfLog "${n}: stopped" }
  Write-Host "Everything is stopped and the watchdog paused. Start again: scripts\native-restart.ps1 -Resume"
  exit 0
}

if ($Service -eq "ollama") {
  Get-Process | Where-Object { $_.ProcessName -like "ollama*" } | Stop-Process -Force -Confirm:$false
  Start-Sleep 2; Start-MfOllama; Write-MfLog "ollama: restarted"; exit 0
}
$names = if ($All) { @($MfServices.Keys) } elseif ($MfServices.Contains($Service)) { @($Service) } else {
  Write-Host "Which one? redis, n8n, web, worker, ngrok, ollama, or -All / -Stop / -Pause / -Resume"; exit 1 }
foreach ($n in $names) { Stop-MfService $n; Start-MfService $n; Write-MfLog "${n}: restarted" }
Write-Host "Restarted: $($names -join ', '). The web app needs 1-5 minutes to answer (it connects to MongoDB Atlas first)."
