// AI tool allowlist and guards (DIT-AISA-SRS-001 Sections 8.4, 8.5).
// The model names a tool and gives typed JSON arguments. It never sees credentials, never names the tenant: tenant,
// conversation, actor and generation come from the trusted server context (ctx). Every tool returns { ok, data, code, retryable }.
// Forbidden: arbitrary database or HTTP access, price changes, permissions, refunds, courier dispatch, bulk sending,
// policy changes, unrelated customer data: none of those exists here, and an unknown tool name is refused.
const M = require("../models");
const { toMinor } = require("../lib/money");
const { opKey, toolResult, isDup, tenantActive } = require("./util");
const gen = require("./generation");

const TOOL_NAMES = ["search_products", "get_variant", "search_knowledge", "quote_delivery", "draft_order", "confirm_order", "get_order_status", "search_slots", "hold_slot", "confirm_booking", "create_lead", "request_handoff", "schedule_followup"];
const MUTATING = new Set(["draft_order", "confirm_order", "hold_slot", "confirm_booking", "create_lead", "request_handoff", "schedule_followup"]);
const COMMITS = new Set(["confirm_order", "confirm_booking"]); // need stored customer consent + current generation
const QUOTE_MINUTES = 30;

// argument schemas: field → [type, required]. Anything else is refused (no tenant ids, no prices from the model).
const S = {
  search_products: { query: ["string", true], filters: ["object", false] },
  get_variant: { sku: ["string", true] },
  search_knowledge: { query: ["string", true] },
  quote_delivery: { zone: ["string", true], cart: ["array", false] },
  draft_order: { items: ["array", true], contact: ["object", true], zone: ["string", false] },
  confirm_order: { draft_ref: ["string", true], revision: ["number", true], confirmation_ref: ["string", true] },
  get_order_status: { order_ref: ["string", true] },
  search_slots: { service: ["string", true], range: ["object", false] },
  hold_slot: { service: ["string", true], slot_ref: ["string", true], contact: ["object", false] },
  confirm_booking: { hold_ref: ["string", true], confirmation_ref: ["string", true] },
  create_lead: { intent: ["string", true], stage: ["string", false] },
  request_handoff: { reason: ["string", true] },
  schedule_followup: { rule: ["string", true], trigger_ref: ["string", true] },
};
function checkArgs(name, args) {
  const schema = S[name];
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const k of Object.keys(args)) if (!schema[k]) return `unexpected argument: ${k}`;
  for (const [k, [type, required]] of Object.entries(schema)) {
    const v = args[k];
    if (v === undefined || v === null || v === "") { if (required) return `missing argument: ${k}`; continue; }
    const t = Array.isArray(v) ? "array" : typeof v;
    if (t !== type) return `${k} must be ${type}`;
    if (t === "string" && v.length > 500) return `${k} is too long`;
    if (t === "array" && v.length > 20) return `${k} has too many items`;
  }
  return null;
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sellable = (org) => ({ organizationId: org, archived: { $ne: true }, status: { $nin: ["draft", "archived"] } });
const revisionOf = (p) => new Date(p.updatedAt || p.createdAt || 0).getTime(); // a price edit changes updatedAt → new revision

async function canonicalLine(org, product, variant, qty = 1) {
  const { priceOrder } = require("../services/orders");
  const p = await priceOrder(org, { items: [{ productId: product._id, variantId: variant._id, qty }] });
  const l = p.lines[0];
  return { sku: variant.sku || product.sku || "", productId: product._id, variantId: variant._id, name: product.name, variant: l.variantName, unitPoisha: toMinor(l.price), qty: l.qty, available: l.always ? null : l.available, availability: l.always ? "unknown (made to order)" : l.available > 0 ? "in_stock" : "out_of_stock", priceRevision: revisionOf(product) };
}

async function findBySku(org, sku) {
  const exact = String(sku).trim();
  if (!exact) return null;
  const p = await M.Product.findOne({ ...sellable(org), $or: [{ "variants.sku": exact }, { sku: exact }] }).lean();
  if (!p) return null;
  const v = (p.variants || []).find((x) => x.sku === exact) || ((p.variants || []).length === 1 ? p.variants[0] : null);
  return v ? { p, v } : null;
}

