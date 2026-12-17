#!/usr/bin/env bash
# MarketingFlow AI V2 on a cloud VPS, 24/7 and independent of this PC (docker-compose.cloud.yml, docs/PC_INDEPENDENT_24_7_CLOUD.md).
#
# From your PC (Git Bash, macOS or Linux), one command:
#   bash scripts/deploy-cloud-24-7.sh root@203.0.113.10                      domain = 203-0-113-10.sslip.io (no DNS needed)
#   bash scripts/deploy-cloud-24-7.sh root@203.0.113.10 --domain shop.example.com --email you@example.com
#   bash scripts/deploy-cloud-24-7.sh root@203.0.113.10 --ngrok              keep today's ngrok link (stop the PC's ngrok first)
#   bash scripts/deploy-cloud-24-7.sh root@203.0.113.10 --standby            site only (no worker, no n8n): try it next to the PC
#   bash scripts/deploy-cloud-24-7.sh root@203.0.113.10 --cutover            start worker + n8n (+ ngrok) after --standby
#   bash scripts/deploy-cloud-24-7.sh --verify root@203.0.113.10             only the checks
# Options: --key ~/.ssh/id_ed25519   --port 22   --dir /opt/marketingflow   --env .env.native (the settings to copy)
#
# What it does: makes .env.cloud from your settings (Atlas DATABASE_URL, secrets, Facebook app, SMTP: never printed),
# copies the code + .env.cloud over SSH, and on the VPS: installs Docker (if missing), adds swap on a small VPS, opens
# only 22/80/443, builds and starts web, worker, redis (AOF), n8n (+ the workflow MfAiV2Workflow01 and its 4 credentials)
# and Caddy (Let's Encrypt), then checks https, /api/ready, Redis AOF, the workflow and the signed n8n round trip.
# The database stays MongoDB Atlas (nothing in it is copied, changed or deleted). No Ollama, no paid AI turned on.
#
# ONE stack at a time on the same Atlas database: two workers would send the same follow-ups twice. Use --standby first,
# then stop the PC stack (docs/PC_INDEPENDENT_24_7_CLOUD.md "Cut-over") and run --cutover.
set -euo pipefail
cd "$(dirname "$0")/.."

ok() { printf '  \033[32m✔\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✘\033[0m %s\n' "$*"; FAIL=1; }
info() { printf '\n\033[1m%s\033[0m\n' "$*"; }
FAIL=0
DIR=/opt/marketingflow
COMPOSE="docker compose -f docker-compose.cloud.yml --env-file .env.cloud"

