# MarketingFlow AI native runtime: installs (or with -Uninstall removes) the hidden watchdog task. No admin needed.
#   powershell -ExecutionPolicy Bypass -File scripts\native\install-native.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\native\install-native.ps1 -Uninstall
# Task "MarketingFlow AI - native": the signed-in user, limited rights, at sign-in and every minute, runs
# supervisor.ps1 through wscript (no window at all). It also sets Ollama's user settings the app needs.
param([switch]$Uninstall)
. "$PSScriptRoot\common.ps1"
$TaskName = "MarketingFlow AI - native"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Task removed. The services keep running until scripts\native-restart.ps1 -Stop (or a sign-out)."
  exit 0
}

# Ollama as docker-compose.prod.yml had it: models stay loaded, and the 4B model fits a 4 GB card
$ollama = @{ OLLAMA_KEEP_ALIVE = "-1"; OLLAMA_FLASH_ATTENTION = "1"; OLLAMA_KV_CACHE_TYPE = "q8_0"; OLLAMA_NUM_PARALLEL = "1"; OLLAMA_MAX_LOADED_MODELS = "2" }
foreach ($k in $ollama.Keys) { if ([Environment]::GetEnvironmentVariable($k, "User") -ne $ollama[$k]) { [Environment]::SetEnvironmentVariable($k, $ollama[$k], "User") } }

$vbs = Join-Path $MfRun "supervisor-hidden.vbs"
$ps1 = Join-Path $PSScriptRoot "supervisor.ps1"
Set-Content -Path $vbs -Encoding ascii -Value @"
' Starts the MarketingFlow AI watchdog without any window (made by install-native.ps1)
CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$ps1""", 0, True
"@

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo `"$vbs`""
$atLogOn = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -Hidden
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($atLogOn, $every) -Principal $principal -Settings $settings `
  -Description "MarketingFlow AI V2 without Docker: keeps Redis, n8n, the web app, the worker and the ngrok tunnel running (scripts\native\supervisor.ps1)." -Force | Out-Null
Write-Host "Installed: '$TaskName' (at sign-in + every minute, hidden, no admin)."
Start-ScheduledTask -TaskName $TaskName
