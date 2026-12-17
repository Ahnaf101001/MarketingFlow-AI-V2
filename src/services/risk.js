// Order risk (SRS 9.12): a transparent, rule-weighted score with every reason listed. Nobody is called a fraudster:
// the score only decides whether a person looks at the order first.
const { RiskRule, RiskAssessment, Order, ReturnRequest, Payment, Customer } = require("../models");
const { fail } = require("../lib/errors");
const { addressKey, districtMismatch, findDistrict } = require("../lib/places");
const { isValidPhone } = require("../lib/utils");
const { audit } = require("../platform/audit");

const RULES = [
  { key: "duplicate", name: "Same products from the same phone in a short time", weight: 20, params: { hours: 48 } },
  { key: "frequency", name: "Many orders in one day", weight: 20, params: { orders: 4 } },
  { key: "same_address", name: "Other phones ordered to the same address", weight: 15, params: { phones: 3, days: 7 } },
  { key: "cod_cancelled", name: "Cancelled or returned cash-on-delivery orders before", weight: 25, params: { count: 2 } },
  { key: "returns", name: "Returns often", weight: 20, params: { count: 3, days: 90 } },
  { key: "high_value", name: "Much higher than this shop's usual order", weight: 15, params: { times: 4 } },
  { key: "new_high_cod", name: "First order, high value, cash on delivery", weight: 15, params: { over: 8000 } },
  { key: "payment_mismatch", name: "A payment for this customer did not match", weight: 25, params: {} },
  { key: "discount", name: "Unusually big discount", weight: 15, params: { percent: 40 } },
  { key: "address", name: "Address is short or the district is unknown", weight: 10, params: { letters: 15 } },
  { key: "contact", name: "Phone number looks made up", weight: 20, params: {} },
];
const LEVELS = [[75, "Critical"], [50, "High"], [25, "Medium"], [0, "Low"]];
const levelOf = (score) => LEVELS.find(([min]) => score >= min)[1];

async function rulesOf(org) {
  const saved = await RiskRule.find({ organizationId: org }).lean();
  return RULES.map((r) => ({ ...r, enabled: true, ...(saved.find((s) => s.key === r.key) || {}) }));
}

