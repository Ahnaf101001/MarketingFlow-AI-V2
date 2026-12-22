// Delivery (SRS 9.10). Every courier has the same functions: quote, create, label, track, cancel, returnPickup.
// Which courier is used is decided by rules: zone, weight, COD, cost, days (FR-COM-DEL-01).
const crypto = require("crypto");
const { Courier, Shipment, TrackingEvent, Order, Organization, Warehouse } = require("../models");
const { fail } = require("../lib/errors");
const M = require("../lib/money");
const { encrypt, decrypt } = require("../lib/crypto");
const { notify } = require("../lib/notify");
const { emit } = require("../platform/events");
const { runSystem, runTenant } = require("../lib/tenant");
const { SANDBOX } = require("../config");
const { withLock } = require("../platform/queue");

const STATES = ["created", "picked", "in_transit", "out_for_delivery", "delivered", "partial", "failed", "cancelled", "returning", "returned"];
const api = async (url, { method = "POST", headers = {}, body } = {}) => {
  await require("../lib/outbound").take("courier");
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json", Accept: "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }).catch(() => { throw fail(502, "The courier can't be reached"); });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw fail(502, json.message || `Courier error ${res.status}`);
  return json;
};
const cost = (c, kg) => M.add(c.baseCost || 0, M.mul(c.perKg || 0, Math.max(0, Math.ceil(kg) - 1)));

// The courier has no address for this: a person does it in the courier's panel and confirms it here
const byHand = (name) => ({ byHand: `${name}: do this in their panel (or by phone), then confirm it here` });
const returnOk = (r) => r && (r.id || r.status === 200 || r.consignment_id || r.data);
const returnRef = (r) => String(r.id || r.data?.id || r.consignment_id || "");
// "/orders/{id}/cancel" -> with the parcel's id. Only a path on the courier's own host.
const pathOf = (p, s) => { const x = `/${String(p).replace(/^\/+/, "")}`; if (!/^\/[\w\-/{}.]+$/.test(x) || x.includes("..")) throw fail(400, "The courier path may only hold letters, numbers and /"); return x.replace(/\{id\}/g, encodeURIComponent(s.providerId)); };

