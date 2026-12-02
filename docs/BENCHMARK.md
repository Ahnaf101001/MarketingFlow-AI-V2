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

## What this means

- With `AI_BENCHMARK_GATE=on` only Support uses the model. Lead uses rules, analysis uses computed numbers without a text, content uses templates and people.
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