// Each rule answers with a reason (a fact), or nothing
const CHECKS = {
  duplicate: async (o, p) => {
    const hours = p.hours || 48;
    const key = (items) => items.map((i) => i.productId).sort().join();
    const rows = await Order.find({ organizationId: o.organizationId, phone: o.phone, _id: { $ne: o._id }, createdAt: { $gte: new Date(Date.now() - hours * 3600e3) }, status: { $ne: "cancelled" } }).select("orderNo items").lean();
    const same = rows.find((r) => key(r.items) === key(o.items));
    return same && `Same products as order #${same.orderNo} in the last ${hours} hours`;
  },
  frequency: async (o, p) => {
    const n = await Order.countDocuments({ organizationId: o.organizationId, phone: o.phone, createdAt: { $gte: new Date(Date.now() - 86400e3) } });
    return n >= (p.orders || 4) && `${n} orders from this phone in 24 hours`;
  },
  same_address: async (o, p) => {
    const key = addressKey(o.address);
    if (!key || key.length < 12) return null;
    const rows = await Order.find({ organizationId: o.organizationId, createdAt: { $gte: new Date(Date.now() - (p.days || 7) * 86400e3) } }).select("phone address").limit(2000).lean();
    const phones = new Set(rows.filter((r) => addressKey(r.address) === key).map((r) => r.phone));
    return phones.size >= (p.phones || 3) && `${phones.size} different phones ordered to this address in ${p.days || 7} days`;
  },
  cod_cancelled: async (o, p) => {
    if (o.paymentMethod !== "COD") return null;
    const n = await Order.countDocuments({ organizationId: o.organizationId, phone: o.phone, paymentMethod: "COD", status: { $in: ["cancelled", "returned"] } });
    return n >= (p.count || 2) && `${n} earlier cash-on-delivery orders were cancelled or returned`;
  },
  returns: async (o, p) => {
    const n = await ReturnRequest.countDocuments({ organizationId: o.organizationId, phone: o.phone, createdAt: { $gte: new Date(Date.now() - (p.days || 90) * 86400e3) } });
    return n >= (p.count || 3) && `${n} return requests in ${p.days || 90} days`;
  },
  high_value: async (o, p) => {
    const [a] = await Order.aggregate([{ $match: { organizationId: o.organizationId, status: { $in: ["delivered", "completed"] } } }, { $sort: { createdAt: -1 } }, { $limit: 200 }, { $group: { _id: null, avg: { $avg: "$total" }, n: { $sum: 1 } } }]);
    return a && a.n >= 10 && o.total > a.avg * (p.times || 4) && `Total ${o.total} is ${Math.round((o.total / a.avg) * 10) / 10}× the usual order (${Math.round(a.avg)})`;
  },
  new_high_cod: async (o, p) => {
    if (o.paymentMethod !== "COD" || o.total < (p.over || 8000)) return null;
    const before = await Order.exists({ organizationId: o.organizationId, phone: o.phone, _id: { $ne: o._id } });
    return !before && `First order from this phone, ${o.total} cash on delivery`;
  },
  payment_mismatch: async (o) => {
    const orders = await Order.find({ organizationId: o.organizationId, phone: o.phone }).select("_id").lean();
    const bad = await Payment.exists({ organizationId: o.organizationId, orderId: { $in: orders.map((x) => x._id) }, status: "mismatch" });
    return bad && "An earlier payment had a different amount than the order";
  },
  discount: async (o, p) => { const pct = o.subtotal ? Math.round((o.discount / o.subtotal) * 100) : 0; return pct >= (p.percent || 40) && `Discount is ${pct}% of the products`; },
  address: async (o, p) => (String(o.address).length < (p.letters || 15) || !o.district) && (o.district ? "The address is very short" : "The district is not known"),
  contact: async (o) => (!isValidPhone(o.phone) || /(\d)\1{6,}/.test(o.phone) || /0123456|1234567|9876543/.test(o.phone)) && "The phone number has an unusual pattern",
};

/* ---------- Fake-order guard (scoreOrderFraud) ----------
   A deterministic score 0-100 from facts about the order, worked out in code (never by an AI):
   LOW < 35 goes on by itself · MEDIUM 35-69 = requires_verification + a Risk Center review item ·
   HIGH 70-89 / FAKE >= 90 = suspected_fake, on hold, no courier until a person releases it. */
const BD_PHONE = /^(?:\+?88)?01[3-9]\d{8}$/;
const FRAUD_LEVELS = [[90, "FAKE"], [70, "HIGH"], [35, "MEDIUM"], [0, "LOW"]];
const fraudLevelOf = (score) => FRAUD_LEVELS.find(([min]) => score >= min)[1];
const PLACEHOLDER_NAME = /^(?:test(?:ing)?\d*|asdf\w*|qwer\w*|xyz|abc|abcd|aaa+|xxx+|zzz+|na|n\/a|none|nil|null|demo|fake|dummy|sample|customer|name|unknown|\.+|-+|\d+|টেস্ট|নাম)$/i;
const ADDRESS_HINT = /\d|house|home|road|rd\b|lane|block|sector|flat|floor|holding|para|bazar|bazaar|market|mor\b|more\b|near|opposite|beside|behind|school|mosque|masjid|college|hospital|station|stand|village|vill|post|upazila|thana|বাসা|বাড়ি|রোড|লেন|ব্লক|সেক্টর|ফ্ল্যাট|তলা|পাড়া|বাজার|মোড়|পাশে|কাছে|সামনে|মসজিদ|স্কুল|গ্রাম|থানা|উপজেলা/i;

