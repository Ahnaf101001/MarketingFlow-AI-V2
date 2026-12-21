// Live courier sync, COD reconciliation and the public tracking page (21 Dec).
//
// 1. A courier's webhook (Pathao, Steadfast, RedX, or our generic format) is read into one parcel state
//    (normalizeCourierEvent), then couriers.update moves the parcel and the order (delivered / returned) and emits
//    "shipment.status_changed". WF-COM-022 (n8n, or here when n8n is down) runs "shipment.status_update": the customer
//    gets one message per state in their chat (Picked up, In transit, Out for delivery, Returning; Delivered and
//    Returned come from orders.changeStatus's own status message),
//    claimed on the order so a webhook sent twice and the 30-minute poll never send it twice.
// 2. Delivered / returned recount the customer (crm.recount: orders, returns, loyalty); the fake-order guard reads the
//    returned orders of a phone (risk.js history_rto), so a parcel that came back raises the next order's risk.
// 3. COD: the amount the courier says it collected is checked against what the order still owes; a difference raises
//    a "COD mismatch" card for a person.
// 4. /track/<order no.>: status, timeline and items for anyone who knows the order number AND the last 4 digits of the
//    phone. No name, phone, address or price on the page.
const { Order, Shipment, TrackingEvent, Organization, Conversation } = require("../models");
const { PUBLIC_BASE_URL } = require("../config");
const { taka } = require("../lib/utils");

/* ---------- courier webhooks -> one state ---------- */
const MAP = {
  created: ["pickup_requested", "assigned_for_pickup", "pickup-pending", "pickup_pending", "created", "booked"],
  picked: ["picked", "picked-up", "picked_up", "pickup", "order.picked"],
  in_transit: ["at_the_sorting_hub", "in_transit", "in-transit", "received_at_last_mile_hub", "ready-for-delivery", "agent-area-change", "pending", "in_review", "order.in_transit", "order.at_the_sorting_hub", "order.received_at_last_mile_hub"],
  out_for_delivery: ["assigned_for_delivery", "delivery-in-progress", "out_for_delivery", "out-for-delivery", "on_the_way_to_delivery", "order.assigned_for_delivery", "order.out_for_delivery"],
  delivered: ["delivered", "delivered_approval_pending", "order.delivered"],
  partial: ["partial_delivery", "partial_delivered", "partial_delivered_approval_pending", "order.partial_delivery"],
  failed: ["delivery_failed", "hold", "on_hold", "agent-hold", "pickup_failed", "order.delivery_failed", "order.on_hold"],
  returning: ["return", "agent-returning", "cancelled", "cancelled_approval_pending", "returning", "order.returned_to_hub", "order.return"],
  returned: ["returned", "paid_return", "returned_to_merchant", "order.paid_return", "order.returned"],
  cancelled: ["pickup_cancelled", "order.pickup_cancelled"],
};
const LOOKUP = Object.fromEntries(Object.entries(MAP).flatMap(([state, words]) => words.map((w) => [w, state])));
const key = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, "_");

// -> { trackingNo, status, note, eventId, collected } (status null = a word we don't know: kept as a note only)
function normalizeCourierEvent(courier, body = {}) {
  const b = body || {};
  const trackingNo = String(b.trackingNo || b.tracking_code || b.tracking_number || b.tracking_id || b.consignment_id || b.consignmentId || "").trim();
  const raw = b.order_status || b.event || b.status || b.delivery_status || "";
  const status = LOOKUP[key(raw)] || LOOKUP[key(raw).replace(/-/g, "_")] || null;
  const note = String(b.note || b.tracking_message || b.message_en || b.reason || b.order_status_slug || raw || "").slice(0, 300);
  const collected = [b.collected_amount, b.cod_amount, b.cash_collection_amount, b.collectedAmount].map(Number).find((x) => Number.isFinite(x) && x >= 0);
  const at = b.updated_at || b.timestamp || b.time || null;
  const eventId = b.eventId || b.event_id || (trackingNo && raw ? `${courier}:${trackingNo}:${key(raw)}:${at || ""}` : null);
  return { trackingNo, status, raw: String(raw), note, eventId, collected: collected ?? null };
}

