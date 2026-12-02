# Operations

## Before production

| Check | Where |
|---|---|
| `SANDBOX_MODE=off`, `AI_BENCHMARK_GATE=on`, `ALLOW_SIGNUP` as wanted | `.env` |
| The demo shop is deleted, `npm run seed:demo -- --clear-admin` was run, `superadmin@demo.marketingflow.local` is out of `SUPER_ADMIN_EMAILS` | Super Admin → Customers, `.env` |
| Seller details, "how customers pay", trial and grace days | Super Admin → System settings |
| Every Super Admin must use two-step login: on | Super Admin → System settings |
| `TRUST_PROXY` names the proxy when it has a public address | `.env` |
| `PUBLIC_BASE_URL` (https) and a reverse proxy / tunnel in front of `mf2-web` | `.env` |
| Super Admin has two-step login; `SEED_ADMIN_PASSWORD` changed in the app and emptied in `.env` | Workspace → Security |
| `ORCHESTRATION_ENGINE=bullmq` (default, no n8n), or `n8n` with a written licence confirmation (SRS 12.4) | N8N_LICENSING_AND_COMPLIANCE.md |
| n8n (if used): owner account made, editor not public, `N8N_ENCRYPTION_KEY` in a safe place | http://localhost:5679, `.env` |
| Meta Business Verification and App Review | developers.facebook.com |
| SMTP, payment gateways, couriers set to live | `.env`, Payments → Gateways, Fulfilment → Couriers |
| Benchmark run on the production GPU, content rated by people | Super Admin → AI usage → Benchmark |
| `BACKUP_PASSPHRASE` set, `./backups` copied to another machine; `METRICS_TOKEN` set and scraped | `.env` |
| `TOKEN_ENC_KEY` stored in a safe place. Without it saved tokens can't be read | password manager |
| Managed MongoDB replica set (3 nodes), Redis with persistence, S3 storage | `DATABASE_URL`, `REDIS_URL`, `S3_*` |

## Scaling

`web` and `worker` are stateless: run more of both behind a load balancer (remove `container_name` and the fixed port, share the `uploads` volume or set S3). Queues have a fair share per shop. n8n: more workers with `--scale n8n-worker=3` (remove its `container_name`). AI servers scale alone: add vLLM (`VLLM_URL`) and its models in Super Admin → AI. Reports can read from a MongoDB secondary (`readPreference=secondaryPreferred` in a separate `DATABASE_URL`). Every big collection has `organizationId` first in its indexes, which is also the shard key.

## Backup and restore

```bash
# mf2-backup does it every night (BACKUP_HOUR, UTC) into ./backups, keeps BACKUP_KEEP_DAYS, and restores the newest one into a
# scratch database every Friday. Super Admin → System settings → Health shows the last one; a failed or old one is an alert.
docker exec mf2-backup sh /scripts/backup.sh now          # one now
docker exec mf2-backup sh /scripts/backup.sh verify       # the newest one can be restored (nothing live is touched)
docker exec mf2-n8n-postgres pg_dump -U n8n n8n | gzip > n8n-$(date +%F).sql.gz     # only if n8n is used; the workflow itself is in the repository
# put one back
docker compose -p marketingflow-ai-v2 stop web worker
docker exec mf2-backup sh /scripts/restore.sh db-20261201-200000.archive.gz --yes
docker exec mf2-backup sh /scripts/restore.sh files-20261201-200000.tar.gz --yes
docker compose -p marketingflow-ai-v2 up -d
```

Copy `./backups` to another place (it is on the same computer), and set `BACKUP_PASSPHRASE` (AES-256; keep it elsewhere). Point-in-time: a managed cluster with PITR. **Test the restore every quarter** on another machine: log in, open an order, open a file, send a test chat. Redis holds queues and cache only; losing it loses waiting jobs (webhooks are saved in MongoDB and recovered by WF-SYS-001).

## Changing the master key