function digitsOf(phone) { return String(phone || "").replace(/\D/g, "").replace(/^88(?=01)/, ""); }
function phoneProblem(phone) {
  const raw = String(phone || "").replace(/[\s-]/g, "");
  if (!BD_PHONE.test(raw)) return { points: 40, reason: "The phone number is not a valid Bangladeshi mobile number" };
  const d = digitsOf(raw), tail = d.slice(3);
  if (/(\d)\1{5,}/.test(tail) || new Set(tail).size <= 2 || /12345678|23456789|87654321|98765432|01234567/.test(d)) return { points: 35, reason: "The phone number looks made up (repeated or running digits)" };
  return null;
}
function nameProblem(name) {
  const n = String(name || "").trim();
  const words = n.toLowerCase().split(/\s+/).filter(Boolean);
  if (!n || PLACEHOLDER_NAME.test(n) || words.some((w) => /^(test|asdf|qwerty|fake|dummy)$/.test(w))) return { points: 30, reason: `The name "${n.slice(0, 30)}" looks like a placeholder` };
  if (/^[^\p{L}]+$/u.test(n) || /(.)\1{3,}/i.test(n)) return { points: 20, reason: "The name has no real letters or repeats one letter" };
  return null;
}
// Keyboard mash: long Latin words without vowels, "asdf"-rows, one letter many times
function gibberish(text) {
  const t = String(text || "").toLowerCase();
  if (/(asdf|qwer|zxcv|hjkl|sdfg|dfgh|jkjk|abcabc)/.test(t) || /([a-z])\1{3,}/.test(t)) return true;
  const latin = t.match(/[a-z]{5,}/g) || [];
  const noVowel = latin.filter((w) => !/[aeiouy]/.test(w));
  return latin.length > 0 && noVowel.length / latin.length >= 0.5;
}
function addressProblems2(address, district) {
  const a = String(address || "").trim(), out = [];
  if (gibberish(a)) out.push({ rule: "address_gibberish", points: 30, reason: "The address looks like random letters" });
  else if (a.length < 12) out.push({ rule: "address_short", points: 15, reason: "The address is very short" });
  if (!ADDRESS_HINT.test(a)) out.push({ rule: "address_landmark", points: 10, reason: "No house, road or landmark in the address" });
  const mismatch = districtMismatch(a, district);
  if (mismatch) out.push({ rule: "district_mismatch", points: 20, reason: mismatch });
  if (!district && !findDistrict(a)) out.push({ rule: "district_unknown", points: 5, reason: "The district is not known" });
  return out;
}

// Pure: the order + what the database knows -> { score, level, reasonFactors }. Tested without a database.
// ctx: { history: { returned, fakes, doorstep, flagged }, velocity: { psid, phone, ip }, vipThreshold, codVerified }
function fraudFactors(order, ctx = {}) {
  const f = [];
  const push = (rule, points, reason) => f.push({ rule, points, reason });
  const ph = phoneProblem(order.phone);
  if (ph) push(ph.points === 40 ? "phone_invalid" : "phone_dummy", ph.points, ph.reason);
  const nm = nameProblem(order.customerName);
  if (nm) push("name_placeholder", nm.points, nm.reason);
  if (order.fulfilment?.mode !== "pickup" && order.fulfilment?.mode !== "digital") for (const x of addressProblems2(order.address, order.district)) push(x.rule, x.points, x.reason);
  const h = ctx.history || {};
  const bad = (h.fakes || 0) + (h.doorstep || 0);
  if (bad) push("history_fake", Math.min(45, 25 * bad), `${bad} earlier order(s) from this phone were fake or refused at the door`);
  if (h.returned) push("history_rto", Math.min(30, 12 * h.returned), `${h.returned} earlier parcel(s) to this phone came back (RTO)`);
  if (h.flagged) push("customer_flagged", 30, "The customer is marked as fake / blacklisted in the CRM");
  const v = ctx.velocity || {};
  const burst = Math.max(v.psid || 0, v.phone || 0, v.ip || 0);
  if (burst >= 5) push("velocity", 40, `${burst} orders from the same chat / phone / connection in the last hour`);
  else if (burst >= 3) push("velocity", 25, `${burst} orders from the same chat / phone / connection in the last hour`);
  const vip = Number(ctx.vipThreshold) || 0;
  if (vip && order.paymentMethod === "COD" && !order.paid && !(order.codVerified || ctx.codVerified) && Number(order.total) >= vip) push("cod_unverified_high", 20, `Cash on delivery of ${order.total} (at or above ${vip}) and the customer is not verified`);
  const score = Math.min(100, f.reduce((s, x) => s + x.points, 0));
  return { score, level: fraudLevelOf(score), reasonFactors: f };
}