/* ---------- the customer's message for each state ---------- */
// delivered / returned: orders.changeStatus already tells the customer (its own status message), so not twice
const TOLD = ["picked", "in_transit", "out_for_delivery", "partial", "returning"];
const L = (lang) => (["bn", "banglish", "en"].includes(lang) ? lang : "bn");
function statusText(state, order, lang, link = "") {
  const no = order.orderNo, l = L(lang);
  const t = {
    picked: { bn: `📦 আপনার অর্ডার #${no} কুরিয়ার নিয়ে গেছে।`, banglish: `📦 Apnar order #${no} courier niye geche.`, en: `📦 Your order #${no} was picked up by the courier.` },
    in_transit: { bn: `🚚 আপনার অর্ডার #${no} পথে আছে।`, banglish: `🚚 Apnar order #${no} pothe ache.`, en: `🚚 Your order #${no} is on its way.` },
    out_for_delivery: { bn: `🛵 আপনার অর্ডার #${no} আজ ডেলিভারির জন্য বের হয়েছে। ফোনটি কাছে রাখুন${order.paymentMethod === "COD" && order.total ? `, ক্যাশ অন ডেলিভারি ${taka(Math.max(0, order.total - (order.paidAmount || 0)))}` : ""} 🙏`, banglish: `🛵 Apnar order #${no} aj delivery er jonno ber hoyeche. Phone ta kache rakhun${order.paymentMethod === "COD" && order.total ? `, cash on delivery ${taka(Math.max(0, order.total - (order.paidAmount || 0)))}` : ""} 🙏`, en: `🛵 Your order #${no} is out for delivery today. Please keep your phone close${order.paymentMethod === "COD" && order.total ? `; cash on delivery ${taka(Math.max(0, order.total - (order.paidAmount || 0)))}` : ""} 🙏` },
    delivered: { bn: `✅ আপনার অর্ডার #${no} ডেলিভারি হয়েছে। আমাদের সাথে থাকার জন্য ধন্যবাদ 🙏`, banglish: `✅ Apnar order #${no} delivery hoyeche. Amader sathe thakar jonno dhonnobad 🙏`, en: `✅ Your order #${no} was delivered. Thank you for shopping with us 🙏` },
    partial: { bn: `✅ আপনার অর্ডার #${no} এর একটি অংশ ডেলিভারি হয়েছে। বাকিটা নিয়ে আমাদের টিম যোগাযোগ করবে 🙏`, banglish: `✅ Apnar order #${no} er ekta ongsho delivery hoyeche. Bakita niye amader team jogajog korbe 🙏`, en: `✅ Part of your order #${no} was delivered. Our team will contact you about the rest 🙏` },
    returning: { bn: `ℹ️ আপনার অর্ডার #${no} ডেলিভারি করা যায়নি, পার্সেলটি আমাদের কাছে ফেরত আসছে। এখনো নিতে চাইলে এখানে লিখুন 🙏`, banglish: `ℹ️ Apnar order #${no} delivery kora jayni, parcel ta amader kache ferot ashche. Ekhono nite chaile ekhane likhun 🙏`, en: `ℹ️ We couldn't deliver order #${no}, so the parcel is coming back to us. If you still want it, write here 🙏` },
    returned: { bn: `ℹ️ আপনার অর্ডার #${no} এর পার্সেলটি আমাদের কাছে ফেরত এসেছে। আবার পাঠাতে চাইলে এখানে জানান 🙏`, banglish: `ℹ️ Apnar order #${no} er parcel ta amader kache ferot eseche. Abar pathate chaile ekhane janan 🙏`, en: `ℹ️ The parcel of order #${no} came back to us. Tell us here if you'd like it sent again 🙏` },
  }[state];
  if (!t) return "";
  const track = link && !["delivered", "returned"].includes(state) ? { bn: `\nট্র্যাক করুন: ${link}`, banglish: `\nTrack korun: ${link}`, en: `\nTrack it: ${link}` }[l] : "";
  return t[l] + track;
}

