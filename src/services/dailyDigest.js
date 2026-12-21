// Daily business digest (21 Dec). Once a day (WF-COM-021 in n8n's Zone 5, or the BullMQ timer when n8n is down) the
// shop's yesterday in numbers, all counted in code from Atlas:
//   orders, confirmed revenue, pending COD (with couriers, cash not in yet), urgent / fast-delivery orders, fake orders
//   blocked, low-stock products, AI containment (chats the AI finished without a person), abandoned carts recovered.
// Saved as DailyDigest (one per shop per day: a second run that day changes nothing), shown on the Overview
// (GET /api/digest), and sent as one in-app card + staff email (services/notifications.upsertAlert: push + email once).
const { DailyDigest, Order, Conversation, Product, Organization, RecoveryAttempt } = require("../models");
const time = require("../lib/time");
const { taka } = require("../lib/utils");
const { runTenant, runSystem } = require("../lib/tenant");

const CONFIRMED = ["confirmed", "processing", "packed", "shipped", "partially_fulfilled", "delivered", "completed"];
const round = (x) => Math.round((Number(x) || 0) * 100) / 100;

// The numbers of one day (the shop's own calendar day, its time zone)
async function build(org, day = null) {
  const shop = await Organization.findById(org).select("name timezone").lean();
  const tz = shop?.timezone || "Asia/Dhaka";
  const d = day || time.addDays(time.today(tz), -1);
  const from = time.midnight(d, tz), to = time.midnight(time.addDays(d, 1), tz);
  const inDay = { $gte: from, $lt: to };
  const [orders, chats, handed, products, recovered] = await Promise.all([
    Order.find({ organizationId: org, createdAt: inDay }).select("status total priority deliverySpeed suspected_fake source").lean(),
    Conversation.countDocuments({ organizationId: org, lastCustomerAt: inDay, channel: { $ne: "Simulator" } }),
    Conversation.countDocuments({ organizationId: org, lastCustomerAt: inDay, channel: { $ne: "Simulator" }, $or: [{ status: "needs_human" }, { aiPaused: true }] }),
    Product.find({ organizationId: org, archived: { $ne: true }, alwaysAvailable: { $ne: true } }).select("name lowStockAt variants.available").lean(),
    RecoveryAttempt.find({ organizationId: org, recoveredAt: inDay, status: "recovered" }).select("recoveredTotal").lean(),
  ]);
  const confirmed = orders.filter((o) => CONFIRMED.includes(o.status));
  const low = products.map((p) => ({ name: p.name, available: (p.variants || []).reduce((s, v) => s + Math.max(0, v.available || 0), 0), at: p.lowStockAt ?? 5 })).filter((p) => p.available <= p.at).sort((a, b) => a.available - b.available);
  const cod = await require("./tracking").pendingCod(org);
  return {
    day: d, shop: shop?.name || "",
    orders: orders.length,
    confirmedOrders: confirmed.length,
    confirmedRevenue: round(confirmed.reduce((s, o) => s + (o.total || 0), 0)),
    pendingCod: cod.amount, pendingCodOrders: cod.orders,
    urgent: orders.filter((o) => o.priority === "urgent" || o.deliverySpeed === "express").length,
    fakesBlocked: orders.filter((o) => o.suspected_fake).length,
    aiOrders: orders.filter((o) => o.source === "ai_chat").length,
    lowStock: low.length, lowStockItems: low.slice(0, 8).map((p) => ({ name: p.name, available: p.available })),
    chats, handedToPerson: handed,
    containment: chats ? Math.round(((chats - handed) / chats) * 1000) / 10 : null,
    recovered: recovered.length, recoveredRevenue: round(recovered.reduce((s, r) => s + (r.recoveredTotal || 0), 0)),
  };
}

const lines = (x) => [
  `🧾 Orders: ${x.orders} (${x.confirmedOrders} confirmed · ${x.aiOrders} by the AI)`,
  `💰 Confirmed revenue: ${taka(x.confirmedRevenue)}`,
  `🚚 Pending COD: ${taka(x.pendingCod)} in ${x.pendingCodOrders} parcel${x.pendingCodOrders === 1 ? "" : "s"}`,
  `⚡ Urgent / fast delivery: ${x.urgent}`,
  `🛡️ Fake orders blocked: ${x.fakesBlocked}`,
  `📦 Low stock: ${x.lowStock}${x.lowStockItems.length ? ` (${x.lowStockItems.slice(0, 3).map((p) => `${p.name}: ${p.available}`).join(", ")})` : ""}`,
  `🤖 AI containment: ${x.containment === null ? "no chats" : `${x.containment}% of ${x.chats} chats`}`,
  `🛒 Carts recovered: ${x.recovered}${x.recoveredRevenue ? ` (${taka(x.recoveredRevenue)})` : ""}`,
];
const text = (x) => lines(x).join("\n");

// Build, keep and send once per day -> { digest, sent }
async function run(org, { day = null, send = true } = {}) {
  const data = await build(org, day);
  const row = await DailyDigest.findOneAndUpdate({ organizationId: org, day: data.day }, { $set: { data }, $setOnInsert: { organizationId: org, day: data.day } }, { upsert: true, new: true }).lean();
  let sent = false;
  const quiet = !data.orders && !data.chats && !data.pendingCodOrders; // a day with nothing: kept for the Overview, no email
  if (send && !quiet && !row.sentAt) {
    const claimed = await DailyDigest.updateOne({ _id: row._id, organizationId: org, sentAt: null }, { sentAt: new Date() });
    if (claimed.modifiedCount) {
      // one card a day (in-app, Socket.IO, push, staff email)
      await require("./notifications").upsertAlert(org, { dedupeKey: `digest:${data.day}`, kind: "daily_digest", priority: "normal", title: `📊 Daily digest · ${data.day}`, message: lines(data).slice(0, 4).join(" · "), view: "overview", data });
      sent = true;
    }
  }
  return { digest: { ...row, data }, sent, quiet, text: text(data) };
}

async function latest(org) {
  const row = await DailyDigest.findOne({ organizationId: org }).sort({ day: -1 }).lean();
  return row ? { day: row.day, sentAt: row.sentAt, data: row.data, text: text(row.data) } : null;
}

// The BullMQ timer (every hour; each shop once a day after 08:00 in its own time zone)
async function runAll() {
  const shops = await runSystem(() => Organization.find({ suspended: { $ne: true } }).select("_id timezone").lean());
  let sent = 0;
  for (const s of shops) {
    const tz = s.timezone || "Asia/Dhaka";
    if (time.hour(new Date(), tz) < 8) continue;
    const day = time.addDays(time.today(tz), -1);
    if (await runTenant(String(s._id), () => DailyDigest.exists({ organizationId: String(s._id), day, sentAt: { $ne: null } }))) continue;
    if ((await runTenant(String(s._id), () => run(String(s._id), { day })).catch((e) => { console.warn("digest:", e.message); return {}; })).sent) sent++;
  }
  return sent;
}

module.exports = { build, run, latest, runAll, text, lines };
