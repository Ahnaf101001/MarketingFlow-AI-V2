// Order AI (Order AI Master Specification, Book 1 section 10): the bridge between this platform and the order-ai
// engine in src/lib/order-ai (rev 3.3, built from its TypeScript by scripts/build-order-ai.js). No model is used here:
// the engine reads the message, keeps one order active, prices, scores risk, picks the courier and decides the alerts.
//
//   Step 1  every order-related message: catalogOf() + orderStep() on the session saved on the chat (conv.orderSession)
//   Step 2  the reply follows step.next (agent.js: SHOW_SUMMARY / ASK_DETAILS / ASK_PREVIOUS_OR_NEW / CONFIRM_CHANGE)
//   Step 3  no "default 1": readQty() returns null (ask) for a number it cannot place, 1 only when no number was given
//   Step 4  quoteEngine.quote() prices through orderMath.quote(); express only after the customer's yes
//   Step 5  riskOf() on the customer's yes, approval from the shop's vip threshold (৳10,000)
//   Step 6  placed() / finished(): resumeWaiting() opens the items kept aside
//   Step 7  suggestCourier(): assignCourier() with Location 35, Load 20, Success 20, Customer 15, Route 10
//   Step 8  syncOrderAlerts() / syncStockAlerts(): orderAlerts / stockAlerts / syncAlerts, saved first, then Socket.IO
//   Step 9  statusChanged(): the session learns shipped / delivered / cancelled
const reader = require("../lib/order-ai/orderReader");
const math = require("../lib/order-ai/orderMath");
const ful = require("../lib/order-ai/fulfilment");

const BIG = Number.MAX_SAFE_INTEGER;

/* ---------- the catalogue, as the reader needs it ---------- */
// Model codes the way customers write them: "KS 32" -> "ks 32"; "IH60" -> "ih 60"
function codesOfName(p) {
  const out = new Set();
  for (const s of [p.name, p.sku, ...(p.variants || []).map((v) => v.sku)].filter(Boolean)) {
    for (const m of String(s).matchAll(/(?<![\p{L}\d])([A-Za-z]{1,4})[\s-]?(\d{1,5})(?![\d])/gu)) out.add(`${m[1].toLowerCase()} ${m[2]}`);
  }
  return [...out];
}
// The words a customer uses for a product: its name, its Bangla name, the name without the brand, and the name
// without the model code ("KS 32 Kitchen Scale" -> "kitchen scale")
function namesOf(p, brand) {
  const n = String(p.name || "").trim();
  const words = n.split(/\s+/);
  const out = new Set([n, p.nameBn].filter(Boolean).map((x) => x.toLowerCase()));
  if (brand && words.length > 1 && words[0].toLowerCase() === brand) out.add(words.slice(1).join(" ").toLowerCase());
  const noCode = n.replace(/(?<![\p{L}\d])[A-Za-z]{1,4}[\s-]?\d{1,5}(?!\d)/gu, " ").replace(new RegExp(`^\\s*${brand || "\\b\\B"}\\s+`, "i"), "").replace(/\s+/g, " ").trim().toLowerCase();
  if (noCode && noCode.length >= 3 && noCode !== n.toLowerCase()) out.add(noCode);
  return [...out];
}
// A brand is the first word when another product starts with it too ("Beurer KS 59", "Beurer KS 32")
function brandsOf(products) {
  const first = new Map();
  for (const p of products) { const w = String(p.name || "").trim().split(/\s+/)[0]?.toLowerCase(); if (w && /^\p{L}{3,}$/u.test(w)) first.set(w, (first.get(w) || 0) + 1); }
  return new Set([...first].filter(([, n]) => n > 1).map(([w]) => w));
}
const priceOfProduct = (p) => {
  const v = (p.variants || []).find((x) => x.price != null);
  return Math.round(Number(v?.price ?? p.price) || 0); // whole BDT
};
// stock = onHand - reserved (the variants' "available"), never below 0
const stockOf = (p) => (p.alwaysAvailable ? BIG : (p.variants || []).reduce((n, v) => n + Math.max(0, Number(v.available ?? (v.onHand || 0) - (v.reserved || 0)) || 0), 0));

