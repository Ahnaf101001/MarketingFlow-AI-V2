// AI Gateway (SRS 11.3): the only way to any model. One request goes through:
//   tenant + plan limits -> credits held -> rules (no AI needed?) -> tenant cache -> self-hosted models, in order
//   -> validation (once more when it fails) -> usage record + credits taken -> answer
//   -> nothing worked: the paid fallback ONLY when a Super Admin allowed it, otherwise the degraded answer.
const crypto = require("crypto");
const { AiUsageRecord, PromptTemplate, AiCostAllocation } = require("../models");
const { TASKS } = require("./tasks");
const registry = require("./registry");
const credits = require("./credits");
const paid = require("./paidProvider");
const V = require("./validate");
const { redis, rateLimit } = require("../platform/queue");
const { runSystem, context } = require("../lib/tenant");
const { fail } = require("../lib/errors");
const { AI } = require("../config");

const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 40);
const month = () => new Date().toISOString().slice(0, 7);
const normalise = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();

/* ---------- prompts (versioned, per task and language) ---------- */
const promptCache = new Map();
async function promptFor(task, language = "any") {
  const k = `${task}:${language}`;
  const hit = promptCache.get(k);
  if (hit && hit.until > Date.now()) return hit.p;
  const rows = await runSystem(() => PromptTemplate.find({ task, active: true, language: { $in: [language, "any"] } }).sort({ version: -1 }).lean());
  const p = rows.find((r) => r.language === language) || rows[0] || { version: 0, system: TASKS[task]?.system || "" };
  promptCache.set(k, { p, until: Date.now() + 30000 });
  return p;
}

/* ---------- cache: ai:{tenant}:{task}:{prompt version}:{model version}:{hash} ---------- */
async function cacheGet(key) { if (!redis) return null; const v = await redis.get(key).catch(() => null); return v ? JSON.parse(v) : null; }
async function cacheSet(org, key, value, ttl, tags = []) {
  if (!redis) return;
  const p = redis.pipeline().set(key, JSON.stringify(value), "EX", ttl);
  for (const t of tags) p.sadd(`ai-tag:${org}:${t}`, key).expire(`ai-tag:${org}:${t}`, 8 * 86400);
  await p.exec().catch(() => {});
}
// Something changed (a product's price, the brand voice…): forget the answers that used it (AI-CACHE-03)
async function invalidate(org, ...tags) {
  if (!redis) return;
  for (const t of tags) {
    const k = `ai-tag:${org}:${t}`;
    const keys = await redis.smembers(k).catch(() => []);
    if (keys.length) await redis.del(...keys);
    await redis.del(k);
  }
}

/* ---------- one model at a time gets only so many requests ---------- */
// Somebody in a chat doesn't wait for minutes: after maxWait the next model, a template or a person takes over
const busy = new Map();
async function withModel(model, fn, maxWait = 120e3) {
  const m = busy.get(model._id) || { n: 0, wait: [] };
  busy.set(model._id, m);
  const max = model.maxConcurrency || 1;
  if (m.n >= max) {
    if (m.wait.length > 40) throw Object.assign(fail(503, "The AI is very busy"), { overload: true });
    await new Promise((ok, no) => {
      const go = () => { clearTimeout(timer); ok(); };
      const timer = setTimeout(() => { m.wait = m.wait.filter((x) => x !== go); no(Object.assign(fail(503, "The AI is very busy"), { overload: true })); }, maxWait);
      m.wait.push(go);
    });
  } else m.n++;
  try { return await fn(); } finally { const next = m.wait.shift(); if (next) next(); else m.n--; }
}

/* ---------- what a self-hosted request costs (estimate) ---------- */
let costCache = { until: 0, perSecond: 0 };
async function selfHostedCost(ms) {
  if (costCache.until < Date.now()) {
    const a = await runSystem(() => AiCostAllocation.findOne({ month: month() }).lean()).catch(() => null);
    const monthly = a ? a.servers + a.storage + a.bandwidth + a.engineering : AI.SERVER_MONTHLY_COST;
    costCache = { until: Date.now() + 300000, perSecond: monthly / (30 * 86400 * 0.25) }; // a server is busy about a quarter of the time
  }
  return Math.round(costCache.perSecond * (ms / 1000) * 10000) / 10000;
}

const load = () => [...busy].map(([model, m]) => ({ model, active: m.n, waiting: m.wait.length }));

// An answer the rules gave before any model was asked (AC 22)
const ruleAnswer = (org, task, cache = "rule") => record(org, { task, costType: "rules", success: true, cache }).catch(() => {});
async function record(org, row) {
  require("../metrics").ai(row);
  await runSystem(() => AiUsageRecord.create({ organizationId: org, month: month(), userId: context()?.actor?.id || null, ...row })).catch((e) => console.warn("usage:", e.message));
}

