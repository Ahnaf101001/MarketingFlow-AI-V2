// Super Admin: business types and field templates, AI models / prompts / costs / paid lock / benchmark, health, workflows.
// Money and customers are in adminBilling.js.
// Mounted at /api/admin after requireAdmin (works across shops). Every change is in the audit log.
const router = require("express").Router();
const M = require("../models");
const { handle, fail } = require("../lib/errors");
const { pick } = require("../lib/utils");
const { tx } = require("../lib/tx");
const { requireFreshMfa } = require("../middleware/auth");
const { audit } = require("../platform/audit");
const taxonomy = require("../services/taxonomy");
const { slug } = require("../data/taxonomy");
const registry = require("../ai/registry");
const gateway = require("../ai/gateway");
const { aiAlerts } = require("../services/platformAlerts");
const paid = require("../ai/paidProvider");
const benchmark = require("../ai/benchmark");
const { TASKS } = require("../ai/tasks");
const queue = require("../platform/queue");
const storage = require("../platform/storage");
const { N8N, AI, ORCHESTRATION_ENGINE } = require("../config");

const log = (req, action, o = {}) => audit("platform", action, { actor: req.user, ip: req.ip, ...o });

/* ---------- taxonomy ---------- */
router.get("/taxonomy", handle(async (req, res) => res.json({ categories: await M.BusinessCategory.find().sort({ order: 1 }).lean(), subcategories: await M.BusinessSubcategory.find().sort({ name: 1 }).lean(), types: await M.BusinessType.find().sort({ name: 1 }).lean(), templates: await M.ConfigTemplate.find().lean(), models: await M.BusinessModel.find().sort({ order: 1 }).lean(), fieldTypes: taxonomy.FIELD_TYPES })));
router.post("/taxonomy/categories", handle(async (req, res) => { const name = String(req.body.name || "").trim(); if (!name) throw fail(400, "Write a name"); await log(req, "taxonomy.category", { summary: name }); res.json(await M.BusinessCategory.create({ key: slug(name), name, order: (await M.BusinessCategory.countDocuments()) + 1 })); }));
// the name must stay a name; what shops already chose keeps its key
const changeOne = (model, fields, action) => handle(async (req, res) => {
  const set = pick(req.body, fields);
  if (set.name !== undefined) { set.name = String(set.name).trim().slice(0, 100); if (!set.name) throw fail(400, "Write a name"); }
  if (set.categoryKeys !== undefined) set.categoryKeys = [].concat(set.categoryKeys || []).map(String);
  if (set.categoryKeys !== undefined && (!set.categoryKeys.length || (await M.BusinessCategory.countDocuments({ key: { $in: set.categoryKeys } })) !== set.categoryKeys.length)) throw fail(400, "Choose its categories");
  const before = await model.findOne({ key: req.params.key }).lean();
  if (!before) throw fail(404, "Not found");
  const r = await model.findOneAndUpdate({ key: req.params.key }, set, { new: true });
  await log(req, action, { entityId: req.params.key, summary: before.name, before: pick(before, Object.keys(set)), after: set });
  res.json(r);
});
router.put("/taxonomy/categories/:key", changeOne(M.BusinessCategory, ["name", "order", "active"], "taxonomy.category"));
// A subcategory is stored once and can be in several categories
router.post("/taxonomy/subcategories", handle(async (req, res) => {
  const name = String(req.body.name || "").trim(), cats = [].concat(req.body.categoryKeys || []);
  if (!name || !cats.length || (await M.BusinessCategory.countDocuments({ key: { $in: cats } })) !== cats.length) throw fail(400, "Write a name and choose its categories");
  await log(req, "taxonomy.subcategory", { summary: name });
  res.json(await M.BusinessSubcategory.findOneAndUpdate({ key: slug(name) }, { $set: { name, businessTypeKey: req.body.businessTypeKey || "service" }, $addToSet: { categoryKeys: { $each: cats } } }, { upsert: true, new: true }));
}));
router.put("/taxonomy/subcategories/:key", changeOne(M.BusinessSubcategory, ["name", "categoryKeys", "businessTypeKey", "active"], "taxonomy.subcategory"));
router.put("/taxonomy/types/:key", changeOne(M.BusinessType, ["name", "kind", "active"], "taxonomy.type"));
// Business models (B2C, B2B, …) are data too (FR-ONB-05)
router.post("/taxonomy/models", handle(async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60);
  if (!name) throw fail(400, "Write a name");
  if (await M.BusinessModel.exists({ key: slug(name) })) throw fail(409, "This business model already exists");
  await log(req, "taxonomy.model", { summary: name });
  res.json(await M.BusinessModel.create({ key: slug(name), name, order: (await M.BusinessModel.countDocuments()) + 1 }));
}));
router.put("/taxonomy/models/:key", changeOne(M.BusinessModel, ["order", "active"], "taxonomy.model")); // the name is what shops saved
router.delete("/taxonomy/models/:key", handle(async (req, res) => {
  const m = await M.BusinessModel.findOne({ key: req.params.key }).lean();
  if (!m) throw fail(404, "Not found");
  if (await M.TenantConfiguration.exists({ businessModels: m.name })) throw fail(409, "Shops use this business model: switch it off instead");
  await M.BusinessModel.deleteOne({ key: m.key });
  await log(req, "taxonomy.model", { entityId: m.key, summary: `deleted: ${m.name}` });
  res.json({ ok: true });
}));
router.post("/taxonomy/types", handle(async (req, res) => { const name = String(req.body.name || "").trim(); if (!name) throw fail(400, "Write a name"); await log(req, "taxonomy.type", { summary: name }); res.json(await M.BusinessType.create({ key: slug(name), name, kind: req.body.kind === "service" ? "service" : "product" })); }));
router.get("/taxonomy/types/:key/fields", handle(async (req, res) => res.json(await M.ProductFieldTemplate.find({ businessTypeKey: req.params.key }).sort({ order: 1 }).lean())));
router.put("/taxonomy/types/:key/fields", handle(async (req, res) => {
  if (!(await M.BusinessType.exists({ key: req.params.key }))) throw fail(404, "Unknown type");
  const fields = [];
  if (!Array.isArray(req.body.fields)) throw fail(400, "Send the list of fields");
  for (const [order, f] of req.body.fields.entries()) {
    const name = String(f?.name || "").trim();
    if (!name || !taxonomy.FIELD_TYPES.includes(f.type)) throw fail(400, `Field ${order + 1}: write a name and choose a type`);
    if (["dropdown", "multiselect"].includes(f.type) && !(Array.isArray(f.options) && f.options.length)) throw fail(400, `${name}: write the options`);
    if (f.variantAxis && !["dropdown", "multiselect"].includes(f.type)) throw fail(400, `${name}: a variant axis needs options`);
    fields.push({ ...pick(f, ["type", "required", "multiple", "validation", "defaultValue", "options", "variantAxis", "aiUsage", "filterable", "searchable", "orderBlocking"]), name, key: f.key || slug(name), order, businessTypeKey: req.params.key, active: f.active !== false, ...(f.variantAxis ? { multiple: true } : {}) });
  }
  if (new Set(fields.map((f) => f.key)).size !== fields.length) throw fail(400, "Two fields have the same name");
  await tx(async (session) => { // both or nothing: the fields are never lost
    await M.ProductFieldTemplate.deleteMany({ businessTypeKey: req.params.key }, { session });
    await M.ProductFieldTemplate.insertMany(fields, { session });
  });
  await log(req, "taxonomy.fields", { summary: `${req.params.key}: ${fields.length} fields` });
  res.json(await M.ProductFieldTemplate.find({ businessTypeKey: req.params.key }).sort({ order: 1 }).lean());
}));
router.put("/taxonomy/templates", handle(async (req, res) => {
  const { layer, scope, data } = req.body;
  if (!["ai_workflow", "marketing", "integration"].includes(layer)) throw fail(400, "Unknown layer");
  if (!scope || typeof scope !== "string" || !data || typeof data !== "object") throw fail(400, "Choose the scope and write the data");
  const old = await M.ConfigTemplate.findOne({ layer, scope }).lean();
  const t = await M.ConfigTemplate.findOneAndUpdate({ layer, scope }, { data, version: (old?.version || 0) + 1 }, { upsert: true, new: true }); // shops keep their own copies
  await log(req, "taxonomy.template", { summary: `${layer} ${scope} v${t.version}`, before: old?.data, after: data });
  res.json(t);
}));

