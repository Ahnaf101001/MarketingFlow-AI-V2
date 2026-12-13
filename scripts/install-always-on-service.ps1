# MarketingFlow AI: always on, without opening Docker Desktop (Windows 10/11).
#   powershell -ExecutionPolicy Bypass -File scripts\install-always-on-service.ps1             install (no admin needed)
#   powershell -ExecutionPolicy Bypass -File scripts\install-always-on-service.ps1 -Uninstall  remove the task again
# What it does:
#   1. Docker Desktop starts with Windows sign-in, in the background: AutoStart on, its dashboard window does not open
#      (%APPDATA%\Docker\settings-store.json, a copy of the old file is kept next to it)
#   2. a scheduled task "MarketingFlow AI - always on" (this user): at sign-in and every 5 minutes it runs
#      scripts\always-on.ps1 without a window: starts the engine if needed, starts any stopped production container
#      (mongo, redis, minio, web, worker, ollama, caddy, ngrok, n8n, n8n-worker, n8n-postgres, backup) and the local n8n
#      on localhost:5678, and restarts the app or the tunnel when they stop answering
#   3. runs the check once now
# The containers themselves have "restart: always" (docker-compose.prod.yml), so Docker brings them back on its own; the
# task covers the engine and anything that was stopped. Docker Desktop runs inside your Windows session: the stack is
# up from sign-in on (the screen can be locked). For a server that runs before anyone signs in, or with this computer
# switched off, see docs/ALWAYS_ON_HOSTING.md.
param([switch]$Uninstall)
$ErrorActionPreference = "Stop"
$Task = "MarketingFlow AI - always on"
$Root = Split-Path -Parent $PSScriptRoot
$Watch = Join-Path $PSScriptRoot "always-on.ps1"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Removed the scheduled task '$Task'. Docker Desktop still starts at sign-in (Docker Desktop > Settings > General to change it)."
  exit 0
}

# 1. Docker Desktop: start at sign-in, no window
$settings = Join-Path $env:APPDATA "Docker\settings-store.json"
if (Test-Path $settings) {
  $json = Get-Content $settings -Raw | ConvertFrom-Json
  $changed = $false
  foreach ($k in @(@("AutoStart", $true), @("OpenUIOnStartupDisabled", $true))) {
    if ($json.PSObject.Properties.Name -contains $k[0]) { if ($json.($k[0]) -ne $k[1]) { $json.($k[0]) = $k[1]; $changed = $true } }
    else { $json | Add-Member -NotePropertyName $k[0] -NotePropertyValue $k[1]; $changed = $true }
  }
  if ($changed) {
    Copy-Item $settings "$settings.before-always-on" -Force
    [IO.File]::WriteAllText($settings, ($json | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
    Write-Output "Docker Desktop: starts at sign-in, without its window (old settings kept in settings-store.json.before-always-on)"
  } else { Write-Output "Docker Desktop: already starts at sign-in without its window" }
} else { Write-Output "Docker Desktop settings not found ($settings): turn on 'Start Docker Desktop when you sign in' in its Settings > General" }

# 2. the scheduled task: conhost --headless runs PowerShell with no window flashing every 5 minutes
$ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
$taskArgs = "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Watch`" -Quiet"
$action = New-ScheduledTaskAction -Execute $conhost -Argument $taskArgs -WorkingDirectory $Root
$atLogon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$opts = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $Task -Action $action -Trigger @($atLogon, $every) -Settings $opts -Principal $principal -Description "Keeps MarketingFlow AI (live site, database, AI, n8n, tunnel) running without the Docker Desktop window. scripts\always-on.ps1, log in %LOCALAPPDATA%\MarketingFlow\always-on.log" -Force | Out-Null
Write-Output "Scheduled task '$Task': at sign-in and every 5 minutes"

# 3. once now
& $ps -NoProfile -ExecutionPolicy Bypass -File $Watch
