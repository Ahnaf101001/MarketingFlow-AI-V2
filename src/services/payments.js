// Payments (SRS 9.9). An order is paid only by a verified gateway answer, or by a staff member who checked the bank
// (FR-COM-PAY-01). No card data ever touches this server: gateways host their own payment page (FR-COM-PAY-04).
//   start      -> a Payment row + the gateway's page
//   callback   -> signature / server-side check -> paid
//   refund     -> approval (+ MFA above a limit) -> the gateway
const crypto = require("crypto");
const { Payment, PaymentAttempt, Refund, Order, GatewayAccount, Reconciliation, WebhookEvent } = require("../models");
const { fail } = require("../lib/errors");
const { rowsOf } = require("../lib/utils");
const M = require("../lib/money");
const { encrypt, decrypt } = require("../lib/crypto");
const { PAYMENT_WEBHOOK_SECRET, PUBLIC_BASE_URL, SANDBOX } = require("../config");
const { emit } = require("../platform/events");
const { audit } = require("../platform/audit");
const approvals = require("../platform/approvals");
const { notify } = require("../lib/notify");
const { runTenant } = require("../lib/tenant");

const base = () => PUBLIC_BASE_URL || `http://localhost:${process.env.WEB_PORT || 3100}`;
const hmac = (text) => crypto.createHmac("sha256", PAYMENT_WEBHOOK_SECRET).update(text).digest("hex");
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const call = async (url, options) => {
  await require("../lib/outbound").take("payment");
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) }).catch(() => { throw fail(502, "The payment gateway can't be reached"); });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw fail(502, json.failedreason || json.statusMessage || json.message || `Gateway error ${res.status}`);
  return json;
};