// Single words customers use for a product ("polo" for "Navy Polo Shirt", "mug" for "Ceramic Mug"): a word of 3+
// letters shared by at most 3 products. A shared word makes the reader ask which one (spec E21); a word on many
// products ("shirt" in a clothes shop) would only add noise, so it is left out.
const STOP = new Set("the and for with pack set pcs piece pieces new size free combo offer original premium best good quality item items product products made of in to a an".split(" "));
function wordsIndex(products) {
  const count = new Map();
  for (const p of products) for (const w of new Set(String(p.name || "").toLowerCase().split(/[^\p{L}\p{M}]+/u))) if (w.length >= 3 && !STOP.has(w)) count.set(w, (count.get(w) || 0) + 1);
  return count;
}
// Products (plain rows) -> Catalog keyed by product id
function catalogOf(products = [], settings = {}) {
  const brands = brandsOf(products);
  const words = wordsIndex(products);
  const bulkOn = (settings?.commerce?.quote?.bulkTiers || []).length > 0;
  const cat = {};
  for (const p of products) {
    const id = String(p._id);
    const first = String(p.name || "").trim().split(/\s+/)[0]?.toLowerCase();
    const brand = brands.has(first) ? first : undefined;
    cat[id] = {
      sku: id, name: p.name, price: priceOfProduct(p), stock: stockOf(p),
      unit: p.unit === "kg" ? "kg" : "piece", bulk: bulkOn && p.bulkEligible !== false,
      ...(Number(p.packSize) > 0 ? { pack: Number(p.packSize) } : {}), ...(p.soldAsPair ? { soldAsPair: true } : {}),
      codes: codesOfName(p),
      names: [...new Set([...namesOf(p, brand), ...String(p.name || "").toLowerCase().split(/[^\p{L}\p{M}]+/u).filter((w) => w !== brand && (words.get(w) || 0) >= 1 && words.get(w) <= 3 && w.length >= 3 && !STOP.has(w))])],
      ...(brand ? { brand } : {}),
    };
  }
  return cat;
}

/* ---------- Step 1 + 2: the session on the chat ---------- */
const sessionOf = (conv) => {
  const s = conv?.orderSession;
  return s && Array.isArray(s.orders) ? JSON.parse(JSON.stringify(s)) : reader.newSession();
};
// The chat's draft is what the customer sees: the active order is kept equal to it before each step
function syncFromDraft(s, draft) {
  const d = draft || {};
  const items = Object.fromEntries((d.items || []).filter((i) => Number(i.qty) > 0).map((i) => [String(i.productId), Number(i.qty)]));
  const a = reader.activeOrder(s);
  if (d.status === "placed") {
    if (a && a.status === "draft") { a.status = "placed"; a.orderNo = d.orderNo; }
    return s;
  }
  if (!Object.keys(items).length) return s;
  if (a && (a.status === "draft" || a.status === "parked")) { a.items = items; a.status = "draft"; return s; }
  const o = { id: `D${++s.seq}`, status: "draft", items, updatedAt: Date.now() };
  s.orders.push(o); s.activeId = o.id; s.discussed = Object.keys(items);
  return s;
}
// Keep the session small: the last 10 orders
function trim(s) {
  if (s.orders.length > 10) s.orders = s.orders.filter((o) => o.id === s.activeId || ["draft", "parked", "placed"].includes(o.status)).slice(-10);
  return s;
}
// orderStep on the chat. Returns the engine's Step; the new session is saved on conv (caller saves conv)
function step(conv, message, products, settings = {}, now = Date.now()) {
  const cat = catalogOf(products, settings);
  const s = syncFromDraft(sessionOf(conv), conv.draft);
  let r;
  try { r = reader.orderStep(s, String(message || "").slice(0, 600), cat, now); }
  catch (e) { console.warn("orderStep:", e.message); return { session: s, asks: [], next: "NOTHING", error: e.message }; }
  conv.orderSession = trim(r.session);
  conv.markModified?.("orderSession");
  return r;
}
// The reader alone (no session change): which products and how many a message asks for
function read(message, products, discussed = [], settings = {}) {
  try { return reader.readOrder(String(message || "").slice(0, 600), catalogOf(products, settings), discussed.map(String)); }
  catch (e) { console.warn("readOrder:", e.message); return { lines: [], asks: [], joins: false, newOrder: false, previous: false }; }
}
// Step 3: how many of THIS product the message asks for. A number = that number; no number at all = 1 (assumed, shown in
// the summary and confirmed by the customer's yes); a number we cannot place ("10 or 12?", "কয়েকটা") = null: ask.
function readQty(r, productId) {
  const l = (r?.lines || []).find((x) => x.sku === String(productId) && x.op !== "remove");
  if (l && l.qty !== null) return { qty: l.qty, assumed: !!l.assumed };
  if (l || (r?.asks || []).some((a) => a.code === "HOW_MANY" && a.about === String(productId))) return { qty: null, ask: true };
  return null;
}

