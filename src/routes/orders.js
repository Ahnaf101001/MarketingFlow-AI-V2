// Orders list, create, edit, status changes, CSV export and printable invoice.
const router = require("express").Router();
const { Order, Organization } = require("../models");
const { handle, fail } = require("../lib/errors");
const { escapeRegex, taka, rowsOf } = require("../lib/utils");
const time = require("../lib/time");
const { audit } = require("../platform/audit");
const orders = require("../services/orders");
const { need, needBranch, branchFilter, can } = require("../platform/permissions");

function listQuery(org, q, tz) {
  const f = { organizationId: org };
  if (q.status) f.status = { $in: String(q.status).split(",") };
  if (q.source) f.source = q.source;
  if (q.from || q.to) {
    for (const d of [q.from, q.to]) if (d && Number.isNaN(+time.midnight(d, tz))) throw fail(400, "A date looks like 2026-12-31");
    f.createdAt = {};
    if (q.from) f.createdAt.$gte = time.midnight(q.from, tz);
    if (q.to) f.createdAt.$lt = time.midnight(time.addDays(q.to, 1), tz);
  }
  if (q.q) {
    const re = new RegExp(escapeRegex(String(q.q).trim()), "i");
    f.$or = [{ orderNo: re }, { customerName: re }, { phone: re }, { address: re }, { trackingNo: re }];
  }
  return f;
}