/* ---------- gateways: start(payment, order, account) -> { url }, verify(payment, data, account) -> { ok, ref, amount, reason } ---------- */
const GATEWAYS = {
  // For testing the whole flow without money. Its callback is signed with PAYMENT_WEBHOOK_SECRET.
  sandbox: {
    name: "Sandbox (test)",
    start: async (p) => ({ url: `${base()}/pay/sandbox/${p._id}` }),
    verify: async (p, d) => {
      if (!PAYMENT_WEBHOOK_SECRET || !safeEqual(d.signature, hmac(`${p._id}|${d.ref}|${Number(d.amount).toFixed(2)}|${d.status}`))) return { ok: false, reason: "wrong signature" };
      return { ok: d.status === "success", ref: d.ref, amount: Number(d.amount), reason: d.status };
    },
    refund: async (p, amount) => ({ ref: `SBX-R-${crypto.randomBytes(4).toString("hex")}`, amount }),
  },
  // Cards, bKash, Nagad, bank: hosted page. Verified with SSLCommerz's server (validation API).
  sslcommerz: {
    name: "SSLCommerz", fields: ["store_id", "store_passwd"],
    host: (a) => (a.mode === "live" ? "https://securepay.sslcommerz.com" : "https://sandbox.sslcommerz.com"),
    async start(p, o, a) {
      const c = JSON.parse(decrypt(a.credentials));
      const form = new URLSearchParams({ ...c, total_amount: p.amount.toFixed(2), currency: p.currency, tran_id: p._id, success_url: `${base()}/pay/return/${p._id}`, fail_url: `${base()}/pay/return/${p._id}`, cancel_url: `${base()}/pay/return/${p._id}`, ipn_url: `${base()}/webhooks/payments/sslcommerz`, cus_name: o.customerName, cus_email: "customer@example.com", cus_add1: o.address.slice(0, 80), cus_city: o.district || "Dhaka", cus_country: "Bangladesh", cus_phone: o.phone, shipping_method: "NO", product_name: `Order ${o.orderNo}`, product_category: "Order", product_profile: "general" });
      const r = await call(`${this.host(a)}/gwprocess/v4/api.php`, { method: "POST", body: form });
      if (r.status !== "SUCCESS") throw fail(502, r.failedreason || "SSLCommerz did not start the payment");
      return { url: r.GatewayPageURL };
    },
    async verify(p, d, a) {
      const c = JSON.parse(decrypt(a.credentials));
      const r = await call(`${this.host(a)}/validator/api/validationserverAPI.php?${new URLSearchParams({ val_id: d.val_id || "", ...c, format: "json" })}`);
      const ok = ["VALID", "VALIDATED"].includes(r.status) && r.tran_id === p._id;
      return { ok, ref: r.bank_tran_id || r.val_id, amount: Number(r.currency_amount || r.amount), reason: r.status };
    },
    async refund(p, amount, a, reason) {
      const c = JSON.parse(decrypt(a.credentials));
      const r = await call(`${this.host(a)}/validator/api/merchantTransIDvalidationAPI.php?${new URLSearchParams({ bank_tran_id: p.providerRef, refund_amount: amount.toFixed(2), refund_remarks: reason || "Refund", ...c, format: "json" })}`);
      if (!["success", "processing"].includes(r.status)) throw fail(502, r.errorReason || "The refund was not accepted");
      return { ref: r.refund_ref_id, amount };
    },
  },
  // bKash Checkout (URL). Verified by executing + querying the payment on bKash's server.
  bkash: {
    name: "bKash", fields: ["username", "password", "app_key", "app_secret"],
    host: (a) => (a.mode === "live" ? "https://tokenized.pay.bka.sh/v1.2.0-beta" : "https://tokenized.sandbox.bka.sh/v1.2.0-beta"),
    async token(a) {
      const c = JSON.parse(decrypt(a.credentials));
      const r = await call(`${this.host(a)}/tokenized/checkout/token/grant`, { method: "POST", headers: { "Content-Type": "application/json", username: c.username, password: c.password }, body: JSON.stringify({ app_key: c.app_key, app_secret: c.app_secret }) });
      if (!r.id_token) throw fail(502, r.statusMessage || "bKash login failed");
      return { Authorization: r.id_token, "X-APP-Key": c.app_key, "Content-Type": "application/json" };
    },
    async start(p, o, a) {
      const r = await call(`${this.host(a)}/tokenized/checkout/create`, { method: "POST", headers: await this.token(a), body: JSON.stringify({ mode: "0011", payerReference: o.phone, callbackURL: `${base()}/pay/return/${p._id}`, amount: p.amount.toFixed(2), currency: "BDT", intent: "sale", merchantInvoiceNumber: p._id }) });
      if (!r.bkashURL) throw fail(502, r.statusMessage || "bKash did not start the payment");
      await Payment.updateOne({ _id: p._id, organizationId: p.organizationId }, { reference: r.paymentID });
      return { url: r.bkashURL };
    },
    async verify(p, d, a) {
      const headers = await this.token(a);
      const body = JSON.stringify({ paymentID: p.reference });
      let r = await call(`${this.host(a)}/tokenized/checkout/execute`, { method: "POST", headers, body }).catch(() => ({}));
      if (r.transactionStatus !== "Completed") r = await call(`${this.host(a)}/tokenized/checkout/payment/status`, { method: "POST", headers, body });
      return { ok: r.transactionStatus === "Completed" && r.merchantInvoiceNumber === p._id, ref: r.trxID, amount: Number(r.amount), reason: r.transactionStatus || r.statusMessage };
    },
    async refund(p, amount, a, reason) {
      const r = await call(`${this.host(a)}/tokenized/checkout/payment/refund`, { method: "POST", headers: await this.token(a), body: JSON.stringify({ paymentID: p.reference, trxID: p.providerRef, amount: amount.toFixed(2), sku: "order", reason: reason || "Refund" }) });
      if (!r.refundTrxID) throw fail(502, r.statusMessage || "bKash did not accept the refund");
      return { ref: r.refundTrxID, amount };
    },
  },
};
// Payments a person checks: bank transfer, cash on delivery, "already paid" typed by staff
const BY_HAND = ["bank", "cod", "manual"];

