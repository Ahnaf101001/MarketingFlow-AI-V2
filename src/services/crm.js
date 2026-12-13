// One customer record for both engines (SRS 9.13, FR-COM-CRM-01): leads, chats and orders meet here.
// Numbers (lifetime value, repeat, churn) are calculated by the database, never by the AI.
const { Customer, CustomerIdentity, Order, Conversation, Activity, Segment, FollowUp, ConsentRecord, Feedback, Pipeline, Cart, ReturnRequest, SupportTicket, Organization } = require("../models");
const { fail } = require("../lib/errors");
const { normalizePhone, isValidPhone, escapeRegex, DAY } = require("../lib/utils");
const M = require("../lib/money");
const { randomToken } = require("../lib/crypto");
const { emit } = require("../platform/events");

// Phone as +8801XXXXXXXXX (E.164). Bangladesh numbers are completed; others must come with their country code.
function e164(raw) {
  const bd = normalizePhone(raw);
  if (isValidPhone(bd)) return `+88${bd}`;
  const d = String(raw || "").replace(/[^\d+]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(d) ? d : null;
}
const cleanEmail = (e) => { const x = String(e || "").trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) ? x : null; };
const localPhone = (raw) => { const bd = normalizePhone(raw); return isValidPhone(bd) ? bd : e164(raw); };

// Names that are nearly the same ("Md. Rahim Uddin" / "Rahim uddin"): share of shared letter pairs
function similar(a, b) {
  const pairs = (s) => { const t = String(s || "").toLowerCase().replace(/\b(md|mr|mrs|ms|mohammad|muhammad|mst)\b\.?/g, "").replace(/[^\p{L}\p{M}\p{N}]/gu, ""); return Array.from({ length: Math.max(0, t.length - 1) }, (_, i) => t.slice(i, i + 2)); };
  const x = pairs(a), y = pairs(b);
  if (!x.length || !y.length) return 0;
  const left = [...y];
  const hit = x.filter((p) => { const i = left.indexOf(p); if (i < 0) return false; left.splice(i, 1); return true; }).length;
  return (2 * hit) / (x.length + y.length);
}

// Finds the person by channel id, phone or email, or makes a new record. data.touch is kept for attribution.
async function upsert(org, data) {
  const phone = data.phone ? localPhone(data.phone) : null;
  const email = cleanEmail(data.email);
  const ids = (data.identities || []).filter((i) => i.value);
  let c = null;
  for (const i of ids) {
    const row = await CustomerIdentity.findOne({ organizationId: org, kind: i.kind, value: String(i.value) }).lean();
    if (row) { c = await Customer.findOne({ _id: row.customerId, organizationId: org }); if (c) break; }
  }
  if (phone) {
    const byPhone = await Customer.findOne({ organizationId: org, phone });
    if (byPhone && c && byPhone._id !== c._id) c = await merge(org, byPhone._id, c._id, "same phone");
    else c = byPhone || c;
  }
  if (!c && email) c = await Customer.findOne({ organizationId: org, email, mergedInto: null });
  // the same name in the same district without any contact: only a hint, never merged by itself
  const isNew = !c;
  let created = false; // made just now with everything in it: nothing to update
  if (!c) {
    // everything known goes into the one insert (a new chat waited for an insert and then an update)
    const extra = {};
    for (const k of ["address", "district", "language"]) if (data[k]) extra[k] = data[k];
    if (data.touch) extra.touches = [{ ...data.touch, at: new Date() }];
    try { c = await Customer.create({ organizationId: org, name: String(data.name || "").slice(0, 100), phone, email, stage: data.stage || "lead", source: data.source || "", ...extra }); created = true; } catch (e) {
      if (e.code !== 11000) throw e;
      c = await Customer.findOne({ organizationId: org, phone }); // made by another request just now
    }
  }
  const set = {};
  if (data.name && (!c.name || c.name === "Customer" || c.name.startsWith("Customer "))) set.name = String(data.name).slice(0, 100);
  if (phone && !c.phone) set.phone = phone;
  if (email && !c.email) set.email = email;
  for (const k of ["address", "district", "language"]) if (data[k] && data[k] !== c[k]) set[k] = data[k];
  const update = { ...(Object.keys(set).length ? { $set: set } : {}), ...(data.touch ? { $push: { touches: { $each: [{ ...data.touch, at: new Date() }], $slice: -20 } } } : {}) };
  if (!created && Object.keys(update).length) c = await Customer.findOneAndUpdate({ _id: c._id, organizationId: org }, update, { new: true });
  // the channel ids and the "customer.created" event are independent writes: both at once
  await Promise.all([
    ...ids.map((i) => CustomerIdentity.updateOne({ organizationId: org, kind: i.kind, value: String(i.value) }, { $set: { customerId: c._id } }, { upsert: true })),
    isNew ? emit(org, "customer.created", { customerId: c._id, source: data.source }, { id: `customer:${c._id}` }) : null,
  ]);
  return c;
}