// One short line for the model (prompt rules 1-3): the active order, items kept aside, and the open question. Product
// ids only (the PRODUCTS list names them); "" when the chat has no order session.
function promptLine(conv) {
  const s = conv?.orderSession;
  if (!s || !Array.isArray(s.orders)) return "";
  const a = reader.activeOrder(s);
  const items = (o) => Object.entries(o?.items || {}).map(([id, q]) => `${id} × ${q}`).join(", ");
  const parts = [a ? `active order ${a.id} (${a.status}): ${items(a) || "empty"}` : "no active order"];
  if (s.waiting?.length) parts.push(`kept aside for the next order: ${s.waiting.map((l) => `${l.sku} × ${l.qty ?? "?"}`).join(", ")}`);
  if (s.asking) parts.push("next: ASK_PREVIOUS_OR_NEW");
  return `ORDER ENGINE: ${parts.join("; ")}`;
}

/* ---------- Step 5 + 6 + 9 ---------- */
// The order was placed from the chat: the session's active order is "placed", and the items kept aside open next
function placed(conv, orderNo, now = Date.now()) {
  let s = sessionOf(conv);
  const a = reader.activeOrder(s);
  if (a) { a.status = "placed"; a.orderNo = orderNo; a.updatedAt = now; }
  const waiting = s.waiting ? s.waiting.filter((l) => l.qty !== null) : [];
  s = reader.resumeWaiting(s, now);
  conv.orderSession = trim(s);
  conv.markModified?.("orderSession");
  return waiting.map((l) => ({ productId: l.sku, qty: l.qty }));
}
// Kept-aside items saved with the "previous" choice (agent.choosePrevious): the engine's waiting list
function keepAside(conv, items = []) {
  const s = sessionOf(conv);
  s.waiting = items.map((i) => ({ op: "set", sku: String(i.productId), qty: Number(i.qty) || null }));
  s.asking = false;
  conv.orderSession = trim(s);
  conv.markModified?.("orderSession");
}
const STATUS = { shipped: "shipped", in_transit: "shipped", out_for_delivery: "shipped", delivered: "delivered", completed: "delivered", cancelled: "cancelled", returned: "cancelled" };
// Step 9: an order's status changed. The chat's session stops asking about it; a cancelled one opens the waiting items.
async function statusChanged(org, order, status) {
  const to = STATUS[status];
  if (!to || !order?.conversationId) return false;
  const { Conversation } = require("../models");
  const conv = await Conversation.findOne({ _id: order.conversationId, organizationId: org }).select("orderSession");
  if (!conv?.orderSession?.orders) return false;
  let s = sessionOf(conv);
  const o = s.orders.find((x) => x.orderNo && x.orderNo === order.orderNo) || (s.orders.filter((x) => x.status === "placed").length === 1 ? s.orders.find((x) => x.status === "placed") : null);
  if (!o) return false;
  o.status = to; o.updatedAt = Date.now();
  if (to === "cancelled" && s.activeId === o.id) s = reader.resumeWaiting(s, Date.now());
  await Conversation.updateOne({ _id: conv._id, organizationId: org }, { $set: { orderSession: trim(s) } });
  return true;
}