/* ---------- AI ---------- */
router.get("/ai", handle(async (req, res) => {
  await registry.refresh();
  res.json({ gate: AI.BENCHMARK_GATE, providers: await M.AiProvider.find().lean(), models: await M.AiModel.find().sort({ priority: 1 }).lean(), routes: await M.AiTaskRoute.find().sort({ task: 1 }).lean(), prompts: await M.PromptTemplate.find().sort({ task: 1, version: -1 }).lean(), health: registry.snapshot(), authorisations: await M.PaidApiAuthorisation.find().sort({ createdAt: -1 }).limit(50).lean(), tasks: Object.entries(TASKS).map(([key, t]) => ({ key, capability: t.cap, credits: t.credits, family: t.family })), presets: Object.keys(paid.PRESETS), benchmarks: await M.BenchmarkRun.find().sort({ createdAt: -1 }).limit(20).lean() });
}));
router.put("/ai/models/:id", handle(async (req, res) => {
  const m = req.params.id === "new" ? new M.AiModel({ providerKey: req.body.providerKey, name: req.body.name }) : await M.AiModel.findById(req.params.id);
  if (!m) throw fail(404, "Model not found");
  Object.assign(m, pick(req.body, ["version", "capabilities", "languages", "contextLength", "tier", "priority", "enabled", "costPer1k", "maxConcurrency", "timeoutMs"]));
  if (req.body.licence) { m.licence = { ...m.licence, ...pick(req.body.licence, ["name", "commercial", "url"]), checkedBy: req.user.name, checkedAt: new Date() }; m.markModified("licence"); }
  if (m.enabled && (!m.licence?.name || !m.licence?.commercial || !m.licence?.checkedAt)) throw fail(400, "Record the exact licence first. Only models whose licence allows commercial use can be switched on.");
  await m.save();
  await registry.refresh();
  await log(req, "ai.model", { entityId: m._id, summary: `${m.providerKey}/${m.name}`, after: { enabled: m.enabled, priority: m.priority } });
  res.json(m);
}));
router.put("/ai/providers/:key", handle(async (req, res) => {
  const p = await M.AiProvider.findOne({ key: req.params.key });
  if (p?.paid) throw fail(400, "Paid providers are changed under Paid lock");
  const kind = p?.kind || (["ollama", "vllm", "llamacpp", "speech"].includes(req.body.kind) ? req.body.kind : null);
  if (!kind) throw fail(400, "Unknown kind");
  await M.AiProvider.updateOne({ key: req.params.key }, { kind, paid: false, ...pick(req.body, ["baseUrl", "enabled"]) }, { upsert: true });
  await registry.refresh();
  await log(req, "ai.provider", { summary: req.params.key, after: pick(req.body, ["baseUrl", "enabled"]) });
  res.json({ ok: true });
}));
router.put("/ai/routes/:task", handle(async (req, res) => { if (!TASKS[req.params.task]) throw fail(404, "Unknown task"); const r = await M.AiTaskRoute.findOneAndUpdate({ task: req.params.task }, pick(req.body, ["modelIds", "note"]), { upsert: true, new: true }); await log(req, "ai.route", { summary: req.params.task, after: req.body }); res.json(r); }));
router.post("/ai/prompts", handle(async (req, res) => {
  const { task, language = "any", system } = req.body;
  if (!TASKS[task] || String(system || "").trim().length < 20) throw fail(400, "Choose a task and write the prompt");
  const last = await M.PromptTemplate.findOne({ task, language }).sort({ version: -1 }).lean();
  await M.PromptTemplate.updateMany({ task, language }, { active: false });
  const p = await M.PromptTemplate.create({ task, language, system, version: (last?.version || 0) + 1 });
  gateway.forgetPrompts();
  await log(req, "ai.prompt", { summary: `${task} ${language} v${p.version}` });
  res.json(p);
}));
router.post("/ai/prompts/:id/use", handle(async (req, res) => { const p = await M.PromptTemplate.findById(req.params.id); if (!p) throw fail(404, "Not found"); await M.PromptTemplate.updateMany({ task: p.task, language: p.language }, { active: false }); p.active = true; await p.save(); gateway.forgetPrompts(); await log(req, "ai.prompt", { summary: `${p.task} ${p.language} v${p.version} in use` }); res.json(p); }));