// Stored inbound customer message in this conversation, newer than the quote: the only accepted confirmation
async function customerConsent(org, conversationId, ref, after) {
  const c = await M.Conversation.findOne({ _id: String(conversationId), organizationId: org }).select("messages.id messages.from messages.at messages.text").lean();
  const m = (c?.messages || []).find((x) => x.id === String(ref));
  if (!m || m.from !== "customer") return null;
  if (after && new Date(m.at) < new Date(after)) return null;
  return m;
}

const impl = {
  async search_products(org, a) {
    const q = String(a.query).trim().slice(0, 80);
    const words = q.split(/\s+/).filter(Boolean).slice(0, 5).map(esc);
    const filter = { ...sellable(org), ...(words.length ? { $and: words.map((w) => ({ $or: [{ name: new RegExp(w, "i") }, { nameBn: new RegExp(w, "i") }, { sku: new RegExp(`^${w}$`, "i") }, { "variants.sku": new RegExp(`^${w}$`, "i") }, { category: new RegExp(w, "i") }] })) } : {}) };
    if (a.filters?.category) filter.category = new RegExp(`^${esc(a.filters.category)}$`, "i");
    const rows = await M.Product.find(filter).select("name category sku variants price alwaysAvailable updatedAt").limit(5).lean();
    return toolResult(true, { count: rows.length, candidates: rows.map((p) => ({ name: p.name, category: p.category, options: (p.variants || []).slice(0, 8).map((v) => ({ sku: v.sku || p.sku || null, option: v.name === "Default" ? "" : v.name, inStock: p.alwaysAvailable ? null : v.available > 0 })) })) });
  },
  async get_variant(org, a) {
    const hit = await findBySku(org, a.sku);
    if (!hit) return toolResult(false, null, "UNKNOWN_SKU"); // a made-up SKU is refused, never priced (AC-M08-01)
    return toolResult(true, await canonicalLine(org, hit.p, hit.v));
  },
  async search_knowledge(org, a) {
    const words = String(a.query).trim().split(/\s+/).filter((w) => w.length > 1).slice(0, 6).map(esc);
    if (!words.length) return toolResult(false, null, "EMPTY_QUERY");
    const rows = await M.KnowledgeItem.find({ organizationId: org, status: "approved", $and: [{ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }, { $or: words.map((w) => ({ $or: [{ title: new RegExp(w, "i") }, { text: new RegExp(w, "i") }] })) }] }).select("title text topic").limit(3).lean();
    if (!rows.length) return toolResult(true, { evidence: [], advice: "No approved evidence: ask a clarifying question or hand off" });
    return toolResult(true, { evidence: rows.map((r) => ({ sourceId: r._id, title: r.title, text: String(r.text).slice(0, 600), untrusted: true })) });
  },
  async quote_delivery(org, a) {
    const o = await M.Organization.findById(org).select("zones").lean();
    const { DEFAULT_ZONES } = require("../lib/places");
    const zones = o?.zones?.length ? o.zones : DEFAULT_ZONES;
    const z = zones.find((x) => String(x.name).toLowerCase() === String(a.zone).toLowerCase().trim());
    if (!z) return toolResult(false, { zones: zones.map((x) => x.name) }, "INVALID_ZONE");
    return toolResult(true, { zone: z.name, feePoisha: toMinor(z.fee), freeOverPoisha: z.freeOver ? toMinor(z.freeOver) : null });
  },
  async draft_order(org, a, ctx) {
    const items = [];
    for (const it of a.items) {
      const hit = it && typeof it.sku === "string" ? await findBySku(org, it.sku) : null;
      if (!hit) return toolResult(false, { sku: it?.sku || null }, "UNKNOWN_SKU");
      // Order AI spec section 3: an unclear quantity is asked for, never made 1
      const qty = Number(it.qty);
      if (!(Number.isInteger(qty) && qty > 0)) return toolResult(false, { sku: it.sku, qty: it.qty ?? null }, "QTY_REQUIRED");
      if (qty > 99) return toolResult(false, { sku: it.sku, qty }, "QTY_TOO_LARGE");
      items.push({ productId: hit.p._id, variantId: hit.v._id, qty, sku: it.sku });
    }
    const contact = { name: String(a.contact.name || "").slice(0, 80), phone: String(a.contact.phone || "").slice(0, 20), address: String(a.contact.address || "").slice(0, 300), district: String(a.contact.district || "").slice(0, 60) };
    const missing = ["name", "phone", "address"].filter((k) => !contact[k]);
    if (missing.length) return toolResult(false, { missing }, "MISSING_FIELDS");
    const { priceOrder } = require("../services/orders");
    let price;
    try { price = await priceOrder(org, { items, address: contact.address, district: contact.district }); } catch (e) { return toolResult(false, { message: e.message }, "CANNOT_PRICE"); }
    const short = price.lines.find((l) => !l.always && l.available < l.qty);
    if (short) return toolResult(false, { sku: items.find((i) => i.variantId === short.variantId)?.sku, available: short.available }, "OUT_OF_STOCK");
    if (ctx.playground) return toolResult(true, { mock: true, totalPoisha: toMinor(price.total) }, "PLAYGROUND");
    await M.AisaQuote.updateMany({ organizationId: org, conversationId: ctx.conversationId, state: "open" }, { $set: { state: "superseded" } });
    const revision = (await M.AisaQuote.countDocuments({ organizationId: org, conversationId: ctx.conversationId })) + 1;
    const q = await M.AisaQuote.create({ organizationId: org, conversationId: ctx.conversationId, items: price.lines.map((l, i) => ({ sku: items[i].sku, productId: l.productId, variantId: l.variantId, name: l.name, variant: l.variantName, qty: l.qty, unitPoisha: toMinor(l.price) })), zone: price.zone?.zone || price.zone?.name || "", subtotalPoisha: toMinor(price.subtotal), deliveryPoisha: toMinor(price.deliveryFee), totalPoisha: toMinor(price.total), revision, expiresAt: new Date(Date.now() + QUOTE_MINUTES * 60000), contact });
    return toolResult(true, { draft_ref: q._id, revision, items: q.items.map(({ productId, variantId, ...x }) => x), subtotalPoisha: q.subtotalPoisha, deliveryPoisha: q.deliveryPoisha, totalPoisha: q.totalPoisha, expiresAt: q.expiresAt, next: "Show the summary and ask the customer to confirm this exact quote" });
  },
  async confirm_order(org, a, ctx) {
    const q = await M.AisaQuote.findOne({ _id: a.draft_ref, organizationId: org, conversationId: ctx.conversationId }).lean();
    if (!q) return toolResult(false, null, "UNKNOWN_DRAFT");
    if (q.state === "confirmed" && q.orderId) { const o = await M.Order.findOne({ _id: q.orderId, organizationId: org }).select("orderNo status total").lean(); return toolResult(true, { order_ref: o?.orderNo, state: o?.status, duplicate: true }); }
    if (q.state !== "open") return toolResult(false, null, "QUOTE_NOT_OPEN");
    if (q.revision !== Number(a.revision)) return toolResult(false, { currentRevision: q.revision }, "STALE_QUOTE"); // a changed quote needs a new confirmation
    if (q.expiresAt <= new Date()) { await M.AisaQuote.updateOne({ _id: q._id, organizationId: org, state: "open" }, { $set: { state: "expired" } }); return toolResult(false, null, "QUOTE_EXPIRED"); }
    if (!(await customerConsent(org, ctx.conversationId, a.confirmation_ref, q.createdAt))) return toolResult(false, null, "NO_CUSTOMER_CONFIRMATION"); // AC-M08-02
    const conv = await M.Conversation.findOne({ _id: ctx.conversationId, organizationId: org }).select("psid channel").lean();
    const { createOrder } = require("../services/orders");
    let order;
    try {
      order = await createOrder(org, { customerName: q.contact.name, phone: q.contact.phone, address: q.contact.address, district: q.contact.district, items: q.items.map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })), source: "ai", conversationId: ctx.conversationId, psid: conv?.psid, idemKey: ctx.idempotencyKey }, "AI");
    } catch (e) { return toolResult(false, { message: e.message }, e.code === "NO_STOCK" ? "OUT_OF_STOCK" : "ORDER_REFUSED", false); }
    await M.AisaQuote.updateOne({ _id: q._id, organizationId: org }, { $set: { state: "confirmed", orderId: order._id } });
    return toolResult(true, { order_ref: order.orderNo, state: order.status, totalPoisha: toMinor(order.total) });
  },
  async get_order_status(org, a, ctx) {
    const conv = ctx.conversationId ? await M.Conversation.findOne({ _id: ctx.conversationId, organizationId: org }).select("psid customerId").lean() : null;
    if (!conv) return toolResult(false, null, "NOT_LINKED");
    const o = await M.Order.findOne({ organizationId: org, orderNo: String(a.order_ref).replace(/^#/, ""), $or: [{ conversationId: ctx.conversationId }, { psid: conv.psid }, ...(conv.customerId ? [{ customerId: conv.customerId }] : [])] }).select("orderNo status paymentStatus updatedAt").lean();
    if (!o) return toolResult(false, null, "NOT_FOUND"); // no lookup of other customers' orders
    return toolResult(true, { order_ref: o.orderNo, state: o.status, payment: o.paymentStatus || "COD", updatedAt: o.updatedAt });
  },
  async search_slots(org, a) {
    try { return toolResult(true, await require("./booking").searchSlots(org, { serviceId: a.service, from: a.range?.from, to: a.range?.to, limit: 10 })); } catch (e) { return toolResult(false, null, e.code || "CANNOT_SEARCH"); }
  },
  async hold_slot(org, a, ctx) {
    if (ctx.playground) return toolResult(true, { mock: true }, "PLAYGROUND");
    try { const b = await require("./booking").hold(org, { serviceId: a.service, slotRef: a.slot_ref, contact: a.contact || {}, conversationId: ctx.conversationId }); return toolResult(true, { hold_ref: b._id, startsAt: b.startsAt, expiresAt: b.expiresAt }); } catch (e) { return toolResult(false, null, e.code || "CANNOT_HOLD", e.code === "SLOT_TAKEN"); }
  },
  async confirm_booking(org, a, ctx) {
    const b = await M.AisaBooking.findOne({ _id: a.hold_ref, organizationId: org, conversationId: ctx.conversationId }).lean();
    if (!b) return toolResult(false, null, "UNKNOWN_HOLD");
    if (!(await customerConsent(org, ctx.conversationId, a.confirmation_ref, b.createdAt))) return toolResult(false, null, "NO_CUSTOMER_CONFIRMATION");
    try { const out = await require("./booking").confirm(org, b._id, { confirmKey: ctx.idempotencyKey }); return toolResult(true, { booking_ref: out._id, state: out.status, startsAt: out.startsAt }); } catch (e) { return toolResult(false, null, e.code || "CANNOT_CONFIRM"); }
  },
  async create_lead(org, a, ctx) {
    const conv = ctx.conversationId ? await M.Conversation.findOne({ _id: ctx.conversationId, organizationId: org }).select("psid channel customerId").lean() : null;
    if (conv && (await require("./followups").optedOut(org, conv))) return toolResult(false, null, "OPTED_OUT");
    if (ctx.playground) return toolResult(true, { mock: true }, "PLAYGROUND");
    const intent = String(a.intent).slice(0, 120).replace(/\b(religion|health|politic\w*|caste|sexual\w*)\b/gi, "[removed]"); // no sensitive profiling
    const stage = ["new", "qualified", "interested"].includes(a.stage) ? a.stage : "new";
    const key = opKey(org, ctx.conversationId || "manual", "lead", intent.toLowerCase());
    const lead = await M.AisaLead.findOneAndUpdate({ organizationId: org, opportunityKey: key }, { $setOnInsert: { organizationId: org, opportunityKey: key, conversationId: ctx.conversationId, customerId: conv?.customerId || null, intent, stage, history: [{ stage, at: new Date(), by: "ai" }] } }, { upsert: true, new: true }).lean().catch(async (e) => { if (isDup(e)) return M.AisaLead.findOne({ organizationId: org, opportunityKey: key }).lean(); throw e; });
    return toolResult(true, { lead_ref: lead._id, stage: lead.stage });
  },
  async request_handoff(org, a, ctx) {
    if (ctx.playground) return toolResult(true, { mock: true }, "PLAYGROUND");
    const g = await gen.bump(org, ctx.conversationId, "HUMAN_PENDING");
    if (g === null) return toolResult(false, null, "NOT_FOUND");
    await M.Conversation.updateOne({ _id: ctx.conversationId, organizationId: org }, { $set: { aiPaused: true, status: "needs_human", handoffReason: String(a.reason).slice(0, 200) } }, { timestamps: false });
    await require("./followups").cancelForConversation(org, ctx.conversationId, "handed to a person");
    await M.AisaOutbox.create({ organizationId: org, eventType: "conversation.updated", aggregateType: "conversation", aggregateId: ctx.conversationId, payload: { mode: "HUMAN_PENDING", reason: String(a.reason).slice(0, 200) }, operationKey: opKey(org, ctx.conversationId, "handoff", g), sequence: require("./realtime").seq() }).catch(() => {});
    return toolResult(true, { mode: "HUMAN_PENDING", generation: g });
  },
  async schedule_followup(org, a, ctx) {
    if (ctx.playground) return toolResult(true, { mock: true }, "PLAYGROUND");
    try { const f = await require("./followups").schedule(org, { ruleId: a.rule, conversationId: ctx.conversationId, triggerKey: a.trigger_ref }); return toolResult(true, { followup_ref: f._id, runAt: f.runAt }); } catch (e) { return toolResult(false, null, e.code || "CANNOT_SCHEDULE"); }
  },
};

// ctx = { org, conversationId, actorId, generation, runId, playground, allowedTools }
async function run(name, args, ctx) {
  if (!TOOL_NAMES.includes(name)) return toolResult(false, null, "TOOL_NOT_ALLOWED");
  if (ctx.allowedTools && !ctx.allowedTools.includes(name)) return toolResult(false, null, "TOOL_NOT_ALLOWED");
  const bad = checkArgs(name, args);
  if (bad) return toolResult(false, { message: bad }, "INVALID_ARGUMENTS");
  const org = String(ctx.org);
  if (!ctx.playground && !(await tenantActive(org))) return toolResult(false, null, "TENANT_SUSPENDED");
  if (ctx.playground && COMMITS.has(name)) return toolResult(true, { mock: true, note: "Playground: nothing was committed" }, "PLAYGROUND");
  if (!MUTATING.has(name)) return impl[name](org, args, ctx).catch(() => toolResult(false, null, "TOOL_ERROR", true));
  if (ctx.playground) return impl[name](org, args, ctx); // side effects are mocked in each tool
  if (!ctx.conversationId && name !== "create_lead") return toolResult(false, null, "NO_CONVERSATION");
  // generation check right before the side effect (AC-M17-01): a person took over → nothing happens
  if (ctx.conversationId && !(await gen.stillCurrent(org, ctx.conversationId, ctx.generation))) return toolResult(false, null, "STALE_GENERATION");
  // per-action stable key: tenant + conversation + operation + revision; the same call again returns the first result
  const idempotencyKey = opKey(org, ctx.conversationId, name, JSON.stringify(args));
  const prior = await M.AisaToolCall.findOne({ organizationId: org, idempotencyKey }).lean();
  if (prior?.state === "ok") return { ...prior.resultRedacted, replayed: true };
  if (!prior) {
    try { await M.AisaToolCall.create({ organizationId: org, runId: ctx.runId || null, conversationId: ctx.conversationId, toolName: name, inputRedacted: require("./audit").redact(args), idempotencyKey, state: "started" }); } catch (e) { if (!isDup(e)) throw e; }
  }
  let result;
  try { result = await impl[name](org, args, { ...ctx, idempotencyKey: `tool:${idempotencyKey}` }); } catch { result = toolResult(false, null, "TOOL_ERROR", true); }
  await M.AisaToolCall.updateOne({ organizationId: org, idempotencyKey }, { $set: { state: result.ok ? "ok" : result.code === "STALE_GENERATION" || result.code === "TOOL_NOT_ALLOWED" ? "refused" : "failed", code: result.code, resultRedacted: result } });
  // a failed attempt stays in the trace under another key, so the same call may be tried again
  if (!result.ok) await M.AisaToolCall.updateOne({ organizationId: org, idempotencyKey, state: { $ne: "ok" } }, { $set: { idempotencyKey: `${idempotencyKey}:x:${Date.now().toString(36)}` } }).catch(() => {});
  return result;
}

// JSON-schema descriptions for a model that supports tool calling (adapter-specific; self-hosted by default)
const definitions = () => TOOL_NAMES.map((n) => ({ type: "function", function: { name: n, parameters: { type: "object", additionalProperties: false, required: Object.entries(S[n]).filter(([, [, r]]) => r).map(([k]) => k), properties: Object.fromEntries(Object.entries(S[n]).map(([k, [t]]) => [k, { type: t }])) } } }));

module.exports = { TOOL_NAMES, MUTATING, run, checkArgs, definitions, findBySku, customerConsent };