/* ---------- Step 5: risk ---------- */
const settingsOf = (org) => {
  const c = org?.commerce || {};
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : d);
  const vip = n(c.vipThreshold, 10000);
  return { ...ful.DEFAULTS, approvalFrom: vip, highValueFrom: vip, codMaxWithoutAdvance: n(c.codMaxWithoutAdvance, 10000), autoDispatch: !!c.autoBookCourier };
};
const zoneOfOrder = (o) => require("../lib/places").zoneClassOf({ zone: o.zone, district: o.district, address: o.address });
function deliveryOrder(o, extra = {}) {
  return {
    id: String(o.orderNo || o._id), name: String(o.customerName || ""), phone: String(o.phone || ""), address: [o.address, o.district].filter(Boolean).join(", "),
    zone: zoneOfOrder(o), area: String(o.district || o.zone || ""), total: Number(o.total) || 0,
    codDue: o.paymentMethod === "COD" && !o.paid ? Math.max(0, (Number(o.total) || 0) - (Number(o.paidAmount) || 0)) : 0,
    createdAt: +new Date(o.createdAt || Date.now()), speed: o.deliverySpeed === "express" ? "express" : "standard",
    paymentClaimed: !!o.trxClaim || o.paymentStatus === "submitted", advanceVerified: (Number(o.paidAmount) || 0) > 0 || !!o.paid,
    ...extra,
  };
}
// The customer's own history in this shop: delivered, refused (returned), and orders in the last hour
async function historyOf(org, o) {
  if (!o.phone) return { delivered: 0, refused: 0, recentOrders: [] };
  const { Order } = require("../models");
  const rows = await Order.find({ organizationId: org, phone: o.phone, _id: { $ne: o._id } }).select("status createdAt").sort({ createdAt: -1 }).limit(200).lean();
  return {
    delivered: rows.filter((r) => ["delivered", "completed"].includes(r.status)).length,
    refused: rows.filter((r) => r.status === "returned").length,
    recentOrders: rows.filter((r) => r.status !== "cancelled").map((r) => +new Date(r.createdAt)),
  };
}
// scoreRisk with this shop's settings: { score, level: low|verify|hold, reasons }. Never says "fake" to a customer.
async function riskOf(org, settings, o) {
  return ful.scoreRisk(deliveryOrder(o), await historyOf(org, o), settingsOf(settings));
}
// Who approved a large order: a person who confirmed it (AI orders wait as "pending" until the shop calls)
function approvedBy(o) {
  if (o.approvedBy) return o.approvedBy;
  const h = (o.history || []).find((x) => x.status === "confirmed" && x.by && !/^(AI|system|dispatch)$/i.test(x.by));
  return h ? h.by : o.source !== "ai_chat" && ["confirmed", "processing", "packed", "shipped"].includes(o.status) ? "staff" : undefined;
}
// The engine's view of an order: risk from the saved score, holds cleared by a person, approval
function engineOrder(o) {
  const r = o.orderAi?.risk;
  const cleared = o.fraud?.reviewedBy || o.riskReleasedBy || (o.orderAi?.holdClearedBy) || undefined;
  return deliveryOrder(o, { risk: r ? { score: r.score, level: r.level, reasons: r.reasons || [] } : { score: 0, level: "low", reasons: [] }, approvedBy: approvedBy(o), holdClearedBy: cleared });
}
// The gate before a parcel is booked: null = go, else why not
// Orders made before 22 Dec hold orderAi: null, and MongoDB can't set "orderAi.risk" inside a null: make it {} first
async function readyOrderAi(org, orderId) {
  const { Order } = require("../models");
  await Order.updateOne({ _id: orderId, organizationId: org, $or: [{ orderAi: null }, { orderAi: { $exists: false } }] }, { $set: { orderAi: {} } });
}