const ADAPTERS = {
  // Own rider, or a courier that is booked by hand
  manual: {
    name: "Own rider / by hand",
    quote: async (c, s) => cost(c, s.weightKg),
    create: async (c, s, o) => ({ trackingNo: `MAN-${o.orderNo}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`, providerId: "" }),
    track: async () => null, cancel: async () => true, returnPickup: async (c, s) => ({ trackingNo: `RET-${s.trackingNo || s._id}` }),
  },
  // Moves one step further every time it is asked: for trying the whole flow
  sandbox: {
    name: "Sandbox courier (test)",
    quote: async (c, s) => cost(c, s.weightKg) || 60,
    create: async () => ({ trackingNo: `SBX${Date.now().toString().slice(-9)}`, providerId: crypto.randomBytes(4).toString("hex") }),
    track: async (c, s) => { const path = ["created", "picked", "in_transit", "out_for_delivery", "delivered"]; const i = path.indexOf(s.status); return i >= 0 && i < path.length - 1 ? { status: path[i + 1], note: "sandbox" } : null; },
    cancel: async () => true, returnPickup: async () => ({ trackingNo: `SBXR${Date.now().toString().slice(-8)}` }),
  },
  steadfast: {
    name: "Steadfast", fields: ["api_key", "secret_key"], host: "https://portal.packzy.com/api/v1",
    headers: (c) => { const k = JSON.parse(decrypt(c.credentials)); return { "Api-Key": k.api_key, "Secret-Key": k.secret_key }; },
    quote: async (c, s) => cost(c, s.weightKg),
    async create(c, s, o) {
      const r = await api(`${this.host}/create_order`, { headers: this.headers(c), body: { invoice: `${o.orderNo}-${s._id.slice(-4)}`, recipient_name: o.customerName, recipient_phone: o.phone, recipient_address: `${o.address}${o.district ? ", " + o.district : ""}`.slice(0, 250), cod_amount: s.cod, note: o.notes?.slice(0, 200) || "" } });
      if (!r.consignment) throw fail(502, r.message || "Steadfast did not accept the parcel");
      return { trackingNo: r.consignment.tracking_code, providerId: String(r.consignment.consignment_id) };
    },
    async track(c, s) {
      const r = await api(`${this.host}/status_by_cid/${s.providerId}`, { method: "GET", headers: this.headers(c) });
      const map = { in_review: "created", pending: "in_transit", hold: "failed", delivered: "delivered", delivered_approval_pending: "delivered", partial_delivered: "partial", partial_delivered_approval_pending: "partial", cancelled: "returning", cancelled_approval_pending: "returning" };
      return map[r.delivery_status] ? { status: map[r.delivery_status], note: r.delivery_status } : null;
    },
    // Steadfast calls both a "return request": the rider brings the parcel back to the shop
    async cancel(c, s) { const r = await api(`${this.host}/create_return_request`, { headers: this.headers(c), body: { consignment_id: Number(s.providerId) || s.providerId, reason: "Cancelled by the shop" } }); if (!returnOk(r)) throw fail(502, r.message || "Steadfast did not accept the cancellation"); return { ref: returnRef(r) }; },
    async returnPickup(c, s, o, parent, to) {
      // no parcel of Steadfast to turn round: a new parcel from the customer to the shop's return address (create_order, the same call as a delivery)
      if (!parent?.providerId) {
        const p = returnPayload(o, s, to);
        const r = await api(`${this.host}/create_order`, { headers: this.headers(c), body: { invoice: `${o.orderNo}-R${s._id.slice(-4)}`, recipient_name: p.to.name, recipient_phone: p.to.phone, recipient_address: p.to.address.slice(0, 250), cod_amount: 0, note: `Return pickup from ${p.from.name}, ${p.from.phone}, ${p.from.address}`.slice(0, 250) } });
        if (!r.consignment) throw fail(502, r.message || "Steadfast did not accept the return parcel");
        return { trackingNo: r.consignment.tracking_code, providerId: String(r.consignment.consignment_id) };
      }
      const r = await api(`${this.host}/create_return_request`, { headers: this.headers(c), body: { consignment_id: Number(parent.providerId) || parent.providerId, reason: "Customer return" } }); if (!returnOk(r)) throw fail(502, r.message || "Steadfast did not accept the return"); return { trackingNo: `${parent.trackingNo || parent.providerId}-R`, providerId: returnRef(r) }; },
  },
  pathao: {
    name: "Pathao", fields: ["client_id", "client_secret", "username", "password", "store_id", "cancel_path", "return_path"], optional: ["cancel_path", "return_path"], host: "https://api-hermes.pathao.com/aladdin/api/v1",
    async headers(c) {
      const k = JSON.parse(decrypt(c.credentials));
      const r = await api(`${this.host}/issue-token`, { body: { client_id: k.client_id, client_secret: k.client_secret, username: k.username, password: k.password, grant_type: "password" } });
      return { Authorization: `Bearer ${r.access_token}` };
    },
    quote: async (c, s) => cost(c, s.weightKg),
    async create(c, s, o) {
      const k = JSON.parse(decrypt(c.credentials));
      const r = await api(`${this.host}/orders`, { headers: await this.headers(c), body: { store_id: Number(k.store_id), merchant_order_id: o.orderNo, recipient_name: o.customerName, recipient_phone: o.phone, recipient_address: `${o.address}, ${o.district || ""}`.slice(0, 220), delivery_type: 48, item_type: 2, item_quantity: o.items.reduce((n, i) => n + i.qty, 0), item_weight: Math.max(0.5, s.weightKg), amount_to_collect: Math.round(s.cod) } });
      return { trackingNo: r.data?.consignment_id, providerId: r.data?.consignment_id };
    },
    async track(c, s) {
      const r = await api(`${this.host}/orders/${s.providerId}/info`, { method: "GET", headers: await this.headers(c) });
      const t = String(r.data?.order_status || "").toLowerCase();
      const status = /^delivered/.test(t) ? "delivered" : /partial/.test(t) ? "partial" : /assigned for delivery|out for delivery/.test(t) ? "out_for_delivery" : /return/.test(t) ? "returning" : /transit|hub|sorting/.test(t) ? "in_transit" : /picked/.test(t) ? "picked" : /hold|fail/.test(t) ? "failed" : null;
      return status ? { status, note: t } : null;
    },
    // Pathao gives these two addresses only to some merchants: the shop writes them with its keys, otherwise it is done in the panel
    async cancel(c, s) { const k = JSON.parse(decrypt(c.credentials)); if (!k.cancel_path) return byHand(this.name); if (!s.providerId) throw fail(400, "This parcel has no Pathao id: cancel it in the Pathao panel"); await api(this.host + pathOf(k.cancel_path, s), { headers: await this.headers(c), body: { consignment_id: s.providerId, merchant_order_id: s.orderNo, reason: "Cancelled by the shop" } }); return {}; },
    async returnPickup(c, s, o, parent, to) { const k = JSON.parse(decrypt(c.credentials)); if (!k.return_path || !parent?.providerId) return byHand(this.name); const r = await api(this.host + pathOf(k.return_path, parent), { headers: await this.headers(c), body: (() => { const p = returnPayload(o, s, to); return { consignment_id: parent.providerId, merchant_order_id: `${o.orderNo}-R`, reason: "Customer return", pickup_name: p.from.name, pickup_phone: p.from.phone, pickup_address: p.from.address, recipient_name: p.to.name, recipient_phone: p.to.phone, recipient_address: p.to.address, item_quantity: p.items, item_weight: p.weightKg }; })() }); return { trackingNo: r.data?.consignment_id || `${parent.providerId}-R`, providerId: String(r.data?.consignment_id || "") }; },
  },
};