// run({ org, task, user, system?, vars?, language?, schema?, images?, messages?, tools?, rule?, validate?, degraded?, cacheTags?, fresh?, grounding?, brand? })
//   rule()      -> an answer without AI, or null
//   validate(d) -> list of problems with the answer
//   degraded()  -> what to use when no model worked
// Returns { data, text, model, cache, degraded, flags }
// org -> time until which the paid provider is not asked (after a 429 / budget answer)
const paidRest = new Map();
const PAID_REST_MS = 60000;
async function run(opts) {
  opts = { ...opts, deadline: opts.deadline || Date.now() + AI.REQUEST_MS }; // one limit for the whole request (src/config.js)
  const { task, language = "any", images = [], fresh = false, cacheTags = [] } = opts;
  const org = opts.org || context()?.org;
  const t = TASKS[task];
  if (!t) throw fail(500, `Unknown AI task ${task}`);
  if (!org) throw fail(500, "An AI request needs a workspace");

  // 1. rules first: free, no limits
  if (opts.rule) {
    const out = await opts.rule();
    if (out != null) { await record(org, { task, costType: "rules", success: true, cache: "rule" }); return { data: out, text: typeof out === "string" ? out : "", model: "rules", cache: "rule", flags: [] }; }
  }

  // 2. plan limits (per shop and per task)
  const plan = await credits.planOf(org);
  const [minute, day, taskMinute] = await Promise.all([rateLimit(`ai:${org}`, plan.limits?.aiPerMinute, 60), rateLimit(`aiday:${org}`, plan.limits?.aiPerDay, 86400), rateLimit(`ai:${org}:${task}`, Math.max(5, Math.ceil((plan.limits?.aiPerMinute || 20) / 2)), 60)]);
  if (!minute.ok || !day.ok || !taskMinute.ok) {
    if (opts.degraded) return degrade(opts, org, "limit reached");
    throw fail(429, day.ok ? "Too many AI requests. Wait a minute." : "Today's AI limit of your plan is reached", "AI_LIMIT");
  }

  const prompt = opts.system ? { version: "c" + hash(opts.system).slice(0, 8), system: opts.system } : await promptFor(task, language);
  const schema = opts.schema === undefined ? t.schema : opts.schema;
  const system = `${prompt.system}${opts.systemExtra ? `\n${opts.systemExtra}` : ""}\n${V.INJECTION_RULE}${schema && !opts.system ? `\nJSON fields: ${Object.keys(schema.properties || {}).join(", ")}` : ""}`;
  const { route, models: able } = await registry.candidates(task, t.cap);
  const closed = AI.BENCHMARK_GATE && t.family && !route?.passed; // not passed yet: rules, templates or people (AI-BENCH-04)
  // once a family passed, only the model(s) that passed answer it: another one never passed here, and on a single GPU
  // it would first push the running model out (30 s or more for the customer)
  const tested = AI.BENCHMARK_GATE && t.family && route?.passed && route.modelIds?.length ? able.filter((m) => route.modelIds.includes(m._id)) : able;
  const models = closed ? [] : tested;

  // 3. cache
  const cacheable = t.cache > 0 && !opts.messages && !images.length && !opts.noCache;
  const key = cacheable ? `ai:${opts.globalCache ? "global" : org}:${task}:${prompt.version}:${models[0]?.version || models[0]?.name || "none"}:${hash(normalise(`${system}|${language}|${opts.user}`))}` : null;
  if (key && !fresh) {
    const hit = await cacheGet(key);
    if (hit) { await record(org, { task, costType: "rules", success: true, cache: "hit", model: hit.model }); return { ...hit, cache: "hit" }; }
  }

  if (closed) {
    if (opts.degraded) return degrade(opts, org, "benchmark not passed");
    throw fail(503, "This AI feature is not live yet: its model has not passed the benchmark. Nothing was charged.", "AI_NOT_LIVE");
  }

  // 4. credits are held now and taken only if this works
  const hold = await credits.reserve(org, t.credits, task);
  const params = {
    messages: opts.messages ? [{ role: "system", content: system }, ...opts.messages] : [{ role: "system", content: system }, { role: "user", content: String(opts.user || "") }],
    json: !!schema || opts.json, schema: opts.json ? undefined : schema, tools: opts.tools, images, temperature: opts.temperature ?? t.temperature ?? 0.4, maxTokens: opts.maxTokens || t.maxTokens || 800,
  };
  let lastError = null;
  try {
    for (const model of models) {
      const attempt = await tryModel(org, opts, task, model, params, schema, language).catch((e) => { lastError = e; return null; });
      if (attempt) return await succeed(attempt, { costType: "self_hosted", providerKey: model.providerKey, model: model.name, modelVersion: model.version });
    }
    // A paid provider that just said "rate limit" (Groq free tier: 8,000 tokens a minute) or "budget used up" is not asked
    // again for a minute: the caller answers at once from rules / approved facts / its retry, instead of every customer
    // waiting for the same 429 (Intent Spec v3 §14: the engine works the same when the model is limited or off)
    const allowed = Date.now() < (paidRest.get(String(org)) || 0) ? null : await paid.activeAuthorisation(org, task);
    if (!allowed && Date.now() < (paidRest.get(String(org)) || 0)) lastError = lastError || Object.assign(fail(503, "The paid AI is resting after a rate limit. Rules and approved answers reply meanwhile."), { overload: true });
    if (allowed) {
      const { AiModel } = require("../models");
      const pm = await runSystem(() => AiModel.findOne({ providerKey: allowed.provider.key, enabled: true, capabilities: t.cap }).sort({ priority: 1 }).lean());
      if (pm) {
        const attempt = await tryModel(org, opts, task, { ...pm, adapter: { chat: (p) => paid.chat(org, task, allowed, pm.name, p, pm.costPer1k) } }, params, schema, language).catch((e) => {
          lastError = e;
          if (e.overload || e.status === 402 || e.status === 429 || /rate.?limit|tokens per minute|TPM|quota/i.test(e.message || "")) { paidRest.set(String(org), Date.now() + PAID_REST_MS); lastError = Object.assign(e, { overload: true }); }
          return null;
        });
        if (attempt) return await succeed(attempt, { costType: "paid", providerKey: pm.providerKey, model: pm.name, modelVersion: pm.version });
      }
    }
  } catch (e) { lastError = e; }

  // 5. nothing worked: credits go back
  await credits.release(org, hold);
  if (opts.degraded) return degrade(opts, org, lastError?.message || "no model available", route);
  throw lastError?.status ? lastError : fail(503, lastError?.message || "The AI is not available right now. Nothing was charged.", "AI_DOWN");

  async function succeed(a, info) {
    const charged = await credits.commit(org, hold, opts.refId);
    await record(org, { task, ...info, inputTokens: a.inputTokens, outputTokens: a.outputTokens, ms: a.ms, firstTokenMs: a.firstTokenMs, cache: key ? "miss" : "off", success: true, credits: charged, estimatedCost: info.costType === "self_hosted" ? await selfHostedCost(a.ms) : 0, actualCost: a.cost || 0, refId: opts.refId || null });
    const out = { data: a.data, text: a.text, model: info.model, flags: a.flags, toolCalls: a.toolCalls, usage: { inputTokens: a.inputTokens, outputTokens: a.outputTokens, ms: a.ms, firstTokenMs: a.firstTokenMs, tokensPerSec: a.tokensPerSec } };
    if (key) await cacheSet(org, key, { data: out.data, text: out.text, model: out.model, flags: out.flags }, t.cache, cacheTags);
    return { ...out, cache: "miss" };
  }
}