async function shopKeyOf(org) {
  const o = await Organization.findById(org).select("widgetKey").lean();
  return o?.widgetKey || "";
}
// The public tracking link: /track/<order no.>?s=<the shop's public key> (the key tells two shops' #1001 apart)
async function trackingLink(org, orderNo) {
  if (!PUBLIC_BASE_URL || !orderNo) return "";
  const k = await shopKeyOf(org);
  return `${PUBLIC_BASE_URL}/track/${encodeURIComponent(orderNo)}${k ? `?s=${k}` : ""}`;
}

// One state of one order, once: the claim on the order says it was told
async function tellCustomer(org, { orderId, status }) {
  if (!TOLD.includes(status)) return { sent: false, why: "not a state customers hear about" };
  const claimed = await Order.findOneAndUpdate({ _id: orderId, organizationId: org, [`trackingTold.${status}`]: { $exists: false } }, { $set: { [`trackingTold.${status}`]: new Date() } }, { new: true }).lean();
  if (!claimed) return { sent: false, why: "already told" };
  const messenger = require("./messenger"), cartRecovery = require("./cartRecovery");
  const conv = claimed.conversationId ? await Conversation.findOne({ _id: claimed.conversationId, organizationId: org }) : null;
  if (!conv) return { sent: false, why: "no chat for this order" };
  if (await cartRecovery.optedOut(org, conv)) return { sent: false, why: "opted out" };
  if (!messenger.canReply(conv)) return { sent: false, why: "outside the 24-hour window" };
  const lang = ["bn", "en", "banglish"].includes(conv.language) ? conv.language : "bn";
  const m = await messenger.reply(org, conv, "ai", statusText(status, claimed, lang, await trackingLink(org, claimed.orderNo)));
  await conv.save();
  return { sent: !m?.error, via: conv.channel };
}

// After a state change (couriers.update): the customer's record, COD check -> { recounted, cod }
async function afterStatus(org, { order, status, collected = null, courier = "" }) {
  if (!order) return {};
  const out = {};
  if (["delivered", "returned", "partial"].includes(status) && order.phone) {
    out.recounted = !!(await require("./crm").recount(org, order.phone).catch(() => null));
  }
  if (status === "delivered" && collected !== null && order.paymentMethod === "COD") {
    const owed = Math.max(0, Number(order.total || 0) - Number(order.paidAmount || 0) - Number(order.refundedAmount || 0));
    const diff = Math.round((collected - owed) * 100) / 100;
    out.cod = { collected, owed, diff };
    if (Math.abs(diff) >= 1) {
      await require("./notifications").upsertAlert(org, { dedupeKey: `cod-mismatch:${order._id}`, kind: "cod_mismatch", priority: "high", title: `COD mismatch: #${order.orderNo}`, message: `${courier || "Courier"} collected ${taka(collected)}, the order owed ${taka(owed)} (${diff > 0 ? "+" : ""}${taka(diff)})`, view: "orders", data: { orderId: order._id, collected, owed } }).catch((e) => console.warn("cod alert:", e.message));
      await Order.updateOne({ _id: order._id, organizationId: org }, { $push: { history: { status: order.status, by: courier || "courier", note: `COD collected ${taka(collected)} ≠ owed ${taka(owed)}`, at: new Date() } } });
    }
  }
  return out;
}

// Pending COD (Overview / digest): parcels with the courier whose cash is not in yet
async function pendingCod(org) {
  const [r] = await Order.aggregate([
    { $match: { organizationId: org, paymentMethod: "COD", paid: { $ne: true }, status: { $in: ["shipped", "partially_fulfilled", "delivered"] } } },
    { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: { $subtract: ["$total", { $ifNull: ["$paidAmount", 0] }] } } } },
  ]);
  return { orders: r?.n || 0, amount: Math.round((r?.amount || 0) * 100) / 100 };
}