// What the database knows about this phone / chat / connection
async function fraudContext(org, order, { ip = "" } = {}) {
  const phone = order.phone, hour = new Date(Date.now() - 3600e3), not = { $ne: order._id };
  const [returned, fakes, doorstep, customer, byPhone, byPsid, byIp, o] = await Promise.all([
    phone ? Order.countDocuments({ organizationId: org, phone, _id: not, status: "returned" }) : 0,
    phone ? Order.countDocuments({ organizationId: org, phone, _id: not, suspected_fake: true, status: "cancelled" }) : 0,
    phone ? Order.countDocuments({ organizationId: org, phone, _id: not, status: "cancelled", "history.note": /doorstep|refused|rejected at|fake|ফেক|নেয়নি|রিসিভ করেনি/i }) : 0,
    phone ? Customer.findOne({ organizationId: org, phone }).select("tags").lean() : null,
    phone ? Order.countDocuments({ organizationId: org, phone, createdAt: { $gte: hour } }) : 0,
    order.psid ? Order.countDocuments({ organizationId: org, psid: order.psid, createdAt: { $gte: hour } }) : 0,
    ip ? Order.countDocuments({ organizationId: org, clientIp: ip, createdAt: { $gte: hour } }) : 0,
    require("../models").Organization.findById(org).select("commerce").lean(),
  ]);
  const flagged = (customer?.tags || []).some((t) => /fake|fraud|blacklist|black list|scam/i.test(t));
  const vipThreshold = Number(o?.commerce?.vipThreshold) || Number(o?.commerce?.highValueOver) || 20000;
  return { history: { returned, fakes, doorstep, flagged }, velocity: { phone: byPhone, psid: byPsid, ip: byIp }, vipThreshold };
}

async function scoreOrderFraud(org, order, opts = {}) {
  const o = order.toObject?.() || order;
  return fraudFactors(o, await fraudContext(org, o, opts));
}

// Writes the outcome on the order (a mongoose document) and the Risk Center. Returns the fraud result.
async function applyFraud(org, order, result, { assessmentId = null } = {}) {
  order.fraud = { score: result.score, level: result.level, reasonFactors: result.reasonFactors, screenedAt: new Date() };
  order.reasonFactors = result.reasonFactors.map((f) => f.reason);
  if (result.level === "LOW") return result;
  const status = result.level === "MEDIUM" ? "verify" : "needs_review";
  const factors = result.reasonFactors.map((f) => ({ rule: `fraud.${f.rule}`, name: "Fake-order guard", points: f.points, reason: f.reason }));
  const existing = assessmentId && (await RiskAssessment.findOne({ _id: assessmentId, organizationId: org }));
  let row = existing;
  if (existing) {
    const keep = (existing.factors || []).filter((x) => !String(x.rule).startsWith("fraud."));
    Object.assign(existing, { factors: [...keep, ...factors], score: Math.max(existing.score, result.score), level: result.level === "MEDIUM" ? (existing.level === "Low" ? "Medium" : existing.level) : "Critical", status: existing.status === "needs_review" ? "needs_review" : status });
    await existing.save();
  } else {
    row = await RiskAssessment.create({ organizationId: org, orderId: order._id, orderNo: order.orderNo, phone: order.phone, score: result.score, level: result.level === "MEDIUM" ? "Medium" : "Critical", factors, status });
  }
  order.fraud.assessmentId = row._id;
  if (result.level === "MEDIUM") order.requires_verification = true;
  else { order.suspected_fake = true; order.requires_verification = true; }
  return result;
}
// A person released the order in the Risk Center: it may go to a courier now
const fraudBlocks = (order) => !!order?.suspected_fake && !order?.fraud?.releasedAt;