async function account(org, gateway) {
  if (gateway === "sandbox") {
    if (!SANDBOX) throw fail(400, "The test gateway is off on this server");
    return { gateway, mode: "sandbox", enabled: true };
  }
  const a = await GatewayAccount.findOne({ organizationId: org, gateway }).select("+credentials").lean();
  if (!a?.enabled) throw fail(400, `${GATEWAYS[gateway]?.name || gateway} is not set up (Payments → Gateways)`);
  return a;
}

async function saveGateway(org, { gateway, mode, enabled, ...fields }) {
  const g = GATEWAYS[gateway];
  if (!g?.fields) throw fail(400, "Unknown gateway");
  const set = { mode: mode === "live" ? "live" : "sandbox", enabled: !!enabled };
  const given = Object.fromEntries(g.fields.filter((f) => fields[f]).map((f) => [f, String(fields[f])]));
  if (Object.keys(given).length) {
    if (Object.keys(given).length < g.fields.length) throw fail(400, `Fill in ${g.fields.join(", ")}`);
    set.credentials = encrypt(JSON.stringify(given));
  } else if (enabled && !(await GatewayAccount.exists({ organizationId: org, gateway }))) throw fail(400, "Fill in the keys first");
  await GatewayAccount.updateOne({ organizationId: org, gateway }, { $set: set }, { upsert: true });
}
async function gateways(org) {
  const rows = await GatewayAccount.find({ organizationId: org }).lean();
  return [...(SANDBOX ? [{ gateway: "sandbox", name: GATEWAYS.sandbox.name, enabled: true, mode: "sandbox", fields: [] }] : []), ...Object.entries(GATEWAYS).filter(([k]) => k !== "sandbox").map(([k, g]) => ({ gateway: k, name: g.name, fields: g.fields, enabled: false, mode: "sandbox", ...(rows.find((r) => r.gateway === k) || {}) }))];
}

const due = (order) => Math.max(0, M.sub(order.total, order.paidAmount || 0));

async function start(org, { orderId, gateway = "sandbox", amount }) {
  const g = GATEWAYS[gateway];
  if (!g) throw fail(400, "Unknown gateway");
  const order = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  if (!order) throw fail(404, "Order not found");
  if (["cancelled", "returned"].includes(order.status)) throw fail(400, "This order is closed");
  const pay = amount ? M.clamp(amount, 0, due(order)) : due(order);
  if (M.cmp(pay, 0) <= 0) throw fail(400, "Nothing left to pay");
  const a = await account(org, gateway);
  const payment = await Payment.create({ organizationId: org, orderId, orderNo: order.orderNo, gateway, amount: pay, currency: order.currency || "BDT" });
  try {
    return { paymentId: payment._id, ...(await g.start(payment, order, a)) };
  } catch (e) {
    await Payment.updateOne({ _id: payment._id, organizationId: org }, { status: "failed", failReason: e.message });
    throw e;
  }
}

