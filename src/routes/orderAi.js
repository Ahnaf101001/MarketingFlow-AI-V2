// Order AI on an order (Order AI Master Specification, Book 1 sections 6, 8, 9): the risk score with its reasons, the
// suggested courier (staff press "Book"; nothing is booked by itself while autoDispatch is off), and the two things only
// a person may do: clear a check, approve a large order. Mounted at /api; the paths sit under /orders so the
// permission table (platform/permissions.js) applies as for every other order action.
//   GET  /orders/:id/order-ai            risk, suggestion, what still stops dispatch
//   POST /orders/:id/order-ai/refresh    score and suggest again (WF-COM-024 steps, run here), alerts re-synced
//   POST /orders/:id/order-ai/clear      a person cleared the check (hold / verify)
//   POST /orders/:id/order-ai/approve    a person approved a large order (vip threshold, ৳10,000)
//   GET  /overview/order-alerts          open Order AI notifications for the Home panel
const router = require("express").Router();
const { Order, Organization, Notification } = require("../models");
const { handle, fail } = require("../lib/errors");
const orderAi = require("../services/orderAi");
const steps = () => require("../services/workflowSteps").STEPS;

const load = async (req) => {
  const o = await Order.findOne({ _id: String(req.params.id), organizationId: req.org }).lean();
  if (!o) throw fail(404, "Order not found");
  return o;
};
const settingsOf = (org) => Organization.findById(org).select("commerce").lean();
async function view(org, o) {
  const settings = await settingsOf(org);
  const s = orderAi.settingsOf(settings);
  return {
    risk: o.orderAi?.risk || null,
    courier: o.orderAi?.courier || null,
    assignmentReason: o.assignmentReason || "",
    needsApproval: (Number(o.total) || 0) >= s.approvalFrom, approvedBy: orderAi.approvedBy(o) || "",
    holdClearedBy: o.orderAi?.holdClearedBy || "",
    dispatchStop: orderAi.canDispatch(o, settings), autoDispatch: s.autoDispatch, approvalFrom: s.approvalFrom,
  };
}

router.get("/orders/:id/order-ai", handle(async (req, res) => res.json(await view(req.org, await load(req)))));
router.post("/orders/:id/order-ai/refresh", handle(async (req, res) => {
  const o = await load(req);
  const S = steps();
  await S["orderai.risk"](req.org, { orderId: o._id });
  await S["orderai.courier"](req.org, { orderId: o._id });
  await S["orderai.alerts"](req.org, { orderId: o._id });
  res.json(await view(req.org, await load(req)));
}));
const by = (req) => String(req.user?.name || req.user?.email || "staff").slice(0, 80);
router.post("/orders/:id/order-ai/clear", handle(async (req, res) => {
  const o = await load(req);
  await orderAi.readyOrderAi(req.org, o._id);
  await Order.updateOne({ _id: o._id, organizationId: req.org }, { $set: { "orderAi.holdClearedBy": by(req), "orderAi.holdClearedAt": new Date() }, $push: { history: { status: o.status, by: by(req), note: "Order AI check cleared by a person", at: new Date() } } });
  await steps()["orderai.alerts"](req.org, { orderId: o._id });
  res.json(await view(req.org, await load(req)));
}));
router.post("/orders/:id/order-ai/approve", handle(async (req, res) => {
  const o = await load(req);
  await Order.updateOne({ _id: o._id, organizationId: req.org }, { $set: { approvedBy: by(req) }, $push: { history: { status: o.status, by: by(req), note: "Large order approved by a person", at: new Date() } } });
  await steps()["orderai.alerts"](req.org, { orderId: o._id });
  res.json(await view(req.org, await load(req)));
}));
router.get("/overview/order-alerts", handle(async (req, res) => {
  const rows = await Notification.find({ organizationId: req.org, kind: { $in: ["order_alert", "stock_alert"] }, read: false }).sort({ updatedAt: -1 }).limit(20).lean();
  res.json(rows.map((n) => ({ _id: n._id, title: n.title, message: n.message, view: n.view, priority: n.priority, type: n.data?.type || "", level: n.data?.level || "", updatedAt: n.updatedAt })));
}));

module.exports = router;