async function assess(org, order) {
  const factors = [];
  for (const r of await rulesOf(org)) {
    if (!r.enabled || !CHECKS[r.key]) continue;
    const reason = await CHECKS[r.key]({ ...(order.toObject?.() || order), organizationId: org }, r.params || {});
    if (reason) factors.push({ rule: r.key, name: r.name, points: r.weight, reason });
  }
  const score = Math.min(100, factors.reduce((s, f) => s + f.points, 0));
  const level = levelOf(score);
  return RiskAssessment.create({ organizationId: org, orderId: order._id, orderNo: order.orderNo, phone: order.phone, score, level, factors, status: ["High", "Critical"].includes(level) ? "needs_review" : level === "Medium" ? "verify" : "scored" });
}

// A reviewer decides: release (the order goes on), hold (stays), verify (ask the customer, in neutral words)
async function review(org, id, { decision, note = "", user }) {
  if (!["release", "hold", "verify", "reject"].includes(decision)) throw fail(400, "Choose release, hold, verify or reject");
  const r = await RiskAssessment.findOne({ _id: id, organizationId: org });
  if (!r) throw fail(404, "Assessment not found");
  if (decision !== "release" && !note.trim()) throw fail(400, "Write a note");
  Object.assign(r, { decision, note, reviewer: user.name, reviewedAt: new Date(), status: decision === "verify" ? "verify" : "reviewed" });
  await r.save();
  await audit(org, `risk.${decision}`, { entity: "Order", entityId: r.orderId, summary: `#${r.orderNo} score ${r.score} ${r.level}`, actor: user });
  const orders = require("./orders");
  if (decision === "release") {
    await Order.updateOne({ _id: r.orderId, organizationId: org }, { $set: { suspected_fake: false, requires_verification: false, "fraud.releasedAt": new Date(), "fraud.releasedBy": user.name } });
    await orders.tryRelease(org, r.orderId, user.name, `Risk review: released${note ? ` (${note})` : ""}`);
  }
  if (decision === "reject") await orders.changeStatus(org, r.orderId, "cancelled", { by: user.name, note: `Risk review: ${note}`, tell: false });
  if (decision === "verify") await sendVerification(org, r.orderId);
  return r.toObject();
}

// Neutral words, always (FR-COM-RSK-02)
async function sendVerification(org, orderId) {
  const { Conversation } = require("../models");
  const messenger = require("./messenger");
  const order = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  const conv = order?.conversationId && (await Conversation.findOne({ _id: order.conversationId, organizationId: org }));
  if (!conv || !messenger.canReply(conv)) return { sent: false };
  await messenger.reply(org, conv, "agent", `আপনার অর্ডার #${order.orderNo} নিশ্চিত করার জন্য অনুগ্রহ করে আপনার ফোন নম্বর ও ঠিকানা আরেকবার মিলিয়ে দেখুন:\n📞 ${order.phone}\n📍 ${order.address}\nঠিক থাকলে "ঠিক আছে" লিখুন 🙏`);
  await conv.save();
  return { sent: true };
}

async function analytics(org, days = 30) {
  const since = new Date(Date.now() - days * 86400e3);
  const [levels, factors] = await Promise.all([
    RiskAssessment.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since } } }, { $group: { _id: "$level", n: { $sum: 1 }, avg: { $avg: "$score" } } }]),
    RiskAssessment.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since } } }, { $unwind: "$factors" }, { $group: { _id: "$factors.rule", name: { $first: "$factors.name" }, n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
  ]);
  const decided = await RiskAssessment.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since }, decision: { $ne: "" } } }, { $group: { _id: "$decision", n: { $sum: 1 } } }]);
  return { levels, factors, decisions: decided };
}

// Customers whose returns look unusual (return abuse): a list for people, with reasons
async function returnPatterns(org) {
  return Customer.find({ organizationId: org, returns: { $gte: 3 } }).select("name phone orderCount returns").sort({ returns: -1 }).limit(50).lean();
}

module.exports = { RULES, rulesOf, assess, review, analytics, levelOf, returnPatterns, sendVerification, scoreOrderFraud, fraudFactors, fraudContext, applyFraud, fraudBlocks, fraudLevelOf, phoneProblem, nameProblem, gibberish, BD_PHONE };
