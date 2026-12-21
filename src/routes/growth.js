// The 21 Dec growth features on the dashboard (mounted at /api; the permission comes from the path's first part:
// overview.*, inventory.*, payments.*, orders.*, platform/permissions.js):
//   GET  /overview/recovery            abandoned carts and recovered revenue (cartRecovery.stats)
//   POST /overview/recovery/run        the reminder sweep now (the same rules as the timer)
//   GET  /overview/digest              the latest daily digest; POST /overview/digest/run builds yesterday's again
//   GET  /inventory/waitlist           who waits for which product (restockNotify.stats); POST …/:id/cancel
//   GET  /inventory/bundle-stats       bundles with their savings and stock (bundles.list)
//   GET  /payments/trx-claims          TrxIDs customers sent; POST …/:id/verify { ok, note }
//   GET  /orders/:id/tracking-link     the public tracking link of an order
const router = require("express").Router();
const { RestockWaitlist, Order } = require("../models");
const { handle, fail } = require("../lib/errors");

const days = (q) => Math.min(365, Math.max(1, parseInt(q, 10) || 30));

router.get("/overview/recovery", handle(async (req, res) => res.json(await require("../services/cartRecovery").stats(req.org, { days: days(req.query.days) }))));
router.post("/overview/recovery/run", handle(async (req, res) => res.json(await require("../services/cartRecovery").sweep(req.org))));

router.get("/overview/digest", handle(async (req, res) => {
  const digest = require("../services/dailyDigest");
  // nothing saved yet (a new shop): yesterday is counted now, not sent
  res.json((await digest.latest(req.org)) || { ...(await digest.run(req.org, { send: false })).digest, fresh: true });
}));
router.post("/overview/digest/run", handle(async (req, res) => {
  const r = await require("../services/dailyDigest").run(req.org, { send: false });
  res.json({ day: r.digest.data.day, data: r.digest.data, text: r.text });
}));

router.get("/inventory/waitlist", handle(async (req, res) => res.json(await require("../services/restockNotify").stats(req.org, { days: days(req.query.days) }))));
router.get("/inventory/waitlist/:productId", handle(async (req, res) => {
  res.json(await RestockWaitlist.find({ organizationId: req.org, productId: String(req.params.productId), status: "waiting" }).select("customerName channel createdAt note tries").sort({ createdAt: 1 }).limit(200).lean());
}));
router.post("/inventory/waitlist/:id/cancel", handle(async (req, res) => {
  const r = await RestockWaitlist.updateOne({ _id: String(req.params.id), organizationId: req.org, status: "waiting" }, { status: "cancelled", note: `cancelled by ${req.user?.name || "staff"}` });
  if (!r.matchedCount) throw fail(404, "Not waiting");
  res.json({ ok: true });
}));
router.get("/inventory/bundle-stats", handle(async (req, res) => res.json(await require("../services/bundles").list(req.org))));

router.get("/payments/trx-claims", handle(async (req, res) => {
  const status = ["submitted", "paid", "rejected"].includes(req.query.status) ? req.query.status : "submitted";
  res.json(await require("../services/payments").claims(req.org, status));
}));
router.post("/payments/trx-claims/:id/verify", handle(async (req, res) => {
  const p = await require("../services/payments").verifyClaim(req.org, String(req.params.id), { ok: !!req.body?.ok, note: String(req.body?.note || "") }, req.user);
  res.json({ ok: true, status: p?.status || (req.body?.ok ? "paid" : "rejected") });
}));

router.get("/orders/:id/tracking-link", handle(async (req, res) => {
  const o = await Order.findOne({ _id: String(req.params.id), organizationId: req.org }).select("orderNo phone").lean();
  if (!o) throw fail(404, "Order not found");
  res.json({ url: await require("../services/tracking").trackingLink(req.org, o.orderNo), last4: require("../services/tracking").last4(o.phone) });
}));

module.exports = router;
