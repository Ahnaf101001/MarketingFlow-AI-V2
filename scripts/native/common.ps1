# MarketingFlow AI native runtime (no Docker): shared settings and helpers for supervisor.ps1,
# scripts/native-status.ps1 and scripts/native-restart.ps1. Dot-source it: . "$PSScriptRoot\native\common.ps1"
$ErrorActionPreference = "Continue"
$MfRepo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path  # $PSScriptRoot = scripts\native, even when dot-sourced
$MfRuntime = if ($env:MF_RUNTIME) { $env:MF_RUNTIME } else { (Resolve-Path (Join-Path $MfRepo "..\Runtime")).Path }
$MfRun = Join-Path $MfRuntime "run"
$MfLogs = Join-Path $MfRuntime "logs"
New-Item -ItemType Directory -Force -Path $MfRun, $MfLogs | Out-Null
$MfNode = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $MfNode) { $MfNode = "C:\Program Files\nodejs\node.exe" }
$MfOllamaApp = Join-Path $env:LOCALAPPDATA "Programs\Ollama\ollama app.exe"
$MfPublicUrl = "https://backrest-steed-glimmer.ngrok-free.dev"
$envFile = Join-Path $MfRepo ".env.native"
if (Test-Path $envFile) {
  $base = (Select-String -Path $envFile -Pattern '^APP_BASE_URL=(.+)$' | Select-Object -Last 1).Matches.Groups[1].Value
  if ($base) { $MfPublicUrl = $base.TrimEnd("/") }
}

# Order matters: what a service needs starts before it. Health = what proves it works (not only that it runs).
$MfServices = [ordered]@{
  redis  = @{ Port = 6379; Health = "tcp";                                   Grace = 30 }
  n8n    = @{ Port = 5678; Health = "http://127.0.0.1:5678/healthz";         Grace = 180 }
  web    = @{ Port = 3100; Health = "http://127.0.0.1:3100/api/health";      Grace = 420 }
  worker = @{ Port = 3102; Health = "http://127.0.0.1:3102/";               Grace = 300 }
  ngrok  = @{ Port = 4040; Health = "ngrok";                                 Grace = 60 }
}

function Get-MfBackupDir {
  $d = "./backups"
  if (Test-Path $envFile) { $v = (Select-String -Path $envFile -Pattern '^BACKUP_DIR=(.+)$' | Select-Object -Last 1).Matches.Groups[1].Value; if ($v) { $d = $v.Trim() } }
  if ([System.IO.Path]::IsPathRooted($d)) { return $d } else { return [System.IO.Path]::GetFullPath((Join-Path $MfRepo $d)) }
}

function Write-MfLog([string]$Text, [switch]$Quiet) {
  $log = Join-Path $MfLogs "supervisor.log"
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 2MB) { Move-Item -Force $log "$log.1" }
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $Text"
  Add-Content -Path $log -Value $line -Encoding utf8
  if (-not $Quiet) { Write-Host $line }
}

function Get-MfPid([string]$Name, [string]$Kind = "") {
  $f = Join-Path $MfRun "$Name$Kind.pid"
  if (-not (Test-Path $f)) { return $null }
  $id = 0; if (-not [int]::TryParse((Get-Content $f -Raw).Trim(), [ref]$id)) { return $null }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p) { return $p } else { return $null }
}

# Started through WMI: outside the scheduled task's job, so ending the task never ends the service, and hidden.
function Start-MfHidden([string]$CommandLine, [string]$Dir) {
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $CommandLine; CurrentDirectory = $Dir; ProcessStartupInformation = $startup }
  return $r.ProcessId
}

function Start-MfService([string]$Name) {
  if (Get-MfPid $Name) { return }
  if ($Name -eq "n8n" -and -not (Test-Path (Join-Path $MfRuntime "n8n-data\.mf-setup-done"))) {
    Write-MfLog "n8n: first start: importing the credentials and MfAiV2Workflow01" -Quiet
    $out = & $MfNode (Join-Path $MfRepo "scripts\native\n8n-setup.js") 2>&1
    Write-MfLog "n8n setup: $($out -join ' | ')" -Quiet
  }
  $launcher = Join-Path $MfRepo "scripts\native\launch.js"
  $id = Start-MfHidden "`"$MfNode`" `"$launcher`" $Name" $MfRepo
  Write-MfLog "${Name}: started (launcher $id)" -Quiet
}

function Stop-MfService([string]$Name) {
  $p = Get-MfPid $Name
  if ($Name -eq "redis") {
    $cli = Join-Path $MfRuntime "bin\redis\redis-cli.exe"
    if (Test-Path $cli) { & $cli -p 6379 shutdown 2>$null | Out-Null } # saves the data first
  }
  if ($p) { & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null }
  $c = Get-MfPid $Name ".child"
  if ($c) { & taskkill.exe /PID $c.Id /T /F 2>$null | Out-Null }
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $MfRun "$Name.pid"), (Join-Path $MfRun "$Name.child.pid")
}

function Test-MfPort([int]$Port) {
  $c = New-Object Net.Sockets.TcpClient
  try { return $c.ConnectAsync("127.0.0.1", $Port).Wait(2000) -and $c.Connected } catch { return $false } finally { $c.Dispose() }
}

function Get-MfTunnel {
  try { return ((Invoke-RestMethod "http://127.0.0.1:4040/api/tunnels" -TimeoutSec 4).tunnels | Where-Object { $_.public_url -like "https://*" } | Select-Object -First 1).public_url } catch { return $null }
}

# $true = healthy, $false = not healthy
function Test-MfService([string]$Name) {
  $s = $MfServices[$Name]
  switch ($s.Health) {
    "tcp"     { return (Test-MfPort $s.Port) }
    "process" { return [bool](Get-MfPid $Name ".child") }
    "ngrok"   { return [bool](Get-MfTunnel) }
    default   { try { return (Invoke-WebRequest $s.Health -UseBasicParsing -TimeoutSec 8).StatusCode -eq 200 } catch { return $false } }
  }
}

function Test-MfOllama { try { Invoke-RestMethod "http://127.0.0.1:11434/api/version" -TimeoutSec 4 | Out-Null; return $true } catch { return $false } }

function Start-MfOllama {
  if (Test-MfOllama) { return }
  if (-not (Get-Process -Name "ollama app" -ErrorAction SilentlyContinue) -and (Test-Path $MfOllamaApp)) {
    # the tray app reads OLLAMA_KEEP_ALIVE=-1 etc. from the user's environment (set once by install-native.ps1)
    $id = Start-MfHidden "`"$MfOllamaApp`"" (Split-Path $MfOllamaApp)
    Write-MfLog "ollama: started the Ollama app ($id)" -Quiet
  }
}

function Get-MfDockerState {
  $procs = @(Get-Process -Name "Docker Desktop", "com.docker.backend", "com.docker.build", "vpnkit" -ErrorAction SilentlyContinue)
  $wsl = (& wsl.exe -l --running 2>$null | Out-String) -replace "`0", ""
  return [pscustomobject]@{ DesktopRunning = $procs.Count -gt 0; VmRunning = $wsl -match "docker-desktop" }
}
