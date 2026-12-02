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
// SRS 6.2: the shop's public catalogue page with its filters (fields marked "Filterable"); the chat bubble is on it too
router.get("/shop/:key", limited("shop", 120, 60), (req, res) => {
  const k = /^[a-z0-9]{10,40}$/i.test(req.params.key) ? req.params.key : "";
  res.type("html").send(`<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shop</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f6f7fb;color:#1d2733}header{background:#fff;padding:16px 20px;border-bottom:1px solid #e3e7ef}h1{margin:0;font-size:20px}
main{max-width:1100px;margin:0 auto;padding:16px}.filters{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}.filters select,.filters input{padding:8px 10px;border:1px solid #cfd6e2;border-radius:8px;background:#fff;font:inherit}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}.p{background:#fff;border:1px solid #e3e7ef;border-radius:12px;overflow:hidden}.p img{width:100%;height:170px;object-fit:cover;background:#eef1f6}
.p div{padding:10px}.p b{display:block}.muted{color:#66758a;font-size:13px}.out{color:#b91c1c}:focus-visible{outline:3px solid #2563eb;outline-offset:2px}</style></head>
<body><header><h1 id="shop">Shop</h1></header><main><form class="filters" id="f" role="search" aria-label="Filter products"><input name="q" placeholder="Search" aria-label="Search"><input name="minPrice" type="number" min="0" placeholder="Min ৳" aria-label="Minimum price"><input name="maxPrice" type="number" min="0" placeholder="Max ৳" aria-label="Maximum price"></form>
<div class="grid" id="g" aria-live="polite"></div></main>
<script>const K=${JSON.stringify(k)},f=document.getElementById("f"),g=document.getElementById("g"),esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);let built=false;
async function load(){const q=new URLSearchParams([...new FormData(f)].filter(([,v])=>v));const r=await fetch("/api/widget/"+K+"/catalogue?"+q);if(!r.ok){g.innerHTML="<p>This shop is not available.</p>";return}const d=await r.json();document.getElementById("shop").textContent=d.shop;document.title=d.shop;
if(!built){built=true;for(const x of d.filters){const s=document.createElement("select");s.name=x.key;s.setAttribute("aria-label",x.name);s.innerHTML='<option value="">'+esc(x.name)+'</option>'+(x.options||[]).map(o=>'<option>'+esc(o)+'</option>').join("");f.append(s)}}
g.innerHTML=d.rows.map(p=>'<div class="p">'+(p.image?'<img src="'+esc(p.image)+'" alt="'+esc(p.name)+'" loading="lazy">':'')+'<div><b>'+esc(p.name)+'</b><span>৳'+esc(p.price)+'</span><div class="muted">'+esc(p.options.join(", "))+'</div>'+(p.inStock?'':'<div class="out">Out of stock</div>')+'</div></div>').join("")||"<p>No products match.</p>"}
f.addEventListener("change",load);f.addEventListener("submit",e=>{e.preventDefault();load()});load();</script>
<script src="/widget.js" data-shop="${k}" defer></script></body></html>`);
});

// SRS 9.10 digital products: the link of a paid order (7 days). The token is unguessable; only its hash is stored.
const digital = () => require("../services/orders");
router.get("/d/:token", limited("dl", 60, 600), handle(async (req, res) => {
  const d = await require("../lib/tenant").runSystem(() => digital().digitalFiles(req.params.token));
  if (!d) return res.status(404).type("html").send(page("Link expired", "<h2>This download link has expired or is wrong.</h2><p>Please ask the shop for a new one.</p>"));
  if (d.files.length === 1 && d.files[0].url && !d.files[0].fileKey) return res.redirect(d.files[0].url);
  res.type("html").send(page(`Order #${d.order.orderNo}`, `<h2>Your downloads</h2><ul>${d.files.map((f, i) => `<li><a href="${f.fileKey ? `/d/${e(req.params.token)}/${i}` : e(f.url)}" rel="noopener">${e(f.name)}</a>${f.note ? ` <small>${e(f.note)}</small>` : ""}</li>`).join("")}</ul><p><small>Valid until ${e(new Date(d.order.fulfilment.digitalExpiresAt).toLocaleDateString())}</small></p>`));
}));
router.get("/d/:token/:i", limited("dl", 60, 600), handle(async (req, res) => {
  const d = await require("../lib/tenant").runSystem(() => digital().digitalFiles(req.params.token));
  const f = d?.files[Number(req.params.i)];
  if (!f) return res.status(404).send("Not found");
  if (!f.fileKey) return res.redirect(f.url);
  const file = await storage.get(f.fileKey, d.order.organizationId);
  res.setHeader("Content-Disposition", `attachment; filename="${String(f.name).replace(/[^\w .-]/g, "_")}"`);
  res.type(file.type || "application/octet-stream").send(file.body || file);
}));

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