// The gateway's answer. The same answer twice changes nothing; a wrong amount is never "paid".
async function callback(paymentId, data, kind = "callback") {
  const { runSystem } = require("../lib/tenant");
  const found = await runSystem(() => Payment.findById(String(paymentId)).lean());
  if (!found) throw fail(404, "Payment not found");
  return runTenant(found.organizationId, async () => {
    const org = found.organizationId;
    if (found.status === "paid") return found;
    const g = GATEWAYS[found.gateway];
    const r = await g.verify(found, data, await account(org, found.gateway)).catch((e) => ({ ok: false, reason: e.message, error: true }));
    await PaymentAttempt.create({ organizationId: org, paymentId: found._id, kind, ok: !!r.ok, detail: { ref: r.ref, amount: r.amount, reason: r.reason } });
    if (r.error) throw fail(502, r.reason); // the gateway could not be asked: it will call again
    if (!r.ok) {
      await Payment.updateOne({ _id: found._id, organizationId: org, status: "pending" }, { status: "failed", failReason: String(r.reason || "failed") });
      await notify(org, `Payment failed: #${found.orderNo}`, String(r.reason || ""), "payments");
      await emit(org, "payment.failed", { paymentId: found._id, orderNo: found.orderNo, reason: r.reason });
      return Payment.findOne({ _id: found._id, organizationId: org }).lean();
    }
    if (M.cmp(r.amount, found.amount) !== 0) {
      await Payment.updateOne({ _id: found._id, organizationId: org }, { status: "mismatch", providerRef: r.ref, failReason: `Expected ${found.amount}, got ${r.amount}` });
      await notify(org, `⚠️ Payment amount is different: #${found.orderNo}`, `Expected ${found.amount}, the gateway says ${r.amount}`, "payments");
      return Payment.findOne({ _id: found._id, organizationId: org }).lean();
    }
    return markPaid(org, found, { ref: r.ref, by: `gateway:${found.gateway}` });
  });
}

async function markPaid(org, payment, { ref, by }) {
  let claimed;
  try { claimed = await Payment.updateOne({ _id: payment._id, organizationId: org, status: { $in: ["pending", "failed", "submitted"] } }, { status: "paid", providerRef: ref || null, verifiedBy: by, verifiedAt: new Date() }); } catch (e) {
    if (e.code === 11000) throw fail(409, "This transaction was already used for another payment");
    throw e;
  }
  if (claimed.modifiedCount) {
    const order = await syncOrder(org, payment.orderId);
    await audit(org, "payment.paid", { entity: "Payment", entityId: payment._id, summary: `#${payment.orderNo} ${payment.amount} ${payment.gateway}`, actor: by });
    await emit(org, "payment.confirmed", { paymentId: payment._id, orderId: payment.orderId, orderNo: payment.orderNo, amount: payment.amount, paid: order?.paid }, { id: `paid:${payment._id}` });
  }
  return Payment.findOne({ _id: payment._id, organizationId: org }).lean();
}

// The order's paid / due numbers always come from the verified payments and refunds
async function syncOrder(org, orderId) {
  const [pays, refunds, order] = await Promise.all([Payment.find({ organizationId: org, orderId, status: "paid" }).lean(), Refund.find({ organizationId: org, orderId, status: "processed" }).lean(), Order.findOne({ _id: orderId, organizationId: org })]);
  if (!order) return null;
  const paid = pays.reduce((s, p) => M.add(s, p.amount), 0), back = refunds.reduce((s, r) => M.add(s, r.amount), 0);
  order.paidAmount = paid;
  order.refundedAmount = back;
  order.paid = M.cmp(M.sub(paid, 0), order.total) >= 0;
  order.paymentStatus = back > 0 ? (M.cmp(back, paid) >= 0 ? "refunded" : "part_refunded") : order.paid ? "paid" : paid > 0 ? "partial" : "unpaid";
  await order.save();
  if (order.paid) { const orders = require("./orders"); await orders.deductIfDue(org, order, "paid", await orders.policy(org)); if (order.fulfilment?.mode === "digital" && !order.fulfilment.digitalSentAt) await orders.deliverDigital(org, order._id).catch((e) => console.warn("digital:", e.message)); }
  return order;
}

