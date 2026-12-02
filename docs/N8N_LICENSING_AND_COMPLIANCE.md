# n8n licensing and compliance (SRS 12.4, WF-LIC-01; WF-03)

> SRS 12.4, WF-LIC-01: "obtain written confirmation from n8n (license@n8n.io) for the planned architecture and budget any required licence, or document an alternative (e.g. moving those flows to BullMQ/backend code)."

| | Status on 2026-11-30 |
|---|---|
| Documented alternative (BullMQ, no n8n) | **Ready and tested.** This document is the record. |
| Written confirmation from n8n | **Not obtained.** The request below has not been sent. |

This is an engineering document, not legal advice.

## Go-live: two options

| | Option A: `ORCHESTRATION_ENGINE=bullmq` | Option B: `ORCHESTRATION_ENGINE=n8n` |
|---|---|---|
| Status | **Active default** | Optional, fully supported |
| n8n | not started, not called | queue mode with worker (section 3) |
| n8n licence | not needed: no n8n runs, so no restriction of its licence applies | written confirmation from license@n8n.io, or a commercial agreement, **before production** |
| Go-live | nothing to wait for on the n8n side | after the answer |
| Tests | section 2 | section 3 |

**Option A checklist**
- [ ] `.env` says `ORCHESTRATION_ENGINE=bullmq` and, below it, `COMPOSE_PROFILES=${ORCHESTRATION_ENGINE}`
- [ ] `docker exec mf2-web printenv ORCHESTRATION_ENGINE` prints `bullmq`; `docker ps --filter name=mf2-n8n` is empty
- [ ] No other n8n is used commercially for the product