// ----- paid lock: MFA, reason, scope, cap, end date (AI-LOCK-02) -----
router.put("/ai/paid/provider", handle(async (req, res) => { await requireFreshMfa(req); const p = await paid.saveProvider(req.body); await log(req, "ai.paid_provider", { summary: `${p.key} ${p.enabled ? "on" : "off"}` }); res.json({ key: p.key, enabled: p.enabled }); }));
router.post("/ai/paid/authorise", handle(async (req, res) => {
  await requireFreshMfa(req);
  const b = { ...req.body }, expiresAt = new Date(b.expiresAt);
  for (const k of ["tasks", "orgs", "plans"]) b[k] = [].concat(b[k] || []).map(String);
  if (String(b.reason || "").trim().length < 10) throw fail(400, "Write the reason (at least 10 letters)");
  if (!(Number(b.monthlyCap) > 0)) throw fail(400, "Write a monthly cap");
  if (isNaN(expiresAt) || expiresAt <= new Date() || expiresAt > new Date(Date.now() + 366 * 86400e3)) throw fail(400, "Choose an end date within a year");
  if (![...b.tasks, ...b.orgs, ...b.plans].length) throw fail(400, "Choose the scope: tasks, workspaces or plans");
  if (b.tasks.some((t) => !TASKS[t])) throw fail(400, "Unknown task");
  if (!(await M.AiProvider.exists({ key: b.providerKey, paid: true, enabled: true }))) throw fail(400, "Set up the provider first");
  const a = await M.PaidApiAuthorisation.create({ ...pick(b, ["providerKey", "reason", "tasks", "orgs", "plans", "monthlyCap"]), expiresAt, createdBy: req.user.id });
  await log(req, "ai.paid_enabled", { entityId: a._id, summary: `${a.providerKey} cap ${a.monthlyCap} until ${expiresAt.toISOString().slice(0, 10)}: ${a.reason}`, after: pick(b, ["tasks", "orgs", "plans"]) });
  res.json(a);
}));
router.post("/ai/paid/:id/revoke", handle(async (req, res) => { const a = await M.PaidApiAuthorisation.findByIdAndUpdate(req.params.id, { revokedAt: new Date(), revokedBy: req.user.name }, { new: true }); if (!a) throw fail(404, "Not found"); await log(req, "ai.paid_disabled", { entityId: a._id, summary: a.providerKey }); res.json(a); }));

