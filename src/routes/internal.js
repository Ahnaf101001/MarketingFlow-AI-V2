// What n8n may call (SRS 12): steps of a workflow run, timers, the result callback, and our AI Gateway in the format
// n8n's AI nodes understand. Every request is tied to one run (executionId), and the run decides the shop: n8n never
// names a shop by itself, and never sees a token.
//   /internal/n8n/plan      key  { executionId, workflow }       -> { next }  the first thing to do
//   /internal/n8n/step      key  { executionId, step, input }    -> { next }  runs a step, says what comes after it
//   /internal/n8n/fast      key  { executionId, step }           -> { aiText } the grounded answer of a "fast" lane (no model)
//   /internal/n8n/tick      key  { cadence }
//   /internal/n8n/knowledge key  { executionId, query }        -> approved facts of the shop
//   /internal/n8n/catalogue key  { executionId, query }        -> live products, prices, exact stock (rules only)
//   /internal/n8n/callback  HMAC { executionId, status, output, error }
//   /internal/ai/v1/…       key  model = "<task>@<executionId>"
const router = require("express").Router();
const crypto = require("crypto");
const { WorkflowRun, WorkflowDefinition, Organization, DeadLetter } = require("../models");
const { handle, fail } = require("../lib/errors");
const { runSystem, runTenant } = require("../lib/tenant");
const events = require("../platform/events");
const { withLock, redis } = require("../platform/queue");
const { WORKFLOWS, CADENCES } = require("../data/workflows");
const { blockedReason } = require("../services/account");
const { N8N } = require("../config");
const gateway = require("../ai/gateway");
const { TASKS } = require("../ai/tasks");
const V = require("../ai/validate");
const knowledge = require("../services/knowledge");

const same = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };
// Two different keys, both made from the callback secret, so one secret is enough on the n8n side
const stepKey = () => crypto.createHmac("sha256", N8N.CALLBACK_SECRET).update("n8n-step-key").digest("hex");
const aiKey = () => crypto.createHmac("sha256", N8N.CALLBACK_SECRET).update("n8n-ai-key").digest("hex");
const need = (key) => (req, res, next) => {
  const given = req.headers["x-mf-key"] || String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!N8N.CALLBACK_SECRET || !same(given, key())) return res.status(401).json({ error: { message: "Wrong key" } });
  next();
};
const runOf = async (id) => { const r = await runSystem(() => WorkflowRun.findById(String(id || "")).lean()); if (!r) throw fail(404, "Unknown execution"); return r; };
const open = (r) => { if (["succeeded", "failed"].includes(r.status)) throw fail(409, "This run is finished"); if (Date.now() - r.createdAt > 24 * 3600e3) throw fail(409, "This run is too old"); };

router.post("/n8n/plan", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body.executionId);
  open(run);
  res.json({ ok: true, next: await runTenant(run.organizationId, () => events.nextStep(run.organizationId, run._id, String(req.body.workflow || ""))) });
}));

router.post("/n8n/step", need(stepKey), handle(async (req, res) => {
  const { executionId, step, input = {} } = req.body;
  const run = await runOf(executionId);
  open(run);
  const allowed = { aiText: typeof input.aiText === "string" ? input.aiText.slice(0, 8000) : undefined };
  res.json(await runTenant(run.organizationId, async () => {
    const output = await events.stepOnce(run.organizationId, run._id, String(step), allowed);
    return { ok: true, ...output, step, stop: !!output.stop, next: await events.nextStep(run.organizationId, run._id) };
  }));
}));

// The "fast" lane: the AI step's answer from the shop's live data (services/fastLane.js). An empty aiText (the data
// changed meanwhile) makes the step use its own rules, as when the model gives nothing.
router.post("/n8n/fast", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body.executionId);
  open(run);
  const r = await runTenant(run.organizationId, () => events.fastAnswer(run.organizationId, run._id));
  res.json({ ok: true, aiText: r?.aiText || "", why: r?.why || "", step: String(req.body.step || "") });
}));

router.post("/n8n/callback", handle(async (req, res) => {
  const raw = (req.rawBody || "").toString();
  if (!events.verify(N8N.CALLBACK_SECRET, req.headers["x-mf-timestamp"], raw, req.headers["x-mf-signature"])) return res.status(401).json({ error: "Wrong signature" });
  const { executionId, status, output = null, error = "", n8nExecutionId = "" } = req.body;
  const run = await runOf(executionId);
  const done = await runTenant(run.organizationId, () => events.finish(run.organizationId, run._id, { status: status === "SUCCEEDED" ? "succeeded" : "failed", output, error: String(error).slice(0, 500), n8nExecutionId }));
  res.json({ ok: true, status: done?.status || run.status });
}));

