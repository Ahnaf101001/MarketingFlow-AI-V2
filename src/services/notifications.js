// Dashboard alerts with a kind (Feature 4): an urgent order and a low-stock card. Each is a Notification saved in Atlas,
// kept to one live card per key (dedupeKey), and pushed to the open dashboards over Socket.IO (aisa/realtime.js reads
// the outbox row "notification.created" and sends it to the shop's room; the web and the worker are separate processes,
// so the outbox is the bridge). The plain bell (lib/notify.js) stays as it was.
const { Notification, AisaOutbox } = require("../models");
const { taka } = require("../lib/utils");

// Tells the open dashboards; never fails the caller
async function broadcast(org, n) {
  try {
    const realtime = require("../aisa/realtime");
    await AisaOutbox.create({ organizationId: org, eventType: "notification.created", aggregateType: "notification", aggregateId: n._id, payload: { kind: n.kind, priority: n.priority, title: n.title, message: n.message, view: n.view, data: n.data || null }, operationKey: `notif:${n._id}:${n.updatedAt ? new Date(n.updatedAt).getTime() : Date.now()}`, state: "sent", sequence: realtime.seq() });
  } catch (e) { if (e.code !== 11000) console.warn("realtime notify:", e.message); }
}

// One card per dedupeKey: a new one, or the unread one brought up to date. Returns { notification, created }.
async function upsertAlert(org, { dedupeKey, kind, priority = "normal", title, message = "", view = null, data = null, push = true }) {
  const set = { title, message: String(message).slice(0, 300), view, kind, priority, data, read: false }; // timestamps: true sets the dates
  let created = false, row;
  try {
    row = await Notification.findOneAndUpdate({ organizationId: org, dedupeKey }, { $set: set, $setOnInsert: { organizationId: org, dedupeKey } }, { upsert: true, new: true, includeResultMetadata: true });
    created = !row.lastErrorObject?.updatedExisting;
    row = row.value;
  } catch (e) {
    if (e.code !== 11000) throw e; // two at once: the other one made it
    row = await Notification.findOneAndUpdate({ organizationId: org, dedupeKey }, { $set: set }, { new: true });
  }
  await broadcast(org, row);
  if (created && push) {
    require("./push").pushToShop(org, { title, body: String(message).slice(0, 160), url: view ? `/#${view}` : "/" }).catch(() => 0);
    require("../platform/notifications").staffEmail(org, title, message, view).catch(() => 0);
  }
  return { notification: row.toObject ? row.toObject() : row, created };
}

// An urgent / express order: a high-priority card linking to the order and its courier. Once per order (a later call,
// e.g. after the courier was picked, only updates the same card).
async function urgentOrder(org, order) {
  const o = order.toObject?.() || order;
  if (o.priority !== "urgent" || o.suspected_fake) return null;
  const courier = o.assignedCourier || o.assignedRider || "";
  const why = o.urgency?.reason || (o.deliverySpeed === "express" ? "express delivery" : "urgent");
  const r = await upsertAlert(org, {
    dedupeKey: `urgent:${o._id}`, kind: "urgent_order", priority: "high",
    title: `⚡ Urgent order #${o.orderNo} · ${taka(o.total)}`,
    message: `${o.customerName || ""}${o.district ? `, ${o.district}` : ""}: ${why}${o.expressSurcharge ? ` · fast delivery +${taka(o.expressSurcharge)}` : ""}${courier ? ` · courier: ${courier}` : " · courier not picked yet"}`,
    view: `orders?open=${o._id}`,
    data: { orderId: o._id, orderNo: o.orderNo, courier, rider: o.assignedRider || "", deliverySpeed: o.deliverySpeed, surcharge: o.expressSurcharge || 0 },
  });
  return r;
}

// The cards the overview shows on top: unread urgent orders, and the low-stock card
async function dashboardAlerts(org) {
  const [urgent, low, ai] = await Promise.all([
    Notification.find({ organizationId: org, kind: "urgent_order", read: false }).sort({ updatedAt: -1 }).limit(10).lean(),
    Notification.findOne({ organizationId: org, kind: "low_stock", dedupeKey: "low_stock" }).lean(),
    // Order AI's order and stock alerts (section 9); its URGENT_ORDER is the ⚡ card above
    Notification.find({ organizationId: org, kind: { $in: ["order_alert", "stock_alert"] }, read: false, "data.type": { $ne: "URGENT_ORDER" } }).sort({ updatedAt: -1 }).limit(20).lean(),
  ]);
  const items = low?.data?.items || [];
  const orderAi = (ai || []).map((n) => ({ _id: n._id, title: n.title, message: n.message, view: n.view, level: n.data?.level || "", type: n.data?.type || "" }));
  return { urgent, orderAi, lowStock: items.length ? { count: items.length, items, updatedAt: low.updatedAt, read: low.read, id: low._id } : { count: 0, items: [] } };
}

module.exports = { upsertAlert, urgentOrder, dashboardAlerts, broadcast };