async function fromOrder(org, o) {
  const kind = String(o.psid || "").startsWith("web_") ? "web" : String(o.psid || "").startsWith("wa_") ? "whatsapp" : "psid";
  const c = await upsert(org, { name: o.name, phone: o.phone, address: o.address, district: o.district, source: o.source, identities: o.psid && !o.psid.startsWith("sim_") ? [{ kind, value: o.psid }] : [] });
  if (o.conversationId) await Conversation.updateOne({ _id: o.conversationId, organizationId: org }, { customerId: c._id }, { timestamps: false });
  return c;
}

// Two records of one person become one
async function merge(org, keepId, dropId, why = "", by = "system") {
  if (keepId === dropId) throw fail(400, "Choose two different customers");
  const [keep, drop] = await Promise.all([Customer.findOne({ _id: keepId, organizationId: org }), Customer.findOne({ _id: dropId, organizationId: org })]);
  if (!keep || !drop) throw fail(404, "Customer not found");
  const phone = drop.phone, extra = {};
  if (!keep.email && drop.email) extra.email = drop.email;
  if (!keep.name && drop.name) extra.name = drop.name;
  await Customer.updateOne({ _id: drop._id, organizationId: org }, { $set: { mergedInto: keep._id, phone: null } });
  if (!keep.phone && phone) extra.phone = phone;
  await Customer.updateOne({ _id: keep._id, organizationId: org }, { $set: extra, $addToSet: { tags: { $each: drop.tags || [] } }, $push: { touches: { $each: drop.touches || [] } } });
  for (const model of [CustomerIdentity, Conversation, Order, Activity, FollowUp, Cart, SupportTicket, ConsentRecord]) await model.updateMany({ organizationId: org, customerId: drop._id }, { customerId: keep._id }, { timestamps: false });
  await Activity.create({ organizationId: org, customerId: keep._id, kind: "merge", text: `Merged with ${drop.name || drop.phone || drop._id}${why ? ` (${why})` : ""}`, by });
  if (keep.phone || phone) await recount(org, keep.phone || phone);
  return Customer.findOne({ _id: keep._id, organizationId: org });
}