async function ensure(org) {
  if (await Courier.exists({ organizationId: org })) return;
  await Courier.insertMany([{ organizationId: org, key: "manual", name: "Own rider", zones: [], cod: true, baseCost: 60, perKg: 15, slaDays: 2, rank: 20 }, { organizationId: org, key: "sandbox", name: "Sandbox courier", zones: [], cod: true, baseCost: 70, perKg: 15, slaDays: 3, rank: 50, enabled: SANDBOX }]);
}
async function list(org) {
  await ensure(org);
  const rows = await Courier.find({ organizationId: org }).sort({ rank: 1 }).lean();
  return [...rows, ...Object.entries(ADAPTERS).filter(([k]) => !rows.some((r) => r.key === k)).map(([key, a]) => ({ key, name: a.name, enabled: false, rank: 99 }))].map((c) => ({ ...c, fields: ADAPTERS[c.key]?.fields || [] }));
}
async function save(org, { key, ...b }) {
  const a = ADAPTERS[key];
  if (!a) throw fail(400, "Unknown courier");
  const set = { name: String(b.name || a.name).slice(0, 60), zones: [].concat(b.zones || []).filter(Boolean), maxKg: Number(b.maxKg) || 20, cod: b.cod !== false, baseCost: Number(b.baseCost) || 0, perKg: Number(b.perKg) || 0, slaDays: Number(b.slaDays) || 3, rank: Number(b.rank) || 10, enabled: !!b.enabled };
  const given = Object.fromEntries((a.fields || []).filter((f) => b[f]).map((f) => [f, String(b[f])]));
  if (Object.keys(given).length) set.credentials = encrypt(JSON.stringify(given));
  await Courier.updateOne({ organizationId: org, key }, { $set: set }, { upsert: true });
}

// The rules: can it go there, carry it, collect the money? Then the cheapest, then the fastest.
async function choose(org, order, weightKg = order.weightKg || 0.5) {
  await ensure(org);
  const cod = order.paymentMethod === "COD" && !order.paid;
  const rows = (await Courier.find({ organizationId: org, enabled: true }).select("+credentials").lean())
    .filter((c) => (SANDBOX || c.key !== "sandbox") && (!c.zones?.length || c.zones.includes(order.zone)) && weightKg <= c.maxKg && (!cod || c.cod) && (!ADAPTERS[c.key].fields || c.credentials));
  const quoted = await Promise.all(rows.map(async (c) => ({ courier: c, cost: await ADAPTERS[c.key].quote(c, { weightKg }) })));
  return quoted.sort((a, b) => a.cost - b.cost || a.courier.slaDays - b.courier.slaDays || a.courier.rank - b.courier.rank);
}

/* ---------- assignOptimalCourier: the best courier or own rider for an order, worked out in code ----------
   Candidates: the shop's enabled couriers (Fulfilment → Couriers), connected courier accounts, its own riders
   (DeliveryAgent); a shop with none gets the four national couriers as a recommendation to book by hand.
   Factors: zone match (inside_dhaka / sub_dhaka / outside_dhaka), success rate in this district, the customer's earlier
   deliveries (affinity), load (activeAssignedCount against capacity), same-day / express for urgent orders, cost. */
const PROVIDERS = {
  pathao: { name: "Pathao", sameDay: ["inside_dhaka"], express: ["inside_dhaka", "sub_dhaka"], cost: 70 },
  steadfast: { name: "Steadfast", sameDay: [], express: ["inside_dhaka"], cost: 60 },
  redx: { name: "RedX", sameDay: ["inside_dhaka"], express: ["inside_dhaka", "sub_dhaka"], cost: 65 },
  paperfly: { name: "Paperfly", sameDay: [], express: ["inside_dhaka"], cost: 65 },
  manual: { name: "Own rider", sameDay: ["inside_dhaka", "sub_dhaka"], express: ["inside_dhaka", "sub_dhaka"], cost: 60 },
  sandbox: { name: "Sandbox courier", sameDay: [], express: [], cost: 70 },
};
const ZONE_WORDS = { inside_dhaka: /inside|city|dhaka city|ভিতরে|ভেতরে/i, sub_dhaka: /sub|suburb|শহরতলি/i, outside_dhaka: /outside|বাইরে|national|সারা দেশ/i };
const ACTIVE_LOAD = ["pending", "confirmed", "processing", "packed", "shipped"];
const courierKeyOf = (name) => { const n = String(name || "").toLowerCase(); return Object.keys(PROVIDERS).find((k) => n.includes(k)) || (/own|rider|manual|hand/.test(n) ? "manual" : n.replace(/\s+/g, "_")); };