function canDispatch(o, settings = {}) {
  return ful.canDispatch(engineOrder(o), settingsOf(settings));
}

/* ---------- Step 7: courier ---------- */
async function suggestCourier(org, order, settings = {}) {
  const couriers = require("./couriers");
  const { Order } = require("../models");
  const o = order.toObject?.() || order;
  const cands = await couriers.candidatesOf(org);
  const ctx = await couriers.assignmentContext(org, o, cands);
  const zone = zoneOfOrder(o), area = String(o.district || o.zone || "");
  const since = new Date(Date.now() - 30 * 86400e3);
  const route = o.district ? await Order.find({ organizationId: org, district: o.district, status: { $in: ["confirmed", "processing", "packed", "shipped"] }, _id: { $ne: o._id }, createdAt: { $gte: since } }).select("assignedCourier assignedRider courierName").limit(2000).lean() : [];
  const idOf = (r) => (r.assignedRider ? `rider:${r.assignedRider}` : `courier:${r.assignedCourier || couriers.courierKeyOf(r.courierName)}`);
  const sameRoute = route.reduce((m, r) => { m[idOf(r)] = (m[idOf(r)] || 0) + 1; return m; }, {});
  const list = cands.map((c) => {
    const serves = couriers.servesZone(c, { zoneClass: zone, zoneName: o.zone, areaText: `${o.address || ""} ${o.district || ""}` });
    const load = ctx.load?.[c.id] || 0, st = ctx.stats?.[c.id] || { ok: 0, bad: 0 }, af = ctx.affinity?.[c.id];
    const routeN = Math.min(load, sameRoute[c.id] || 0);
    return {
      id: c.id, name: c.name, active: true, zones: serves.ok ? [zone] : [], areas: serves.area ? [area] : [],
      expressZones: [...new Set([...(c.sameDay || []), ...(c.express || [])])], maxCod: Number(c.maxCod) > 0 ? Number(c.maxCod) : BIG,
      capacity: c.maxActive || (c.kind === "rider" ? 15 : 500),
      current: [...Array(routeN).fill({ area }), ...Array(Math.max(0, load - routeN)).fill({ area: "" })],
      record: { [area]: { ok: st.ok, failed: st.bad } }, customersServed: af?.ok ? [ful.cleanPhone(o.phone || "")] : [],
      byHand: !!c.byHand, key: c.key, kind: c.kind, riderId: c.riderId,
    };
  });
  const choice = ful.assignCourier(engineOrder(o), list, settingsOf(settings));
  const pick = choice.courierId ? list.find((c) => c.id === choice.courierId) : null;
  return { choice, pick, reason: pick ? `${pick.name}: ${choice.why.join(" · ")} (score ${choice.score})` : choice.why.join(" · ") };
}