/* ---------- the public tracking page ---------- */
const STEPS = [["placed", "Order placed"], ["confirmed", "Confirmed"], ["picked", "Picked up"], ["in_transit", "In transit"], ["out_for_delivery", "Out for delivery"], ["delivered", "Delivered"]];
const LABEL = { pending: "Order received", on_hold: "Being checked", confirmed: "Confirmed", processing: "Being packed", packed: "Packed", shipped: "With the courier", partially_fulfilled: "Partly delivered", delivered: "Delivered", completed: "Delivered", cancelled: "Cancelled", returned: "Returned to the shop", created: "Booked with the courier", picked: "Picked up", in_transit: "In transit", out_for_delivery: "Out for delivery", partial: "Partly delivered", failed: "Delivery attempt failed", returning: "Returning to the shop" };
const last4 = (phone) => String(phone || "").replace(/\D/g, "").slice(-4);

// -> null (no such order / wrong digits: the same answer, so nobody can probe numbers) | the safe view
async function publicView({ orderNo, digits, shopKey = "" }) {
  const no = String(orderNo || "").trim().slice(0, 40), d = String(digits || "").replace(/\D/g, "");
  if (!no || d.length !== 4) return null;
  const { runSystem, runTenant } = require("../lib/tenant");
  const org = shopKey ? (await runSystem(() => Organization.findOne({ widgetKey: shopKey }).select("_id").lean()))?._id : null;
  if (shopKey && !org) return null;
  const rows = await runSystem(() => Order.find({ orderNo: no, ...(org ? { organizationId: String(org) } : {}) }).sort({ createdAt: -1 }).limit(20).select("organizationId orderNo status phone items createdAt history deliveredAt").lean());
  const o = rows.find((x) => last4(x.phone) === d);
  if (!o) return null;
  return runTenant(o.organizationId, async () => {
    const [shop, ship] = await Promise.all([Organization.findById(o.organizationId).select("name logoUrl").lean(), Shipment.findOne({ organizationId: o.organizationId, orderId: o._id, kind: "delivery" }).sort({ createdAt: -1 }).lean()]);
    const events = ship ? await TrackingEvent.find({ organizationId: o.organizationId, shipmentId: ship._id }).sort({ at: 1, createdAt: 1 }).limit(50).lean() : [];
    const reached = new Set(["placed"]);
    if (!["pending", "on_hold", "cancelled"].includes(o.status)) reached.add("confirmed");
    for (const ev of events) reached.add(ev.status);
    if (["delivered", "completed"].includes(o.status)) ["confirmed", "picked", "in_transit", "out_for_delivery", "delivered"].forEach((s) => reached.add(s));
    if (reached.has("out_for_delivery")) ["picked", "in_transit"].forEach((s) => reached.add(s));
    if (reached.has("in_transit")) reached.add("picked");
    const now = ship && ship.status !== "created" ? ship.status : o.status;
    return {
      shop: shop?.name || "", logo: shop?.logoUrl || "", orderNo: o.orderNo, status: now, label: LABEL[now] || now,
      courier: ship?.courierKey && !["manual", "sandbox"].includes(ship.courierKey) ? ship.courierKey : "", trackingNo: ship?.trackingNo || "",
      steps: STEPS.map(([k, label]) => ({ key: k, label, done: reached.has(k) })),
      stopped: ["cancelled", "returned", "returning", "failed"].includes(now) ? LABEL[now] : "",
      timeline: [{ at: o.createdAt, text: "Order placed" }, ...events.map((ev) => ({ at: ev.at || ev.createdAt, text: LABEL[ev.status] || ev.status }))],
      items: (o.items || []).map((i) => ({ name: i.name, option: i.variantName || "", qty: i.qty })),
      updatedAt: events.length ? events[events.length - 1].at || events[events.length - 1].createdAt : o.createdAt,
    };
  });
}

module.exports = { normalizeCourierEvent, statusText, tellCustomer, afterStatus, pendingCod, trackingLink, publicView, last4, TOLD, MAP, LABEL };