// ----- cost dashboard (AI-COST-03) -----
router.get("/ai/costs", handle(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : gateway.month();
  const sum = { requests: { $sum: 1 }, ok: { $sum: { $cond: ["$success", 1, 0] } }, input: { $sum: "$inputTokens" }, output: { $sum: "$outputTokens" }, ms: { $avg: { $cond: [{ $gt: ["$ms", 0] }, "$ms", null] } }, selfHosted: { $sum: "$estimatedCost" }, paid: { $sum: "$actualCost" }, hits: { $sum: { $cond: [{ $eq: ["$cache", "hit"] }, 1, 0] } }, cacheable: { $sum: { $cond: [{ $in: ["$cache", ["hit", "miss"]] }, 1, 0] } }, credits: { $sum: "$credits" }, rules: { $sum: { $cond: [{ $and: [{ $eq: ["$costType", "rules"] }, { $eq: ["$cache", "rule"] }] }, 1, 0] } }, templates: { $sum: { $cond: [{ $eq: ["$cache", "degraded"] }, 1, 0] } }, models: { $sum: { $cond: [{ $and: [{ $eq: ["$costType", "self_hosted"] }, "$success"] }, 1, 0] } }, paidCalls: { $sum: { $cond: [{ $eq: ["$costType", "paid"] }, 1, 0] } } };
  const by = (f) => M.AiUsageRecord.aggregate([{ $match: { month } }, { $group: { _id: `$${f}`, ...sum } }, { $sort: { requests: -1 } }, { $limit: 100 }]);
  const [types, tenants, tasks, models, all, allocation, orgs] = await Promise.all([by("costType"), by("organizationId"), by("task"), by("model"), M.AiUsageRecord.aggregate([{ $match: { month } }, { $group: { _id: null, ...sum } }]), M.AiCostAllocation.findOne({ month }).lean(), M.Organization.find().select("name plan").lean()]);
  const fam = (f) => tasks.filter((t) => TASKS[t._id]?.family === f).reduce((a, t) => ({ n: a.n + t.ok - t.hits, cost: a.cost + t.selfHosted + t.paid }), { n: 0, cost: 0 });
  const per = (x) => (x.n ? Math.round((x.cost / x.n) * 10000) / 10000 : null);
  for (const t of tenants) t.withoutModel = t.requests ? Math.round(((t.rules + t.hits + t.templates) / t.requests) * 1000) / 10 : null; // answered by rules, cache or templates
  for (const t of tenants) t.name = orgs.find((x) => x._id === t._id)?.name || (t._id === "platform" ? "Platform" : "(deleted workspace)");
  const a = all[0] || { requests: 0, selfHosted: 0, paid: 0, hits: 0, cacheable: 0, ok: 0 };
  const alerts = (await aiAlerts(month)).map((x) => x.title);
  res.json({ month, paidExpense: a.paid, selfHostedExpense: { estimated: a.selfHosted, allocated: allocation ? allocation.servers + allocation.storage + allocation.bandwidth + allocation.engineering : Number(process.env.AI_SERVER_MONTHLY_COST) || 0, detail: allocation }, ruleBased: types.find((x) => x._id === "rules")?.requests || 0, types, tenants, tasks, models, cacheHitRate: a.cacheable ? Math.round((a.hits / a.cacheable) * 1000) / 10 : null, errorRate: a.requests ? Math.round(((a.requests - a.ok) / a.requests) * 1000) / 10 : null, costPer: { contentItem: per(fam("content")), campaignAnalysis: per(fam("analysis")), supportReply: per(fam("support")), lead: per(fam("lead")) }, alerts, queues: await queue.health() });
}));
router.put("/ai/costs/:month", handle(async (req, res) => { if (!/^\d{4}-\d{2}$/.test(req.params.month)) throw fail(400, "Month like 2026-11"); await log(req, "ai.cost_allocation", { summary: req.params.month, after: req.body }); res.json(await M.AiCostAllocation.findOneAndUpdate({ month: req.params.month }, Object.fromEntries(["servers", "storage", "bandwidth", "engineering"].map((k) => [k, Math.max(0, Number(req.body[k]) || 0)])), { upsert: true, new: true })); }));

