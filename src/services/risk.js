// Order risk (SRS 9.12): a transparent, rule-weighted score with every reason listed. Nobody is called a fraudster:
// the score only decides whether a person looks at the order first.
const { RiskRule, RiskAssessment, Order, ReturnRequest, Payment, Customer } = require("../models");
const { fail } = require("../lib/errors");
const { addressKey } = require("../lib/places");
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
  if (decision === "release") await orders.tryRelease(org, r.orderId, user.name, `Risk review: released${note ? ` (${note})` : ""}`);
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

module.exports = { RULES, rulesOf, assess, review, analytics, levelOf, returnPatterns, sendVerification };
