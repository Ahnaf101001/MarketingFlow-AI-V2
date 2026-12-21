// Courier webhooks (Pathao, Steadfast, RedX, our generic format) and the public tracking page. Mounted by
// routes/publicPages.js, so the addresses stay the same:
//   POST /webhooks/courier/:org/:courier   signed with the shop's courier key: HMAC "x-signature: sha256=<hex>" of the raw
//                                          body, or "Authorization: Bearer <key>". Unsigned / wrong -> 401, nothing changes.
//   GET  /track/:orderNo                   the branded tracking page (public/track.html + public/js/track.js, no inline code)
//   GET  /track/:orderNo/status?d=1234&s=  its data: order number + the phone's last 4 digits. No name, phone, address or
//                                          price; a wrong number and a wrong order answer the same 404. Rate-limited.
const router = require("express").Router();
const path = require("path");
const crypto = require("crypto");
const { Courier, Shipment } = require("../models");
const { handle, fail } = require("../lib/errors");
const { rateLimit } = require("../platform/queue");
const { decrypt } = require("../lib/crypto");
const { runTenant } = require("../lib/tenant");
const couriers = require("../services/couriers");
const tracking = require("../services/tracking");

const limited = (name, n, sec) => (req, res, next) => rateLimit(`${name}:${req.ip}`, n, sec).then((r) => (r.ok ? next() : res.status(429).json({ error: "Too many requests. Try again in a minute." })), next);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };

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
    const ev = tracking.normalizeCourierEvent(courier, req.body);
    if (!ev.trackingNo) throw fail(400, "No tracking number");
    const s = await Shipment.findOne({ organizationId: org, courierKey: courier, trackingNo: ev.trackingNo }).lean();
    if (!s) throw fail(404, "Parcel not found");
    if (!ev.status) return res.json({ ok: true, status: s.status, ignored: `unknown courier state "${ev.raw}"` }); // kept as it was: never guessed
    const r = await couriers.update(org, s._id, { status: ev.status, note: ev.note, eventId: ev.eventId, collected: ev.collected }, courier);
    res.json({ ok: true, status: r.status });
  });
}));

const ORDER_NO = /^[A-Za-z0-9-]{1,40}$/;
router.get("/track/:orderNo", limited("track-page", 120, 60), (req, res) => {
  if (!ORDER_NO.test(req.params.orderNo)) return res.status(404).send("Not found");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "../../public/track.html"));
});
router.get("/track/:orderNo/status", limited("track", 20, 60), handle(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const view = ORDER_NO.test(req.params.orderNo) ? await tracking.publicView({ orderNo: req.params.orderNo, digits: req.query.d, shopKey: /^[a-z0-9]{10,40}$/i.test(String(req.query.s || "")) ? String(req.query.s) : "" }) : null;
  if (!view) return res.status(404).json({ error: "No order with this number and phone. Check both and try again." });
  res.json(view);
}));

module.exports = router;
