// Pages without login: payment return + sandbox gateway, feedback, approved library files (Meta downloads them),
// payment and courier webhooks. They find their shop by an unguessable id or a signature.
const router = require("express").Router();
const express = require("express");
const crypto = require("crypto");
const { Payment, Order, Organization, CreativeAsset, Shipment, Courier, Feedback } = require("../models");
const { handle, fail } = require("../lib/errors");
const { rateLimit } = require("../platform/queue");
const { decrypt } = require("../lib/crypto");
const payments = require("../services/payments");
const couriers = require("../services/couriers");
const creative = require("../services/creative");
const crm = require("../services/crm");
const storage = require("../platform/storage");
const { runTenant } = require("../lib/tenant");

const e = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const page = (title, body) => `<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title><style>body{font-family:system-ui,"Noto Sans Bengali",sans-serif;background:#f4f5f7;margin:0;color:#111827}main{max-width:440px;margin:8vh auto;background:#fff;border:1px solid #e7e9ee;border-radius:16px;padding:28px}h1{font-size:22px;margin:0 0 8px}button{width:100%;padding:13px;border:0;border-radius:10px;background:#4f46e5;color:#fff;font:600 15px system-ui;margin-top:10px;cursor:pointer}button.l{background:#fff;color:#344054;border:1px solid #d6dae1}textarea{width:100%;box-sizing:border-box;border:1px solid #d6dae1;border-radius:10px;padding:10px;font:inherit}.s label{display:inline-block;margin-right:10px;font-size:20px}</style></head><body><main>${body}</main></body></html>`;
const limited = (name, n, sec) => (req, res, next) => rateLimit(`${name}:${req.ip}`, n, sec).then((r) => (r.ok ? next() : res.status(429).send("Too many requests")), next);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };
const form = express.urlencoded({ extended: false, limit: "200kb" });

/* ---------- payments ---------- */
router.get("/pay/sandbox/:id", limited("pay", 60, 60), handle(async (req, res) => {
  const p = await Payment.findById(req.params.id).lean();
  if (!p || p.gateway !== "sandbox") throw fail(404, "Payment not found");
  const shop = await Organization.findById(p.organizationId).select("name").lean();
  res.send(page("Sandbox payment", `<h1>${e(shop?.name)}</h1><p>Order #${e(p.orderNo)} · <b>${p.currency} ${p.amount}</b></p><p style="color:#b54708">Test page: no money moves.</p><form method="post"><button name="status" value="success">Pay</button><button class="l" name="status" value="failed">Fail</button></form>`));
}));
router.post("/pay/sandbox/:id", limited("pay", 30, 60), form, handle(async (req, res) => {
  const p = await Payment.findById(req.params.id).lean();
  if (!p || p.gateway !== "sandbox") throw fail(404, "Payment not found");
  // this page plays the gateway: it signs the answer with the gateway's secret
  const ref = `SBX-${crypto.randomBytes(5).toString("hex")}`, status = req.body.status === "success" ? "success" : "failed";
  await payments.callback(p._id, { ref, amount: p.amount, status, signature: payments.sandboxSignature(p._id, ref, p.amount, status) });
  res.redirect(303, `/pay/return/${p._id}?seen=1`);
}));
// Where gateways send the customer back (and bKash / SSLCommerz tell the result): always checked with the gateway again
router.all("/pay/return/:id", limited("pay", 60, 60), form, handle(async (req, res) => {
  const p = await Payment.findById(req.params.id).lean();
  if (!p) throw fail(404, "Payment not found");
  const done = p.gateway === "sandbox" || p.status === "paid" ? p : await payments.callback(p._id, { ...req.query, ...req.body }, "return").catch(() => p);
  const o = await Order.findById(p.orderId).select("orderNo").lean();
  res.send(page("Payment", done.status === "paid" ? `<h1>✅ পেমেন্ট সফল হয়েছে</h1><p>অর্ডার #${e(o?.orderNo)}। ধন্যবাদ 🙏</p>` : `<h1>পেমেন্ট সম্পন্ন হয়নি</h1><p>অর্ডার #${e(o?.orderNo)}। আবার চেষ্টা করুন বা দোকানের সাথে যোগাযোগ করুন।</p>`));
}));
router.post("/webhooks/payments/:gateway", limited("ipn", 300, 60), form, handle(async (req, res) => {
  const id = req.body.tran_id || req.body.paymentId || req.body.merchantInvoiceNumber;
  const p = id && (await Payment.findById(String(id)).lean());
  if (!p || p.gateway !== req.params.gateway) throw fail(404, "Payment not found");
  const done = await payments.callback(p._id, req.body, "ipn");
  res.json({ ok: true, status: done.status });
}));

