# MarketingFlow AI V2 on https://marketingflow-ai.com

This guide puts the whole stack on the internet under `marketingflow-ai.com`. The stack is:

- the workspace;
- the Super Admin panel at `/admin`;
- the REST API;
- the BullMQ workers;
- MongoDB, Redis and MinIO;
- n8n in queue mode with `MfAiV2Workflow01`;
- the self-hosted AI on Ollama.

The stack has long-running workers, databases and a self-hosted AI. Static hosting can't run it. It needs one Docker host, for example:

| Provider | Example |
|---|---|
| DigitalOcean | a Droplet |
| Hetzner | a Cloud CX/CCX server |
| AWS | an EC2 instance |
| Other | any other VPS |

It can also be the office computer behind a Cloudflare Tunnel.

| Files | What they do |
|---|---|
| `docker-compose.prod.yml` | Production layer over `docker-compose.yml`: own project `marketingflow-ai-prod`, Caddy, private databases, tunnel profile |
| `docker/Caddyfile` | HTTPS, security headers, `www` → apex, n8n behind basic auth, Cloudflare Tunnel origin |
| `docker/compose.no-gpu.yml` | Ollama on the CPU (added by the script when the server has no NVIDIA GPU) |
| `.env.prod.example` → `.env.prod` | Every production setting; `.env.prod` is never committed and never copied into the image |
| `scripts/deploy-live.sh` | Checks `.env.prod`, builds, starts, waits, verifies, and says whether the domain is live |
| `scripts/verify-live.js` | Checks inside the stack: seed data, Super Admin, AI-00, n8n round trip |

## 1. What runs where

```
visitor ──https──▶ Caddy :443 (Let's Encrypt)            ┐
visitor ──https──▶ Cloudflare ──tunnel──▶ Caddy :8080     ┘──▶ web:3000 (workspace, /admin, /api, webhooks)
                                                                   │  ├─ worker (BullMQ)    ├─ MongoDB / Redis / MinIO
                                                                   │  └─ Ollama (AI, no port) └─ n8n + n8n-worker (queue mode)
n8n.marketingflow-ai.com ──▶ Caddy ──basic auth──▶ n8n:5678 (editor only)
```

**Published ports:** only Caddy publishes host ports: 80 and 443 (TCP), and 443 (UDP) for HTTP/3.

**Private services:**
- MongoDB, Redis, MinIO, Ollama and n8n have no host port.
- `/internal/*` (n8n callbacks and the AI gateway for n8n) answers 404 from outside. n8n reaches the app inside Docker.

## 2. DNS records for marketingflow-ai.com

Choose **one** of the two ways.

### A. VPS with a public IP (Let's Encrypt certificates on the server)

| Type | Name | Value | Proxy (Cloudflare) |
|---|---|---|---|
| `A` | `@` (marketingflow-ai.com) | `<VPS IPv4>` | DNS only (grey) at first |
| `A` | `www` | `<VPS IPv4>` | DNS only |
| `A` | `n8n` (optional) | `<VPS IPv4>` | DNS only |
| `AAAA` | `@`, `www`, `n8n` | `<VPS IPv6>` (only if the server has one) | DNS only |
| `CAA` (optional) | `@` | `0 issue "letsencrypt.org"` | – |

In `.env.prod`, set `CADDY_TLS=` to the same email as `ACME_EMAIL`. Open ports 80 and 443 in the VPS firewall.

**Turning on the Cloudflare proxy later:** first set SSL/TLS mode to **Full (strict)**. Caddy still renews its certificates through the proxy.

### B. Cloudflare Tunnel (no public IP, no port forwarding, works from the office computer)

The domain's nameservers must be Cloudflare's. Then:

1. Open Cloudflare Zero Trust → **Networks → Tunnels → Create a tunnel**. Choose **Cloudflared** and name it `marketingflow-ai`.
2. Under **Docker**, copy the token: the long text after `--token`. Put it into `.env.prod` as `CLOUDFLARE_TUNNEL_TOKEN=…`. Keep `CADDY_TLS=internal`.
3. Under **Public Hostnames**, add three hostnames. All three use the same service, `http://caddy:8080`:

| Subdomain | Domain | Service |
|---|---|---|
| *(empty)* | marketingflow-ai.com | `HTTP` → `caddy:8080` |
| `www` | marketingflow-ai.com | `HTTP` → `caddy:8080` |
| `n8n` (optional) | marketingflow-ai.com | `HTTP` → `caddy:8080` |