// Bank transfer: a staff member saw the money. A screenshot or "I paid" in a chat is never enough.
async function confirmByHand(org, { orderId, amount, reference, method = "bank" }, user) {
  const order = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  if (!order) throw fail(404, "Order not found");
  if (!String(reference || "").trim()) throw fail(400, "Write the bank or transaction reference you checked");
  const pay = M.clamp(amount || due(order), 0, due(order));
  if (M.cmp(pay, 0) <= 0) throw fail(400, "Nothing left to pay");
  const p = await Payment.create({ organizationId: org, orderId, orderNo: order.orderNo, gateway: BY_HAND.includes(method) ? method : "bank", amount: pay, currency: order.currency || "BDT", reference });
  return markPaid(org, p, { ref: String(reference).trim(), by: user.name });
}
async function recordCod(org, order, by) {
  const left = due(order);
  if (M.cmp(left, 0) <= 0) return;
  const p = await Payment.create({ organizationId: org, orderId: order._id, orderNo: order.orderNo, gateway: "cod", amount: left, currency: order.currency || "BDT", status: "paid", verifiedBy: `delivery: ${by}`, verifiedAt: new Date(), providerRef: `COD-${order.orderNo}` }).catch((e) => { if (e.code === 11000) return null; throw e; });
  if (!p) return;
  Object.assign(order, { paidAmount: M.add(order.paidAmount || 0, left), paid: true, paymentStatus: "paid" });
}
async function setPaidByHand(org, order, on, by) {
  if (on) { const o = await Order.findOne({ _id: order._id, organizationId: org }).lean(); if (M.cmp(due(o), 0) > 0) await markPaid(org, await Payment.create({ organizationId: org, orderId: order._id, orderNo: order.orderNo, gateway: "manual", amount: due(o), currency: o.currency || "BDT", reference: "marked paid by staff" }), { ref: `HAND-${Date.now()}`, by }); } else {
    await Payment.updateMany({ organizationId: org, orderId: order._id, gateway: { $in: BY_HAND }, status: "paid" }, { status: "voided" });
    await syncOrder(org, order._id);
  }
}

/* ---------- refunds ---------- */
async function refundRequest(org, { orderId, amount, reason, returnId = null }, user) {
  const order = await syncOrder(org, orderId);
  if (!order) throw fail(404, "Order not found");
  const waiting = (await Refund.find({ organizationId: org, orderId, status: { $in: ["requested", "approved"] } }).lean()).reduce((s, r) => M.add(s, r.amount), 0);
  const left = M.sub(order.paidAmount, order.refundedAmount, waiting);
  if (M.cmp(amount, 0) <= 0 || M.cmp(amount, left) > 0) throw fail(400, `The refund can be at most ${left}`);
  if (!String(reason || "").trim()) throw fail(400, "Write the reason");
  const refund = await Refund.create({ organizationId: org, orderId, orderNo: order.orderNo, returnId, amount, currency: order.currency, reason });
  const rules = await require("./orders").policy(org);
  if (!rules.refundApproval) return processRefund(org, refund._id, user?.name || "policy");
  await approvals.request(org, { kind: "refund", refId: refund._id, title: `Refund ${amount} for #${order.orderNo}`, summary: reason, amount, needs: "payments.refund", by: user });
  return refund.toObject();
}
async function processRefund(org, refundId, by) {
  const refund = await Refund.findOneAndUpdate({ _id: refundId, organizationId: org, status: { $in: ["requested", "approved"] } }, { status: "processing", approvedBy: by, approvedAt: new Date() }, { new: true });
  if (!refund) throw fail(409, "This refund is already being processed");
  const pays = await Payment.find({ organizationId: org, orderId: refund.orderId, status: "paid" }).sort({ amount: -1 }).lean();
  try {
    // A gateway may have paid a part back before another one failed: only the rest is sent when it is tried again
    let left = M.sub(refund.amount, refund.done || 0);
    const refs = [refund.providerRef].filter(Boolean);
    if (M.cmp(pays.reduce((s, p) => M.add(s, M.sub(p.amount, p.refunded || 0)), 0), left) < 0) throw fail(400, "Not enough verified payments to refund");
    for (const p of pays) {
      const part = M.clamp(left, 0, M.sub(p.amount, p.refunded || 0));
      if (M.cmp(part, 0) <= 0) continue;
      const g = GATEWAYS[p.gateway];
      const r = g?.refund ? await g.refund(p, part, await account(org, p.gateway), refund.reason) : { ref: `by hand (${p.gateway})` };
      await Payment.updateOne({ _id: p._id, organizationId: org }, { $inc: { refunded: part } });
      refs.push(r.ref);
      left = M.sub(left, part);
      Object.assign(refund, { done: M.add(refund.done || 0, part), providerRef: refs.join(", ") });
      await refund.save();
      if (M.cmp(left, 0) <= 0) break;
    }
    if (M.cmp(left, 0) > 0) throw fail(400, "Not enough verified payments to refund");
    Object.assign(refund, { status: "processed", processedAt: new Date(), providerRef: refs.join(", "), error: "" });
  } catch (e) {
    Object.assign(refund, { status: "requested", error: e.message });
    await refund.save();
    throw e;
  }
  await refund.save();
  await syncOrder(org, refund.orderId);
  await audit(org, "refund.processed", { entity: "Refund", entityId: refund._id, summary: `#${refund.orderNo} ${refund.amount}`, actor: by });
  await emit(org, "refund.processed", { refundId: refund._id, orderNo: refund.orderNo, amount: refund.amount }, { id: `refund:${refund._id}` });
  return refund.toObject();
}
approvals.onDecision("refund", {
  mfa: async (a) => { const rules = await require("./orders").policy(a.organizationId); return M.cmp(a.amount, rules.refundMfaOver || Infinity) > 0; },
  approve: (org, a, by) => processRefund(org, a.refId, by),
  reject: (org, a, by, note) => Refund.updateOne({ _id: a.refId, organizationId: org }, { status: "rejected", error: note, approvedBy: by }),
});
approvals.onDecision("order_high_value", {
  approve: (org, a, by) => require("./orders").tryRelease(org, a.refId, by, "High-value order approved"),
  reject: (org, a, by, note) => require("./orders").changeStatus(org, a.refId, "cancelled", { by, note: `Not approved: ${note}` }),
});