# ======================================================================================================================
# On the VPS (the script calls itself there with --on-server)
# ======================================================================================================================
if [ "${1:-}" = "--on-server" ]; then
  MODE=${2:-full}
  cd "$DIR"
  SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo"
  val() { { grep -E "^$1=" .env.cloud || true; } | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'; }
  setv() { K="$1" V="$2" python3 - <<'PY'
import os, re
p = ".env.cloud"; k = os.environ["K"]; v = os.environ["V"]
t = open(p).read()
line = f"{k}={v}"
t = re.sub(rf"^{re.escape(k)}=.*$", lambda m: line, t, flags=re.M) if re.search(rf"^{re.escape(k)}=", t, re.M) else t.rstrip("\n") + "\n" + line + "\n"
open(p, "w").write(t)
PY
  }

  info "1 · Docker"
  if ! command -v docker >/dev/null 2>&1; then
    curl -fsSL https://get.docker.com | $SUDO sh >/dev/null
  fi
  $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
  docker compose version >/dev/null 2>&1 && ok "Docker $(docker --version | cut -d' ' -f3 | tr -d ,) with compose, starts at boot" || { bad "docker compose is missing"; exit 1; }

  info "2 · Memory and firewall"
  mem=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
  if [ "$mem" -lt 2600 ] && ! swapon --show | grep -q .; then
    $SUDO fallocate -l 2G /swapfile 2>/dev/null || $SUDO dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
    $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile >/dev/null && $SUDO swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
    $SUDO sysctl -qw vm.swappiness=20 || true
    ok "${mem} MB RAM: 2 GB swap added (the image build needs it on a 1 GB VPS)"
  else ok "${mem} MB RAM, swap: $(swapon --show --noheadings | awk '{print $3}' | head -1)"; fi
  if command -v ufw >/dev/null 2>&1; then
    $SUDO ufw allow 22/tcp >/dev/null; $SUDO ufw allow 80/tcp >/dev/null; $SUDO ufw allow 443/tcp >/dev/null; $SUDO ufw allow 443/udp >/dev/null
    $SUDO ufw --force enable >/dev/null && ok "firewall: only 22, 80, 443 are open"
  else ok "no ufw: open 22, 80 and 443 in your provider's firewall"; fi

  info "3 · Settings"
  [ -f .env.cloud ] || { bad ".env.cloud is missing"; exit 1; }
  chmod 600 .env.cloud
  if [ -z "$(val N8N_BASIC_AUTH_HASH)" ]; then
    pw=$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | cut -c1-20)
    hash=$(docker run --rm caddy:2.10-alpine caddy hash-password --plaintext "$pw" | tr -d '\r')
    setv N8N_BASIC_AUTH_USER admin; setv N8N_BASIC_AUTH_HASH "'$hash'"
    umask 077; echo "$pw" > "$DIR/.n8n-editor-password"
    ok "n8n editor login: admin + the password in $DIR/.n8n-editor-password (not printed)"
  fi
  for k in DATABASE_URL TOKEN_ENC_KEY N8N_TRIGGER_SECRET N8N_CALLBACK_SECRET N8N_ENCRYPTION_KEY APP_DOMAIN N8N_DOMAIN; do
    [ -n "$(val $k)" ] && ok "$k is set" || bad "$k is missing in .env.cloud"
  done
  [ "$FAIL" = 0 ] || exit 1

  info "4 · Build and start ($MODE)"
  PROFILE=""; [ "$(val CLOUD_NGROK)" = "1" ] && [ "$MODE" != "standby" ] && PROFILE="--profile ngrok"
  $COMPOSE build web
  if [ "$MODE" = "standby" ]; then
    $COMPOSE up -d redis web caddy
    $COMPOSE stop worker n8n ngrok >/dev/null 2>&1 || true
  else
    $COMPOSE $PROFILE up -d --remove-orphans
  fi
  for i in $(seq 1 60); do
    s=$(docker inspect -f '{{.State.Health.Status}}' mfc-web 2>/dev/null || echo starting)
    [ "$s" = healthy ] && break; sleep 6
  done
  [ "$s" = healthy ] && ok "web is healthy" || bad "web is not healthy after 6 minutes: docker logs mfc-web"
  exit $FAIL
fi

# ======================================================================================================================
# On your PC
# ======================================================================================================================
VERIFY_ONLY=0; MODE=full; DOMAIN=""; EMAIL=""; NGROK=0; KEY=""; PORT=22; ENV_SRC=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --verify) VERIFY_ONLY=1 ;;
    --standby) MODE=standby ;;
    --cutover) MODE=cutover ;;
    --ngrok) NGROK=1 ;;
    --domain) DOMAIN="$2"; shift ;;
    --email) EMAIL="$2"; shift ;;
    --key) KEY="$2"; shift ;;
    --port) PORT="$2"; shift ;;
    --dir) DIR="$2"; shift ;;
    --env) ENV_SRC="$2"; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done
