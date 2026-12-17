# MarketingFlow AI V2 — 24/7 on a cloud VPS (no PC needed)

Today the live site runs on this PC (native runtime + ngrok). When the PC sleeps, reboots or loses power, the site is down.
This bundle moves the running part to a small cloud server (VPS). The database is already in the cloud (MongoDB Atlas,
`marketingflow_ai_v2`). It stays where it is, and nothing in it is copied, changed or deleted.

| File | What it is |
|---|---|
| `docker-compose.cloud.yml` | web, worker, Redis (append-only file), n8n + n8n-init (workflow `MfAiV2Workflow01` and its 4 credentials), Caddy (HTTPS), optional ngrok |
| `docker/Caddyfile.cloud` | HTTPS for your domain (Let's Encrypt), the n8n editor behind a password, `/internal` closed to the internet |
| `scripts/deploy-cloud-24-7.sh` | one command from your PC: builds the settings, copies the code, installs, starts and checks the server |

No Ollama and no paid AI API is switched on. The AI works as it does today: the self-sufficient deterministic engine, plus only what
Super Admin → AI registry allows (the Groq `openai/gpt-oss-120b` authorisation at ৳0 stays as it is). All amounts are
worked out in code: fraud scores, courier choice, urgency, the fast-delivery surcharge and cart totals.

## 1. Rent a VPS (5 minutes)

Any provider works: Hetzner CX22, DigitalOcean, Vultr, Contabo, Lightsail and others.

- **Size:** 2 GB RAM is recommended. 1 GB works, because the script adds 2 GB of swap.
- **Disk:** 20 GB or more.
- **System:** Ubuntu 22.04 or 24.04.
- **Region:** Singapore or Mumbai is closest to Bangladesh.
- **SSH key:** add your PC's key when you create the server. If it has none, run `ssh-keygen -t ed25519` in Git Bash, then
  `ssh-copy-id root@<server-ip>`.
- **Check:** `ssh root@<server-ip>` must log in without asking for a password.

## 2. Allow the server in MongoDB Atlas

Atlas → Network Access → **Add IP Address** → enter the server's IP. You can also use `0.0.0.0/0`; your database password
protects it. Without this step the site starts, but `/api/ready` reports that it can't reach the database.

## 3. One command

Run this in Git Bash, in the project folder:

```bash
bash scripts/deploy-cloud-24-7.sh root@<server-ip> --standby
```

- **Without a domain** the site is `https://<ip-with-dashes>.sslip.io` (for example `https://203-0-113-10.sslip.io`), with a
  real Let's Encrypt certificate. No DNS setup is needed.
- **With your own domain:** point an A record (and `n8n.` in front of it) at the server's IP, then add
  `--domain shop.example.com --email you@example.com`.
- **To keep today's link** (`backrest-steed-glimmer.ngrok-free.dev`), add `--ngrok`. See step 4: only one ngrok agent can
  hold the domain at a time.
- **Settings** come from `.env.native`: the Atlas address, secrets, Facebook app and SMTP. They go into `.env.cloud`, which
  is gitignored, never printed and copied only to the server.

`--standby` starts the website only: web, Redis and Caddy, without worker or n8n. You can open it and log in while the PC
still runs everything.

## 4. Cut-over: one stack at a time

Both stacks use the same Atlas database. Two workers or two n8n instances running at once would send the same
follow-ups twice. So:

1. **On the PC (PowerShell)**, stop the native stack and keep the watchdog from restarting it:
   ```powershell
   . .\scripts\native\common.ps1; New-Item -ItemType File -Force "$MfRun\pause" | Out-Null
   foreach ($s in 'ngrok','n8n','worker','web') { Stop-MfService $s }
   ```
2. **Start the rest in the cloud:**
   ```bash
   bash scripts/deploy-cloud-24-7.sh root@<server-ip> --cutover            # add --ngrok to keep the ngrok link
   ```
3. **Facebook.** With `--ngrok`, nothing changes: the webhook and login redirect already point at the ngrok domain.
   Without it, in the Meta app set the Messenger webhook to `https://<site>/webhooks/meta` and the login redirect to
   `https://<site>/auth/facebook/callback`.

**To go back to the PC:**

```bash
ssh root@<server-ip> 'cd /opt/marketingflow && docker compose -f docker-compose.cloud.yml --env-file .env.cloud stop'
```

Then, on the PC, delete `$MfRun\pause`. The watchdog brings the native stack back within a minute.

## 5. What the script checks (✔ / ✘)

- **HTTPS:** `https://<site>/api/health` answers 200 with a valid certificate.
- **Database:** `/api/ready` shows the Atlas database connected.
- **`/internal`:** answers 404 from the internet. Only n8n inside Docker reaches it.
- **Redis:** `appendonly yes`, so queued jobs survive a restart.
- **n8n-init:** the 4 credentials (`MfV2TriggerHmac1`, `MfV2CallbackHmac`, `MfV2StepKeyHdr01`, `MfV2AiGateway001`) and
  `MfAiV2Workflow01` are imported and published.
- **Signed round trip:** a valid HMAC signature gets **202 Accepted** (the workflow's "Accept 202" node), a wrong one
  **401**.
- **Worker:** healthy.

Run only the checks at any time:

```bash
bash scripts/deploy-cloud-24-7.sh --verify root@<server-ip>
```

## 6. Everyday use

- **Updates:** run the same command again (`... --cutover`, with `--ngrok` if you use it). It copies the new code and
  rebuilds. n8n-init imports the workflow again only when it changed.
- **Logs:**
  ```bash
  ssh root@<server-ip> 'cd /opt/marketingflow && docker compose -f docker-compose.cloud.yml --env-file .env.cloud logs --tail 100 web worker n8n'
  ```
- **After a reboot:** Docker starts at boot and every service has `restart: always`. Nothing needs doing.
- **n8n editor:** `https://n8n.<site>`. The user is `admin`. The password is in `/opt/marketingflow/.n8n-editor-password`
  on the server, or is your existing `N8N_BASIC_AUTH_PASSWORD`.
- **Backups:** Atlas keeps the database. The server holds only Redis (queues), uploaded files (the `uploads` volume) and
  n8n's own data. To save the uploads:
  ```bash
  docker run --rm -v marketingflow-ai-cloud_uploads:/u -v $PWD:/b alpine tar czf /b/uploads.tgz -C /u .
  ```

## Memory budget (2 GB VPS)

| Service | Limit |
|---|---|
| web | about 384 MB heap (`WEB_HEAP_MB`) |
| worker | about 320 MB (`WORKER_HEAP_MB`) |
| n8n | about 384 MB (`N8N_HEAP_MB`) |
| Redis | 128 MB (`REDIS_MAXMEMORY`) |
| Caddy | about 30 MB |

The total is about 1.3 GB. Raise a limit in `.env.cloud` on a bigger server.