/* ---------- Step 8: dashboard alerts ---------- */
const LEVEL = { critical: "critical", high: "high", warning: "normal" };
const VIEW = (a) => (a.link.startsWith("#orders/") ? `orders?open=${a.orderId || ""}` : `inventory?product=${a.link.slice("#inventory/".length)}`);
const TITLE = { URGENT_ORDER: "Fast delivery", ORDER_ON_HOLD: "Order to check", NEEDS_COURIER: "Needs a courier", OUT_OF_STOCK: "Refill now", LOW_STOCK: "Low stock" };
// Persist first (one card per (organizationId, dedupeKey), a unique index), then the outbox sends it over Socket.IO
const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
// keys: a regular expression (source) for the alert keys this call owns
async function applyAlerts(org, keys, now, extra = {}) {
  const { Notification } = require("../models");
  const { upsertAlert } = require("./notifications");
  const open = await Notification.find({ organizationId: org, dedupeKey: { $regex: `^oa:(?:${keys})` }, read: false }).lean();
  const before = open.map((n) => ({ key: n.dedupeKey.slice(3), type: n.data?.type, level: n.data?.level, text: n.message, link: n.data?.link || "" }));
  const diff = ful.syncAlerts(before, now);
  for (const a of [...diff.post, ...diff.update]) {
    await upsertAlert(org, { dedupeKey: `oa:${a.key}`, kind: a.type === "LOW_STOCK" || a.type === "OUT_OF_STOCK" ? "stock_alert" : "order_alert", priority: LEVEL[a.level] || "normal", title: `${TITLE[a.type] || a.type}`, message: a.text, view: VIEW({ ...a, ...extra }), data: { type: a.type, level: a.level, link: a.link, ...extra }, push: diff.post.includes(a) });
  }
  if (diff.close.length) await Notification.updateMany({ organizationId: org, dedupeKey: { $in: diff.close.map((k) => `oa:${k}`) } }, { $set: { read: true, "data.closedAt": new Date() } });
  return { posted: diff.post.length, updated: diff.update.length, closed: diff.close.length };
}
async function syncOrderAlerts(org, order, choice, settings = {}) {
  const o = order.toObject?.() || order;
  const e = engineOrder(o);
  // NEEDS_COURIER only when nothing but the courier is missing (orderAlerts checks canDispatch itself)
  // URGENT_ORDER ("Fast delivery") is the ⚡ card notifications.urgentOrder already keeps for this order (WF-COM-019):
  // one card per order in the bell, not two
  const now = ful.orderAlerts(e, choice).filter((a) => a.type !== "URGENT_ORDER");
  void settings;
  return applyAlerts(org, `(?:urgent|hold|courier):${esc(e.id)}$`, now, { orderId: String(o._id), orderNo: o.orderNo });
}
// left = in stock - reserved; one open card per product; closes when stock recovers
async function syncStockAlerts(org, productIds = null) {
  const { Product, Order } = require("../models");
  const q = { organizationId: org, archived: { $ne: true }, alwaysAvailable: { $ne: true }, status: { $nin: ["draft", "archived"] }, ...(productIds ? { _id: { $in: productIds.map(String) } } : {}) };
  const products = await Product.find(q).select("name variants lowStockAt").limit(5000).lean();
  const since = new Date(Date.now() - 14 * 86400e3);
  const sold = await Order.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since }, status: { $nin: ["cancelled", "returned"] } } }, { $unwind: "$items" }, { $group: { _id: "$items.productId", n: { $sum: "$items.qty" } } }]).catch(() => []);
  const perDay = new Map(sold.map((r) => [String(r._id), r.n / 14]));
  const rows = products.map((p) => ({ sku: String(p._id), name: p.name, onHand: (p.variants || []).reduce((n, v) => n + (Number(v.onHand) || 0), 0), reserved: (p.variants || []).reduce((n, v) => n + (Number(v.reserved) || 0), 0), alertAt: Number(p.lowStockAt ?? 5), ...(perDay.get(String(p._id)) ? { soldPerDay: perDay.get(String(p._id)) } : {}) }));
  const now = ful.stockAlerts(rows);
  if (!productIds) return applyAlerts(org, "stock:.*", now);
  // only these products: their own keys
  const out = { posted: 0, updated: 0, closed: 0 };
  for (const r of rows) {
    const one = await applyAlerts(org, `stock:${esc(r.sku)}$`, now.filter((a) => a.key === `stock:${r.sku}`));
    out.posted += one.posted; out.updated += one.updated; out.closed += one.closed;
  }
  return out;
}

module.exports = { readyOrderAi, promptLine, catalogOf, sessionOf, syncFromDraft, step, read, readQty, placed, keepAside, statusChanged, settingsOf, deliveryOrder, historyOf, riskOf, approvedBy, engineOrder, canDispatch, suggestCourier, syncOrderAlerts, syncStockAlerts, isUrgent: ful.isUrgent, quote: math.quote, engine: { reader, math, ful } };