// Does the candidate serve this zone? zones = zone names ("Inside Dhaka") or classes ("inside_dhaka"); empty = everywhere
function servesZone(c, { zoneClass, zoneName, areaText }) {
  const zones = (c.zones || []).filter(Boolean);
  const areas = (c.areas || []).filter(Boolean);
  const inArea = areas.some((a) => String(areaText || "").toLowerCase().includes(String(a).toLowerCase()));
  if (!zones.length && !areas.length) return { ok: true, area: false };
  const byZone = zones.some((z) => z === zoneClass || String(z).toLowerCase() === String(zoneName || "").toLowerCase() || ZONE_WORDS[zoneClass]?.test(z));
  return { ok: byZone || inArea, area: inArea };
}

// Pure. cands: [{ id, kind: courier|connection|rider|suggested, key, name, zones, areas, sameDay[], express[], cost, maxActive, byHand }]
// ctx: { zoneClass, zoneName, areaText, urgent, stats: { id: { ok, bad } }, affinity: { id: { ok, bad } }, load: { id: n } }
function rankCouriers(cands, ctx = {}) {
  const out = [];
  for (const c of cands) {
    const zone = servesZone(c, ctx);
    if (!zone.ok) continue;
    const load = ctx.load?.[c.id] || 0, cap = c.maxActive || (c.kind === "rider" ? 15 : 500);
    if (c.kind === "rider" && load >= cap) continue; // a rider with a full bag gets nothing more
    const why = [];
    let score = 30; why.push(`serves ${ctx.zoneClass}`);
    if (zone.area) { score += 5; why.push("rides this area"); }
    const st = ctx.stats?.[c.id] || { ok: 0, bad: 0 };
    const rate = (st.ok + 1) / (st.ok + st.bad + 2);
    score += Math.round(rate * 25); if (st.ok + st.bad) why.push(`${Math.round((st.ok / (st.ok + st.bad)) * 100)}% delivered in this district (${st.ok}/${st.ok + st.bad})`);
    const af = ctx.affinity?.[c.id];
    if (af?.ok) { score += 15; why.push("delivered to this customer before"); }
    if (af?.bad) { score -= 15; why.push("a parcel to this customer came back with it"); }
    score += Math.round(15 * (1 - Math.min(1, load / cap))); why.push(`${load} active`);
    const fast = (c.sameDay || []).includes(ctx.zoneClass), express = fast || (c.express || []).includes(ctx.zoneClass);
    if (ctx.urgent) { if (fast) { score += 20; why.push("same-day here"); } else if (express) { score += 10; why.push("express here"); } else { score -= 15; why.push("no same-day here"); } }
    if (c.byHand) { score -= 5; why.push("book by hand"); }
    out.push({ ...c, score, load, sameDayHere: fast, reason: why.join(" · ") });
  }
  const cheapest = Math.min(...out.map((c) => c.cost || 0).filter((x) => x > 0), Infinity);
  for (const c of out) if (c.cost > 0 && Number.isFinite(cheapest)) { const bonus = Math.round(10 * (cheapest / c.cost)); c.score += bonus; }
  return out.sort((a, b) => b.score - a.score || (a.cost || 0) - (b.cost || 0) || String(a.id).localeCompare(String(b.id)));
}

async function candidatesOf(org) {
  const { DeliveryAgent, AisaCourierConnection } = require("../models");
  await ensure(org);
  const [couriers, riders, links] = await Promise.all([
    Courier.find({ organizationId: org, enabled: true }).select("+credentials").lean(),
    DeliveryAgent.find({ organizationId: org, active: true }).lean(),
    AisaCourierConnection ? AisaCourierConnection.find({ organizationId: org, status: "connected" }).lean().catch(() => []) : [],
  ]);
  const out = [];
  for (const c of couriers) {
    if (c.key === "sandbox" && !SANDBOX) continue;
    if (ADAPTERS[c.key]?.fields && !c.credentials) continue;
    const p = PROVIDERS[c.key] || {};
    out.push({ id: `courier:${c.key}`, kind: "courier", key: c.key, name: c.name, zones: c.zones || [], sameDay: c.slaDays <= 1 ? ["inside_dhaka", "sub_dhaka"] : p.sameDay || [], express: p.express || [], cost: Number(c.baseCost) || p.cost || 0, byHand: !ADAPTERS[c.key] });
  }
  for (const l of links) if (!out.some((c) => c.key === l.provider)) out.push({ id: `courier:${l.provider}`, kind: "connection", key: l.provider, name: PROVIDERS[l.provider]?.name || l.provider, zones: l.serviceArea || [], ...PROVIDERS[l.provider], byHand: !ADAPTERS[l.provider] || !couriers.some((c) => c.key === l.provider) });
  for (const r of riders) out.push({ id: `rider:${r._id}`, kind: "rider", key: "manual", riderId: r._id, name: r.name, zones: r.zones || [], areas: r.areas || [], sameDay: r.sameDay ? ["inside_dhaka", "sub_dhaka"] : [], express: r.express ? ["inside_dhaka", "sub_dhaka"] : [], cost: PROVIDERS.manual.cost, maxActive: r.maxActive || 15 });
  // nothing real yet (or only the sandbox): the four national couriers as a recommendation to book by hand
  if (!out.some((c) => c.key !== "sandbox")) for (const k of ["pathao", "steadfast", "redx", "paperfly"]) out.push({ id: `courier:${k}`, kind: "suggested", key: k, name: PROVIDERS[k].name, zones: [], ...PROVIDERS[k], byHand: true });
  return out;
}

