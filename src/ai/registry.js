// Model registry (SRS AI-GW-03/04/05): which models exist, what they can do, and in which order a task tries them.
// Changing the model of a task is a change in the database (Super Admin → AI), never in code.
const { AiProvider, AiModel, AiTaskRoute, PromptTemplate, CapabilityMatrix, MetricDefinition, PaidApiAuthorisation } = require("../models");
const { adapterFor } = require("./providers");
const { AI } = require("../config");
const { runSystem } = require("../lib/tenant");
const { TASKS } = require("./tasks");

// Licences were checked for exactly these versions (AI-MOD-01). A model without a commercial licence can't be enabled.
const APACHE = (url) => ({ name: "Apache-2.0", commercial: true, checkedBy: "seed", checkedAt: new Date("2026-11-29"), url });
const SEED_MODELS = [
  // the instruct variant of the same 4B model (qwen3:4b is the Thinking-2507 variant): shorter, more direct answers. In a
  // dry run of the benchmark's support cases on the same GPU: p95 2.9 s instead of 6.8 s, 0 invented amounts (docs/BENCHMARK.md)
  { providerKey: "ollama", name: "qwen3:4b-instruct-2507-q4_K_M", version: "qwen3-4b-instruct-2507-q4_K_M", licence: APACHE("https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507"), capabilities: ["chat", "generate", "classify"], languages: ["bn", "en", "banglish"], contextLength: 6144, tier: "small", priority: 5, enabled: true, maxConcurrency: 1, timeoutMs: 120000 },
  { providerKey: "ollama", name: "qwen3:4b", version: "qwen3-4b-q4_K_M", licence: APACHE("https://huggingface.co/Qwen/Qwen3-4B"), capabilities: ["chat", "generate", "classify"], languages: ["bn", "en", "banglish"], contextLength: 6144, tier: "small", priority: 10, enabled: true, maxConcurrency: 1, timeoutMs: 120000 },
  { providerKey: "ollama", name: "qwen3:1.7b", version: "qwen3-1.7b-q4_K_M", licence: APACHE("https://huggingface.co/Qwen/Qwen3-1.7B"), capabilities: ["chat", "generate", "classify"], languages: ["en", "banglish", "bn"], contextLength: 6144, tier: "small", priority: 20, enabled: true, maxConcurrency: 1, timeoutMs: 90000 },
  { providerKey: "ollama", name: "bge-m3", version: "bge-m3-567m", licence: { name: "MIT", commercial: true, checkedBy: "seed", checkedAt: new Date("2026-11-29"), url: "https://huggingface.co/BAAI/bge-m3" }, capabilities: ["embed"], languages: ["bn", "en", "banglish"], contextLength: 8192, tier: "embed", priority: 10, enabled: true, maxConcurrency: 2, timeoutMs: 60000 },
];
const SEED_PROVIDERS = [
  { key: "ollama", kind: "ollama", enabled: true },
  { key: "vllm", kind: "vllm", enabled: !!AI.VLLM_URL },
  { key: "llamacpp", kind: "llamacpp", enabled: !!AI.LLAMACPP_URL },
];

async function seed() {
  await runSystem(async () => {
    for (const p of SEED_PROVIDERS) await AiProvider.updateOne({ key: p.key }, { $setOnInsert: p }, { upsert: true });
    for (const m of SEED_MODELS) await AiModel.updateOne({ providerKey: m.providerKey, name: m.name }, { $setOnInsert: m }, { upsert: true });
    for (const task of Object.keys(TASKS)) await AiTaskRoute.updateOne({ task }, { $setOnInsert: { task } }, { upsert: true });
    for (const [task, t] of Object.entries(TASKS)) if (t.system) await PromptTemplate.updateOne({ task, language: "any", version: 1 }, { $setOnInsert: { system: t.system, active: true } }, { upsert: true });
    const metrics = { ctr: ["CTR", "clicks / impressions × 100", "link clicks when the report says so"], cpc: ["CPC", "spend / clicks", ""], cpm: ["CPM", "spend / impressions × 1000", ""], cpl: ["CPL", "spend / leads", ""], cpa: ["Cost per result", "spend / results", ""], roas: ["ROAS", "conversion value / spend", "uses the value Meta reported in its attribution window"], frequency: ["Frequency", "impressions / reach", "as Meta defines it"], engagement_rate: ["Engagement rate", "(reactions + comments + shares + saves) / reach × 100", "configurable"], ltv: ["Lifetime value", "sum of delivered orders − refunds", ""], pacing: ["Pacing", "spend / (budget × elapsed share of the period) × 100", "100 = exactly on plan"] };
    for (const [key, [name, formula, note]] of Object.entries(metrics)) await MetricDefinition.updateOne({ key }, { $setOnInsert: { name, formula, note } }, { upsert: true });
    const caps = [["Facebook", "publishing", ["pages_manage_posts"]], ["Facebook", "comments", ["pages_manage_engagement"]], ["Facebook", "messaging", ["pages_messaging"]], ["Facebook", "insights", ["pages_read_engagement"]], ["Facebook", "ads", ["ads_management", "pages_manage_ads"]], ["Facebook", "leads", ["leads_retrieval"]], ["Facebook", "webhooks", ["pages_manage_metadata"]], ["Instagram", "publishing", ["instagram_content_publish"]], ["Instagram", "comments", ["instagram_manage_comments"]], ["Instagram", "messaging", ["instagram_manage_messages"]], ["Instagram", "insights", ["instagram_manage_insights"]], ["Instagram", "story_stickers", [], false], ["Instagram", "licensed_music", [], false], ["Instagram", "collab_posts", [], false], ["AdAccount", "read", ["ads_read"]], ["AdAccount", "manage", ["ads_management"]], ["WhatsApp", "messaging", ["whatsapp_business_messaging"]], ["WhatsApp", "management", ["whatsapp_business_management"]]];
    for (const [assetType, capability, permission, supported = true] of caps) await CapabilityMatrix.updateOne({ assetType, capability }, { $setOnInsert: { permission, supported, apiVersion: process.env.FB_GRAPH_VERSION || "v23.0", checkedAt: new Date("2026-11-29"), note: supported ? "" : "Not offered by the API: prepared for manual publishing" } }, { upsert: true });
  });
}

