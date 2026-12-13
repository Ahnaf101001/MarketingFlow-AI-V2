# Always-on hosting

Two ways to keep MarketingFlow AI online all the time:

1. **This Windows computer, without opening Docker Desktop**: set up once with one script. This is how the live site runs now.
2. **A cloud mirror**: a server that does not depend on this laptop being on (recipes below).

AI-00 holds in both: only self-hosted models (Ollama), no paid AI key in any file.

## 1. This computer (Windows 11, Docker Desktop)

```powershell
# once (no admin rights needed)
powershell -ExecutionPolicy Bypass -File scripts\install-always-on-service.ps1
# remove the scheduled task again
powershell -ExecutionPolicy Bypass -File scripts\install-always-on-service.ps1 -Uninstall
```

What it sets up:

| Part | How it stays up |
|---|---|
| Docker engine | Docker Desktop starts when you sign in to Windows, in the background. Its dashboard window does not open (`AutoStart`, `OpenUIOnStartupDisabled`). |
| All 12 production containers | `restart: always` (`docker-compose.prod.yml`). Docker starts them again when its engine starts. The containers are mongo, redis, minio, web, worker, ollama, caddy, ngrok, n8n, n8n-worker, n8n-postgres and backup. |
| Local n8n (`http://localhost:5678`, MfAiV2Workflow01) | `restart: unless-stopped` |
| Watchdog | Scheduled task **MarketingFlow AI - always on**, at sign-in and every 5 minutes. It runs `scripts\always-on.ps1` without a window: see the list below. |
| AI models | `OLLAMA_KEEP_ALIVE=-1` keeps the chat model on the GPU and the embedding model in memory. `src/ai/warm.js` loads them again after any restart. |

What the watchdog does on each run:

- Starts the Docker engine if it is not running.
- Starts every stopped production container and the local n8n.
- Restarts web and worker if `/api/health` fails 3 checks in a row.
- Restarts the ngrok tunnel if the public address fails 3 checks in a row.

It never builds, never touches data, and never starts the development stack (`mf2-*`). Both stacks together need more memory than Docker has. While any `mf2-*` container runs (tests), or while the file `%LOCALAPPDATA%\MarketingFlow\always-on.pause` exists (maintenance), it leaves production alone.

Its log is at `%LOCALAPPDATA%\MarketingFlow\always-on.log`. Check it with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\always-on.ps1     # one check now, with output
Get-ScheduledTask -TaskName "MarketingFlow AI - always on" | Get-ScheduledTaskInfo
```

Limits of a laptop:

- **Sign-in.** Docker Desktop runs inside your Windows session, so the site is up from sign-in onwards. The screen can be locked. After a Windows update reboot, it comes back when you sign in.
- **Power.** The computer must stay on and must not sleep. Sleep is already set to "never" here (`powercfg /query SCHEME_CURRENT SUB_SLEEP`).
- **Sign-in-free option.** For a stack that starts before anyone signs in, install Docker Engine inside the Ubuntu WSL distribution: `sudo apt install docker.io docker-compose-v2` and turn on `systemd=true` in `/etc/wsl.conf`. Then add a scheduled task *at startup* that runs `wsl -d Ubuntu --exec sleep infinity`, and run `bash scripts/deploy-live.sh` from inside Ubuntu. GPU access in that setup needs the NVIDIA Container Toolkit inside WSL.

## 2. A cloud mirror (no dependency on this laptop)

### Recommended: one VPS with the same compose files

Use any Ubuntu 24.04 server: Hetzner, DigitalOcean, AWS Lightsail, or a BDIX host in Bangladesh for low latency.

| Size | Gives you |
|---|---|
| 8 GB RAM, 4 vCPU | Ollama on the CPU (chat model about 3-8 s per model answer; rule answers are unaffected) |
| GPU server (≥ 6 GB VRAM) | The same speed as here |

```bash
# on the server
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
git clone <your repository> marketingflow && cd marketingflow
bash scripts/deploy-live.sh --init      # writes .env.prod with fresh secrets; then set APP_DOMAIN, ACME_EMAIL, CADDY_TLS=<email>
bash scripts/deploy-live.sh             # builds, starts the 12 services, checks everything (no-GPU servers: Ollama on the CPU)
```

Then:

- **DNS:** point `APP_DOMAIN` (and `n8n.<domain>` if n8n is used) at the server. Caddy gets the certificate by itself.
- **Data:** copy a backup across. Use `docker exec mfp-backup sh /scripts/backup.sh now` here, then `restore.sh` there (docs/OPERATIONS.md).
- **Meta:** set the webhook and the login redirect in the Meta app to the new domain.
- **Restarts:** `restart: always` plus Docker's systemd service keep it up after reboots.

### Managed services (Railway / Render + MongoDB Atlas + Upstash Redis)

Only the web and worker run there. These platforms have no GPU, so the AI runs on a separate GPU/CPU host that you point to with `OLLAMA_URL`. That host can be this computer through a private tunnel, or a small GPU VPS.

| Service | Setting |
|---|---|
| MongoDB Atlas (M10+, a replica set: transactions need it) | `DATABASE_URL=mongodb+srv://…/marketingflow_v2?retryWrites=true&w=majority` |
| Upstash Redis (TLS, eviction **off**: BullMQ needs every key) | `REDIS_URL=rediss://default:<password>@<host>:6379` |
| S3 storage (Cloudflare R2, AWS S3, or Backblaze B2) | `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` |
| AI | `OLLAMA_URL=https://<your ollama host>` (behind basic auth or a private network, never public) |
| App | `NODE_ENV=production`, `PUBLIC_BASE_URL=https://<domain>`, `TOKEN_ENC_KEY` (the same as now, or saved Page tokens can't be read), `AI_BENCHMARK_GATE=on`, `SANDBOX_MODE=off` |

Render blueprint (`render.yaml`):

```yaml
services:
  - type: web
    name: marketingflow-web
    runtime: docker
    dockerfilePath: ./Dockerfile
    healthCheckPath: /api/health
    envVars: [{ fromGroup: marketingflow }]
  - type: worker
    name: marketingflow-worker
    runtime: docker
    dockerfilePath: ./Dockerfile
    dockerCommand: node worker.js
    envVars: [{ fromGroup: marketingflow }]
envVarGroups:
  - name: marketingflow   # fill in the table above in the Render dashboard (never commit the values)
```

On Railway, create two services from the repository, both building the Dockerfile:

- **Web:** the start command is `node server.js` and the health check is `/api/health`.
- **Worker:** the start command is `node worker.js`.

Put the same variables in a shared variable group.

Before you switch over:

1. Run `npm run test:e2e` with `BASE_URL=https://<new domain>`. It needs `SANDBOX_MODE=on` and `ALLOW_SIGNUP=on`, so test on a staging copy, never on live.
2. Run the AI benchmark again (Super Admin → AI usage → Benchmark): the gate opens per model and per host.
3. Run `node scripts/check-paid-ai.js` to confirm AI-00.