Cloudflare creates the DNS records itself. They are proxied `CNAME` records:

| Type | Name | Value |
|---|---|---|
| `CNAME` | `@` | `<tunnel-id>.cfargotunnel.com` |
| `CNAME` | `www` | `<tunnel-id>.cfargotunnel.com` |
| `CNAME` | `n8n` | `<tunnel-id>.cfargotunnel.com` |

Remove any older `A` records for these names first. Then set two options under SSL/TLS:
- **Always Use HTTPS**: on.
- Encryption mode: **Full**. Cloudflare's certificate faces the visitors.

`deploy-live.sh` starts the `cloudflared` container on its own when the token is set.

### C. Free ngrok dev domain (no domain of your own yet)

Every ngrok account gets one free, fixed address such as `backrest-steed-glimmer.ngrok-free.dev`. It needs no DNS records and no open ports. Set it up in four steps:

1. **Find the address:** in [dashboard.ngrok.com](https://dashboard.ngrok.com), open **Domains**. Your free address is listed there. Then open **Your Authtoken** and copy the token.
2. **Fill in `.env.prod`:**

   ```
   NGROK_AUTHTOKEN=<token>
   NGROK_DOMAIN=backrest-steed-glimmer.ngrok-free.dev
   APP_DOMAIN=backrest-steed-glimmer.ngrok-free.dev
   APP_BASE_URL=https://backrest-steed-glimmer.ngrok-free.dev
   FB_REDIRECT_URI=https://backrest-steed-glimmer.ngrok-free.dev/api/meta/callback
   CADDY_TLS=internal
   ```

3. **Deploy:** run `bash scripts/deploy-live.sh`. It starts the `ngrok` container, which points at `http://caddy:8080`.
4. **Use the address:** register the URLs of section 4 with `marketingflow-ai.com` replaced by the ngrok address.

The free plan has these limits:

- **Warning page:** the first time a visitor opens the site in a browser, ngrok shows a warning page first ("You are about to visit…"); "Visit Site" opens MarketingFlow and the browser remembers it. Webhooks and server-to-server calls are not affected. On another website the warning page would replace `widget.js`, so the chat code under Setup → Connections is a small loader there: it fetches the chat with the `ngrok-skip-browser-warning` header (the chat, its API and the shop's photos answer that CORS preflight). With an own domain the code is the plain `<script src>` line again.
- **One agent:** only one ngrok agent may run for the account at a time.
- **No n8n editor address:** there is no second address for the n8n editor. Open n8n with `docker compose … port n8n 5678` or an SSH tunnel instead.
- **An n8n outside this stack** (for example the editor at `http://localhost:5678`) reaches the live backend at `http://host.docker.internal:3101`: the app listens there on this computer only (`APP_LOCAL_PORT`, bound to 127.0.0.1). Give that n8n the workflow with this backend address and the credentials made from `.env.prod`, e.g. by running `docker/n8n-init.js` inside it with `N8N_BACKEND_URL=http://host.docker.internal:3101`, `N8N_TRIGGER_SECRET` and `N8N_CALLBACK_SECRET`.
- **Request allowance:** the free plan has a monthly request limit. Screenshots, load tests and other bulk work belong on `http://127.0.0.1:3101`, not on the public address.

**Moving to `marketingflow-ai.com` later:** take out the `NGROK_*` lines and put back the domain values, then run `deploy-live.sh` again.

## 3. Deploy

On the server, as a user who may run Docker (Docker Engine with the Compose plugin; Ubuntu 24.04 works). The commands below cover both cases:
- **No NVIDIA GPU:** the script adds `docker/compose.no-gpu.yml`, and Ollama then runs on the CPU. Plan at least 16 GB RAM.
- **NVIDIA GPU:** install the NVIDIA Container Toolkit first.

```bash
git clone <repository> marketingflow-ai && cd marketingflow-ai
bash scripts/deploy-live.sh --init      # .env.prod with fresh secrets (never overwrites one)
nano .env.prod                          # SUPER_ADMIN_EMAILS, ACME_EMAIL, CADDY_TLS, (CLOUDFLARE_TUNNEL_TOKEN), FB_*, SMTP_*
bash scripts/deploy-live.sh             # checks, builds, starts, verifies
```

### What the script checks before it starts anything

- `NODE_ENV=production`.
- `APP_BASE_URL=https://marketingflow-ai.com`.
- `SANDBOX_MODE` is off.
- The AI benchmark gate is on.
- **AI-00:** no paid AI key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and others) is in `.env.prod`.
- Every secret has 32 or more characters, and none is the same as in the development `.env`.
- The backup passphrase is set, so backups are encrypted.
- `SUPER_ADMIN_EMAILS` is set, with a first password of 16 or more characters.
- `CADDY_TLS` is valid.
- The n8n editor has basic auth.

### What it does

1. Builds the app image and validates the Caddyfile.
2. Runs `docker compose up -d`.
3. Waits until every service is healthy.
4. **The first start of an empty database seeds:**
   - business types and models;
   - plans;
   - the AI registry (Ollama only, no paid provider);
   - the workflows;
   - the Super Admin account from `SUPER_ADMIN_EMAILS` and `SEED_ADMIN_PASSWORD`.
5. `n8n-init` imports the 4 credentials and imports and activates `MfAiV2Workflow01`.

### What it verifies afterwards

- The paid-AI guard.
- The seed data and the Super Admin.
- AI-00 in the database: 0 paid providers enabled and 0 active paid authorisations.
- n8n refuses a wrong signature (401).
- A real WF-MKT-004 run goes app → n8n → steps → signed callback.
- Through Caddy with `Host: marketingflow-ai.com`:
  - `/api/health`, `/api/ready`, `/` and `/admin`;
  - http → https and `www` → apex;
  - `/internal` is closed;
  - the Meta webhook verification;
  - the security headers;
  - n8n basic auth;
  - the tunnel origin.
- Finally, whether `https://marketingflow-ai.com` answers from the internet with a trusted certificate.

### After DNS or the tunnel is in place

Repeat only the checks:

```bash
bash scripts/deploy-live.sh --verify
```

### Everyday commands

```bash
P="docker compose --env-file .env.prod -f docker-compose.yml -f docker-compose.prod.yml"   # add: -f docker/compose.no-gpu.yml without a GPU
$P ps                       # state of every service
$P logs -f web worker       # app logs (JSON lines)
$P exec backup /bin/sh /scripts/backup.sh now      # a backup now (daily anyway, encrypted, kept 14 days)
$P exec backup /bin/sh /scripts/backup.sh verify   # restore the newest into a scratch database and count it
git pull && bash scripts/deploy-live.sh            # update
```

### Notes

- **Super Admin login:**
  1. Open `https://marketingflow-ai.com/admin` and log in with `SUPER_ADMIN_EMAILS` and `SEED_ADMIN_PASSWORD` from `.env.prod`.
  2. Change the password and turn on two-step login.
  3. Then delete `SEED_ADMIN_PASSWORD` from `.env.prod`.
- **n8n editor:** `https://n8n.marketingflow-ai.com`. Caddy asks for `N8N_BASIC_AUTH_USER` / `N8N_BASIC_AUTH_PASSWORD` from `.env.prod`, then n8n asks for its own owner account. The first time, create that owner account at once.
  - `N8N_ALLOWED_IPS` can limit the editor to the office IP.
  - n8n in production: see `docs/N8N_LICENSING_AND_COMPLIANCE.md`. `ORCHESTRATION_ENGINE=bullmq` runs the same workflows without n8n.
- **Backups:** stored in `BACKUP_DIR` (`./backups/prod`) on the same server. Copy them to another place, for example with `rclone` to object storage.

### Memory, restarts and AI speed (one computer for everything)

**Incident, 3 Dec 2026.** A customer chat showed "AI error: Socket 'connect' timed out" and was handed to a person. What happened:
- Docker restarted, and both stacks came back: the development stack had `restart: always` too.
- The Docker VM (7.6 GB RAM, 2 GB swap) ran out of memory and swap. For several minutes MongoDB could not even answer its own ping.
- The agent treated the database timeout like any other error and handed the chat to a person.

What changed:
- **Restart policy.** `docker-compose.yml` uses `restart: ${RESTART_POLICY:-always}`. The development `.env` sets `RESTART_POLICY=unless-stopped`, so a stopped development stack stays stopped after a restart of Docker. `deploy-live.sh` stops a running development stack before it starts the live one and sets its containers to `restart: no` (`KEEP_DEV=1` keeps it running). `unless-stopped` alone was not enough: Docker Desktop on Windows started the stopped development containers again after a reboot, two Ollamas fought over the 4 GB GPU and chat answers took 5–50 s.
- **MongoDB pool** (`src/db.js`): 4–30 connections (`MONGO_POOL_MIN`, `MONGO_POOL_MAX`), heartbeat every 5 s, retried reads and writes, connect timeout 10 s.
- **No handoff on passing errors** (`src/services/agent.js`, `isTransient`):
  - A database timeout, a busy model or a network error is not a reason for a person.
  - The chat is answered from approved facts if one fits. Otherwise it is tried again after 8 s, 30 s and 90 s.
  - After the last try the customer gets a short "we will answer soon" message in their language, and staff are told. The AI is not paused.
  - A closed benchmark gate (`AI_NOT_LIVE`) is not a passing error.
- **Models stay loaded.** In production `OLLAMA_KEEP_ALIVE=-1`. The worker loads the chat model and the embedding model again within 2 minutes after Ollama restarts (`src/ai/warm.js`, every 120 s; `AI_WARMUP=off` turns it off). `AI_FULL_GPU_MODELS` (default `qwen3:4b-instruct-2507-q4_K_M,qwen3:4b`) puts the whole model on the GPU: about 2.5 times faster than Ollama's own split on a 4 GB card. The deploy script waits for the model and reports where it runs.
- **Fast answers without the model.** These come from the database or approved facts in 0.05–0.25 s:
  - greetings;
  - product, price, size, stock and category questions;
  - colour and size questions ("Do you have black abaya in size 54?"), answered from the variants that are in stock;
  - "what do you sell?" ("ki ki product ache?", "What types sale", "কি কি পণ্য আছে?"): the products in stock by category, with prices;
  - a price question that names no product ("Price koto?", "দাম কত?", "What are your prices?"): the product the chat is about, else the price list of everything in stock with exact prices;
  - delivery, payment, return and product questions that one approved fact answers in the customer's language;
  - a product question with a delivery, payment or return part ("Queen Abaya er size ki ki ache ar Dhaka er baire delivery charge koto?"): the product from the database plus the shop's fact. No fact for that part: the model answers the whole question.
- **Replies match the customer's language.** Answers from the database come in Bangla, Banglish or English, matching the customer's message.
- **The introduction only answers a greeting.** "I'm the shop's AI assistant…" is sent only when the first message is just a greeting, in the customer's language. A first message with a real question gets its answer and nothing in front of it.
- **Prices in model answers.** Code rewrites every price the model writes to the live price. A range the model wrote ("৳1,250–৳1,500") is treated as one amount. Before 4 Dec only the second number was replaced, which gave "৳1,250–৳1000-1250".
- **Knowledge.** `scripts/seed-knowledge.js` adds approved facts in English, Bangla and Banglish, then rebuilds the search index of all approved facts (`--clear` removes them again).
  - For the real workspace it only adds facts taken from its own approved facts and catalogue.
  - The address, opening hours, fabrics and care instructions of a real shop must come from its owner (Setup → AI Training).
- **Windows / Docker Desktop.** The other projects' containers on the same Docker share this memory. If the computer has less than 1 GB free, Docker Desktop itself can stop answering. Close what you don't need, or give WSL a fixed size in `%USERPROFILE%\.wslconfig`.

**Laptop GPU heat.** Under sustained load the RTX 3050 Ti reaches 87–88 °C and slows to about 15 tokens per second, against 31–49 when cool. Start a benchmark only on a cool GPU with nothing else running (`docs/BENCHMARK.md`).

### Sample data for a presentation

`scripts/seed-presentation.js` adds sample data around a workspace's real data. It never changes the workspace's products, Facebook Page or conversations.
- It adds leads, orders of the real products (no stock is taken), a demo ad account with campaigns and 30 days of numbers, content items, approved Nagad facts, an EID10 offer (the AI may not offer it), AI usage for the other workspaces and AI cost allocations.
- It records every id it adds, and `--clear` removes exactly those.

```bash
docker cp scripts/seed-presentation.js mfp-worker:/app/scripts/
docker exec mfp-worker node scripts/seed-presentation.js [--org <id>]      # add
docker exec mfp-worker node scripts/seed-presentation.js --clear [--org <id>]  # remove again
```

## 4. URLs to register with Meta, WhatsApp and payment gateways

### Meta app (developers.facebook.com → your app)

| Where | Value |
|---|---|
| App settings → Basic → App domains | `marketingflow-ai.com` |
| App settings → Basic → Privacy policy URL | `https://marketingflow-ai.com/privacy` |
| App settings → Basic → Terms of service URL | `https://marketingflow-ai.com/terms` |
| App settings → Basic → User data deletion → Data deletion callback URL | `https://marketingflow-ai.com/api/meta/data-deletion` |
| Facebook Login for Business → Settings → Valid OAuth Redirect URIs | `https://marketingflow-ai.com/api/meta/callback` |
| Facebook Login for Business → Deauthorize callback URL | `https://marketingflow-ai.com/api/meta/deauthorize` |
| Webhooks → Page, Instagram → Callback URL | `https://marketingflow-ai.com/api/webhooks/meta` |
| Webhooks → Verify token | `META_WEBHOOK_VERIFY_TOKEN` from `.env.prod` |

**Settings in `.env.prod`:**
- `FB_APP_ID`, `FB_APP_SECRET`, `FB_CONFIG_ID`.
- `FB_REDIRECT_URI=https://marketingflow-ai.com/api/meta/callback`. It must be exactly the redirect URI entered in Meta.

**Two address forms, same handler:**

| Purpose | Form above | Older form |
|---|---|---|
| Login callback | `/api/meta/callback` | `/auth/facebook/callback` |
| Webhook | `/api/webhooks/meta` | `/webhooks/meta` |

**Automatic webhook subscription:** once the app ID, secret and verify token are set, the app subscribes the Page and Instagram webhooks by itself at every start, using `https://marketingflow-ai.com/webhooks/meta`. Both forms reach the same handler.

### WhatsApp Cloud API (the same Meta app → WhatsApp → Configuration)

| Where | Value |
|---|---|
| Webhook → Callback URL | `https://marketingflow-ai.com/api/webhooks/meta` |
| Webhook → Verify token | `META_WEBHOOK_VERIFY_TOKEN` from `.env.prod` |
| Webhook fields | `messages` (and `message_template_status_update`) |

The phone number ID and access token are entered per shop in the app: Settings → Connections → WhatsApp.

### Payment gateways

**SSLCommerz:**

| Where | Value |
|---|---|
| Merchant panel → IPN URL | `https://marketingflow-ai.com/webhooks/payments/sslcommerz` |
| Success / fail / cancel URL | Sent by the app with every payment: `https://marketingflow-ai.com/pay/return/<payment id>`. Nothing to enter. |

**bKash:**

| Where | Value |
|---|---|
| Callback URL | Sent with every payment: `https://marketingflow-ai.com/pay/return/<payment id>` |
| Merchant whitelist (if asked) | `marketingflow-ai.com` |

### Couriers

| Courier | Value |
|---|---|
| Pathao, Steadfast, RedX status webhook | `https://marketingflow-ai.com/webhooks/courier/<workspace id>/<courier>`. The app shows the exact address per shop under Settings → Connections. |

### WooCommerce / Shopify and the website chat

Each shop copies its own addresses from the app.

## 5. Security in this setup

- **Encryption in transit:** TLS 1.2/1.3 only. HTTP/3 is on.
- **Response headers:**
  - HSTS: one year.
  - `X-Content-Type-Options: nosniff`.
  - `X-Frame-Options: SAMEORIGIN`.
  - `Referrer-Policy: strict-origin-when-cross-origin`.
  - The `Server` and `X-Powered-By` headers are removed.
- **Session cookie:** `HttpOnly`, `SameSite=Lax` and `Secure`. The app sees https through `X-Forwarded-Proto`, and trusts it only from private addresses: Caddy and cloudflared.
- **Client addresses:** login rate limits use the real client IP. Caddy believes `X-Forwarded-For` only from private addresses, so a visitor can't make up their own.
- **Private services:** databases, cache, object storage, AI and n8n have no host port. `/internal/*` is closed at Caddy.
- **Content-Security-Policy:** the dashboard runs only its own script files (no inline code) and talks only to its own server.
- **Two-step login:** Super Admins and workspace owners must set it up before the panel or workspace answers (403 `MFA_SETUP`). Keep each set-up key and its recovery codes in a password manager; on this computer they are in the git-ignored `.secrets/` folder.
- **AI quality gate:** `AI_BENCHMARK_GATE=on`. A model answers customers only after its family passed the benchmark on this server (Super Admin → AI → Benchmark). Until then the chat answers prices and stock from the database and policy questions word for word from approved facts (Knowledge), and hands everything else to a person.
- **AI-00:** no paid AI key exists anywhere in the configuration. A paid provider can only be switched on by a Super Admin inside the app, with two-step login, a reason, a monthly cap and an expiry. The deploy script refuses to start when a paid key appears in `.env.prod`.