// Ask one model; when the answer fails validation, ask once more with the reason
async function tryModel(org, opts, task, model, params, schema, language) {
  let messages = params.messages;
  // opts.deadline (a time in ms): the wait for the model and both rounds end then, and the caller's degraded() answers.
  // A 30-day content plan (3 parts, each allowed 240 s and a second round) kept a seller's request open for over 5 minutes.
  const left = () => (opts.deadline ? opts.deadline - Date.now() : Infinity);
  for (let round = 1; round <= 2; round++) {
    let r;
    if (left() < 3000) throw Object.assign(fail(503, "The AI is very busy right now. Please try again in a minute. Nothing was charged."), { overload: true });
    try {
      r = await withModel(model, () => model.adapter.chat({ ...params, messages, model: model.name, contextLength: model.contextLength, timeoutMs: Math.min(opts.timeoutMs || model.timeoutMs, left()) }), Math.min(opts.maxWaitMs || (TASKS[task].cap === "chat" ? AI.CHAT_WAIT_MS : AI.WAIT_MS), left()));
    } catch (e) {
      await record(org, { task, providerKey: model.providerKey, model: model.name, success: false, error: e.message.slice(0, 200) });
      if (e.aiDown) registry.refresh();
      throw e;
    }
    if (r.toolCalls?.length) return { ...r, data: null, flags: [] };
    const data = schema || opts.json ? V.parseJSON(r.text) : r.text;
    const problems = [];
    if ((schema || opts.json) && data === null) problems.push("the answer is not valid JSON");
    else {
      if (schema) problems.push(...V.checkSchema(data, schema).slice(0, 4));
      const texts = V.textsOf(opts.checkText ? opts.checkText(data) : data).join("\n");
      // The wrong language: asked once more in the right one. On the second try the answer is taken in any of the shop's
      // languages (Bangla, Banglish, English: every customer here reads them): a language never makes the answer fail, which
      // meant a retry later and a "please wait" (a Banglish order question failed twice on Bangla variant names)
      if (language !== "any" && !V.languageOk(texts, language) && round === 1) problems.push(`write in ${{ bn: "Bangla script", en: "English", banglish: "Banglish (Latin letters)" }[language] || language}`);
      if (opts.grounding) { const bad = V.ungrounded(texts, opts.grounding); if (bad.length) problems.push(`these amounts are not in the facts: ${bad.slice(0, 5).join(", ")}`); }
      const claims = opts.brand || opts.checkClaims ? V.claimsIn(texts, { allowed: opts.factsText || "", forbidden: opts.brand?.voice?.forbidden, prohibited: opts.brand?.prohibitedClaims }) : [];
      const blocked = claims.filter((c) => c.level === "block");
      if (blocked.length) problems.push(`don't use: ${blocked.map((c) => c.text).join(", ")}`);
      if (opts.validate) problems.push(...((await opts.validate(data)) || []));
      if (!problems.length) return { ...r, data, flags: claims };
    }
    await record(org, { task, providerKey: model.providerKey, model: model.name, inputTokens: r.inputTokens, outputTokens: r.outputTokens, ms: r.ms, success: false, error: `validation: ${problems.join("; ")}`.slice(0, 200), estimatedCost: await selfHostedCost(r.ms) });
    if (round === 2) throw Object.assign(fail(502, `The AI's answer was rejected: ${problems.join("; ")}`), { rejected: true, problems });
    messages = [...params.messages, { role: "assistant", content: r.text.slice(0, 2000) }, { role: "user", content: `That answer was rejected: ${problems.join("; ")}. Answer again${schema || opts.json ? ", JSON only" : ""}.` }];
  }
}