/* ---------- reconciliation + revenue ---------- */
// rows = the gateway's / bank's own list: [{ ref, amount }]. Every difference is listed.
async function reconcile(org, { gateway, from, to, rows: given }) {
  if (isNaN(new Date(from)) || isNaN(new Date(to)) || from == null || to == null) throw fail(400, "Choose the dates");
  const rows = rowsOf(given).filter((r) => r.ref != null && String(r.ref).trim());
  gateway = String(gateway || "");
  const ours = await Payment.find({ organizationId: org, gateway, status: "paid", verifiedAt: { $gte: new Date(from), $lt: new Date(new Date(to).getTime() + 86400e3) } }).lean();
  const theirs = new Map(rows.map((r) => [String(r.ref).trim(), Number(r.amount)]));
  const out = ours.map((p) => {
    const amount = theirs.get(p.providerRef);
    theirs.delete(p.providerRef);
    return { ref: p.providerRef, orderNo: p.orderNo, ours: p.amount, theirs: amount ?? null, state: amount == null ? "missing at gateway" : M.cmp(amount, p.amount) === 0 ? "ok" : "different amount" };
  });
  for (const [ref, amount] of theirs) out.push({ ref, orderNo: "", ours: null, theirs: amount, state: "not in our books" });
  const expected = ours.reduce((s, p) => M.add(s, p.amount), 0), received = rows.reduce((s, r) => M.add(s, r.amount), 0);
  return Reconciliation.create({ organizationId: org, gateway, from, to, expected, received, difference: M.sub(received, expected), rows: out, status: out.every((r) => r.state === "ok") ? "matched" : "open" });
}