// Timers: starts the scheduled workflows for every active shop, at most once per period
router.post("/n8n/tick", need(stepKey), handle(async (req, res) => {
  const cadence = String(req.body.cadence || "");
  if (!CADENCES[cadence]) throw fail(400, "Unknown cadence");
  if (redis) await redis.set(`mf2:tick:${cadence}`, Date.now(), "PX", Math.round(CADENCES[cadence] * 1.1) + 60e3); // "n8n's timer works"
  res.json(await tick(cadence, "n8n"));
}));
async function tick(cadence) {
  const period = Math.floor(Date.now() / CADENCES[cadence]);
  return (await withLock(`tick:${cadence}`, 60000, async () => {
    const keys = WORKFLOWS.filter((w) => w.schedule === cadence).map((w) => w.key);
    const defs = await WorkflowDefinition.find({ key: { $in: keys }, enabled: true }).lean();
    const orgs = (await runSystem(() => Organization.find({ suspended: { $ne: true } }).select("suspended expiresAt graceDays").lean())).filter((o) => !blockedReason(o));
    let n = 0;
    for (const o of orgs) for (const d of defs) if (await events.startRun(o._id, d, `timer:${cadence}`, {}, `${d.key}:tick:${period}`)) n++;
    return { started: n, shops: orgs.length, workflows: defs.length };
  })) || { started: 0, busy: true };
}

// n8n's own errors (Error Trigger node)
router.post("/n8n/error", need(stepKey), handle(async (req, res) => {
  await runSystem(() => DeadLetter.create({ organizationId: "platform", source: "n8n", refId: String(req.body.execution || ""), payload: { workflow: req.body.workflow, node: req.body.node }, error: String(req.body.message || "").slice(0, 500), attempts: 1 }));
  res.json({ ok: true });
}));

// Tool of the n8n AI Agent: search the approved knowledge of the run's shop
router.all("/n8n/knowledge", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body?.executionId || req.query.executionId);
  open(run);
  const q = String(req.body?.query || req.query.query || "").slice(0, 300);
  const r = await runTenant(run.organizationId, () => knowledge.search(run.organizationId, q));
  res.json({ facts: r.facts.map((f) => f.text), note: r.facts.length ? "Approved facts" : "Nothing approved about this: ask the customer, or hand over to a person" });
}));

// Live products, prices and exact stock for the n8n AI Agent (tool search_live_catalogue): read from the shop's own
// catalogue by rules, never by a model; the run decides the shop
router.all("/n8n/catalogue", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body?.executionId || req.query.executionId);
  open(run);
  const q = String(req.body?.query || req.query.query || "").slice(0, 300);
  const r = await runTenant(run.organizationId, () => require("../services/catalogue").context(run.organizationId, q));
  res.json({ products: r.products.map(({ name, price, stock, available }) => ({ name, price, stock, available })), ambiguous: r.ambiguous, notCarried: r.notCarried, categories: r.categories, inStock: r.top.map((p) => p.name), text: r.text });
}));