// Possible duplicates among ALL customers of the shop (a list for a person; merging keeps every touch).
// The database groups people by blocks (same email, same name block from lib/names.js), so nobody is left out;
// only people inside one block are compared. Two different phone numbers mean two people.
async function duplicates(org, threshold = null, { max = 100 } = {}) {
  const limit = threshold ?? (await Organization.findById(org).select("crm").lean())?.crm?.dedupThreshold ?? 0.82; // the shop decides how alike (FR-MKT-LEAD-03)
  const live = { organizationId: org, mergedInto: null };
  const pick = "name phone email district";
  const blocks = async (field) => (await Customer.aggregate([{ $match: { ...live, [field]: { $nin: [null, ""] } } }, ...(field === "nameKeys" ? [{ $unwind: "$nameKeys" }] : []), { $group: { _id: `$${field}`, ids: { $push: "$_id" }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $sort: { n: -1 } }, { $limit: 5000 }]).allowDiskUse(true)).map((g) => g.ids);
  const seen = new Set(), out = [], cache = new Map();
  const rows = async (ids) => { const miss = ids.filter((i) => !cache.has(i)); if (miss.length) for (const r of await Customer.find({ ...live, _id: { $in: miss } }).select(pick).lean()) cache.set(r._id, r); return ids.map((i) => cache.get(i)).filter(Boolean); };
  const add = (a, b, why, score) => { const k = [a._id, b._id].sort().join(); if (seen.has(k) || out.length >= max) return; seen.add(k); out.push({ a, b, why, ...(score ? { score } : {}) }); };
  for (const ids of await blocks("email")) { const l = await rows(ids.slice(0, 200)); for (let i = 1; i < l.length; i++) add(l[0], l[i], "same email"); }
  for (const ids of await blocks("nameKeys")) {
    if (out.length >= max) break;
    const l = await rows(ids.slice(0, 300));
    for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
      const a = l[i], b = l[j];
      if (a.phone && b.phone && a.phone !== b.phone) continue;
      const s = similar(a.name, b.name);
      if (s >= limit) add(a, b, a.district && a.district === b.district ? "similar name, same district" : "similar name", Math.round(s * 100));
    }
  }
  return out.sort((x, y) => (y.why === "same email") - (x.why === "same email") || (y.score || 0) - (x.score || 0));
}

/* ---------- numbers ---------- */
const PAID_STATES = ["delivered", "completed"];
async function recount(org, phone) {
  const c = await Customer.findOne({ organizationId: org, phone });
  if (!c) return null;
  const [a] = await Order.aggregate([{ $match: { organizationId: org, phone } }, { $group: { _id: null, n: { $sum: { $cond: [{ $ne: ["$status", "cancelled"] }, 1, 0] } }, spent: { $sum: { $cond: [{ $in: ["$status", PAID_STATES] }, { $subtract: ["$total", { $ifNull: ["$refundedAmount", 0] }] }, 0] } }, done: { $sum: { $cond: [{ $in: ["$status", PAID_STATES] }, 1, 0] } }, first: { $min: "$createdAt" }, last: { $max: "$createdAt" } } }]);
  const returns = await ReturnRequest.countDocuments({ organizationId: org, phone, status: { $ne: "rejected" } });
  const days = a?.last ? (Date.now() - a.last) / DAY : null;
  const gap = a?.n > 1 ? (a.last - a.first) / DAY / (a.n - 1) : 45; // their own rhythm
  const churn = days == null ? "" : days > Math.max(90, gap * 3) ? "high" : days > Math.max(45, gap * 1.8) ? "medium" : "low";
  const stage = a?.done > 1 ? "repeat" : a?.done === 1 ? "customer" : a?.n ? "buyer" : c.stage;
  return Customer.findOneAndUpdate({ _id: c._id, organizationId: org }, { orderCount: a?.n || 0, totalSpent: M.add(a?.spent || 0), firstOrderAt: a?.first || null, lastOrderAt: a?.last || null, returns, churnRisk: churn, stage, loyaltyPoints: Math.max(0, Math.floor((a?.spent || 0) / 100) - (c.loyaltyRedeemed || 0)) }, { new: true }).lean();
}
async function recountAll(org) {
  const phones = await Order.distinct("phone", { organizationId: org, updatedAt: { $gte: new Date(Date.now() - 2 * DAY) } });
  for (const p of phones) await recount(org, p);
  return phones.length;
}

