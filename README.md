# MarketingFlow AI v4

One multi-tenant platform for marketing, sales, commerce and customer operations, built from the Consolidated SRS v4.0.
Node.js, Express, MongoDB (replica set), Redis + BullMQ, MinIO, Ollama and n8n. The dashboard is plain HTML/CSS/JS without a build step.

- What is done for each SRS requirement, and what is not: [docs/SRS-COVERAGE.md](docs/SRS-COVERAGE.md)
- Running, backups, incidents, going live: [docs/OPERATIONS.md](docs/OPERATIONS.md)
- AI benchmark: [docs/BENCHMARK.md](docs/BENCHMARK.md)

## Run it (Docker)

```bash
node scripts/make-env.js                                   # .env with fresh secrets (once)
docker compose -p marketingflow-ai-v2 up -d --build        # http://localhost:3100
```

Log in with `SUPER_ADMIN_EMAILS` and `SEED_ADMIN_PASSWORD` from `.env`, then turn on two-step login (Workspace → Security).
The first start downloads the AI models (about 5 GB, container `mf2-ollama-models`). No NVIDIA GPU: remove the `deploy` block of `ollama` in `docker-compose.yml`.

| Container | What | Address |
|---|---|---|
| mf2-web | dashboard + API (`/api/v1`, docs at `/api/docs`) | http://localhost:3100 |
| mf2-worker | queues and timers | private |
| mf2-mongo, mf2-redis, mf2-minio | data, queues + cache, files | private |
| mf2-ollama | self-hosted AI models | private (AI network) |
| mf2-backup | daily backups into `./backups` (`BACKUP_DIR`), checked every week | private |
| mf2-n8n, mf2-n8n-worker, mf2-n8n-postgres | workflows in queue mode (only with `ORCHESTRATION_ENGINE=n8n`) | http://localhost:5679 (this computer only) |

The stack uses its own ports, so the older `marketingflow-ai` stack can run next to it. Its n8n is at 5678: **this** stack's n8n is at 5679.

Every service has `restart: always` and a health check, so it comes back after a crash and whenever Docker starts. For a restart of the computer, Docker itself has to start: Docker Desktop → Settings → General → *Start Docker Desktop when you sign in*. `mf2-web` and `mf2-worker` are also ended and started again when they hang (`docker/healthcheck.js`).

### Workflows: BullMQ or n8n

The backend decides the steps. `ORCHESTRATION_ENGINE` in `.env` says who runs them:

