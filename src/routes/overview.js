// Overview page numbers + bell notifications
const router = require("express").Router();
const { Notification } = require("../models");
const { handle } = require("../lib/errors");
const metrics = require("../services/metrics");

router.get("/overview", handle(async (req, res) => {
  res.json(await metrics.overview(req.org, req.query.period));
}));

router.get("/notifications", handle(async (req, res) => {
  const [rows, unread] = await Promise.all([
    Notification.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(30).lean(),
    Notification.countDocuments({ organizationId: req.org, read: false }),
  ]);
  res.json({ rows, unread });
}));

// The cards on top of the overview: urgent orders and "Low Stock & Urgent Refill" (services/notifications.js)
router.get("/alerts", handle(async (req, res) => {
  res.json(await require("../services/notifications").dashboardAlerts(req.org));
}));
router.post("/alerts/:id/read", handle(async (req, res) => {
  await Notification.updateOne({ _id: String(req.params.id), organizationId: req.org }, { read: true });
  res.json({ ok: true });
}));

router.post("/notifications/read", handle(async (req, res) => {
  await Notification.updateMany({ organizationId: req.org, read: false }, { read: true });
  res.json({ ok: true });
}));

module.exports = router;