async function degrade(opts, org, reason) {
  const data = await opts.degraded(reason);
  await record(org, { task: opts.task, costType: "rules", success: true, cache: "degraded", error: reason.slice(0, 200) });
  return { data, text: typeof data === "string" ? data : "", model: "template", cache: "degraded", degraded: true, reason, flags: [] };
}

// Numbers for the search in the knowledge base. Returns null when no embedding model runs (search uses words then).
async function embed(org, inputs) {
  const { models } = await registry.candidates("embed", "embed");
  for (const m of models) {
    const started = Date.now();
    try {
      const vectors = await withModel(m, () => m.adapter.embed({ model: m.name, input: inputs, timeoutMs: m.timeoutMs }));
      if (vectors.length !== [].concat(inputs).length) continue;
      const ms = Date.now() - started;
      await record(org, { task: "embed", providerKey: m.providerKey, model: m.name, modelVersion: m.version, ms, success: true, cache: "off", estimatedCost: await selfHostedCost(ms) });
      return { vectors, model: m.name };
    } catch (e) { console.warn("embed:", e.message); }
  }
  return null;
}

async function transcribe(org, { bytes, type, prompt }) {
  const { models } = await registry.candidates("speech", "speech");
  for (const m of models) {
    const hold = await credits.reserve(org, TASKS.speech.credits, "speech");
    const started = Date.now();
    try {
      const text = await withModel(m, () => m.adapter.transcribe({ model: m.name, bytes, type, language: AI.VOICE_LANGUAGE, prompt, timeoutMs: m.timeoutMs }));
      const charged = await credits.commit(org, hold);
      await record(org, { task: "speech", providerKey: m.providerKey, model: m.name, ms: Date.now() - started, success: true, credits: charged, cache: "off" });
      return text;
    } catch (e) { await credits.release(org, hold); console.warn("speech:", e.message); }
  }
  return null;
}

// generate / classify / chat by name, as in the SRS
const generate = (o) => run(o);
const classify = (o) => run({ ...o, temperature: 0 });
const chat = (o) => run(o);

module.exports = { ruleAnswer, load, cacheGet, cacheSet, run, generate, classify, chat, embed, transcribe, invalidate, promptFor, ready: registry.ready, off: registry.off, selfHostedCost, month, forgetPrompts: () => promptCache.clear() };