router.get("/", handle(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const perPage = 30;
  const filter = { ...listQuery(req.org, req.query, await time.tzOf(req.org)), ...branchFilter(req) };
  const [rows, total, byStatus] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * perPage).limit(perPage).lean(),
    Order.countDocuments(filter),
    Order.aggregate([{ $match: { organizationId: req.org, ...branchFilter(req) } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  res.json({ rows, total, page, pages: Math.max(1, Math.ceil(total / perPage)), counts: Object.fromEntries(byStatus.map((s) => [s._id, s.n])), labels: orders.STATUS_LABEL, next: orders.NEXT });
}));

// Branch rights count for every address of one order, not only for the list
router.param("id", handle(async (req, res, next, id) => {
  if (req.branchIds?.length) needBranch(req, (await Order.findOne({ _id: id, organizationId: req.org }).select("branchId").lean())?.branchId);
  next();
}));

router.get("/export.csv", handle(async (req, res) => {
  const tz = await time.tzOf(req.org);
  const rows = await Order.find({ ...listQuery(req.org, req.query, tz), ...branchFilter(req) }).sort({ createdAt: -1 }).limit(10000).lean();
  const cell = (v) => `"${String(v ?? "").replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"`; // Excel must not run text as a formula
  const header = ["Order", "Date", "Status", "Customer", "Phone", "Address", "District", "Items", "Subtotal", "Delivery", "Discount", "Total", "Payment", "Paid", "Courier", "Tracking"];
  const lines = rows.map((o) => [o.orderNo, ((p) => `${p.ymd} ${p.hm}`)(time.parts(o.createdAt, tz)), orders.STATUS_LABEL[o.status], o.customerName, o.phone, o.address, o.district, o.items.map((i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""} x${i.qty}`).join("; "), o.subtotal, o.deliveryFee, o.discount, o.total, o.paymentMethod, o.paid ? "yes" : "no", o.courierName, o.trackingNo].map(cell).join(","));
  await audit(req.org, "orders.export", { entity: "Order", actor: req.user, ip: req.ip, requestId: req.requestId, summary: `${rows.length} orders as CSV`, after: req.query });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="orders.csv"');
  res.send("﻿" + [header.map(cell).join(","), ...lines].join("\n")); // BOM so Excel shows Bangla correctly
}));

// Price preview for the order form
router.post("/quote", handle(async (req, res) => {
  const items = rowsOf(req.body.items).filter((i) => i.productId);
  if (!items.length) return res.json({ subtotal: 0, deliveryFee: 0, discount: 0, total: 0, zone: null });
  const p = await orders.priceOrder(req.org, { ...req.body, items, mode: ["pickup", "digital"].includes(req.body.fulfilment) ? req.body.fulfilment : "delivery", phone: require("../lib/utils").normalizePhone(req.body.phone), redeemPoints: Number(req.body.redeemPoints) || 0 }).catch((e) => (e.status === 400 && req.body.redeemPoints ? orders.priceOrder(req.org, { ...req.body, items }) : Promise.reject(e)));
  res.json({ subtotal: p.subtotal, deliveryFee: p.deliveryFee, discount: p.discount, total: p.total, zone: p.zone });
}));

router.get("/:id", handle(async (req, res) => {
  const o = await Order.findOne({ _id: req.params.id, organizationId: req.org }).lean();
  if (!o) throw fail(404, "Order not found");
  needBranch(req, o.branchId);
  // The customer's other orders (same phone): good to know before the call
  const others = (await Order.find({ organizationId: req.org, phone: o.phone }).select("status").lean()).filter((x) => x._id !== o._id);
  const count = (s) => others.filter((x) => x.status === s).length;
  const customer = { orders: others.length, delivered: count("delivered") + count("completed"), returned: count("returned"), cancelled: count("cancelled") };
  res.json({ ...o, customer, next: orders.NEXT[o.status] || [], labels: orders.STATUS_LABEL });
}));

router.post("/", handle(async (req, res) => {
  needBranch(req, req.body.branchId);
  const order = await orders.createOrder(req.org, { ...req.body, source: "manual", idemKey: req.headers["idempotency-key"] ? `api:${req.headers["idempotency-key"]}` : null }, req.user.name);
  res.json(order);
}));

router.put("/:id", handle(async (req, res) => {
  if ("paid" in req.body) need(req, can(req, "payments.edit") ? "payments.edit" : "orders.approve");
  res.json(await orders.editOrder(req.org, req.params.id, req.body, req.user.name));
}));

// SRS 9.10: collection at a branch, digital products
router.post("/:id/ready", handle(async (req, res) => res.json(await orders.readyForPickup(req.org, req.params.id, req.user.name))));
router.post("/:id/collect", handle(async (req, res) => res.json(await orders.collect(req.org, req.params.id, req.body.code, req.user.name))));
router.post("/:id/send-download", handle(async (req, res) => res.json(await orders.deliverDigital(req.org, req.params.id, req.user.name))));
// SRS 9.13: what points of this customer are worth on this order
router.get("/loyalty/quote", handle(async (req, res) => res.json(await orders.loyaltyValue(req.org, require("../lib/utils").normalizePhone(req.query.phone), Number(req.query.points) || 0, Number(req.query.subtotal) || 0).catch((e) => ({ points: 0, amount: 0, note: e.message })))));
router.post("/:id/verify-cod", handle(async (req, res) => res.json(await orders.verifyCod(req.org, req.params.id, req.user.name))));
router.post("/:id/no-answer", handle(async (req, res) => {
  res.json(await orders.noAnswer(req.org, req.params.id, req.user.name));
}));

// { status, note, courierName, trackingNo, restock }
router.post("/:id/status", handle(async (req, res) => {
  const { status, courierName, trackingNo, note, items } = req.body;
  const options = { courierName, trackingNo, note, items };
  res.json(await orders.changeStatus(req.org, req.params.id, status, { ...options, by: req.user.name }));
}));

// Printable invoice / label. Opens in a new tab; use the browser's Print -> Save as PDF.
router.get("/:id/invoice", handle(async (req, res) => {
  const [o, shop] = await Promise.all([Order.findOne({ _id: req.params.id, organizationId: req.org }).lean(), Organization.findById(req.org).lean()]);
  if (!o) throw fail(404, "Order not found");
  const e = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const invoice = await orders.invoiceNo(req.org, o);
  const cod = o.paymentMethod === "COD" && !o.paid ? Math.max(0, o.total - (o.paidAmount || 0)) : 0;
  res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><title>${e(o.orderNo)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:30px auto;color:#111}table{width:100%;border-collapse:collapse;margin:16px 0}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}td:last-child,th:last-child{text-align:right}.big{font-size:20px;font-weight:700}.muted{color:#666}@media print{button{display:none}}</style></head><body>
<button onclick="print()" style="float:right;padding:8px 14px">Print / Save PDF</button>
<div class="big">${e(shop?.name || "Invoice")}</div><div class="muted">${e(shop?.phone || "")}</div>
<p><b>Invoice ${e(invoice)}</b> · <b>Order ${e(o.orderNo)}</b> · ${new Date(o.createdAt).toLocaleDateString("en-GB", { timeZone: time.valid(shop?.timezone) ? shop.timezone : time.DEFAULT })}</p>
<p><b>${e(o.customerName)}</b> · ${e(o.phone)}<br>${e(o.address)}${o.district ? ", " + e(o.district) : ""}</p>
<table><tr><th>Item</th><th>Qty</th><th>Price</th><th>Amount</th></tr>
${o.items.map((i) => `<tr><td>${e(i.name)}${i.variantName ? ` (${e(i.variantName)})` : ""}</td><td>${i.qty}</td><td>${taka(i.price)}</td><td>${taka(i.price * i.qty)}</td></tr>`).join("")}
<tr><td colspan="3">Delivery (${e(o.zone || "")})</td><td>${taka(o.deliveryFee)}</td></tr>
${o.discount ? `<tr><td colspan="3">Discount</td><td>-${taka(o.discount)}</td></tr>` : ""}
${(o.taxLines || []).map((t) => `<tr><td colspan="3">${e(t.name)} ${t.percent}%${t.inclusive ? " (included)" : ""}</td><td>${taka(t.amount)}</td></tr>`).join("")}
<tr><td colspan="3"><b>Total</b></td><td><b>${taka(o.total)}</b></td></tr></table>
<p class="big">Collect (COD): ${taka(cod)}</p>
${o.trackingNo ? `<p>${e(o.courierName)} · ${e(o.trackingNo)}</p>` : ""}${shop?.returnPolicy ? `<p class="muted">${e(shop.returnPolicy)}</p>` : ""}
</body></html>`);
}));

module.exports = router;