// What the database knows: delivered / came back per courier in this district and for this customer, and the load now
async function assignmentContext(org, order, cands) {
  const since = new Date(Date.now() - 180 * 86400e3);
  const idOf = (r) => (r.assignedRider ? `rider:${r.assignedRider}` : `courier:${r.assignedCourier || courierKeyOf(r.courierName)}`);
  const [district, mine, active] = await Promise.all([
    order.district ? Order.find({ organizationId: org, district: order.district, status: { $in: ["delivered", "completed", "returned"] }, updatedAt: { $gte: since } }).select("status assignedCourier assignedRider courierName").limit(3000).lean() : [],
    order.phone ? Order.find({ organizationId: org, phone: order.phone, _id: { $ne: order._id }, status: { $in: ["delivered", "completed", "returned"] } }).select("status assignedCourier assignedRider courierName").limit(200).lean() : [],
    Order.find({ organizationId: org, status: { $in: ACTIVE_LOAD }, _id: { $ne: order._id }, $or: [{ assignedCourier: { $ne: "" } }, { assignedRider: { $ne: "" } }] }).select("assignedCourier assignedRider").limit(10000).lean(),
  ]);
  const tally = (rows) => rows.reduce((m, r) => { const k = idOf(r); (m[k] ||= { ok: 0, bad: 0 })[r.status === "returned" ? "bad" : "ok"]++; return m; }, {});
  const load = active.reduce((m, r) => { m[idOf(r)] = (m[idOf(r)] || 0) + 1; return m; }, {});
  return { stats: tally(district), affinity: tally(mine), load, candidates: cands.length };
}

// Picks and (persist) writes assignedCourier / assignedRider / assignmentReason / assignedAt. Never for a held or
// suspected fake order. Returns { ok, pick, ranked, blocked }.
async function assignOptimalCourier(org, orderOrId, { persist = true, force = false } = {}) {
  const order = typeof orderOrId === "string" ? await Order.findOne({ _id: orderOrId, organizationId: org }) : orderOrId;
  if (!order) throw fail(404, "Order not found");
  const o = order.toObject?.() || order;
  if (require("./risk").fraudBlocks(o)) return { ok: false, blocked: "suspected fake order: a person reviews it first" };
  if (o.status === "on_hold") return { ok: false, blocked: "the order is on hold" };
  if (["cancelled", "returned", "delivered", "completed"].includes(o.status)) return { ok: false, blocked: `the order is ${o.status}` };
  if (o.fulfilment?.mode && o.fulfilment.mode !== "delivery") return { ok: false, blocked: "no courier for pickup or digital orders" };
  if (o.assignedAt && !force) return { ok: true, already: true, pick: { key: o.assignedCourier, kind: o.assignedRider ? "rider" : "courier", byHand: !ADAPTERS[o.assignedCourier], name: PROVIDERS[o.assignedCourier]?.name || o.assignedCourier, reason: o.assignmentReason }, ranked: [] };
  const { zoneClassOf } = require("../lib/places");
  const cands = await candidatesOf(org);
  const ctx = { zoneClass: zoneClassOf({ zone: o.zone, district: o.district, address: o.address }), zoneName: o.zone, areaText: `${o.address || ""} ${o.district || ""}`, urgent: o.priority === "urgent" || o.deliverySpeed === "express", ...(await assignmentContext(org, o, cands)) };
  const ranked = rankCouriers(cands, ctx);
  // Order AI step 7: the engine's choice (fulfilment.assignCourier: location 35, load 20, success here 20, knows the
  // customer 15, same route 10; express only to couriers that offer it), after its gate (risk hold, verification, a
  // large order waiting for a person). The old ranking stays as the list of alternatives shown to staff.
  const settings = await Organization.findById(org).select("commerce").lean();
  const ai = await require("./orderAi").suggestCourier(org, o, settings);
  if (!ai.choice.courierId) return { ok: false, blocked: ai.choice.why.join("; "), ranked: ranked.slice(0, 5).map((c) => ({ id: c.id, name: c.name, score: c.score, reason: c.reason })) };
  const base = ranked.find((c) => c.id === ai.choice.courierId) || cands.find((c) => c.id === ai.choice.courierId);
  const pick = base ? { ...base, score: ai.choice.score, reason: ai.choice.why.join(" · ") } : ranked[0];
  if (!pick) return { ok: false, blocked: "no courier or rider serves this zone", ranked };
  const next = ranked.find((c) => c.id !== pick.id);
  const reason = `${pick.name}: ${pick.reason} (score ${pick.score}${next ? `; next ${next.name}` : ""})`.slice(0, 400);
  if (persist) {
    const set = { assignedCourier: pick.key, assignedRider: pick.kind === "rider" ? String(pick.riderId) : "", assignmentReason: reason, assignedAt: new Date() };
    await Order.updateOne({ _id: o._id, organizationId: org }, { $set: set, $push: { history: { status: o.status, by: "dispatch", note: `Courier picked: ${reason}`.slice(0, 300), at: new Date() } } });
    if (order.set) Object.assign(order, set);
  }
  return { ok: true, pick: { ...pick, reason }, ranked: ranked.slice(0, 5).map((c) => ({ id: c.id, name: c.name, score: c.score, reason: c.reason })), zoneClass: ctx.zoneClass };
}

