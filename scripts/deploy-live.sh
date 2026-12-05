#!/usr/bin/env bash
# MarketingFlow AI V2: production deployment on https://marketingflow-ai.com in one command (docs/LIVE_DOMAIN_SETUP.md).
#   bash scripts/deploy-live.sh --init     writes .env.prod with fresh secrets (only when there is none), then stops
#   bash scripts/deploy-live.sh            checks .env.prod, builds, starts, waits until healthy, verifies everything
#   bash scripts/deploy-live.sh --verify   only the checks, against the running stack
# The first start of an empty database seeds the taxonomy, plans, AI registry, workflows and the Super Admin
# (SUPER_ADMIN_EMAILS + SEED_ADMIN_PASSWORD); n8n-init imports and activates MfAiV2Workflow01. Both are safe to repeat.
# Ends with 1 when a check fails. Secrets are never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=${ENV_FILE:-.env.prod}
MODE=${1:-deploy}
fail=0
ok() { printf '  \033[32m✔\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✘\033[0m %s\n' "$*"; fail=1; }
info() { printf '\n\033[1m%s\033[0m\n' "$*"; }
val() { [ -f "$ENV_FILE" ] || return 0; { grep -E "^$1=" "$ENV_FILE" || true; } | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'; }
rand() { openssl rand -hex 32 2>/dev/null || node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'; }
setv() { # KEY VALUE: replaces the line KEY=… in ENV_FILE (the value may hold / & $)
  K="$1" V="$2" node -e 'const fs=require("fs"),f=process.argv[1];let t=fs.readFileSync(f,"utf8");const k=process.env.K,v=process.env.V;const re=new RegExp("^"+k+"=.*$","m");t=re.test(t)?t.replace(re,()=>k+"="+v):t+"\n"+k+"="+v+"\n";fs.writeFileSync(f,t)' "$ENV_FILE"
}

# ---------- --init: a new .env.prod ----------
if [ "$MODE" = "--init" ]; then
  if [ -f "$ENV_FILE" ]; then echo "$ENV_FILE already exists: nothing changed"; exit 0; fi
  cp .env.prod.example "$ENV_FILE"
  for k in TOKEN_ENC_KEY PAYMENT_WEBHOOK_SECRET S3_SECRET_KEY METRICS_TOKEN META_WEBHOOK_VERIFY_TOKEN N8N_TRIGGER_SECRET N8N_CALLBACK_SECRET N8N_DB_PASSWORD N8N_ENCRYPTION_KEY BACKUP_PASSPHRASE; do setv "$k" "$(rand)"; done
  setv SEED_ADMIN_PASSWORD "Mf-$(rand | cut -c1-22)"
  pw=$(rand | cut -c1-24)
  hash=$(docker run --rm caddy:2.10-alpine caddy hash-password --plaintext "$pw" | tr -d '\r')
  setv N8N_BASIC_AUTH_PASSWORD "$pw"
  setv N8N_BASIC_AUTH_HASH "'$hash'"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  echo "Wrote $ENV_FILE with fresh secrets. Check the domain, ACME_EMAIL, CADDY_TLS and SUPER_ADMIN_EMAILS, then run: bash scripts/deploy-live.sh"
  exit 0
fi

[ -f "$ENV_FILE" ] || { echo "$ENV_FILE is missing: run  bash scripts/deploy-live.sh --init  first"; exit 1; }
DOMAIN=$(val APP_DOMAIN); DOMAIN=${DOMAIN:-marketingflow-ai.com}
N8N_DOMAIN=$(val N8N_DOMAIN); N8N_DOMAIN=${N8N_DOMAIN:-n8n.$DOMAIN}
ENGINE=$(val ORCHESTRATION_ENGINE); ENGINE=${ENGINE:-bullmq}
HTTP_PORT=$(val HTTP_PORT); HTTP_PORT=${HTTP_PORT:-80}
HTTPS_PORT=$(val HTTPS_PORT); HTTPS_PORT=${HTTPS_PORT:-443}
TUNNEL=$(val CLOUDFLARE_TUNNEL_TOKEN)
NGROK=$(val NGROK_AUTHTOKEN)
# MSYS_NO_PATHCONV: Git Bash on Windows leaves the /paths inside containers alone
DC=(env MSYS_NO_PATHCONV=1 docker compose --env-file "$ENV_FILE" -f docker-compose.yml -f docker-compose.prod.yml)
docker info --format '{{range $k, $v := .Runtimes}}{{$k}} {{end}}' | grep -qw nvidia || DC+=(-f docker/compose.no-gpu.yml)
PROFILES=()
[ "$ENGINE" = "n8n" ] && PROFILES+=(--profile n8n)
[ -n "$TUNNEL" ] && PROFILES+=(--profile tunnel)
[ -n "$NGROK" ] && PROFILES+=(--profile ngrok)
DC+=("${PROFILES[@]}")

# ---------- 1. .env.prod ----------
info "1. Checking $ENV_FILE"
[ "$(val NODE_ENV)" = "production" ] && ok "NODE_ENV=production" || bad "NODE_ENV must be production"
[ "$(val APP_BASE_URL)" = "https://$DOMAIN" ] && ok "APP_BASE_URL=https://$DOMAIN" || bad "APP_BASE_URL must be https://$DOMAIN (is: $(val APP_BASE_URL))"
[ "$(val SANDBOX_MODE)" != "on" ] && ok "SANDBOX_MODE off (no test gateway, no demo logins)" || bad "SANDBOX_MODE must be off in production"
[ "$(val AI_BENCHMARK_GATE)" != "off" ] && ok "AI benchmark gate on" || bad "AI_BENCHMARK_GATE must stay on"
if grep -qE '^(OPENAI|ANTHROPIC|GEMINI|GOOGLE_AI|GROQ|COHERE|MISTRAL|OPENROUTER|DEEPSEEK|AI)_API_KEY=.+' "$ENV_FILE"; then bad "AI-00: a paid AI key is in $ENV_FILE (remove it; a Super Admin adds paid AI in the app, capped and expiring)"; else ok "AI-00: no paid AI key"; fi
secrets=(TOKEN_ENC_KEY PAYMENT_WEBHOOK_SECRET S3_SECRET_KEY METRICS_TOKEN META_WEBHOOK_VERIFY_TOKEN BACKUP_PASSPHRASE)
[ "$ENGINE" = "n8n" ] && secrets+=(N8N_TRIGGER_SECRET N8N_CALLBACK_SECRET N8N_DB_PASSWORD N8N_ENCRYPTION_KEY)
weak=(); reused=()
for k in "${secrets[@]}"; do
  v=$(val "$k"); [ ${#v} -ge 32 ] || weak+=("$k")
  if [ -f .env ] && [ -n "$v" ] && [ "$(ENV_FILE=.env val "$k")" = "$v" ]; then reused+=("$k"); fi
done
[ ${#weak[@]} -eq 0 ] && ok "${#secrets[@]} secrets of 32+ characters (backups encrypted)" || bad "too short or empty: ${weak[*]}"
[ ${#reused[@]} -eq 0 ] && ok "no secret is shared with the development .env" || bad "the same as in .env: ${reused[*]}"
pw=$(val SEED_ADMIN_PASSWORD)
[ -n "$(val SUPER_ADMIN_EMAILS)" ] && [ ${#pw} -ge 16 ] && ok "Super Admin $(val SUPER_ADMIN_EMAILS | cut -d, -f1) with a strong first password" || bad "SUPER_ADMIN_EMAILS and SEED_ADMIN_PASSWORD (16+ characters) are needed"
tls=$(val CADDY_TLS)
case "$tls" in internal) ok "TLS: Caddy's own certificate (Cloudflare Tunnel / local)";; *@*) ok "TLS: Let's Encrypt for $tls";; *) bad "CADDY_TLS must be an email address or internal";; esac
if [ "$ENGINE" = "n8n" ]; then
  [ -n "$(val N8N_BASIC_AUTH_USER)" ] && [[ "$(val N8N_BASIC_AUTH_HASH)" == \$2* ]] && ok "n8n editor behind basic auth ($N8N_DOMAIN)" || bad "N8N_BASIC_AUTH_USER and a bcrypt N8N_BASIC_AUTH_HASH are needed (deploy-live.sh --init makes them)"
fi
if [ -n "$NGROK" ]; then
  [ "$(val NGROK_DOMAIN)" = "$DOMAIN" ] && ok "ngrok dev domain $DOMAIN (APP_DOMAIN = NGROK_DOMAIN)" || bad "with NGROK_AUTHTOKEN, NGROK_DOMAIN and APP_DOMAIN must be the same ngrok domain"
fi
if [ $fail -ne 0 ]; then echo; echo "Nothing was started: correct $ENV_FILE first."; exit 1; fi
"${DC[@]}" config -q && ok "compose files valid ($([ "${DC[*]}" != "${DC[*]/no-gpu/}" ] && echo "Ollama on the CPU" || echo "Ollama on the NVIDIA GPU")${TUNNEL:+, Cloudflare Tunnel}${NGROK:+, ngrok})" || { bad "docker compose config failed"; exit 1; }

# ---------- 2. build and start ----------
if [ "$MODE" != "--verify" ]; then
  info "2. Building and starting (project marketingflow-ai-prod)"
  "${DC[@]}" build web
  "${DC[@]}" run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && ok "Caddyfile valid" || { bad "Caddyfile is not valid"; "${DC[@]}" run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || true; exit 1; }
  "${DC[@]}" up -d --remove-orphans
fi

info "3. Waiting until every service is healthy"
once="ollama-models n8n-init"
for i in $(seq 1 90); do
  waiting=""; broken=""
  while IFS="|" read -r svc state health code; do
    case " $once " in
      *" $svc "*) [ "$svc" = "n8n-init" ] && [ "$state" = "exited" ] && [ "$code" != "0" ] && broken+=" $svc"; [ "$svc" = "n8n-init" ] && [ "$state" != "exited" ] && waiting+=" $svc"; continue;;
    esac
    [ "$state" = "running" ] && { [ "$health" = "healthy" ] || [ -z "$health" ]; } || waiting+=" $svc"
  done < <("${DC[@]}" ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' | tr -d '\r')
  [ -n "$broken" ] && { bad "ended with an error:$broken"; "${DC[@]}" logs --tail 30 $broken; exit 1; }
  [ -z "$waiting" ] && break
  [ "$i" = 90 ] && { bad "not healthy after 15 minutes:$waiting"; "${DC[@]}" ps; exit 1; }
  sleep 10
done
n=$("${DC[@]}" ps --format '{{.Service}}' | wc -l | tr -d ' ')
ok "$n services running and healthy, restart: always"
[ "$ENGINE" = "n8n" ] && { "${DC[@]}" logs n8n-init 2>/dev/null | grep -E "credentials|workflow" | sed 's/^[^|]*| */    n8n-init: /' | tail -3; }
models=$("${DC[@]}" ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' | awk '$1=="ollama-models"{print $2, $3}')
case "$models" in "exited 0") ok "Ollama models are in place";; running*) echo "  … Ollama is still downloading its models (about 5 GB); until then AI tasks use templates, rules or people";; *) bad "ollama-models: $models";; esac
# With an NVIDIA GPU: Ollama looks for it once at start. When many services start at the same time that search can time
# out, and every answer then runs on the CPU (3-4 times slower, the AI benchmark fails). One restart of Ollama finds it.
if [ "${DC[*]}" = "${DC[*]/no-gpu/}" ]; then
  gpu_ok() { "${DC[@]}" logs ollama 2>/dev/null | grep 'inference compute' | tail -1 | grep -q 'library=CUDA'; }
  if ! gpu_ok; then
    echo "  … Ollama did not find the GPU at start: restarting Ollama once"
    "${DC[@]}" restart ollama >/dev/null 2>&1
    for _ in $(seq 1 30); do [ "$("${DC[@]}" ps --format '{{.Service}} {{.Health}}' | awk '$1=="ollama"{print $2}')" = healthy ] && break; sleep 3; done
  fi
  gpu_ok && ok "Ollama uses the NVIDIA GPU" || bad "Ollama runs on the CPU although an NVIDIA GPU is there (docker logs mfp-ollama)"
fi
# The development stack (mf2-*) on the same computer: both stacks together need more than Docker's 8 GB, Docker swaps,
# and MongoDB stops answering for minutes (chats then failed with "Socket 'connect' timed out"). It is stopped, and kept
# stopped when Docker starts again: restart policy "no". "unless-stopped" was not enough: Docker Desktop on Windows
# started the stopped mf2-* containers again after a reboot, two Ollamas fought over the 4 GB GPU and every chat answer
# took 5-50 s. "docker compose up" in development still starts it as usual. KEEP_DEV=1 leaves it alone.
if [ "${KEEP_DEV:-0}" != 1 ]; then
  dev=$(docker ps -a --format '{{.Names}}' | grep '^mf2-' | grep -v -e ollama-models -e n8n-init || true)
  if [ -n "$dev" ]; then
    if docker ps --format '{{.Names}}' | grep -q '^mf2-'; then echo "  … the development stack (mf2-*) is running: stopping it (it needs the same memory)"; docker stop $dev >/dev/null 2>&1; fi
    docker update --restart no $dev >/dev/null 2>&1
    ok "development stack stopped, and stays stopped after a restart of Docker"
  fi
fi
# The worker loads the chat and embedding models at start and keeps them loaded (src/ai/warm.js, OLLAMA_KEEP_ALIVE=-1)
for _ in $(seq 1 36); do "${DC[@]}" exec -T ollama ollama ps 2>/dev/null | grep -q '^qwen3' && break; sleep 5; done
where=$("${DC[@]}" exec -T ollama ollama ps 2>/dev/null | awk '/^qwen3/{for(i=1;i<=NF;i++) if($i ~ /GPU|CPU/){print $(i-1), $i; exit}}')
"${DC[@]}" exec -T ollama ollama ps 2>/dev/null | grep -q '^qwen3' && ok "AI chat model loaded and kept in memory (${where:-?})" || bad "the chat model is not loaded after 3 minutes (docker logs mfp-worker | grep warm-up)"

# ---------- 4. checks ----------
info "4. Verifying"
if command -v node >/dev/null && [ -d node_modules ]; then node scripts/check-paid-ai.js >/dev/null && ok "paid-AI guard (code, env files, n8n workflow)" || bad "paid-AI guard failed: node scripts/check-paid-ai.js"; else "${DC[@]}" exec -T web node scripts/check-paid-ai.js >/dev/null && ok "paid-AI guard (in the image)" || bad "paid-AI guard failed"; fi
"${DC[@]}" exec -T web node scripts/verify-live.js | sed 's/^/  /' || fail=1

H=(-s -o /dev/null --max-time 20 --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" --resolve "www.$DOMAIN:$HTTPS_PORT:127.0.0.1" --resolve "$N8N_DOMAIN:$HTTPS_PORT:127.0.0.1" --resolve "$DOMAIN:$HTTP_PORT:127.0.0.1")
[ "$tls" = "internal" ] && H+=(-k)
url() { echo "https://$1:$HTTPS_PORT$2" | sed "s/:443\//\//"; }
code() { curl "${H[@]}" -w '%{http_code}' "$@" || true; }
expect() { local want=$1 name=$2; shift 2; local got; got=$(code "$@"); [[ " $want " == *" $got "* ]] && ok "$name → $got" || bad "$name → $got (expected $want)"; }
# right after the web container was replaced, Caddy may answer 503 for some seconds (old connections): wait up to 60 s
for _ in $(seq 1 30); do [ "$(code "$(url "$DOMAIN" /api/health)")" = 200 ] && break; sleep 2; done
expect "200" "https://$DOMAIN/api/health" "$(url "$DOMAIN" /api/health)"
expect "200" "https://$DOMAIN/api/ready" "$(url "$DOMAIN" /api/ready)"
expect "200" "https://$DOMAIN/ (workspace)" "$(url "$DOMAIN" /)"
loc=$(curl "${H[@]}" -w '%{http_code} %{redirect_url}' "$(url "$DOMAIN" /admin)" || true)
[[ "$loc" == 302*"#admin" ]] && ok "https://$DOMAIN/admin → Super Admin panel ($loc)" || bad "/admin → $loc"
loc=$(curl "${H[@]}" -w '%{http_code} %{redirect_url}' "http://$DOMAIN:$HTTP_PORT/api/health" || true)
[[ "$loc" == 30[18]\ https://$DOMAIN* ]] && ok "http:// → https:// ($loc)" || bad "http:// redirect → $loc"
loc=$(curl "${H[@]}" -w '%{http_code} %{redirect_url}' "$(url "www.$DOMAIN" /pricing?x=1)" || true)
[[ "$loc" == "301 https://$DOMAIN/pricing?x=1" ]] && ok "www.$DOMAIN → $DOMAIN ($loc)" || bad "www redirect → $loc"
expect "404" "/internal/* is not public" -X POST "$(url "$DOMAIN" /internal/n8n/step)"
expect "403" "Meta webhook refuses a wrong verify token (/api/webhooks/meta)" "$(url "$DOMAIN" "/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")"
expect "403" "Meta webhook refuses a wrong verify token (/webhooks/meta)" "$(url "$DOMAIN" "/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")"
vt=$(val META_WEBHOOK_VERIFY_TOKEN)
body=$(curl -s --max-time 20 "${H[@]:3}" "$(url "$DOMAIN" "/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=$vt&hub.challenge=4711")" || true)
[ "$body" = "4711" ] && ok "Meta webhook verification answers the challenge" || bad "Meta webhook verification → '$body'"
hdr=$(curl -sI --max-time 20 "${H[@]:3}" "$(url "$DOMAIN" /)" | tr -d '\r' || true)
for h in Strict-Transport-Security X-Content-Type-Options X-Frame-Options Referrer-Policy; do echo "$hdr" | grep -qi "^$h:" || bad "header $h missing"; done
echo "$hdr" | grep -qi '^Strict-Transport-Security:' && echo "$hdr" | grep -qi '^X-Frame-Options:' && ok "security headers: HSTS, nosniff, X-Frame-Options, Referrer-Policy"
if [ "$ENGINE" = "n8n" ]; then
  expect "401" "https://$N8N_DOMAIN without a password" "$(url "$N8N_DOMAIN" /healthz)"
  expect "200" "https://$N8N_DOMAIN with the basic-auth password" -u "$(val N8N_BASIC_AUTH_USER):$(val N8N_BASIC_AUTH_PASSWORD)" "$(url "$N8N_DOMAIN" /healthz)"
fi
t=$("${DC[@]}" exec -T caddy wget -qO- --header "Host: $DOMAIN" --header "X-Forwarded-Proto: https" http://127.0.0.1:8080/api/health 2>/dev/null || true)
[[ "$t" == *'"ok":true'* ]] && ok "Cloudflare Tunnel origin http://caddy:8080 answers" || bad "tunnel origin http://caddy:8080 → $t"

# ---------- 5. on the internet ----------
info "5. Live on the internet"
if [ -n "$TUNNEL" ]; then
  "${DC[@]}" ps cloudflared --format '{{.Health}}' | grep -q healthy && ok "Cloudflare Tunnel connected" || bad "Cloudflare Tunnel not connected: docker logs mfp-cloudflared"
fi
if [ -n "$NGROK" ]; then
  "${DC[@]}" ps ngrok --format '{{.Health}}' | grep -q healthy && ok "ngrok tunnel online (https://$DOMAIN)" || bad "ngrok tunnel not online: docker logs mfp-ngrok"
fi
live=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$DOMAIN/api/health" 2>/dev/null || true)
if [ "$live" = "200" ]; then ok "https://$DOMAIN/api/health → 200 with a trusted certificate: LIVE"
else echo "  … https://$DOMAIN is not reachable from here yet (answer: ${live:-none}). Add the DNS records of docs/LIVE_DOMAIN_SETUP.md$([ -z "$TUNNEL$NGROK" ] && echo ", or set CLOUDFLARE_TUNNEL_TOKEN or NGROK_AUTHTOKEN") and run: bash scripts/deploy-live.sh --verify"; fi

echo
if [ $fail -eq 0 ]; then echo "✅ All checks passed. Stack: docker compose --env-file $ENV_FILE -f docker-compose.yml -f docker-compose.prod.yml ps"; else echo "❌ A check failed (see ✘ above)."; fi
exit $fail