async function revenue(org, from, to) {
  const timezone = await require("../lib/time").tzOf(org);
  const at = { $gte: from, $lt: to };
  const [byGateway, refunds, days] = await Promise.all([
    Payment.aggregate([{ $match: { organizationId: org, status: "paid", verifiedAt: at } }, { $group: { _id: "$gateway", amount: { $sum: "$amount" }, n: { $sum: 1 } } }]),
    Refund.aggregate([{ $match: { organizationId: org, status: "processed", processedAt: at } }, { $group: { _id: null, amount: { $sum: "$amount" }, n: { $sum: 1 } } }]),
    Payment.aggregate([{ $match: { organizationId: org, status: "paid", verifiedAt: at } }, { $group: { _id: { $dateToString: { date: "$verifiedAt", format: "%Y-%m-%d", timezone } }, amount: { $sum: "$amount" } } }, { $sort: { _id: 1 } }]),
  ]);
  const gross = byGateway.reduce((s, g) => M.add(s, g.amount), 0), back = refunds[0]?.amount || 0;
  const dues = await Order.aggregate([{ $match: { organizationId: org, status: { $in: ["confirmed", "processing", "packed", "shipped", "partially_fulfilled"] }, paid: false } }, { $group: { _id: null, amount: { $sum: { $subtract: ["$total", { $ifNull: ["$paidAmount", 0] }] } }, n: { $sum: 1 } } }]);
  return { gross, refunds: back, net: M.sub(gross, back), byGateway, days, due: dues[0] || { amount: 0, n: 0 } };
}

// Signed test callback for the sandbox page
const sandboxSignature = (p, ref, amount, status) => hmac(`${p}|${ref}|${Number(amount).toFixed(2)}|${status}`);
async function firstEvent(provider, eventId, payload) {
  try { await WebhookEvent.create({ organizationId: "platform", provider, eventId, signatureOk: false, payload }); return true; } catch (e) { if (e.code === 11000) return false; throw e; }
}