/* ---------- courier webhooks: the shop's courier key signs them ---------- */
router.post("/webhooks/courier/:org/:courier", limited("courier", 600, 60), handle(async (req, res) => {
  const { org, courier } = req.params;
  await runTenant(org, async () => {
    const c = await Courier.findOne({ organizationId: org, key: courier, enabled: true }).select("+credentials").lean();
    if (!c) throw fail(404, "Not found");
    const secret = c.credentials ? JSON.parse(decrypt(c.credentials)) : null;
    const token = secret?.webhook_secret || secret?.secret_key || secret?.client_secret || process.env.PAYMENT_WEBHOOK_SECRET;
    // no key on our side = nobody can prove anything
    const ok = !!token && (same(req.headers["x-signature"] || "", "sha256=" + crypto.createHmac("sha256", String(token)).update(req.rawBody || "").digest("hex")) || same(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), token));
    if (!ok) return res.status(401).json({ error: "Wrong signature" });
    const s = await Shipment.findOne({ organizationId: org, courierKey: courier, trackingNo: String(req.body.trackingNo || req.body.tracking_code || req.body.consignment_id || "") }).lean();
    if (!s) throw fail(404, "Parcel not found");
    const status = { delivered: "delivered", partial_delivered: "partial", cancelled: "returning", returned: "returned", pending: "in_transit", hold: "failed" }[req.body.status] || req.body.status;
    res.json({ ok: true, status: (await couriers.update(org, s._id, { status, note: String(req.body.note || ""), eventId: req.body.eventId || null }, courier)).status });
  });
}));

/* ---------- feedback ---------- */
router.get("/feedback/:token", limited("fb", 60, 60), handle(async (req, res) => {
  const f = await Feedback.findOne({ token: req.params.token }).lean();
  if (!f) throw fail(404, "This link is not valid");
  if (f.answeredAt) return res.send(page("Feedback", "<h1>ধন্যবাদ 🙏</h1>"));
  res.send(page("Feedback", `<h1>কেমন লাগলো?</h1><form method="post" class="s">${[1, 2, 3, 4, 5].map((n) => `<label><input type="radio" name="rating" value="${n}" required> ${n}</label>`).join("")}<p><textarea name="text" rows="4" placeholder="মতামত (ঐচ্ছিক)"></textarea></p><button>পাঠান</button></form>`));
}));
router.post("/feedback/:token", limited("fb", 20, 60), form, handle(async (req, res) => { await crm.answerFeedback(req.params.token, req.body); res.send(page("Feedback", "<h1>ধন্যবাদ 🙏</h1>")); }));

/* ---------- approved library files (public, because Meta downloads them) ---------- */
router.get("/assets/:id", limited("asset", 300, 60), handle(async (req, res) => {
  const a = await CreativeAsset.findById(req.params.id).lean();
  if (!a || creative.publishProblems(a).length) throw fail(404, "Not found");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Cache-Control", "public, max-age=600");
  res.type(a.mimeType).send(await storage.get(a.file, a.organizationId));
}));

module.exports = router;