// Address check before a parcel is booked
function addressProblems(order) {
  const p = [];
  if (String(order.address || "").length < 10) p.push("the address is too short");
  if (!order.district) p.push("the district is missing");
  if (!/^01[3-9]\d{8}$/.test(order.phone)) p.push("the phone number is not valid");
  return p;
}

// Where a return goes: the order's warehouse, else the default one, else any active warehouse with an address (FR-COM-DEL-01)
async function returnAddressOf(org, order) {
  const own = { organizationId: org, active: { $ne: false }, address: { $nin: ["", null] } };
  const w = (order.warehouseId && await Warehouse.findOne({ ...own, _id: order.warehouseId }).lean()) || await Warehouse.findOne({ ...own, isDefault: true }).lean() || await Warehouse.findOne(own).sort({ createdAt: 1 }).lean();
  const shop = await Organization.findById(org).select("name phone").lean();
  const p = [];
  if (!w || String(w.address).length < 10) p.push("the return address (Inventory → Warehouses: an address on the default warehouse)");
  if (!/^01[3-9]\d{8}$/.test(String(shop?.phone || "").replace(/^\+?88/, ""))) p.push("the shop's phone number (Settings → Profile)");
  if (p.length) throw fail(400, `Set ${p.join(" and ")} before booking a return pickup`);
  return { name: `${shop.name}${w.name ? ` (${w.name})` : ""}`.slice(0, 100), phone: String(shop.phone).replace(/^\+?88/, ""), address: w.address };
}
// One payload for every courier: from the customer, to the shop
function returnPayload(order, shipment, to) {
  if (!to) throw fail(400, "The return address is missing");
  const items = (shipment.items?.length ? shipment.items : order.items || []).reduce((n, i) => n + (Number(i.qty) || 1), 0) || 1;
  return { from: { name: order.customerName, phone: order.phone, address: `${order.address}${order.district ? ", " + order.district : ""}` }, to, items, weightKg: shipment.weightKg || order.weightKg || 0.5 };
}

