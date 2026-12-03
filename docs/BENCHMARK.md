# AI benchmark report (SRS 11.11)

Run `6b0c6925445b3b3368138f47`, finished 2026-11-30, 132 requests, one at a time, 0 errors.

| | |
|---|---|
| Model | qwen3:4b (q4_K_M), Apache-2.0 |
| Runtime | Ollama in Docker, flash attention, KV cache q8_0, context 6144 |
| Hardware | NVIDIA RTX 3050 Ti Laptop, 4 GB. The model did not fit: 17% ran on the CPU |
| All requests | p50 4.0 s, p95 31.7 s, about 20 tokens/s, estimated 141.6 BDT per 1,000 requests |

| Family | n | p95 | First token p95 | Valid JSON | Quality | Gate | Result |
|---|---|---|---|---|---|---|---|
| Support | 36 | 6.5 s | 0.3 s | 100% | 0 invented facts; handoff right 91.7%; grounded 91.7% | 0 invented, p95 ≤ 8 s, first token ≤ 3 s, JSON ≥ 95% | **Passed** |
| Lead | 34 | 6.9 s | 0.3 s | 100% | accuracy 82.4% | ≥ 85% | **Failed** |
| Analysis | 22 | 7.4 s | 0.2 s | 100% | 5 ungrounded numbers in 3 answers | 0 | **Failed** |
| Content | 40 | 36.5 s | 0.3 s | 90% | 11 ungrounded amounts; right language 95%; no human ratings | human ≥ 4 of 5, p95 ≤ 30 s | **Failed** |

## Repeat with tuned prompts (2 Dec 2026), not finished

The prompts of `classify.intent`, `lead.qualify`, `report.narrative` and `ads.explain` were made stricter (`src/ai/tasks.js`: label definitions for hot and invalid leads; no arithmetic and no industry averages in summaries). Run `6b0fea4bc8a49e5745258ee1` was started with the same model and stopped after 74 of 132 requests: the computer had 1.1 of 15.7 GB memory free (Docker, editor and browser) and the model fell to about 1 token per second. It is marked `interrupted` and is not used by the gate.

| Family | Done | Result (quality only, latencies are not valid) | Before |
|---|---|---|---|
| Lead | 34 of 34 | 25 correct (73.5%); 4 timed out; of the answered 25 of 30 (83.3%); valid JSON 30 of 34 | 28 of 34 (82.4%) |
| Content | 40 of 40 | 6 ungrounded amounts in the raw text; right language 36 of 38; no human ratings | 11 ungrounded amounts, 95% language |
| Analysis, Support | not run | – | Analysis failed, Support passed |

**Incident and repair.** When the worker was restarted, the queue handed the stopped job out again; it ran the whole list a second time while the model was still busy, 138 requests failed at once, and the run closed every family's gate, also Support's. The gate was put back to the last valid run (`6b0c6925…`, Support passed). Since then a job resumes only the cases without a result, a stopped run stays stopped, and a run with more than 20% failed requests never changes the gate (`src/ai/benchmark.js`, `tests/meta.test.js`).

Result: the tuning did **not** make Lead pass (still below 85%), Content still needs human ratings and has ungrounded amounts. The gate is unchanged: only Support uses the model. A run with free memory (close other programs, or the AI on its own host) is needed before the numbers count. Interrupted runs show in Super Admin → AI usage → Benchmark.

## Live server (3 Dec 2026): Support, Lead and Analysis passed

