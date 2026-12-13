# MarketingFlow AI: keeps the live stack up without the Docker Desktop window (Windows).
# Run every 5 minutes and at sign-in by the scheduled task that scripts/install-always-on-service.ps1 makes.
#   1. Docker's engine not answering -> "docker desktop start" (the engine only, no dashboard window), waits for it
#   2. every production container (mfp-*, restart: always) and the local n8n (marketingflow-n8n, localhost:5678) that is
#      not running is started; one-shot setup containers (model download, n8n import) are left alone
#   3. the app does not answer /api/health 3 checks in a row -> web + worker restart; the public address (ngrok) does
#      not answer 3 checks in a row -> the tunnel restarts
# It never builds, never changes data and never starts the development stack (mf2-*: both need more than Docker's 8 GB);
# while the development stack runs, or %LOCALAPPDATA%\MarketingFlow\always-on.pause exists, it leaves production alone.
# Log: %LOCALAPPDATA%\MarketingFlow\always-on.log (kept under 1 MB). No secret is read: only APP_DOMAIN of .env.prod.
param([switch]$Quiet)
$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $PSScriptRoot
$Dir = Join-Path $env:LOCALAPPDATA "MarketingFlow"
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Log = Join-Path $Dir "always-on.log"
$StateFile = Join-Path $Dir "always-on.state.json"  # not $State: PowerShell names ignore case
if ((Test-Path $Log) -and (Get-Item $Log).Length -gt 1MB) { Move-Item -Force $Log "$Log.1" }
function Write-Note($text) { $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $text"; Add-Content -Path $Log -Value $line -Encoding utf8; if (-not $Quiet) { Write-Output $line } }

# only one run at a time (a slow Docker start can take longer than 5 minutes)
$lock = Join-Path $Dir "always-on.lock"
if ((Test-Path $lock) -and ((Get-Date) - (Get-Item $lock).LastWriteTime).TotalMinutes -lt 15) { exit 0 }
Set-Content -Path $lock -Value $PID
try {
  $fails = @{ app = 0; tunnel = 0 }
  if (Test-Path $StateFile) { try { $s = Get-Content $StateFile -Raw | ConvertFrom-Json; $fails.app = [int]$s.app; $fails.tunnel = [int]$s.tunnel } catch {} }

  # 1. the engine
  docker info --format "{{.ServerVersion}}" *> $null
  if ($LASTEXITCODE -ne 0) {
    Write-Note "Docker engine not answering: starting Docker Desktop in the background"
    docker desktop start --timeout 300 *> $null
    if ($LASTEXITCODE -ne 0) {
      $exe = @("$env:LOCALAPPDATA\Programs\DockerDesktop\Docker Desktop.exe", "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
      if ($exe) { Start-Process -FilePath $exe -WindowStyle Hidden }
    }
    $until = (Get-Date).AddMinutes(5)
    do { Start-Sleep -Seconds 10; docker info --format "{{.ServerVersion}}" *> $null } while ($LASTEXITCODE -ne 0 -and (Get-Date) -lt $until)
    if ($LASTEXITCODE -ne 0) { Write-Note "Docker engine still not answering after 5 minutes: next try in 5 minutes"; exit 1 }
    Write-Note "Docker engine is up"
  }

  # paused on purpose (maintenance), or the development stack runs (tests): production is left as it is. Both stacks
  # together need more than Docker's 8 GB (scripts/deploy-live.sh stops the development stack when it deploys).
  if (Test-Path (Join-Path $Dir "always-on.pause")) { Write-Note "paused (delete $Dir\always-on.pause to resume)"; exit 0 }
  $dev = @(docker ps --filter "name=^mf2-" --format "{{.Names}}" | Where-Object { $_ })
  if ($dev.Count) { if (-not (Test-Path (Join-Path $Dir "dev.noted"))) { Write-Note "the development stack runs ($($dev.Count) mf2-* containers): production left alone until it stops" ; Set-Content (Join-Path $Dir "dev.noted") "1" }; exit 0 }
  Remove-Item -Force (Join-Path $Dir "dev.noted") -ErrorAction SilentlyContinue

  # 2. containers
  $oneShot = @("mfp-ollama-models", "mfp-n8n-init")
  $names = @(docker ps -a --filter "label=com.docker.compose.project=marketingflow-ai-prod" --format "{{.Names}}|{{.State}}")
  $names += @(docker ps -a --filter "name=^marketingflow-n8n$" --format "{{.Names}}|{{.State}}")
  $started = @()
  foreach ($row in $names) {
    if (-not $row) { continue }
    $name, $runState = $row -split "\|"
    if ($oneShot -contains $name -or $runState -eq "running") { continue }
    docker start $name *> $null
    if ($LASTEXITCODE -eq 0) { $started += $name } else { Write-Note "could not start $name" }
  }
  if ($started.Count) { Write-Note "started: $($started -join ', ')"; Start-Sleep -Seconds 20 }

  # 3. health: the app on this computer, then the public address
  function Test-Url($url) {
    try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 15 -Headers @{ "ngrok-skip-browser-warning" = "1" }; return $r.StatusCode -eq 200 } catch { return $false }
  }
  if (Test-Url "http://127.0.0.1:3101/api/health") { $fails.app = 0 } else {
    $fails.app++
    Write-Note "the app did not answer /api/health ($($fails.app) in a row)"
    if ($fails.app -ge 3) { docker restart mfp-web mfp-worker *> $null; Write-Note "restarted mfp-web and mfp-worker"; $fails.app = 0 }
  }
  $domain = ""
  $envFile = Join-Path $Root ".env.prod"
  if (Test-Path $envFile) { $line = Select-String -Path $envFile -Pattern "^APP_DOMAIN=(.+)$" | Select-Object -First 1; if ($line) { $domain = $line.Matches[0].Groups[1].Value.Trim().Trim('"') } }
  if ($domain -and (docker ps --filter "name=^mfp-ngrok$" --format "{{.Names}}")) {
    if (Test-Url "https://$domain/api/health") { $fails.tunnel = 0 } else {
      $fails.tunnel++
      Write-Note "https://$domain did not answer ($($fails.tunnel) in a row)"
      if ($fails.tunnel -ge 3) { docker restart mfp-ngrok *> $null; Write-Note "restarted the tunnel (mfp-ngrok)"; $fails.tunnel = 0 }
    }
  }
  $fails | ConvertTo-Json | Set-Content -Path $StateFile -Encoding utf8
  if (-not $Quiet) { Write-Output "OK: engine up, $(@($names | Where-Object { $_ }).Count) containers checked, app failures in a row: $($fails.app), tunnel: $($fails.tunnel)" }
} finally { Remove-Item -Force $lock -ErrorAction SilentlyContinue }