// Tool of the n8n AI Agent (calculate_order_quote, Intent Spec v3 §14/§16): which products and how many the customer's
// words ask for, read by rules, and the quote worked out in code (lines, the shop's own tier / coupon if it set any, the
// zone's delivery fee, total). The model only passes the customer's words; it never adds up.
router.all("/n8n/quote", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body?.executionId || req.query.executionId);
  open(run);
  const q = String(req.body?.query || req.query.query || "").slice(0, 500);
  const out = await runTenant(run.organizationId, async () => {
    const agent = require("../services/agent"), quotes = require("../services/quoteEngine"), { findZone } = require("../lib/places"), { taka } = require("../lib/utils"), { priceOf } = require("../services/stock");
    const all = (await require("../services/catalogue").onSale(run.organizationId)).map(require("../services/orderFlow").plain);
    const found = agent.extractItems(all, q);
    const settings = await agent.aiSettings(run.organizationId);
    const lines = found.items.filter((i) => i.qty > 0).map((i) => { const p = all.find((x) => x._id === i.productId); const v = p.variants.length === 1 ? p.variants[0] : null; return { key: p._id, name: p.name, price: priceOf(p, v || p.variants[0]), qty: i.qty, bulk: p.bulkEligible !== false, stock: p.alwaysAvailable ? undefined : (p.variants || []).reduce((n, x) => n + (x.available || 0), 0), unit: p.unit === "kg" ? "kg" : "piece" }; });
    const district = require("../services/orderFlow").detailsIn(q, all.flatMap((x) => [x.name, x.nameBn])).district;
    const zone = district ? findZone(settings.zones, { district }) : null;
    // "ajkei lagbe" / "same day" in the words: the shop's fast-delivery surcharge for the zone, shown as its own line
    const urgent = quotes.evaluateOrderPriority({ text: q, zone: zone?.zone, district, total: 0 }, settings);
    const express = urgent.signals.length ? { surcharge: urgent.surcharge } : null;
    const r = quotes.quote(lines, { pricing: quotes.pricingOf(settings), zone: zone ? { name: zone.zone, fee: zone.fee, freeOver: zone.freeOver } : null, coupon: (q.match(/\b[A-Z]{3,}\d{2,4}\b/) || [])[0] || "", express });
    const text = [...r.lines.map((l) => `${l.name}: ${l.qty} × ${taka(l.unitPrice)} = ${taka(l.gross)}${l.tierDisc ? ` (−${taka(l.tierDisc)} bulk)` : ""}`), `Products (${r.pcs} pcs): ${taka(r.grossTotal)}`, ...(r.tierDisc + r.couponDisc ? [`Discount: −${taka(r.tierDisc + r.couponDisc)}`] : []), zone ? (r.expressSurcharge ? `Delivery (${zone.zone}): Standard Delivery ${taka(r.standardDelivery)} + Fast/Urgent Surcharge ${taka(r.expressSurcharge)} = Total Delivery ${taka(r.delivery)}` : `Delivery (${zone.zone}): ${taka(r.delivery)}`) : `Delivery: depends on the district (ask for it)${express ? "; fast delivery adds the shop's surcharge" : ""}`, `Total: ${taka(r.total)}${zone ? "" : " + delivery"}`].join("\n");
    return { items: r.lines.map((l) => ({ name: l.name, qty: l.qty, unitPrice: l.unitPrice, lineTotal: l.net })), subtotal: r.subtotal, delivery: zone ? r.delivery : null, standardDelivery: zone ? r.standardDelivery : null, expressSurcharge: zone ? r.expressSurcharge : null, priority: urgent.signals.length ? "urgent" : "normal", total: r.total, issues: [...r.issues.map((i) => i.text), ...(found.invalid ? [`quantity: ${found.invalid}`] : []), ...(found.vague ? ["quantity not given: ask how many"] : []), ...(found.unclear || []).map((u) => `"${u.said}" × ${u.qty} is not in this quote: ${u.options.length ? `ask which one: ${u.options.join(", ")}` : "not found in this shop"}`), ...(found.unknownCode ? [`${found.unknownCode}: not in this shop`] : [])], text, note: "Say these amounts exactly; never add them up yourself." };
  });
  res.json(out);
}));

// Tool of the n8n AI Agent (notify_when_available): the customer of this run's chat asked to be told when a product with
// nothing left is back. The product is found by rules (code or name); one waitlist entry per chat and product.
router.all("/n8n/notify-me", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body?.executionId || req.query.executionId);
  open(run);
  const q = String(req.body?.product || req.body?.query || req.query.product || "").slice(0, 200);
  const out = await runTenant(run.organizationId, async () => {
    const org = run.organizationId, agent = require("../services/agent"), restock = require("../services/restockNotify"), { normalizeText } = require("../lib/places");
    const conv = run.payload?.conversationId ? await require("../models").Conversation.findOne({ _id: run.payload.conversationId, organizationId: org }) : null;
    if (!conv) return { joined: false, note: "No chat in this run: nothing saved." };
    const all = (await require("../services/catalogue").onSale(org)).map(require("../services/orderFlow").plain);
    const p = agent.productByCode(all, q) || agent.namedProducts(all, normalizeText(q))[0] || (await restock.outOfStockProduct(org, conv));
    if (!p) return { joined: false, note: "Product not found in this shop: ask which product." };
    if (restock.availableOf(p) > 0) return { joined: false, inStock: true, product: p.name, note: `${p.name} is in stock now: offer it (search_live_catalogue for the price).` };
    const r = await restock.join(org, { product: p, conv, source: "n8n" });
    return { joined: r.joined, already: !!r.already, product: p.name, text: restock.joinedText(p.name, conv.language, !!r.already), note: "Say this text; the customer gets one message when it is back in stock." };
  });
  res.json(out);
}));

