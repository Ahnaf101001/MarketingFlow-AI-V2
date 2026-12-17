// The dispatch job of an order (Feature 2): couriers.assignOptimalCourier picks the courier / own rider in code, the pick is
// written on the order (assignedCourier, assignedRider, assignmentReason, assignedAt) and kept as ONE DispatchJob per order.
// A suspected fake or held order never gets a courier. Booking with the courier's API happens by itself only when the shop
// turned on "Book the picked courier by itself" (Setup → Policies) and the order is confirmed; otherwise the job waits as
// "ready" for a person to press Book (no parcel is ever created at a courier without that switch).
const { Order, DispatchJob, Organization } = require("../models");
const couriers = require("./couriers");
const { fail } = require("../lib/errors");

const BOOKABLE = ["confirmed", "processing", "packed"];

async function saveJob(org, order, set) {
  return DispatchJob.findOneAndUpdate({ organizationId: org, orderId: order._id }, { $set: { orderNo: order.orderNo, priority: order.priority || "normal", ...set }, $inc: { attempts: 1 }, $setOnInsert: { organizationId: org, orderId: order._id } }, { upsert: true, new: true }).lean();
}

async function dispatchOrder(org, orderId, { by = "dispatch", force = false } = {}) {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  const booked = await DispatchJob.findOne({ organizationId: org, orderId: order._id, status: "booked" }).lean();
  if (booked && !force) return { ok: true, already: true, job: booked };
  const a = await couriers.assignOptimalCourier(org, order, { force });
  if (!a.ok) {
    const job = await saveJob(org, order, { status: "blocked", reason: a.blocked, error: "" });
    return { ok: false, blocked: a.blocked, job };
  }
  const fresh = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  let job = await saveJob(org, order, { courierKey: fresh.assignedCourier, riderId: fresh.assignedRider || null, riderName: a.pick.kind === "rider" ? a.pick.name : "", score: a.pick.score || 0, reason: fresh.assignmentReason, candidates: a.ranked || [], status: job0(fresh) });
  const o = await Organization.findById(org).select("commerce").lean();
  const auto = !!o?.commerce?.autoBookCourier;
  const canBook = auto && BOOKABLE.includes(fresh.status) && a.pick.kind === "courier" && !a.pick.byHand && fresh.assignedCourier !== "sandbox";
  if (canBook) {
    try {
      const sh = await couriers.createShipment(org, { orderId: fresh._id, courierKey: fresh.assignedCourier }, by);
      job = await saveJob(org, order, { status: "booked", shipmentId: sh._id, error: "" });
    } catch (e) {
      job = await saveJob(org, order, { status: "failed", error: String(e.message).slice(0, 300) });
    }
  }
  // the urgent card now names the courier
  if (fresh.priority === "urgent") await require("./notifications").urgentOrder(org, fresh).catch(() => null);
  return { ok: true, pick: a.pick, ranked: a.ranked, zoneClass: a.zoneClass, job };
}
// "ready" = picked, a person books it; "waiting" = picked, the order is not confirmed yet
const job0 = (o) => (BOOKABLE.includes(o.status) ? "ready" : "waiting");

module.exports = { dispatchOrder, BOOKABLE };
