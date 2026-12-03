// Provider adapters for self-hosted model servers (SRS AI-GW-03). Every adapter has the same four functions:
//   chat({ model, messages, json, schema, tools, temperature, maxTokens, images }) -> { text, toolCalls, inputTokens, outputTokens, ms, firstTokenMs }
//   embed({ model, input }) -> [[numbers]]
//   transcribe({ model, bytes, type, language, prompt }) -> text
//   health() -> { ok, models: [names] }
// generate() and classify() are chat() with a schema: see gateway.js. Paid services are in paidProvider.js only.
const { AI } = require("../config");
const { fail } = require("../lib/errors");

async function http(url, body, { timeoutMs = 60000, headers = {}, form } = {}) {
  const started = Date.now();
  const res = await fetch(url, { method: "POST", headers: form ? headers : { "Content-Type": "application/json", ...headers }, body: form || JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    .catch((e) => { throw Object.assign(fail(503, e.name === "TimeoutError" ? "The AI took too long to answer" : "The AI server can't be reached"), { aiDown: true }); });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(fail(502, `AI server: ${json.error?.message || json.error || res.status}`), { overload: res.status === 429 || res.status === 503 });
  return { json, ms: Date.now() - started };
}
async function probe(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) }).catch(() => null);
  return res?.ok ? res.json().catch(() => ({})) : null;
}
const dataUrlToBase64 = (u) => String(u).replace(/^data:[^,]+,/, "");

/* ---------- Ollama ---------- */
// The same layers on the GPU for every request of a model (another value would load the model again)
const gpuLayers = (model) => (AI.FULL_GPU_MODELS?.has(model) ? { num_gpu: 99 } : {});
function ollama(baseUrl) {
  return {
    kind: "ollama",
    async chat({ model, messages, json, schema, tools, temperature = 0.4, maxTokens = 800, images = [], contextLength = 6144, timeoutMs }) {
      const msgs = messages.map((m) => ({ ...m, content: m.content ?? "", ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: typeof c.function.arguments === "string" ? JSON.parse(c.function.arguments || "{}") : c.function.arguments } })) } : {}) }));
      if (images.length) msgs[msgs.length - 1].images = images.map(dataUrlToBase64);
      const { json: r, ms } = await http(`${baseUrl}/api/chat`, {
        model, messages: msgs, stream: false, think: false,
        ...(schema ? { format: schema } : json ? { format: "json" } : {}), ...(tools?.length ? { tools } : {}),
        options: { temperature, num_predict: maxTokens, num_ctx: contextLength, ...gpuLayers(model) },
      }, { timeoutMs });
      return {
        text: String(r.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
        toolCalls: (r.message?.tool_calls || []).map((c, i) => ({ id: c.id || `call_${Date.now()}_${i}`, type: "function", function: { name: c.function.name, arguments: JSON.stringify(c.function.arguments || {}) } })),
        inputTokens: r.prompt_eval_count || 0, outputTokens: r.eval_count || 0, ms,
        firstTokenMs: Math.round(((r.load_duration || 0) + (r.prompt_eval_duration || 0)) / 1e6),
        tokensPerSec: r.eval_duration ? Math.round((r.eval_count / (r.eval_duration / 1e9)) * 10) / 10 : 0,
      };
    },
    async embed({ model, input, timeoutMs }) {
      return (await http(`${baseUrl}/api/embed`, { model, input: [].concat(input), options: { num_gpu: 0 } }, { timeoutMs })).json.embeddings || [];
    },
    async transcribe() { throw fail(501, "Ollama can't turn speech into text"); },
    async health() { const r = await probe(`${baseUrl}/api/tags`); return { ok: !!r, models: (r?.models || []).map((m) => m.name.replace(/:latest$/, "")) }; },
    // Models that are in memory right now (empty after a restart of Ollama)
    async loaded() { const r = await probe(`${baseUrl}/api/ps`); return r ? (r.models || []).map((m) => m.name.replace(/:latest$/, "")) : null; },
    // Loads a model with exactly the settings the chat uses (another num_ctx would load it a second time)
    async warm({ model, embed, contextLength = 6144, timeoutMs = 180000 }) {
      if (embed) return http(`${baseUrl}/api/embed`, { model, input: ["warm up"], options: { num_gpu: 0 } }, { timeoutMs });
      return http(`${baseUrl}/api/chat`, { model, messages: [{ role: "user", content: "hi" }], stream: false, think: false, options: { num_predict: 1, num_ctx: contextLength, ...gpuLayers(model) } }, { timeoutMs });
    },
  };
}

/* ---------- vLLM, llama.cpp server, or any other server of ours that speaks the OpenAI format ---------- */
function openAiFormat(baseUrl, kind, headers = {}) {
  return {
    kind,
    async chat({ model, messages, json, schema, tools, temperature = 0.4, maxTokens = 800, images = [], timeoutMs, extra = {} }) {
      const msgs = images.length ? messages.map((m, i) => (i === messages.length - 1 ? { ...m, content: [{ type: "text", text: m.content }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))] } : m)) : messages;
      const body = {
        model, messages: msgs, temperature, max_tokens: maxTokens, ...(tools?.length ? { tools } : {}),
        ...(schema && ["vllm", "llamacpp"].includes(kind) ? { response_format: { type: "json_schema", json_schema: { name: "answer", schema } } } : json || schema ? { response_format: { type: "json_object" } } : {}), ...extra,
      };
      const { json: r, ms } = await http(`${baseUrl}/v1/chat/completions`, body, { timeoutMs, headers });
      const m = r.choices?.[0]?.message || {};
      return { text: String(m.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(), toolCalls: m.tool_calls || [], inputTokens: r.usage?.prompt_tokens || 0, outputTokens: r.usage?.completion_tokens || 0, ms, firstTokenMs: Math.round(r.timings?.prompt_ms || ms), tokensPerSec: Math.round(r.timings?.predicted_per_second || ((r.usage?.completion_tokens || 0) / Math.max(1, ms)) * 1000) };
    },
    async embed({ model, input, timeoutMs }) { return ((await http(`${baseUrl}/v1/embeddings`, { model, input: [].concat(input) }, { timeoutMs, headers })).json.data || []).map((d) => d.embedding); },
    async transcribe({ model, bytes, type, language, prompt, timeoutMs }) {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type }), `voice.${type.includes("ogg") ? "ogg" : type.includes("mpeg") ? "mp3" : "mp4"}`);
      form.append("model", model);
      if (language) form.append("language", language);
      if (prompt) form.append("prompt", prompt);
      return String((await http(`${baseUrl}/v1/audio/transcriptions`, null, { form, timeoutMs, headers })).json.text || "").trim();
    },
    async health() { const r = await probe(`${baseUrl}/v1/models`); return { ok: !!r, models: (r?.data || []).map((m) => m.id) }; },
  };
}

// provider = an AiProvider row. Addresses come from the row, or from .env for the built-in ones.
function adapterFor(provider) {
  const urls = { ollama: AI.OLLAMA_URL, vllm: AI.VLLM_URL, llamacpp: AI.LLAMACPP_URL };
  const url = (provider.baseUrl || urls[provider.kind] || "").replace(/\/(v1)?\/?$/, "");
  if (!url) return null;
  if (provider.kind === "ollama") return ollama(url);
  if (["vllm", "llamacpp", "speech"].includes(provider.kind)) return openAiFormat(url, provider.kind);
  return null; // "paid" is never made here
}

module.exports = { adapterFor, openAiFormat, http };