/* ---------- the AI Gateway in OpenAI format, for n8n's AI nodes ---------- */
router.get("/ai/v1/models", need(aiKey), (req, res) => res.json({ object: "list", data: Object.keys(TASKS).map((id) => ({ id, object: "model", owned_by: "marketingflow-gateway" })) }));
router.post("/ai/v1/chat/completions", need(aiKey), async (req, res) => {
  try {
    const [task, executionId] = String(req.body.model || "").split("@");
    if (!TASKS[task] || ["embed", "vision", "speech"].includes(task)) throw fail(400, "Unknown task. Use <task>@<executionId>");
    const run = await runOf(executionId);
    open(run);
    const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x.text || "").join("\n") : "");
    const all = (req.body.messages || []).map((m) => ({ role: m.role, content: text(m.content), ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) }));
    const system = all.filter((m) => ["system", "developer"].includes(m.role)).map((m) => m.content).join("\n");
    const schema = TASKS[task].schema;
    const r = TASKS[task].agentSchema ? await agentTurn(run, task, system, all, req.body.tools) : await runTenant(run.organizationId, () => gateway.run({ org: run.organizationId, task, ...(TASKS[task].system ? { systemExtra: "" } : { system: system || "You are a helpful shop assistant." }), messages: all.filter((m) => !["system", "developer"].includes(m.role)), tools: req.body.tools, schema: schema || null, json: !schema && !req.body.tools?.length && /JSON only/i.test(system), refId: run._id }));
    const message = { role: "assistant", content: r.toolCalls?.length ? null : r.text, ...(r.toolCalls?.length ? { tool_calls: r.toolCalls } : {}) };
    const usage = { prompt_tokens: r.usage?.inputTokens || 0, completion_tokens: r.usage?.outputTokens || 0, total_tokens: (r.usage?.inputTokens || 0) + (r.usage?.outputTokens || 0) };
    const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model: req.body.model };
    const finish = r.toolCalls?.length ? "tool_calls" : "stop";
    if (req.body.stream) { // n8n may ask for a stream: the checked answer is sent in one piece
      res.setHeader("Content-Type", "text/event-stream");
      const delta = { ...message, ...(message.tool_calls ? { tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) } : {}) };
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    res.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage });
  } catch (e) { res.status(e.status || 500).json({ error: { message: e.message, type: e.code || "gateway_error" } }); }
});

// One turn of an AI Agent node. The model answers in our JSON (schema-bound); "lookup" becomes the tool call the node
// expects, once. So tools work with every model, and only checked JSON ever leaves the gateway.
async function agentTurn(run, task, system, all, tools) {
  const tool = tools?.[0]?.function;
  const asked = all.filter((m) => m.role === "tool").length;
  const mayAsk = !!tool && asked < 1;
  const messages = all.filter((m) => !["system", "developer"].includes(m.role) && !m.tool_calls).map((m) => (m.role === "tool" ? { role: "user", content: `RESULT OF YOUR LOOKUP (approved facts):\n${m.content.slice(0, 3000)}\nNow answer the customer.` } : { role: m.role, content: m.content }));
  const r = await runTenant(run.organizationId, () => gateway.run({ org: run.organizationId, task, system, systemExtra: `Answer with JSON only: {"lookup":"","reply":"","needsHuman":false}. ${mayAsk ? "Are the facts above not enough to answer? Then write in lookup what to search in the approved facts (a few words) and leave reply empty; you get the result before you answer. Enough, or only a greeting, a complaint or a wish for a person? Then lookup is \"\"." : "lookup must be \"\". Nothing found? Then needsHuman is true."} reply: only what the customer reads, never your reasoning.`, messages, schema: TASKS[task].agentSchema, refId: run._id, validate: (d) => {
    if (d.needsHuman || (mayAsk && d.lookup.trim())) return [];
    if (!d.reply.trim()) return ["reply is empty"];
    return V.parrots(d.reply, messages.map((m) => m.content).join("\n")) ? ["don't repeat the customer's words or an earlier message: answer the question, or set needsHuman"] : [];
  } }));
  const d = r.data, ask = mayAsk && !!d.lookup.trim();
  const arg = Object.keys(tool?.parameters?.properties || { query: 1 })[0] || "query";
  return ask
    ? { usage: r.usage, toolCalls: [{ id: `call_${crypto.randomUUID()}`, type: "function", function: { name: tool.name, arguments: JSON.stringify({ [arg]: V.maskPII(d.lookup).slice(0, 300) }) } }] }
    : { usage: r.usage, text: JSON.stringify({ reply: d.reply.trim(), needsHuman: d.needsHuman }) };
}

module.exports = router;
module.exports.stepKey = stepKey;
module.exports.aiKey = aiKey;
module.exports.tick = tick;