// two clicks (or two people) book one parcel
async function createShipment(org, input, by) {
  const s = await withLock(`ship:${org}:${input.orderId}`, 90000, () => book(org, input, by));
  if (!s) throw fail(409, "A parcel for this order is being booked right now");
  return s;
}
async function book(org, { orderId, courierKey, weightKg, items, kind = "delivery", pickupAt }, by) {
  const order = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  if (!order) throw fail(404, "Order not found");
  if (order.fulfilment?.mode && order.fulfilment.mode !== "delivery") throw fail(400, order.fulfilment.mode === "pickup" ? "This order is collected at a branch: no courier" : "This is a digital order: no courier");
  if (kind === "delivery") {
    if (require("./risk").fraudBlocks(order)) throw fail(409, "Suspected fake order: release it in the Risk Center before a courier is booked", "FRAUD_HOLD");
    // Order AI canDispatch, again just before booking: risk hold / verification / a large order a person has not approved
    const stop = require("./orderAi").canDispatch(order, await Organization.findById(org).select("commerce").lean());
    if (stop) throw fail(409, `Not booked: ${stop}`, "DISPATCH_BLOCKED");
    if (!["confirmed", "processing", "packed", "partially_fulfilled"].includes(order.status)) throw fail(400, "Confirm the order first");
    const bad = addressProblems(order);
    if (bad.length) throw fail(400, `Fix the address first: ${bad.join(", ")}`);
    if (await Shipment.exists({ organizationId: org, orderId, kind: "delivery", status: { $nin: ["cancelled", "returned", "failed"] }, ...(items?.length ? { items: [] } : {}) })) throw fail(409, "This order already has a parcel");
  } else if (kind === "return") {
    const bad = addressProblems(order);
    if (bad.length) throw fail(400, `Fix the customer's pickup address first: ${bad.join(", ")}`);
  }
  const weight = Number(weightKg) || order.weightKg || 0.5;
  const options = await choose(org, order, weight);
  const pick = courierKey ? options.find((o) => o.courier.key === courierKey) : options[0];
  if (!pick) throw fail(400, courierKey ? "This courier can't take this parcel (zone, weight, COD or keys)" : "No courier can take this parcel. Check Fulfilment → Couriers.");
  const cod = kind === "delivery" && order.paymentMethod === "COD" && !order.paid ? M.sub(order.total, order.paidAmount || 0) : 0;
  const shipment = await Shipment.create({ organizationId: org, orderId, orderNo: order.orderNo, courierKey: pick.courier.key, kind, weightKg: weight, cod, cost: pick.cost, items: items || [], pickupAt: pickupAt || null });
  try {
    const a = ADAPTERS[pick.courier.key];
    const parent = kind === "return" ? await Shipment.findOne({ organizationId: org, orderId, kind: "delivery", courierKey: pick.courier.key, providerId: { $ne: "" } }).sort({ createdAt: -1 }).lean() : null;
    const to = kind === "return" && !["manual", "sandbox"].includes(pick.courier.key) ? await returnAddressOf(org, order) : null;
    const r = kind === "return" ? await a.returnPickup(pick.courier, shipment, order, parent, to) : await a.create(pick.courier, shipment, order);
    Object.assign(shipment, { trackingNo: r.trackingNo || null, providerId: r.providerId || "", ...(r.byHand ? { failReason: r.byHand } : {}) });
    if (r.byHand) await notify(org, `Return pickup for #${order.orderNo}`, r.byHand, "fulfilment");
    await shipment.save();
  } catch (e) {
    shipment.status = "failed"; shipment.failReason = e.message;
    await shipment.save();
    throw e;
  }
  await event(org, shipment, "created", `Booked by ${by}`);
  if (kind === "delivery") {
    const orders = require("./orders");
    const fresh = async () => (await Order.findOne({ _id: orderId, organizationId: org }).lean()).status;
    if (["confirmed", "processing"].includes(await fresh())) await orders.changeStatus(org, orderId, "packed", { by, tell: false });
    if (await fresh() === "packed") await orders.changeStatus(org, orderId, items?.length ? "partially_fulfilled" : "shipped", { by, courierName: pick.courier.name, trackingNo: shipment.trackingNo, items });
  }
  return shipment.toObject();
}

async function event(org, shipment, status, note = "", eventId = null) {
  try { await TrackingEvent.create({ organizationId: org, shipmentId: shipment._id, status, note, at: new Date(), eventId: eventId ? String(eventId) : null }); return true; } catch (e) { if (e.code === 11000) return false; throw e; }
}

// A new state from a courier's webhook or our polling -> shipment -> order -> customer (FR-COM-DEL-02)
async function update(org, shipmentId, { status, note = "", eventId = null, collected = null }, by = "courier") {
  if (!STATES.includes(status)) throw fail(400, "Unknown parcel state");
  const s = await Shipment.findOne({ _id: shipmentId, organizationId: org });
  if (!s) throw fail(404, "Parcel not found");
  if (s.status === status) return s.toObject();
  if (!(await event(org, s, status, note, eventId))) return s.toObject(); // the same event again
  Object.assign(s, { status, lastEventAt: new Date(), ...(status === "failed" ? { failReason: note } : {}) });
  await s.save();
  const orders = require("./orders");
  const order = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
  if (s.kind === "delivery" && order) {
    if (status === "delivered" && ["shipped", "partially_fulfilled"].includes(order.status)) await orders.changeStatus(org, order._id, "delivered", { by, note: `${s.courierKey}: delivered` });
    if (status === "returned" && ["shipped", "partially_fulfilled"].includes(order.status)) await orders.changeStatus(org, order._id, "returned", { by, note: `${s.courierKey}: returned` });
    if (status === "failed") { await notify(org, `Delivery failed: #${order.orderNo}`, note || "Call the customer", "fulfilment"); await emit(org, "delivery.failed", { orderId: order._id, orderNo: order.orderNo, note }); }
  }
  if (s.kind === "return" && status === "delivered") await require("./returns").received(org, s.orderId, by);
  if (s.kind === "delivery" && order) {
    // the customer's record and the COD check (tracking.js) against what the order owed BEFORE this change (a delivered
    // COD order is booked as paid by orders.changeStatus), then WF-COM-022 tells the customer in their chat
    await require("./tracking").afterStatus(org, { order, status, collected, courier: s.courierKey }).catch((e) => console.warn("tracking:", e.message));
    await emit(org, "shipment.status_changed", { orderId: order._id, orderNo: order.orderNo, shipmentId: s._id, status, courier: s.courierKey, conversationId: order.conversationId || null }, { id: `ship:${s._id}:${status}` }).catch((e) => console.warn("shipment event:", e.message));
  }
  return s.toObject();
}