/* ---------- health: which model servers answer, which models are installed ---------- */
let state = { at: 0, models: [], providers: {}, paid: [], running: null };
async function refresh() {
  if (state.running) return state.running;
  state.running = runSystem(async () => {
    const [providers, models] = await Promise.all([AiProvider.find({ paid: { $ne: true } }).lean(), AiModel.find({ enabled: true }).sort({ priority: 1 }).lean()]);
    const health = {};
    await Promise.all(providers.filter((p) => p.enabled).map(async (p) => {
      const a = adapterFor(p);
      health[p.key] = a ? { ...(await a.health().catch(() => ({ ok: false, models: [] }))), kind: p.kind } : { ok: false, models: [], kind: p.kind };
    }));
    const usable = models.filter((m) => m.licence?.commercial && health[m.providerKey]?.ok && (!health[m.providerKey].models.length || health[m.providerKey].models.some((n) => n === m.name || n === `${m.name}:latest`)))
      .map((m) => ({ ...m, adapter: adapterFor(providers.find((p) => p.key === m.providerKey)), kind: health[m.providerKey].kind }));
    // a cloud provider the Super Admin authorised (paid-AI lock: MFA, scope, cap, end date) also counts as a model the
    // chat may use: without it, a shop whose self-hosted server is off said "the team will check" with Groq approved
    const paid = new Set();
    if (await PaidApiAuthorisation.exists({ revokedAt: null, expiresAt: { $gt: new Date() } })) {
      const keys = (await AiProvider.find({ paid: true, enabled: true }).select("key").lean()).map((p) => p.key);
      for (const m of keys.length ? await AiModel.find({ providerKey: { $in: keys }, enabled: true }).lean() : []) for (const c of m.capabilities || []) paid.add(c);
    }
    state = { at: Date.now(), models: usable, providers: health, paid: [...paid], running: null };
  }).catch((e) => { state.running = null; state.at = Date.now(); console.warn("AI registry:", e.message); });
  return state.running;
}
async function current() {
  if (Date.now() - state.at > 30000) await refresh();
  return state;
}

// Models for a task, best first: the task's own order, then every other model that can do it
async function candidates(task, capability) {
  const s = await current();
  const route = await runSystem(() => AiTaskRoute.findOne({ task }).lean());
  const able = s.models.filter((m) => m.capabilities.includes(capability));
  const chosen = (route?.modelIds || []).map((id) => able.find((m) => m._id === id)).filter(Boolean);
  return { route, models: [...chosen, ...able.filter((m) => !chosen.includes(m))] };
}

// Cheap checks for the chat code (no waiting): did the last probe find such a model?
// off(): every model server is switched off on purpose (Super Admin → AI, or AiProvider.enabled = false): no model will
// come back by waiting, so the chat answers by rules at once instead of trying again in 8 s, 30 s and 90 s
const off = () => state.at > 0 && !state.running && !Object.keys(state.providers).length && !(state.paid || []).length;
const ready = (capability = "chat") => state.models.some((m) => m.capabilities.includes(capability)) || (state.paid || []).includes(capability);
const watch = () => { refresh(); setInterval(refresh, 30000).unref?.(); };
const snapshot = () => ({ at: state.at, providers: state.providers, paid: state.paid, models: state.models.map(({ adapter, ...m }) => m) });

module.exports = { seed, refresh, current, candidates, ready, off, watch, snapshot };