TARGET=${ARGS[0]:-}
[ -n "$TARGET" ] || { sed -n '2,22p' "$0"; echo; echo "Give the VPS as user@address (an SSH login that works: ssh user@address)."; exit 1; }
SSH=(ssh -p "$PORT" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30); [ -n "$KEY" ] && SSH+=(-i "$KEY")
HOST=${TARGET#*@}

info "MarketingFlow AI V2 → $TARGET ($MODE)"
"${SSH[@]}" -o BatchMode=yes -o ConnectTimeout=15 "$TARGET" true 2>/dev/null && ok "SSH works" || { bad "SSH to $TARGET does not work (key login needed: ssh-copy-id $TARGET)"; exit 1; }
IP=$("${SSH[@]}" "$TARGET" "curl -fsS4 --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print \$1}'" | tr -d '\r\n')
[ -n "$DOMAIN" ] || DOMAIN="${IP//./-}.sslip.io"
N8N_DOMAIN="n8n.$DOMAIN"

if [ "$VERIFY_ONLY" = 0 ] && [ "$MODE" != cutover ]; then
  info "1 · .env.cloud (made here, never printed)"
  SRC=${ENV_SRC:-$( [ -f .env.native ] && echo .env.native || echo .env.prod )}
  [ -f "$SRC" ] || { bad "no $SRC to copy the settings from"; exit 1; }
  SRC="$SRC" DOMAIN="$DOMAIN" N8N_DOMAIN="$N8N_DOMAIN" EMAIL="$EMAIL" NGROK="$NGROK" node - <<'JS'
const fs = require("fs");
const src = process.env.SRC, out = ".env.cloud";
const keep = fs.readFileSync(src, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l));
const get = (k) => { const l = keep.filter((x) => x.startsWith(k + "=")).pop(); return l ? l.slice(k.length + 1).replace(/^['"]|['"]$/g, "") : ""; };
const ngrok = process.env.NGROK === "1" && get("NGROK_DOMAIN");
const site = ngrok ? get("NGROK_DOMAIN") : process.env.DOMAIN;
// local-only settings of this PC are replaced; the Docker-side values come from docker-compose.cloud.yml
const drop = new Set(["PORT", "REDIS_URL", "OLLAMA_URL", "OLLAMA_BASE_URL", "AI_FULL_GPU_MODELS", "S3_ENDPOINT", "UPLOADS_DIR", "ORCHESTRATION_ENGINE", "N8N_BASE_URL", "N8N_WEBHOOK_URL", "N8N_HEALTH_URL", "LISTEN_HOST", "INTERNAL_LOCAL_ONLY", "HSTS", "TRUST_PROXY", "BACKUP_DIR", "APP_DOMAIN", "APP_BASE_URL", "PUBLIC_BASE_URL", "N8N_DOMAIN", "ACME_EMAIL", "FB_REDIRECT_URI", "CLOUD_NGROK", "COMPOSE_PROFILES", "WEB_PORT", "N8N_ALLOWED_IPS"]);
const lines = keep.filter((l) => !drop.has(l.split("=")[0]));
const fbRedirect = get("FB_REDIRECT_URI").replace(/^https?:\/\/[^/]+/, `https://${site}`);
lines.push(
  "# ---- made by scripts/deploy-cloud-24-7.sh for the cloud VPS ----",
  `APP_DOMAIN=${process.env.DOMAIN}`, `N8N_DOMAIN=${process.env.N8N_DOMAIN}`, `APP_BASE_URL=https://${site}`,
  `ACME_EMAIL=${process.env.EMAIL || get("SUPPORT_EMAIL") || ""}`, `CLOUD_NGROK=${ngrok ? 1 : 0}`, "NODE_ENV=production",
  ...(fbRedirect ? [`FB_REDIRECT_URI=${fbRedirect}`] : []),
);
fs.writeFileSync(out, lines.join("\n") + "\n", { mode: 0o600 });
const need = ["DATABASE_URL", "TOKEN_ENC_KEY", "N8N_TRIGGER_SECRET", "N8N_CALLBACK_SECRET", "N8N_ENCRYPTION_KEY"].filter((k) => !get(k));
if (need.length) { console.error(`  missing in ${src}: ${need.join(", ")}`); process.exit(1); }
if (!/mongodb(\+srv)?:\/\/[^@]+@[^/]*mongodb\.net/.test(get("DATABASE_URL"))) console.error("  note: DATABASE_URL is not a MongoDB Atlas address; the VPS must be able to reach it");
console.log(`  ✔ .env.cloud: ${lines.length} settings from ${src}, site https://${site}`);
JS
  ok "Atlas: allow the VPS address $IP in Atlas → Network Access (or 0.0.0.0/0 with a strong password)"

  info "2 · Copy the code"
  "${SSH[@]}" "$TARGET" "mkdir -p '$DIR'"
  { git ls-files -co --exclude-standard | grep -vE '^(\.env|\.secrets/|backups/|uploads/|node_modules/|scratchpad/)' ; echo .env.cloud; } \
    | tar -czf - -T - | "${SSH[@]}" "$TARGET" "tar -xzf - -C '$DIR'"
  ok "copied to $TARGET:$DIR"
fi

if [ "$MODE" = cutover ] && [ "$NGROK" = 1 ]; then
  "${SSH[@]}" "$TARGET" "sed -i 's/^CLOUD_NGROK=.*/CLOUD_NGROK=1/' '$DIR/.env.cloud'" && ok "ngrok sidecar on (the PC's ngrok must be stopped: one agent per domain)"
fi
if [ "$VERIFY_ONLY" = 0 ]; then
  info "3 · Start on the VPS"
  "${SSH[@]}" "$TARGET" "bash '$DIR/scripts/deploy-cloud-24-7.sh' --on-server $([ "$MODE" = standby ] && echo standby || echo full)" || FAIL=1
fi

info "4 · Checks"
SITE=$("${SSH[@]}" "$TARGET" "grep -E '^APP_BASE_URL=' '$DIR/.env.cloud' | cut -d= -f2-" | tr -d '\r\n')
SITE=${SITE:-https://$DOMAIN}
for i in $(seq 1 20); do code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$SITE/api/health" || true); [ "$code" = 200 ] && break; sleep 6; done
[ "$code" = 200 ] && ok "$SITE/api/health → 200 (HTTPS certificate valid)" || bad "$SITE/api/health → $code"
ready=$(curl -s --max-time 15 "$SITE/api/ready" || true)
echo "$ready" | grep -q '"database":true' && ok "/api/ready: database (Atlas) connected" || bad "/api/ready: $ready"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$SITE/internal/n8n/plan")" = 404 ] && ok "/internal is closed to the internet" || bad "/internal answers from the internet"
"${SSH[@]}" "$TARGET" "docker exec mfc-redis redis-cli CONFIG GET appendonly | tail -1" | grep -q yes && ok "Redis keeps an append-only file (AOF)" || bad "Redis AOF is off"
if [ "$MODE" != standby ]; then
  "${SSH[@]}" "$TARGET" "docker logs mfc-n8n-init 2>&1 | tail -3" | grep -qE "up to date and active|published" && ok "n8n: 4 credentials + MfAiV2Workflow01 imported and published" || bad "n8n-init: docker logs mfc-n8n-init"
  # The signed round trip, inside Docker: a valid signature is accepted (202), a wrong one refused (401)
  rt=$("${SSH[@]}" "$TARGET" "docker exec mfc-web node -e '
    const c=require(\"crypto\"), s=process.env.N8N_TRIGGER_SECRET, b={executionId:\"cloud-verify-\"+Date.now(),workflow:\"verify\"}, ts=String(Date.now());
    const sig=(k)=>\"sha256=\"+c.createHmac(\"sha256\",k).update(ts+\".\"+JSON.stringify(b)).digest(\"hex\");
    const go=(k)=>fetch(\"http://n8n:5678/webhook/marketingflow-v2\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-mf-timestamp\":ts,\"x-mf-signature\":sig(k)},body:JSON.stringify(b)}).then(r=>r.status).catch(()=>0);
    Promise.all([go(s),go(\"wrong\")]).then(([a,b])=>console.log(a+\" \"+b));'" 2>/dev/null | tr -d '\r')
  [ "$rt" = "202 401" ] && ok "n8n signed round trip: valid → 202, invalid → 401" || bad "n8n signed round trip: $rt (want 202 401)"
  "${SSH[@]}" "$TARGET" "docker inspect -f '{{.State.Health.Status}}' mfc-worker" | grep -q healthy && ok "worker is healthy" || bad "worker is not healthy yet: docker logs mfc-worker"
fi

info "Done"
if [ "$FAIL" = 0 ]; then
  echo "  Live: $SITE    n8n editor: https://$N8N_DOMAIN (login: admin, password on the VPS in $DIR/.n8n-editor-password or your .env value)"
  [ "$MODE" = standby ] && echo "  Standby: the site runs, no worker / n8n yet. Stop the PC stack, then: bash scripts/deploy-cloud-24-7.sh $TARGET --cutover"
  echo "  Facebook: set the Messenger webhook and the login redirect in the Meta app to $SITE (unless you kept the ngrok link with --ngrok)."
else
  echo "  Something failed (✘ above). Logs: ssh $TARGET 'cd $DIR && $COMPOSE logs --tail 80'"
fi
exit $FAIL
