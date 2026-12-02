# SRS v4.0 coverage

- **Done**: the code exists. "Tested" is used only where an automated test covers it (`tests/`).
- **Needs accounts**: written against the provider's documentation, never run against the real provider.
- **Partial / Not done**: read the note.

## Decisions that differ from the SRS

| SRS | Here | Why |
|---|---|---|
| Next.js + TypeScript, MySQL + Prisma (recommended) | Express + plain JS, MongoDB + Mongoose | The existing working product runs on it. A rewrite would have put every working feature at risk. |
| Row locks, DECIMAL, unique constraints (MySQL words) | MongoDB transactions with conditional updates, money as Decimal128 (calculated in whole poisha), unique indexes | Same guarantee on this database; the API still answers plain numbers |
| Prisma client extension | Mongoose plugin + AsyncLocalStorage (`src/lib/tenant.js`) | Same rule: unscoped queries are refused |
| 14–32B model for long texts | 4B and 1.7B | The development GPU has 4 GB. A bigger model is a setting in Super Admin → AI usage |

## Super Admin portal (2026-12)

| Requirement | Where | State |
|---|---|---|
| FR-TEN-01..04, F24 customers: create, filter, suspend, activate, expire | Customers, Subscriptions (`routes/admin.js`, `routes/adminBilling.js`, `services/subscriptions.js`) | Done, tested (`tests/admin.test.js`) |
| Plans, limits, trials, grace periods, renewals, credits (FR-SHR-01) | Plans & pricing, Subscriptions, System settings | Done, tested |
| F23 Pages and assets of all customers, token check | Pages | Done. Real tokens need a Meta app |
| FR-COM-PAY-01..04 for the platform's own payments | Payments, Invoices & receipts; Workspace → Billing | Done, tested. Recorded and verified by a person: no gateway callback pays a subscription by itself |
| AI-COST-01..04 | AI usage → Usage & costs; alerts go to the Super Admins | Done, tested |
| AI-GW-03..05 | AI usage → Models, Prompts | Done |
| AI-LOCK-01..05 | AI usage → Paid-AI lock: off, fresh code, reason, scope, cap, end, audit | Done, tested |
| AI-BENCH-01..04 | AI usage → Benchmark | Done. The gate itself is an `.env` setting |
| FR-ONB-05, FR-DYN-01 | System settings → Business types & fields, Categories, Business models, Templates | Done, tested. Business models are data now |
| §15 audit log | Audit logs. No query of the app can change or delete a row | Done, tested. Someone with database access still can |

## Requirements