async function trackOne(org, id) {
  const s = await Shipment.findOne({ _id: id, organizationId: org }).lean();
  if (!s) throw fail(404, "Parcel not found");
  const c = await Courier.findOne({ organizationId: org, key: s.courierKey }).select("+credentials").lean();
  const r = c && (await ADAPTERS[s.courierKey].track(c, s));
  return r ? update(org, id, r, s.courierKey) : s;
}

// Every 30 minutes: ask the couriers about parcels on the way
async function pollAll() {
  // "failed" can be a parcel on hold that is delivered later, so booked ones are asked for two more weeks
  const rows = await runSystem(() => Shipment.find({ courierKey: { $nin: ["manual", "sandbox"] }, providerId: { $ne: "" }, $or: [{ status: { $in: ["created", "picked", "in_transit", "out_for_delivery", "returning"] } }, { status: "failed", lastEventAt: { $gt: new Date(Date.now() - 14 * 86400e3) } }] }).select("organizationId").limit(1000).lean());
  for (const s of rows) await runTenant(s.organizationId, () => trackOne(s.organizationId, s._id)).catch((e) => console.warn("track:", e.message));
  return rows.length;
}

async function cancel(org, id, by, { byHand: done = false } = {}) {
  const s = await Shipment.findOne({ _id: id, organizationId: org });
  if (!s) throw fail(404, "Parcel not found");
  if (!["created", "failed"].includes(s.status)) throw fail(400, "The parcel is already on the way");
  const c = await Courier.findOne({ organizationId: org, key: s.courierKey }).select("+credentials").lean();
  // a parcel that was never booked at the courier has nothing to cancel there
  const r = done || !s.providerId ? {} : await ADAPTERS[s.courierKey].cancel(c, s);
  if (r?.byHand) throw fail(409, r.byHand, "CONFIRM_BY_HAND");
  return update(org, id, { status: "cancelled", note: `Cancelled by ${by}` }, by);
}

// A4/A6 label to print
async function label(org, id) {
  const s = await Shipment.findOne({ _id: id, organizationId: org }).lean();
  if (!s) throw fail(404, "Parcel not found");
  const [o, shop, c] = await Promise.all([Order.findOne({ _id: s.orderId, organizationId: org }).lean(), Organization.findById(org).select("name phone").lean(), Courier.findOne({ organizationId: org, key: s.courierKey }).lean()]);
  const e = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
  return `<!doctype html><meta charset="utf-8"><title>${e(s.trackingNo)}</title><style>body{font-family:system-ui,"Noto Sans Bengali",sans-serif;width:380px;margin:16px auto;border:2px solid #000;padding:14px}h2{margin:0}.b{border-top:1px dashed #000;margin-top:10px;padding-top:10px}.t{font:700 24px monospace;letter-spacing:2px}@media print{button{display:none}}</style><button onclick="print()">Print</button>
<h2>${e(shop?.name)}</h2>${e(shop?.phone)}<div class="b"><b>${e(c?.name || s.courierKey)}</b><div class="t">${e(s.trackingNo)}</div>Order ${e(s.orderNo)} · ${s.weightKg} kg${s.kind === "return" ? " · RETURN" : ""}</div><div class="b"><b>${e(o?.customerName)}</b><br>${e(o?.phone)}<br>${e(o?.address)}${o?.district ? ", " + e(o.district) : ""}</div><div class="b">${o?.items.map((i) => `${e(i.name)} ${e(i.variantName)} × ${i.qty}`).join("<br>")}</div><div class="b"><b style="font-size:20px">COD: ৳${s.cod}</b></div>`;
}

module.exports = { assignOptimalCourier, rankCouriers, candidatesOf, assignmentContext, servesZone, courierKeyOf, PROVIDERS, returnAddressOf, returnPayload, ADAPTERS, STATES, ensure, list, save, choose, createShipment, update, trackOne, pollAll, cancel, label, addressProblems };