- `bullmq` (**default, for going live**): BullMQ jobs in the worker. No n8n container starts, no n8n licence is needed.
- `n8n`: n8n in **queue mode** (editor http://localhost:5679, only this computer; make the owner account at the first visit). `n8n-init` installs the credentials from `.env` and the workflow **MarketingFlow AI V2**, and publishes it. No key has to be typed in n8n. Production needs n8n's written confirmation first.

```bash
docker compose -p marketingflow-ai-v2 up -d                         # after changing it
docker rm -f mf2-n8n mf2-n8n-worker mf2-n8n-init mf2-n8n-postgres   # from n8n to bullmq; the data stays
npm run n8n:build                                                   # n8n/MarketingFlow-AI-V2.json (27 nodes + notes, no secrets inside)
```

Licence of n8n, evidence and the letter to n8n: [docs/N8N_LICENSING_AND_COMPLIANCE.md](docs/N8N_LICENSING_AND_COMPLIANCE.md).

### Demo shop and demo Super Admin

```bash
npm run seed:demo      # "Rongdhonu Fashion": catalogue, orders, chats, leads, ads, experiments; the Super Admin portal: 11 customers,
                       # payments, invoices, alerts. Safe to run again; prints the logins
npm run seed:demo -- --clear-admin   # takes the portal's demo customers out again
```

`superadmin@demo.marketingflow.local` is a Super Admin only when it is in `SUPER_ADMIN_EMAILS` **and** `SANDBOX_MODE=on`.

Only with `SANDBOX_MODE=on`, because its logins have a known password (`DEMO_PASSWORD` changes it). Delete the shop before going live (Super Admin → Customers).

## Super Admin portal

`/admin`, or **Super admin** at the bottom of the side menu (only for `SUPER_ADMIN_EMAILS`; the server checks every call). **My workspace** goes back.

| Page | What |
|---|---|
| Dashboard | Customers, subscriptions, Pages, revenue, payments waiting, who ends this week |
| Customers | Create, filter, open, suspend, activate, end, extend, notify, credits, password link, delete (payments, invoices and the audit log stay) |
| Subscriptions | Trial, active, grace, expired, suspended; renew, extend, own price, discount, page limit, grace days |
| Plans & pricing | Plans with limits and features, moving customers, credit balances |
| Pages | Every Page / Instagram account with token check, ad accounts, WhatsApp numbers, Meta logins |
| AI usage | Costs (self-hosted, paid, rule-based), models and routes, prompts, **paid-AI lock**, benchmark |
| Payments | Record, verify, reject, refund. Verifying extends the subscription, gives credits, makes invoice and receipt: together and once |
| Invoices & receipts | Make, print, mark paid, cancel |
| Alerts | Expiring, due, expired, payments, broken Pages, AI cost, dead letters; reminders to customers; announcements |
| Audit logs | Search, filter, before/after, CSV. Rows can't be changed or deleted |
| System settings | Trial, grace, reminders, invoice details, two-step login for all Super Admins; business types and fields, categories, business models, templates, health, workflows |

A shop pays on Workspace → Billing → **I have paid** (also on the "plan has ended" screen); it works after the Super Admin verified it.

## Tests

```bash
npm test              # lint, paid-AI guard, unit tests
npm run test:e2e      # live: 28 flows, tenant isolation over every read address (needs SANDBOX_MODE=on, ALLOW_SIGNUP=on)
npm run test:admin    # live: the Super Admin portal (every address refuses others; payments verified once; audit log)
npm run test:n8n      # live, ORCHESTRATION_ENGINE=n8n: queue mode, HMAC, all 36 workflows, AI lanes
npm run test:bullmq   # live, ORCHESTRATION_ENGINE=bullmq: all 36 workflows without n8n, killed worker
npm run test:resilience   # live: stops the AI server for a moment; cache isolation, model switching, no credits for failures
npm run test:regression   # live: bugs that were found and fixed, rights, screens' APIs, backups, metrics, two-step rule
npm run test:isolation   # live: every write address, called by another shop with the ids of the first
npm run test:meta     # in the worker container: ads, audiences, pixels, split tests, Instagram, mentions, catalogue against a fake Graph API
npm run test:llamacpp # the llama.cpp adapter against a real llama.cpp server (CPU, 0.5B model, 400 MB the first time)
npm run test:load     # live: 600 reads, bulk scheduling, webhook burst, orders for the last units, AI at the same time (LOAD_FACTOR=2 …)
```

## Where things are

```
server.js / worker.js     web + API / background jobs
src/lib/tenant.js         tenant isolation: every query is scoped, unscoped queries are refused
src/ai/                   AI Gateway: registry, prompts, cache, credits, validation, benchmark; paidProvider.js = the only paid door
src/lib/time.js, public/js/tz.js   every day, hour and month in the shop's timezone
src/lib/outbound.js       calls per shop to Meta, WhatsApp, couriers, gateways; src/lib/log.js = JSON log lines; src/metrics.js = /metrics
src/migrate.js            changes of saved data, each one once
src/platform/             permissions, MFA, audit, queue, storage, events, approvals, notifications
src/services/             business rules (orders, stock, payments, couriers, returns, risk, crm, leads, knowledge, support,
                          agent, recommend, comments, studio, creative, ads + adsMeta (what is sent to Meta), metaCatalogue, mediaRules,
                          experiments, reports, social, operations, governance…)
src/routes/               URLs; internal.js = what n8n may call
src/data/                 taxonomy + field templates, workflows, benchmark requests
src/models/domains/       the collections of the bigger modules
public/js/kit.js          lists, forms, tabs for the pages in public/js/pages/
```

**A new API path** must be in `POLICY` (`src/platform/permissions.js`), otherwise only the owner may use it.
**A new workflow**: add it to `src/data/workflows.js`, its steps to `src/services/workflowSteps.js`. n8n needs no change: its one loop asks the backend what comes next (`/internal/n8n/plan`, `next` in every `/internal/n8n/step` answer). Only a new AI task (`ai:`) adds a lane: then `npm run n8n:build` and import.

## Bulk product import (any file)

Products → **📥 Bulk Import Products (Any File)** (also on Catalogue → Catalogue sync). Three steps: choose files → check every row → save in batches.

- **Files**: .xlsx, .csv / .tsv, .pdf (text PDFs; the table's columns are found from the header), .docx (tables and pictures), .txt, .json, .zip (files + photos), loose .jpg / .png / .webp. Old binary .xls / .doc: save as .xlsx / .docx first.
- **Price lists** like the TECHNOKIT list (`tests/fixtures/import/`): category rows ("101 BLOOD GLUCOSE…"), section headers in the middle ("Discount TP Price", "Current TP / New TP"), `COO:` / `Mfg.` lines (→ details), "3,13,600.00" numbers, broken characters (`4â€•` → `4"`). Code → SKU, Product Name → name, Brand, Pack Size, TP → cost price, MRP / New TP → price, Discount TP, Remarks.
- **No MRP**: the row is flagged "Missing Price" (never guessed). Options: use the TP as the price, or save it as a **draft** (hidden from the AI, the shop and Meta until it has a price).
- **Photos**: pictures inside the Excel / Word row, then file names by SKU, then by product name, then by row number; a photo per row in the preview. Unused imported photos are removed after a day (job "import photos"). Category picture cards are optional and off by default, because the AI sends product pictures to customers.
- **Free text** (no table): simple "name – price" lines, then the self-hosted AI (`knowledge.extract`, benchmark-gated; its prices must appear in the text). No paid AI.
- **Duplicates**: same SKU (or same name without SKU) in the workspace → skip, update, or create new. Saving writes products, variants, starting stock (stock movements "initial"), photos, one audit entry per batch, and refreshes the AI's product answers.
- **API**: `POST /api/commerce/products/import/parse` (multipart `files`; `priceFrom=tp`, `ai=0`) → preview rows, nothing saved · `POST …/import/image` `{ image }` → `{ url }` · `POST …/import/commit` `{ rows (≤200), mode: skip|update|create, missingPrice: draft|skip, defaultStock }`. Permission: `catalogue.edit`; stock needs `inventory.edit`. Code: `src/services/bulkProductImport.js`, `src/routes/productImport.js`, `public/js/pages/bulkImport.js`; tests: `tests/import.test.js`.

## Main rules in the code

- **Stock**: pending = reserved for a limited time; confirmed (or paid / shipped, Setup → Policies) = deducted; a return waits in quarantine until it is inspected. Reserve, deduct and release are transactions (`services/stock.js`).
- **Money**: whole poisha inside (`lib/money.js`). Paid = verified by the gateway or by a person who saw the bank. Refunds need approval, big ones a two-step code.
- **AI**: rules and the shop's own templates → cache → self-hosted model → validation (schema, language, amounts, stock counts, days, policies, claims) → template or person. Prices and stock come from the database. Credits are taken only for success.
- **Benchmark gate** (`AI_BENCHMARK_GATE=on`): a module uses a model only after its family passed. Off = test only.
- **Paid AI**: no keys in `.env`. A Super Admin with a fresh code gives a capped, expiring authorisation. `npm run check:paid-ai` fails the build otherwise.
- **n8n** orders steps; the backend owns tokens, guardrails and every outside call. n8n down: the same steps run in the worker.
- **Approvals**: ad activation and live changes always; posts, refunds and high-value orders by policy.

## Meta app checklist

1. Facebook Login → Valid OAuth Redirect URIs: `https://YOUR-DOMAIN/auth/facebook/callback`.
2. `.env`: `PUBLIC_BASE_URL` (https), `FB_APP_ID`, `FB_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`. The webhook `PUBLIC_BASE_URL/webhooks/meta` is registered by itself on start.
3. Connect → Facebook, Instagram, Ads, Lead Ads, Insights are separate buttons: each asks only for its own permissions.
4. Other businesses' accounts need Business Verification and App Review. A shop can also use its own Meta app (Setup → Connections).
5. WhatsApp: Setup → Health → Connect WhatsApp (phone number id + System User token); webhook field `messages` of the WhatsApp Business Account.
6. Deletion and deauthorise callbacks: `/api/meta/data-deletion`, `/api/meta/deauthorize`.

## Coming from v2.3

- Data is upgraded once on the first start (`src/db.js`). `AI_API_KEY` / `AI_BASE_URL` (Groq, Gemini) are ignored: the SRS forbids paid AI by default.
- `stock` is deducted on confirmation now (Setup → Policies to change). Returned parcels are inspected before they are sellable.