The live stack (`docker-compose.prod.yml`, https://backrest-steed-glimmer.ngrok-free.dev) had never run the benchmark, so every gate there was closed. A first Support-only run (36 requests) failed: p95 9.3 s and first token 4.2 s. The cause was not the model. When all 12 services started at once, Ollama's search for the GPU timed out ("GPU discovery watchdog timed out") and every answer ran on the CPU. After one restart of Ollama the same model ran 83% on the GPU. `scripts/deploy-live.sh` now checks for this and restarts Ollama once when needed ("Ollama uses the NVIDIA GPU").

Run `6b108ea439ca5e7db31b22e4`: qwen3:4b, Ollama on the RTX 3050 Ti (4 GB), context 6144, 132 requests one at a time, 0 errors, valid.

| Family | n | p95 | First token p95 | Valid JSON | Quality | Result |
|---|---|---|---|---|---|---|
| Support | 36 | 7.2 s | 0.4 s | 100% | 0 invented facts; handoff right 91.7%; grounded 91.7% | **Passed** |
| Lead | 34 | 5.1 s | 0.3 s | 100% | accuracy 85.3% | **Passed** |
| Analysis | 22 | 10.0 s | 0.3 s | 100% | 0 ungrounded numbers | **Passed** |
| Content | 40 | 38.5 s | 0.3 s | 85% | 11 ungrounded amounts; right language 95%; no human ratings | **Failed** |

On the live server the gate is now open for 9 tasks: `support.reply`, `support.suggest`, `support.summary`, `agent.chat` (WF-COM-016), `lead.qualify`, `classify.intent`, `report.narrative`, `ads.explain` and `competitor.summary`. Content stays on templates and people.

Live chat after the run (website chat over the public address): prices and stock come from the database, and delivery, pickup and payment questions get model answers grounded on approved facts. A Banglish two-part question got a weak answer: it repeated the bKash part and answered only the exchange part. A reply that only repeats the question is now refused (`V.parrots`): the shop's approved fact or a person answers instead. WF-COM-016 ran through n8n with the same quality.

## Live server again (3 Dec 2026, afternoon): Support failed on GPU heat

Two later full runs on the same live server, the same model and the same 132 cases. Between them only the chat speed-ups changed (model fully on the GPU, stays loaded):

| Run | Support p95 | Support tokens/s | Lead | Analysis | Content |
|---|---|---|---|---|---|
| `6b1183fe1c9d22a96b5afa45` | 9.4 s | 13–15 at the end | passed | passed | failed |
| `6b1199240ab8b73021f46eb7` (GPU 70 °C at the start, nothing else running) | 9.6 s | 17.1 | passed (85.3%) | **failed**: 4 ungrounded numbers, p95 8.7 s | failed: 9 ungrounded amounts, no ratings |

- Support's quality was fine in both: 0 invented facts, first token p95 0.2 s, grounded 91.7%, valid JSON 100%.
- Support failed only on time. With 36 cases the p95 is the second-slowest answer; both slow answers were Bangla, 190–245 characters at 16–18 tokens per second.
- The cause is heat. The laptop GPU reaches 88–89 °C after a few minutes of continuous load and clocks down to 320–390 MHz. Support runs last, so it runs on the hottest GPU. Cool, the same model writes 31–49 tokens per second, and Support passed at 7.2 s (run `6b108ea4…`).
- The gate was not tuned to pass, and the runs were not repeated until one passed.

**State on the live server now:** only `lead.qualify` and `classify.intent` use the model.

What customers get:
- Fast answers that don't need the model (0.05–0.25 s): greetings, products, prices, sizes, stock, categories, and questions that one approved fact answers.
- Everything else goes to a person, with the reason "No approved answer, and the AI may not write one yet".

To open Support:
- run the AI on a cooled or desktop GPU, or on its own host, then run the benchmark again (Super Admin → AI → Benchmark);
- or benchmark a smaller model (`qwen3:1.7b` is installed; its Bangla is weaker).

## Live server (4 Dec 2026): Support passed with the instruct variant

**The cause:** `qwen3:4b` is Qwen's Thinking-2507 variant, and it writes long answers. Qwen publishes the same model as an instruct variant (`qwen3:4b-instruct-2507-q4_K_M`): same size, same Apache-2.0 licence, more direct answers.

**Dry runs** of the 36 Support cases, nothing stored, same hot GPU:

| Model | p95 | tokens/s | invented amounts | handoff right |
|---|---|---|---|---|
| instruct-2507 | 2.9 s | 43 | 0 | 21/24 |
| qwen3:4b | 6.8 s | 27 | 0 | 20/24 |
| qwen3:1.7b | 4.0 s | 87 | 0 | 6/24 (asks for a person on almost everything; not used) |

`qwen3:4b` also wrote an invented phone number for "manager er number den". The checker counts amounts only, so it was not counted.

**Official run** `6b11aca0381dbae8cbefaacc`: `qwen3:4b-instruct-2507-q4_K_M`, all 132 cases, one at a time, 0 errors, valid. The GPU was at 88 °C and throttled for most of the run.

| Family | p95 | First token p95 | Valid JSON | Quality | Result |
|---|---|---|---|---|---|
| Support | 7.6 s | 0.25 s | 100% | 0 invented facts; handoff right 91.7%; grounded 91.7% | **Passed** |
| Lead | 5.3 s | 0.3 s | 100% | accuracy 88.2% | **Passed** |
| Analysis | 10.5 s | 0.4 s | 100% | 0 ungrounded numbers | **Passed** |
| Content | 42.1 s | 0.4 s | 80% | 9 ungrounded amounts; right language 97.5%; no human ratings | Failed |

The cases, the gates and the run order are the same as before; only the model changed. 9 tasks are open on the live server, among them `support.reply` and `agent.chat`.

**Two changes so that customers get the tested model:**
- **Only the passed model answers** (`src/ai/gateway.js`). Once a family has passed, only the models that passed it answer. Before, a failed check fell back to `qwen3:4b` and `qwen3:1.7b`, neither of which passed here. On a 4 GB GPU each switch also costs 30 s or more.
- **The warm-up follows the route** (`src/ai/warm.js`). It loads the route's model once the route has passed, and before that the highest-priority model, which is the one a run tests.

**Live chat afterwards:**
- Model answers in production take 6–22 s. The production prompt is about 4,300 tokens with the catalogue, and the JSON answer (reply plus order draft) is 85–300 tokens, at about 15 tokens/s on the hot GPU.
- Repeated questions come from the cache in under 0.5 s.
- Now and then the model doesn't finish its JSON within 500 tokens. The chat then tries again after 8 s instead of handing over.

**Known weak spots:**
- **Bangla explanations of general topics can be wrong.** An example is "difference between abaya and borka". These are not numbers, so the grounding check doesn't stop them.
- **The margin on Support is small.** 7.6 s against 8 s, on a throttled GPU.

## What this means

- With `AI_BENCHMARK_GATE=on` a family uses the model only after it passed on that server. On the live server that is Support, Lead and Analysis since 4 Dec, with `qwen3:4b-instruct-2507-q4_K_M` (see above); Content uses templates and people. The development stack keeps its own results (Support only).
- The gate is **on** everywhere, also in the local `.env`. Tests that need a model for content open the gate for that one family while they run (`tests/cleanup.js`).
- The gates are the SRS proposals. The Product Owner has not confirmed them.
- Support is measured per model call. A whole chat answer can need several calls and a tool: 5–18 s were seen on this machine. The 8 s limit is therefore not proven for full conversations.
- The Support gate has no limit for handoff or grounding. About 1 in 12 was wrong: keep handoff and "suggest only" for sensitive topics.
- Invented numbers are counted on the raw answer. The gateway blocks or flags them before anyone sees the text.
- The Ollama tag `qwen3:4b` is the Thinking-2507 variant: without an enforced JSON schema it writes its reasoning as the answer. Every task therefore has a schema or JSON mode, also the n8n agent (`agentSchema`).
- Bangla long texts are weak with this model. Mistakes repeat words and contain cut JSON.

## Not measured

Human ratings, the highest stable concurrency, memory use over time, other models (qwen3:1.7b) and other runtimes. The llama.cpp adapter works against a real llama.cpp server (`npm run test:llamacpp`); vLLM needs a bigger GPU and was only tested against a server that answers like it.

## Next

1. A GPU with 16–24 GB, a 14B+ model with an open licence (check the exact licence, record it in Super Admin → AI).
2. Super Admin → AI → Benchmark: run it with the planned concurrency, let people rate at least 20 content answers.
3. Families that pass are opened by the system; nothing has to be changed in the code.