/* ---------- segments ---------- */
// rules: [{ field, op, value }], all must be true. Only these fields, so no sensitive attribute can be used.
const FIELDS = ["repeatDue", "stage", "source", "tags", "district", "orderCount", "totalSpent", "lastOrderAt", "returns", "churnRisk", "score", "pipelineStage", "priceTier", "language", "loyaltyPoints", "firstOrderAt", "createdAt"];
const OPS = { eq: (v) => v, ne: (v) => ({ $ne: v }), gte: (v) => ({ $gte: v }), lte: (v) => ({ $lte: v }), in: (v) => ({ $in: [].concat(v) }) };
const DATES = ["lastOrderAt", "firstOrderAt", "createdAt"];
// How long one customer usually takes between two orders, in days (their own rhythm; null with fewer than two orders)
const rhythm = (c) => (c.orderCount > 1 && c.firstOrderAt && c.lastOrderAt ? (new Date(c.lastOrderAt) - new Date(c.firstOrderAt)) / DAY / (c.orderCount - 1) : null);
function segmentQuery(rules) {
  const and = [].concat(rules || []).map((r) => {
    if (!FIELDS.includes(r?.field)) throw fail(400, `Segments can't use "${r?.field}"`);
    // "time to buy again": the last order is longer ago than the customer's own rhythm × value (0.8 = a little before)
    if (r.field === "repeatDue") { const k = Math.max(0.1, Number(r.value) || 1); return { orderCount: { $gt: 1 }, $expr: { $gte: [{ $subtract: ["$$NOW", "$lastOrderAt"] }, { $multiply: [{ $divide: [{ $subtract: ["$lastOrderAt", "$firstOrderAt"] }, { $max: [1, { $subtract: ["$orderCount", 1] }] }] }, k] }] } }; }
    if (DATES.includes(r.field)) { const at = new Date(Date.now() - Number(r.value) * DAY); return { [r.field]: r.op === "older_than_days" ? { $lt: at, $ne: null } : { $gte: at } }; }
    if (!OPS[r.op]) throw fail(400, `Unknown comparison ${r.op}`);
    const v = ["orderCount", "totalSpent", "returns", "score", "loyaltyPoints"].includes(r.field) ? Number(r.value) : r.value;
    return { [r.field]: OPS[r.op](v) };
  });
  return and.length ? { $and: and } : {};
}
function matchesSegment(c, rules) {
  return (rules || []).every((r) => {
    const v = c[r.field];
    if (r.field === "repeatDue") { const gap = rhythm(c); return gap != null && (Date.now() - new Date(c.lastOrderAt)) / DAY >= gap * Math.max(0.1, Number(r.value) || 1); }
    if (DATES.includes(r.field)) { const age = v ? (Date.now() - new Date(v)) / DAY : Infinity; return r.op === "older_than_days" ? age > r.value && age < Infinity : age <= r.value; }
    if (Array.isArray(v)) return [].concat(r.value).some((x) => v.includes(x));
    if (r.op === "gte") return Number(v) >= Number(r.value);
    if (r.op === "lte") return Number(v) <= Number(r.value);
    if (r.op === "ne") return v !== r.value;
    if (r.op === "in") return [].concat(r.value).includes(v);
    return String(v) === String(r.value);
  });
}
const segmentMembers = (org, rules, limit = 1000) => Customer.find({ organizationId: org, mergedInto: null, ...segmentQuery(rules) }).limit(limit).lean();
async function refreshSegments(org) {
  for (const s of await Segment.find({ organizationId: org })) {
    s.count = await Customer.countDocuments({ organizationId: org, mergedInto: null, ...segmentQuery(s.rules) });
    s.refreshedAt = new Date();
    await s.save();
  }
}

/* ---------- consent ---------- */
async function setConsent(org, { customerId, address, channel, granted, source, basis }) {
  return ConsentRecord.create({ organizationId: org, customerId, address: String(address), channel, granted: !!granted, source: source || "", basis: basis || "", at: new Date() });
}
// The newest answer wins. Without one, marketing messages are not sent.
async function hasConsent(org, address, channel) {
  const c = await ConsentRecord.findOne({ organizationId: org, address: String(address), channel: { $in: [channel, "all"] } }).sort({ at: -1, createdAt: -1 }).lean();
  return !!c?.granted;
}
const OPT_OUT = /^(stop|unsubscribe|opt ?out|বন্ধ|আর মেসেজ (দিবেন|পাঠাবেন) না)\W*$/i;