**Option B checklist**
- [ ] Fill in the brackets of the letter ([section 4](#4-letter-to-n8n-ready-to-send)) and send it to license@n8n.io with the attachments
- [ ] File the answer here: date, name, reference, conditions. Budget a licence if they ask for one
- [ ] Only then set `ORCHESTRATION_ENGINE=n8n` in the production `.env` and start again (see Switch)
- [ ] Make the owner account at http://localhost:5679 right after the first start; keep the editor private
- [ ] Check again after every n8n upgrade: the licence text and the `.ee.` features in use

No answer, or no: stay on option A. The other go-live checks are in [OPERATIONS.md](OPERATIONS.md).

## 1. The licence

n8n Community Edition is under the Sustainable Use License, Version 1.0 ([LICENSE.md](https://github.com/n8n-io/n8n/blob/master/LICENSE.md), read on 2026-11-30):

- "You may use or modify the software only for your own internal business purposes or for non-commercial or personal use."
- "You may distribute the software or provide it to others only if you do so free of charge for non-commercial purposes."
- Files with `.ee.` in their name are under another licence. This setup configures none of those features on purpose; not checked file by file.

Whether an orchestrator inside a paid multi-tenant SaaS is an "internal business purpose" is the open question. Tenants never see, open or receive n8n, and n8n holds none of their credentials. That does not decide the question: only n8n can.

## 2. The alternative: BullMQ in the backend

```
event / timer ──> WorkflowRun (MongoDB) ──> BullMQ "automation" queue (Redis)
                                             dispatch ─> advance ─> advance ─> … ─> finish
                                                          one job = one step of src/data/workflows.js
                  AI steps ──> AI Gateway (self-hosted models)     Meta, WhatsApp, payments, couriers ──> backend adapters
```

The steps, prompts, guardrails and tokens are the same in both modes. They were never in n8n.

| | n8n | bullmq |
|---|---|---|
| Order of the steps | backend says `next`, n8n loops | backend says `next`, the queue loops |
| Try again | 3 tries per step | 3 tries per step, growing pauses; an error that can't go away fails at once |
| Same step asked twice at once | a renewed lock: the second one waits and gets the first one's result | the same lock |
| Worker dies | the watch job takes over after 15 minutes | the job goes back to the queue; the run continues after its last finished step |
| Lost jobs | `recover runs` every 10 minutes | `recover runs` every 10 minutes |
| Failure | dead letter, notification, Retry button | the same |
| Timers | n8n, with ours as a safety net | ours |
| AI lanes | n8n AI nodes → AI Gateway | backend → AI Gateway |

Code: `src/platform/events.js` (dispatch, advance, recoverRuns, stepOnce), `src/platform/queue.js`, `src/jobs.js`.

### Switch

One setting in `.env`. It also decides if Docker starts the n8n containers (`COMPOSE_PROFILES` takes its value).

```bash
# to n8n: ORCHESTRATION_ENGINE=n8n
docker compose -p marketingflow-ai-v2 up -d
# to bullmq: ORCHESTRATION_ENGINE=bullmq. n8n containers that still run are removed by hand; their volumes stay
docker compose -p marketingflow-ai-v2 up -d
docker rm -f mf2-n8n mf2-n8n-worker mf2-n8n-init mf2-n8n-postgres
```

Nothing set means `bullmq`; another value than `n8n` or `bullmq` stops the start with an error. Runs that n8n had not finished are taken over by `recover runs`.

### Evidence

`npm run test:bullmq` on 2026-11-30, no n8n container of this stack running, no n8n address in the app:

| Test (`tests/bullmq.test.js`) | Result |
|---|---|
| No n8n container of the stack runs, the webhook address is empty | pass |
| All 36 workflows finish with real data, only self-hosted AI used | pass, 36 of 36 (WF-MKT-007 stopped early: nothing to reply to) |
| A step that can't work fails at once, dead letter, can be tried again | pass |
| A step that fails for a moment is tried 3 times | pass |
| A run goes on where it was; three claims at once run each step once | pass |
| A long step keeps its lock; a dead one loses it | pass |
| Lost jobs and forgotten runs are found again | pass |
| The worker is killed in the middle of an AI step: the workflow finishes, its places are free again | pass |
| The 5 timers start the scheduled workflows | pass |

**9 of 9.** In the same mode: `test:e2e` 28 of 28, `test:resilience` 3 of 3. With n8n, on the same code: unit 23, `test:n8n` 12, e2e 28, resilience 3, all pass. An older, separate n8n on the same computer was running but the app had no address for it.

The kill test found two faults that were repaired: the lock of a dead worker's step stayed for 5 minutes, and its place in the shop's fair share was never given back. Both are now leases that end by themselves.

Not covered: live Meta, WhatsApp, payment and courier accounts (the same in both modes), load tests.

## 3. WF-03: n8n in queue mode

With `ORCHESTRATION_ENGINE=n8n`, `docker compose -p marketingflow-ai-v2 up -d` also starts `mf2-n8n` (editor, timers, webhooks), `mf2-n8n-worker` (runs the executions, 10 at once), `mf2-n8n-postgres` and, once, `mf2-n8n-init` (credentials from `.env`, workflow import, publish).

- `EXECUTIONS_MODE=queue`, Redis database 2, `OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS=true`, one `N8N_ENCRYPTION_KEY`, one `n8n_data` volume.
- Own network `flow`: n8n can't reach MongoDB, MinIO or the AI servers, only the app, Redis and its own database.
- Editor: http://localhost:5679, only from this computer. **The first visitor makes the owner account: do it right after the first start.**
- More workers: remove `container_name` of `n8n-worker`, then `--scale n8n-worker=3`.
- Single host: NFR-SCALE-01 ("never run the whole platform on a single server") needs more hosts in production.

Evidence (2026-11-30): `npm run test:n8n` 12 of 12. The first test checks queue mode, the shared key, and that the **worker** ran the execution. Main queued and the worker finished 178 executions. The deployed workflow equals the file in the repository and is active. The 15-minute timer fired by itself at 08:35 and 08:50 UTC and the worker ran it. Not waited for: the hourly, longer and daily timers (same node type).

## 4. Letter to n8n (ready to send)

Fill in the brackets. Send it from a company address; keep the answer next to this file.

> **To:** license@n8n.io
> **Subject:** Written licence confirmation for use of self-hosted n8n as an internal orchestrator in a commercial multi-tenant SaaS
>
> Dear n8n licensing team,
>
> [Company legal name], [country], is developing MarketingFlow AI, a commercial multi-tenant SaaS for marketing, sales and customer operations of small businesses. Before production we ask for your written confirmation of whether the architecture below is permitted under the Sustainable Use License, and if not, which agreement (Enterprise, Embed or other) and price apply.
>
> **How we use n8n**
> 1. We self-host the unmodified Community Edition (currently 2.47.3) in queue mode (main, worker, PostgreSQL, Redis) on our own infrastructure. It is reachable only from our private network and by our own administrators.
> 2. n8n runs one workflow of 27 nodes. It verifies a signed event from our backend, asks our backend for the next step, calls our backend to do it, and reports back with a signed callback. Five schedule triggers tell our backend that a period has begun.
> 3. Our customers have no n8n account and no access to the editor, API or execution data. They cannot create, edit, see or trigger n8n workflows directly. n8n is not white-labelled, resold or distributed. Our web application names n8n in two settings texts (a list of workflows, and a switch that lets chat answers run through this workflow). Customers start runs only indirectly: our backend starts one for an event in their shop, or when they press a button.
> 4. Our Node.js backend holds all customer credentials (Meta, WhatsApp, payment gateways, couriers, e-mail) and makes every call to those services. n8n holds four credentials, all for our own backend: two HMAC secrets, one internal API key and the key of our own AI gateway.
> 5. The payload sent to n8n contains an execution id, our tenant id, and data of the business event. Prompts and step results also pass through n8n, so its execution data (kept for 7 days) can contain text written by our customers' buyers, such as a chat message. AI nodes in n8n call only our own gateway, which uses models we host ourselves.
> 6. The workflow acts on behalf of our paying customers in the sense that it orders the internal steps our backend then performs on their data and connected accounts.
>
> **Questions**
> 1. Is this use an "internal business purpose" under the Sustainable Use License?
> 2. Does point 6 change the answer, although n8n holds no customer credentials and makes no calls to customers' accounts?
> 3. Is there a limit on tenants, executions or workers? We plan for up to [number] tenants and about [number] executions per month.
> 4. If a commercial agreement is needed, which one, at what price, and may we continue development and testing in the meantime?
> 5. Does your answer also cover later versions under the same licence, and several n8n workers?
>
> We attach the workflow export and an architecture summary. If n8n is not permitted in this role, we will run the same flows on our own queue without n8n.
>
> Kind regards,
> [Name], [role]
> [Company], [address], [phone], [e-mail]

Attach: `n8n/MarketingFlow-AI-V2.json` (no secrets inside), sections 2 and 3 of this file.