// ----- benchmark (11.11) -----
router.post("/ai/benchmark", handle(async (req, res) => res.json(await benchmark.start(req.body, req.user))));
router.get("/ai/benchmark/:id", handle(async (req, res) => { const r = await M.BenchmarkRun.findById(req.params.id).lean(); if (!r) throw fail(404, "Not found"); res.json({ ...r, results: await M.BenchmarkResult.find({ runId: r._id }).lean() }); }));
router.post("/ai/benchmark/:id/rate/:resultId", handle(async (req, res) => { const n = Number(req.body.rating); if (!(n >= 1 && n <= 5)) throw fail(400, "Rate 1 to 5"); await M.BenchmarkResult.updateOne({ _id: req.params.resultId, runId: req.params.id }, { humanRating: n }); res.json(await benchmark.summarise(req.params.id)); }));

/* ---------- platform health ---------- */
router.get("/health", handle(async (req, res) => {
  const n8n = ORCHESTRATION_ENGINE === "n8n" && N8N.HEALTH_URL ? await fetch(N8N.HEALTH_URL, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false) : null;
  const since = new Date(Date.now() - 86400e3);
  const [runs, dead, webhooks, publish, accounts, outbound] = await Promise.all([M.WorkflowRun.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: { s: "$status", e: "$engine" }, n: { $sum: 1 } } }]), M.DeadLetter.countDocuments({ status: "open" }), M.WebhookEvent.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]), M.PublishingAttempt.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$ok", n: { $sum: 1 } } }]), M.SocialAccount.aggregate([{ $group: { _id: "$health", n: { $sum: 1 } } }]), M.OutboundMessage.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: { c: "$channel", s: "$status" }, n: { $sum: 1 } } }])]);
  res.json({ engine: ORCHESTRATION_ENGINE, database: true, redis: queue.redis ? queue.redis.status === "ready" : null, storage: await storage.health(), backup: (await M.Setting.findById("backup").lean())?.value || null, n8n, ai: registry.snapshot(), queues: await queue.health(), runs, dead, webhooks, publish, accounts, outbound });
}));
router.get("/workflows", handle(async (req, res) => res.json(await M.WorkflowDefinition.find().sort({ key: 1 }).lean())));
router.put("/workflows/:key", changeOne(M.WorkflowDefinition, ["enabled"], "workflow.changed")); // which engine runs them is ORCHESTRATION_ENGINE

module.exports = router;