/* ---------- the 360° page ---------- */
async function profile(org, id) {
  const c = await Customer.findOne({ _id: id, organizationId: org }).lean();
  if (!c) throw fail(404, "Customer not found");
  const [orders, conversations, activities, followUps, consents, identities, tickets] = await Promise.all([
    Order.find({ organizationId: org, $or: [{ customerId: id }, ...(c.phone ? [{ phone: c.phone }] : [])] }).select("orderNo status total createdAt items.name").sort({ createdAt: -1 }).limit(50).lean(),
    Conversation.find({ organizationId: org, customerId: id }).select("channel status lastMessage updatedAt summary").sort({ updatedAt: -1 }).limit(20).lean(),
    Activity.find({ organizationId: org, customerId: id }).sort({ createdAt: -1 }).limit(50).lean(),
    FollowUp.find({ organizationId: org, customerId: id }).sort({ dueAt: -1 }).limit(20).lean(),
    ConsentRecord.find({ organizationId: org, customerId: id }).sort({ at: -1 }).limit(20).lean(),
    CustomerIdentity.find({ organizationId: org, customerId: id }).lean(),
    SupportTicket.find({ organizationId: org, customerId: id }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  return { ...c, orders, conversations, activities, followUps, consents, identities, tickets };
}

async function list(org, { q, stage, tag, segment, page = 1 }) {
  const f = { organizationId: org, mergedInto: null };
  if (q) { const re = new RegExp(escapeRegex(q), "i"); f.$or = [{ name: re }, { phone: re }, { email: re }, { district: re }]; }
  if (stage) f.stage = stage;
  if (tag) f.tags = tag;
  if (segment) { const s = await Segment.findOne({ _id: segment, organizationId: org }).lean(); if (s) Object.assign(f, segmentQuery(s.rules)); }
  const [rows, total] = await Promise.all([Customer.find(f).sort({ updatedAt: -1 }).skip((page - 1) * 50).limit(50).lean(), Customer.countDocuments(f)]);
  return { rows, total, page, pages: Math.max(1, Math.ceil(total / 50)) };
}

async function moveStage(org, id, stage, by) {
  const p = await Pipeline.findOne({ organizationId: org, isDefault: true }).lean();
  if (p && !p.stages.includes(stage)) throw fail(400, "Unknown stage");
  const c = await Customer.findOneAndUpdate({ _id: id, organizationId: org }, { pipelineStage: stage }, { new: true }).lean();
  if (!c) throw fail(404, "Customer not found");
  await Activity.create({ organizationId: org, customerId: id, kind: "stage", text: `Moved to ${stage}`, by });
  await emit(org, "lead.stage", { customerId: id, stage });
  return c;
}

/* ---------- feedback ---------- */
async function askFeedback(org, { orderId = null, conversationId = null, customerId = null }) {
  if (orderId && (await Feedback.exists({ organizationId: org, orderId }))) return null;
  return Feedback.create({ organizationId: org, orderId, conversationId, customerId, token: randomToken(16), askedAt: new Date() });
}
async function answerFeedback(token, { rating, text }) {
  const f = await Feedback.findOne({ token: String(token) });
  if (!f) throw fail(404, "This link is not valid");
  if (f.answeredAt) throw fail(409, "Thank you, you already answered");
  const n = Number(rating);
  if (!(n >= 1 && n <= 5)) throw fail(400, "Choose 1 to 5");
  Object.assign(f, { rating: n, text: String(text || "").slice(0, 1000), answeredAt: new Date() });
  await f.save();
  if (f.customerId) await Customer.updateOne({ _id: f.customerId }, { csat: n });
  return f;
}

module.exports = { rhythm, e164, cleanEmail, similar, upsert, fromOrder, merge, duplicates, recount, recountAll, segmentQuery, matchesSegment, segmentMembers, refreshSegments, SEGMENT_FIELDS: FIELDS, setConsent, hasConsent, OPT_OUT, profile, list, moveStage, askFeedback, answerFeedback };