// ---------- Quick-pay by send-money: the customer writes (or photographs) the bKash / Nagad / Rocket TrxID ----------
// R4: an order is confirmed only after the shop checked the money arrived. The claim is logged in code: the TrxID's
// format, never used before in this shop (by an earlier claim or a gateway payment), and the amount against what is due.
// A claim is "submitted"; a person verifies it against the merchant statement (verifyClaim), which marks the order paid.
const WALLETS = {
  bkash: { name: "bKash", re: /^[A-Z0-9]{10}$/ }, // e.g. 9JK3ABCD1E
  nagad: { name: "Nagad", re: /^[A-Z0-9]{8,10}$/ },
  rocket: { name: "Rocket", re: /^[A-Z0-9]{8,12}$/ },
};
const TRX_WORD = /(?:trx\s*id|txn\s*id|trans(?:action)?\s*id|trxid|txnid|ট্রানজেকশন\s*আইডি|ট্রাঞ্জেকশন\s*আইডি|টিআরএক্স)\s*(?:no\.?|number|নং)?\s*[:#\-–]?\s*([A-Za-z0-9]{8,12})\b/i;
const PAY_WORD = /\b(?:bkash|b-kash|bikash|nagad|rocket|send ?money|sent|paid|payment|pay korsi|pathaisi|pathiyechi|diyechi)\b|বিকাশ|নগদ|রকেট|পাঠিয়েছি|পাঠাইছি|দিয়েছি|পেমেন্ট/i;
function walletOf(text) {
  const t = String(text || "");
  return /nagad|নগদ/i.test(t) ? "nagad" : /rocket|রকেট/i.test(t) ? "rocket" : /bkash|b-kash|bikash|বিকাশ/i.test(t) ? "bkash" : null;
}
// "bKash TrxID 9JK3ABCD1E, 1,500 taka pathiyechi" -> { trxId: "9JK3ABCD1E", wallet: "bkash", amount: 1500 } or null.
// Works on OCR text of a payment screenshot too.
function parseTrxClaim(text) {
  const t = String(text || "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
  let id = t.match(TRX_WORD)?.[1];
  if (!id && PAY_WORD.test(t)) id = (t.match(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{8,12}\b/) || [])[0];
  if (!id) return null;
  const amount = Number(((t.match(/(?:৳|tk\.?|taka|bdt|টাকা)\s*(\d[\d,]*(?:\.\d+)?)/i) || t.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:৳|tk\b|taka|bdt|টাকা)/i) || [])[1] || "").replace(/,/g, "")) || null;
  return { trxId: id.toUpperCase(), wallet: walletOf(t), amount };
}
// -> { ok, status: "submitted" | "duplicate" | "bad_format" | "no_order", payment, expected, amountMatches, message }
async function claimTrx(org, { orderId, trxId, wallet, amount = null, by = "customer" }) {
  const id = String(trxId || "").trim().toUpperCase();
  const w = WALLETS[wallet] ? wallet : null;
  if (!id || !(w ? WALLETS[w].re : /^[A-Z0-9]{8,12}$/).test(id) || !/\d/.test(id)) return { ok: false, status: "bad_format", trxId: id, wallet: w };
  if (await Payment.exists({ organizationId: org, providerRef: id })) return { ok: false, status: "duplicate", trxId: id, wallet: w };
  const order = orderId ? await Order.findOne({ _id: orderId, organizationId: org }).lean() : null;
  if (!order || ["cancelled", "returned"].includes(order.status)) return { ok: false, status: "no_order", trxId: id, wallet: w };
  const expected = due(order);
  const amountMatches = amount === null ? null : M.cmp(amount, expected) === 0;
  let payment;
  try {
    payment = await Payment.create({ organizationId: org, orderId: order._id, orderNo: order.orderNo, gateway: `${w || "wallet"}_trx`, amount: amount ?? expected, currency: order.currency || "BDT", status: "submitted", reference: `${w ? WALLETS[w].name : "Wallet"} TrxID ${id}${amount === null ? "" : ` · ৳${amount} said`}`, providerRef: id, verifiedBy: "" });
  } catch (e) { if (e.code === 11000) return { ok: false, status: "duplicate", trxId: id, wallet: w }; throw e; }
  await Order.updateOne({ _id: order._id, organizationId: org }, { $push: { history: { status: order.status, by, note: `TrxID ${id} (${w || "wallet"}) submitted${amountMatches === false ? `: ৳${amount} said, ৳${expected} due` : ""}`, at: new Date() } } });
  const { notify } = require("../lib/notify");
  await notify(org, `💳 TrxID to verify: #${order.orderNo}`, `${w ? WALLETS[w].name : "Wallet"} ${id} · ${amount === null ? `amount not said (due ৳${expected})` : amountMatches ? `৳${amount} = due` : `৳${amount} said, ৳${expected} due`}`, `orders?open=${order._id}`).catch(() => {});
  return { ok: true, status: "submitted", trxId: id, wallet: w, payment, expected, amountMatches, orderNo: order.orderNo };
}
// A person checked the merchant statement: paid (the order moves on) or rejected
async function verifyClaim(org, paymentId, { ok, note = "" }, user) {
  const p = await Payment.findOne({ _id: paymentId, organizationId: org });
  if (!p || p.status !== "submitted") throw fail(404, "No TrxID waiting for a check");
  if (!ok) { p.status = "rejected"; p.failReason = String(note || "not found in the statement").slice(0, 200); await p.save(); return p.toObject(); }
  return markPaid(org, p, { ref: p.providerRef, by: user?.name || "staff" });
}
const claims = (org, status = "submitted") => Payment.find({ organizationId: org, gateway: /_trx$/, status }).sort({ createdAt: -1 }).limit(100).lean();

module.exports = { WALLETS, parseTrxClaim, claimTrx, verifyClaim, claims, GATEWAYS, gateways, saveGateway, start, callback, confirmByHand, recordCod, setPaidByHand, syncOrder, refundRequest, processRefund, reconcile, revenue, sandboxSignature, firstEvent, due };
