// Operations in one view: how fast parcels arrive, how many come back, how fast customers get an answer. Counted by the database.
const { Order, Shipment, ReturnRequest, AgentAssignment, SupportTicket, Courier, Conversation } = require("../models");
const { ratio } = require("./metrics2");

const HOUR = 3600e3;
const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const round = (n, d = 1) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);
const middle = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

// branch = the person's branches ({} = all)
async function dashboard(org, { days = 30, branch = {} } = {}) {
  const now = Date.now(), from = new Date(now - days * 86400e3), own = { organizationId: org, ...branch };
  const [orders, shipments, returns, couriers, answers, tickets, waiting] = await Promise.all([
    Order.find({ ...own, deliveredAt: { $gte: from } }).select("createdAt deliveredAt history status").limit(20000).lean(),
    Shipment.find({ ...own, createdAt: { $gte: from } }).select("courierKey status kind cost createdAt lastEventAt orderId").limit(20000).lean(),
    ReturnRequest.find({ ...own, createdAt: { $gte: from } }).select("status reason kind disputed createdAt inspectedAt").limit(20000).lean(),
    Courier.find({ organizationId: org }).select("key name slaDays").lean(),
    // answers and tickets belong to the whole shop
    AgentAssignment.find({ organizationId: org, createdAt: { $gte: from } }).select("assignedAt firstReplyAt breached slaDueAt department").limit(20000).lean(),
    SupportTicket.find({ organizationId: org, createdAt: { $gte: from } }).select("status dueAt resolvedAt createdAt firstResponseAt").limit(20000).lean(),
    Conversation.countDocuments({ organizationId: org, status: { $ne: "closed" }, channel: { $ne: "Simulator" }, slaDueAt: { $lt: new Date(now), $ne: null } }),
  ]);
  const at = (o, status) => { const h = (o.history || []).find((x) => x.status === status); return h?.at || h?.createdAt || null; };
  const hours = (a, b) => (a && b ? (new Date(b) - new Date(a)) / HOUR : null);
  const real = (list) => list.filter((x) => x != null && x >= 0);
  const toDoor = real(orders.map((o) => hours(at(o, "shipped") || at(o, "partially_fulfilled") || o.createdAt, o.deliveredAt)));
  const toConfirm = real(orders.map((o) => hours(o.createdAt, at(o, "confirmed"))));
  const toShip = real(orders.map((o) => hours(at(o, "confirmed"), at(o, "shipped"))));
  const sent = shipments.filter((s) => s.kind === "delivery" && s.status !== "cancelled"), done = sent.filter((s) => s.status === "delivered");
  const sla = (key) => couriers.find((c) => c.key === key)?.slaDays || 3;
  const onTime = done.filter((s) => s.lastEventAt && (new Date(s.lastEventAt) - new Date(s.createdAt)) / 86400e3 <= sla(s.courierKey));
  const byCourier = [...new Set(sent.map((s) => s.courierKey))].map((key) => {
    const mine = sent.filter((s) => s.courierKey === key), ok = mine.filter((s) => s.status === "delivered");
    return { key, name: couriers.find((c) => c.key === key)?.name || key, parcels: mine.length, delivered: ok.length, failed: mine.filter((s) => ["failed", "returned", "returning"].includes(s.status)).length, days: round(avg(ok.filter((s) => s.lastEventAt).map((s) => (new Date(s.lastEventAt) - new Date(s.createdAt)) / 86400e3))), slaDays: sla(key), onTime: ratio(onTime.filter((s) => s.courierKey === key).length * 100, ok.length, 1) };
  }).sort((a, b) => b.parcels - a.parcels);
  const first = real(answers.map((a) => hours(a.assignedAt, a.firstReplyAt))).map((h) => h * 60);
  const solved = real(tickets.map((x) => hours(x.createdAt, x.resolvedAt)));
  const late = tickets.filter((x) => x.dueAt && (x.resolvedAt ? new Date(x.resolvedAt) > new Date(x.dueAt) : ["open", "in_progress"].includes(x.status) && new Date(x.dueAt) < now));
  const reasons = new Map();
  for (const r of returns) { const k = String(r.reason || "–").slice(0, 60); reasons.set(k, (reasons.get(k) || 0) + 1); }
  return {
    days,
    delivery: { delivered: orders.length, avgHours: round(avg(toDoor)), medianHours: round(middle(toDoor)), confirmHours: round(avg(toConfirm)), packHours: round(avg(toShip)), onTimeRate: ratio(onTime.length * 100, done.length, 1), failedRate: ratio(sent.filter((s) => ["failed", "returned", "returning"].includes(s.status)).length * 100, sent.length, 1), underway: sent.filter((s) => ["created", "picked", "in_transit", "out_for_delivery"].includes(s.status)).length, cost: round(sent.reduce((n, s) => n + (s.cost || 0), 0), 2), byCourier },
    returns: { requests: returns.length, rate: ratio(returns.filter((r) => r.status !== "rejected").length * 100, orders.length, 1), open: returns.filter((r) => ["requested", "approved", "pickup", "received", "inspected"].includes(r.status)).length, disputed: returns.filter((r) => r.disputed).length, inspectHours: round(avg(real(returns.map((r) => hours(r.createdAt, r.inspectedAt))))), reasons: [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n).slice(0, 8) },
    sla: { answers: answers.length, firstReplyMin: round(avg(first)), medianMin: round(middle(first)), breachRate: ratio(answers.filter((a) => a.breached || (!a.firstReplyAt && a.slaDueAt && new Date(a.slaDueAt) < now)).length * 100, answers.length, 1), waitingNow: waiting, tickets: tickets.length, openTickets: tickets.filter((x) => ["open", "in_progress"].includes(x.status)).length, solveHours: round(avg(solved)), lateRate: ratio(late.length * 100, tickets.length, 1) },
  };
}

module.exports = { dashboard };