Every secret has its own data key, locked with `TOKEN_ENC_KEY`. To change it: put the old one in `TOKEN_ENC_KEYS_OLD`, a new one in `TOKEN_ENC_KEY`, restart web and worker, run `docker exec mf2-worker node scripts/rotate-keys.js` (`--dry` counts). When it says 0 left, empty `TOKEN_ENC_KEYS_OLD`. The app can be used meanwhile.

## Incidents

| Sign | Do |
|---|---|
| AI answers go to people, "No AI model is running" | `docker logs mf2-ollama`, `docker exec mf2-ollama ollama ps`; chats, orders and inventory keep working |
| n8n down | Nothing is lost: steps run in the worker. After it is back nothing has to be done |
| An older n8n (port 5678) holds a copy of the workflow with this stack's keys | It also sends timers (harmless: a workflow starts once per period) but hides it when this stack's own timers stop. Unpublish the copy there |
| n8n up, workflow missing or inactive | `docker compose -p marketingflow-ai-v2 up n8n-init` installs and publishes it again |
| n8n must go | `ORCHESTRATION_ENGINE=bullmq`, see N8N_LICENSING_AND_COMPLIANCE.md |
| Automation → Problems grows | open the error, fix the cause, press Retry |
| Posts fail with "token" | Setup → Health → the account → Connect again |
| A number at Meta is restricted | the Health page shows it; automation for it stops; use Meta Business Support |
| Redis full | `docker exec mf2-redis redis-cli info memory`; policy is noeviction on purpose |
| Suspicious login | Workspace → Audit; Team → disable the person; they are logged out within 15 seconds |
| Someone asks to be deleted | Workspace → Audit → Data → Erase a person |
| "Too many meta calls for this shop" | One shop uses up its share (`OUTBOUND_META` per minute), or Meta asked it to slow down: it goes on by itself |
| Alert "the backup failed" | `docker logs mf2-backup`; disk full, or the folder is not writable |
| Everybody of a workspace sees "needs two-step login" | Its owner switched it on (Setup → Policies). Outside the sandbox owners and admins always need it (default "admins"). One person without a phone: their recovery codes |
| A role can't be changed: "needs a fresh code" | Every role change asks for a two-step code of the last minutes: log in again or enter the code when asked |
| A return pickup is refused: "Set the return address" | Inventory → Warehouses: an address on the default warehouse; Settings → Profile: the shop's phone |
| Paid AI expense is not 0 | Super Admin → AI usage → Paid-AI lock → Revoke |

## Monitoring

`/api/ready` (database, Redis) for the load balancer. `/metrics` for Prometheus on web and worker (`Authorization: Bearer METRICS_TOKEN`): requests, times, queues, AI answers by task and model, tokens, waiting requests per model, provider health, calls to outside services. Log lines are JSON with `tenantId`, `userId` and `requestId` (`LOG_FORMAT=text` to read along). Super Admin → System settings → Health: queues, webhooks, publishing, accounts, workflow runs, dead letters. Super Admin → AI usage: latency, errors, cache, cost per shop. Logs go to stdout: ship them with your log agent. Every response has `X-Request-Id`, which is also in the audit log. Since 2 Dec 2026 also: `meta_quota_used_percent` (the usage header Meta sends), `sync_lag_seconds` and `sync_stale_assets`, `publish_targets_24h` and `publish_success_ratio_24h`, `ai_server_up` and `ai_server_model_bytes` (total and GPU memory of the loaded models), `container_memory_bytes` and `container_cpu_seconds_total`.

## Data retention (days, per shop in Workspace → Audit → Data)

Webhook payloads 14, workflow runs 90, notifications 90, competitor captures 180, outbound messages 180, AI usage 400, conversations: kept. A shop can change them. The audit log is always kept.

Archive: every night messages older than 365 days and AI usage older than 180 days are copied to `messages_archive` and `aiusagerecords_archive` and then removed from the working collections (`services/governance.js`). They stay readable. The audit log is never moved or changed.