| Requirement | Status | Where / note |
|---|---|---|
| FR-ROLE-01, 02 | Done, tested | `platform/permissions.js`: policy table (deny by default), asset and branch limits, custom roles |
| FR-TEN-01 … 04 | Done, tested | Context, query plugin, e2e test over every read address, `tests/isolation.test.js` over every write address with the ids of another shop; agency clients |
| NFR-SCALE-01 … 03 | Done | web and worker apart, queues, fair share per shop, limits per shop on outside calls (`lib/outbound.js`). Load test `npm run test:load` on one computer; not on production hardware |
| NFR-SCALE-04 | Done, tested | Daily backups (`mf2-backup`), weekly restore into a scratch database, restore script, alert. On one machine: copy them away. A drill on a second machine is yours to do |
| NFR-SCALE-05 | Done | organizationId leads the indexes |
| FR-ONB-01 … 05, FR-DYN-01, 02 | Done, tested | 20 categories; templates are data; tenant copies are not overwritten; regulated fields block orders |
| FR-MKT-ACC-01 … 07 | Needs accounts | OAuth, asset choice, capability flags, health centre |
| FR-MKT-BRD, PLN, GEN | Done, tested | Text quality depends on the model, see BENCHMARK.md |
| FR-MKT-CRE-01, 03 … 06 | Done | Templates in Chromium (Bangla shaping checked by eye), library with search, tags, filters and version history, rights, duplicates, own sizes, PNG / JPEG / WebP, variants with approval. No video re-encoding |
| FR-MKT-CRE-02 | Not done | Optional in the SRS; needs a bigger GPU |
| FR-MKT-PUB-01 … 05 | Done, tested (Meta: against a fake Graph API) | Month, week, day, list, campaign and occasion views; filters; drag and drop with the shop's timezone; bulk with copy review; versions; library files; Instagram scheduling; format, shape and length checks |
| FR-MKT-COM-01 … 05 | Done; live needs accounts | Rules first, then model. Mentions (Page + Instagram), hide, delete, report (hidden on Facebook; Instagram has no address for it) |
| FR-MKT-ADS-01 … 08, AUD, TRK | Done, tested against a fake Graph API; live needs accounts | Ad sets and ads are imported; languages, cities, interests; video, carousel, lead forms; changes of live ad sets and ads with approval and roll back; saved and lookalike audiences; pixel discovery and diagnostics; previews; account history; attribution windows |
| FR-MKT-OPT, BUD | Done, tested; spend needs accounts | Detectors in code (budget up and down), modes, caps, pacing |
| FR-MKT-EXP-01, 03 | Done, tested | z-test in code, minimum sample |
| FR-MKT-EXP-02 | Done, tested against a fake Graph API | Internal comparison or Meta's own split test; warnings about overlap and contamination |
| FR-MKT-LEAD-01 … 06 | Done, tested; Lead Ads needs accounts | Duplicates over all customers by name blocks (`src/lib/names.js`) and the shop's own similarity level |
| FR-MKT-ANL-01 … 06 | Done, tested; live numbers need accounts | Filters and a view by creative (library file used by ads and posts); reach and frequency added over days are approximate (labelled) |
| FR-MKT-CMP-01, 02 | Done | Public pages typed in by the shop, source and time kept; no scraping |
| FR-MKT-AGY-01 … 03 | Done, tested | Client portal, white label by plan, offboarding |
| FR-COM-CH-01 … 03 | Done; WhatsApp needs accounts | Human Agent tag for people, 24 hours to 7 days (Meta has to allow the feature for the app); the AI never uses it |
| FR-COM-CH-04 | Done | Notifications (`WHATSAPP_MESSAGE_COST`) and replies in chats (`WHATSAPP_SERVICE_COST`), shown apart from AI |
| FR-COM-KB-01 … 04 | Done, tested | bge-m3; vector index by random-hyperplane hashing (`src/lib/vectorIndex.js`, 6 tables × 8 bits, neighbour probes): a question reads only the chunks of its own shop in its buckets |
| FR-COM-AR-01 … 05, SA-01 … 03, HO-01 … 03 | Done, tested | Answers to general questions are cached per shop and checked again against today's stock and prices; suggestions by rules; high-value and risky chat orders go to a person |
| FR-COM-CAT-01, 02 | Done, tested; live needs accounts | Meta catalogue, website, ERP/POS by API push: source of truth per field, one list of differences to decide |
| FR-COM-ORD-01 … 04, INV-01 … 04 | Done, tested | Concurrency test on one SKU |
| FR-COM-PAY-01 … 04 | Done, tested with the sandbox gateway; SSLCommerz / bKash need accounts | |
| FR-COM-DEL-01, 02 | Done, tested with the manual courier; Steadfast / Pathao need accounts | Cancelling and return pickup: the return goes to the address of the shop's warehouse and the shop's phone (refused with a clear message when they are missing). Steadfast by its return request, or a new parcel to the shop when there is no Steadfast parcel to turn round; Pathao by the address the shop gets from Pathao, otherwise by hand with a confirmation. Branch collection with a code and digital delivery by a 7-day link need no courier. Not run against the real couriers |
| FR-COM-RET, RSK, CRM | Done, tested | No signals are shared between shops |
| FR-SHR-01 | Done, tested | Reserve, commit, release |
| FR-SHR-02 | Done; email needs SMTP | |
| AI-GW-01 … 07 | Done, tested | Ollama in use; llama.cpp was run against a real server (`npm run test:llamacpp`), vLLM only against a server that answers like it |
| AI-MOD, AI-INF | Done for development | Licences in the registry. Production GPU to be chosen |
| AI-CACHE-01 … 03 | Done, tested | AI-CACHE-04 (semantic) is "later" in the SRS |
| AI-LOCK-01 … 05 | Done, tested | CI check `npm run check:paid-ai` |
| AI-COST-01 … 04 | Done | |
| AI-BENCH-01 … 04 | See BENCHMARK.md | Harness and gate done. Content needs human ratings |
| 12.2 workflows | Done, tested | 36 of 36 through one metadata-driven loop in n8n (27 nodes), HMAC both ways |
| WF-03 queue mode | Done, tested | With `ORCHESTRATION_ENGINE=n8n`: n8n + worker + PostgreSQL on Redis. Not started by default (licence, next row); workflow and credentials are installed by `n8n-init`. One host (see NFR-SCALE) |
| 12.4 n8n licence (WF-LIC-01) | Done by the documented alternative, tested | `ORCHESTRATION_ENGINE=bullmq` is the default: 36 of 36 without n8n, see N8N_LICENSING_AND_COMPLIANCE.md. Written confirmation is **not obtained** and is needed before production with `n8n` |
| FR-DATA-01, 02 | Done, tested | Money is Decimal128 in the database (migration `decimalMoney`); days in the shop's timezone; messages have their own indexed collection; retention; a daily job moves messages older than 365 days and AI usage older than 180 days to `*_archive` collections; the audit log is never moved |
| FR-API-01, 02 | Done, tested | `/api/v1`, `/api/openapi.json` |
| Languages, accessibility | Bangla done; accessibility partial | Bangla for every screen text of the workspace and Super Admin (`public/js/i18n.js`); setup steps that name buttons of Meta or WooCommerce stay English on purpose. Skip link, visible focus, labels linked to fields, table headers with scope; an automated check of 49 screens finds no issue. Colour contrast and a screen-reader test are not done |
| Logs, metrics, traces | Partial | JSON lines with shop, person and request; `/metrics` with Meta quota, sync lag, publishing success, AI server and container memory; usage records, admin dashboards. No distributed tracing, no central log store |
| Secrets, two-step login | Done, tested | Envelope encryption with key rotation; two-step login is required for owners, admins and Super Admins by default outside the sandbox, and every role change asks for a fresh code |

## Feature-list items outside the numbered requirements (2026-12-02)

| SRS | State |
|---|---|
| 7.3 Trending topics | Done, tested: Studio → Trends (own chats and comments, products asked about, occasions, Google Trends RSS for Bangladesh) |
| 9.4 Objections and budget | Done: price, trust and delivery objections answered from the shop's facts; a named budget is kept on the order draft |
| 9.10 Branch collection, digital products | Done, tested |
| 9.13 Loyalty | Done, tested: points redeemed on an order (at most 20% of it by default) and given back on cancel |
| 6.2 Customer-facing filters | Done: public shop page `/shop/<key>` |
| FlowMind brief: voice call log, appointments | Done, tested: CRM → Calls; booking with the free-place check |

## Acceptance criteria (19.2)

Verified by automated tests: 1, 2, 3, 6, 7 (approval part), 11, 13, 14, 15, 16, 17, 18, 19, 21, 23, 24, 25.
Built, needs real Meta accounts to verify: 4, 5, 7 (live retries), 8, 9, 10, 12.
Monitoring and cost table (rules, cache, templates, model per shop) built: 22. **Not met until the benchmark passes on your hardware: 20 and 26.**
