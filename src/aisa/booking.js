// Appointment booking (DIT-AISA-SRS-001 M18). Slots are UTC time buckets; one aisa_booking_slots row per
// resource × slot start × capacity unit with a unique index, so two holds can never take the same unit (AC-M18-01).
// hold → confirmed needs an unexpired hold (AC-M18-02); a reschedule takes the new slot before it lets the old one go (AC-M18-03).
const M = require("../models");
const { fail } = require("../lib/errors");
const { isDup, asPoisha } = require("./util");
const { inTx } = require("./wallet");

const HOLD_MINUTES = 10;
const MAX_RANGE_DAYS = 14;

// minutes east of UTC for a time zone at a moment (Asia/Dhaka = +360)
function tzOffset(tz, at) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(at.getTime() / 60000) * 60000) / 60000);
  } catch { return 360; }
}
const hm = (s) => { const [h, m] = String(s || "0:0").split(":").map(Number); return h * 60 + (m || 0); };

async function createService(org, body) {
  const s = await M.AisaService.create({ organizationId: org, name: String(body.name || "").trim(), durationMin: Math.round(Math.min(Math.max(parseInt(body.durationMin, 10) || 30, 5), 480) / 5) * 5, pricePoisha: asPoisha(body.pricePoisha ?? 0), capacity: Math.max(parseInt(body.capacity, 10) || 1, 1), leadTimeMin: Math.max(parseInt(body.leadTimeMin, 10) || 0, 0), cancelPolicy: String(body.cancelPolicy || ""), schedule: { timezone: "Asia/Dhaka", days: [0, 1, 2, 3, 4, 6], open: "10:00", close: "20:00", closures: [], ...(body.schedule || {}) } });
  const resources = [].concat(body.resources || [{ name: "Default", capacity: s.capacity }]);
  for (const r of resources) await M.AisaResource.create({ organizationId: org, serviceId: s._id, name: String(r.name || "Default"), capacity: Math.max(parseInt(r.capacity, 10) || 1, 1) });
  return s.toObject();
}

// Is this start a valid slot of the service (business hours, day, closures, lead time, grid)?
function validStart(service, start, now = new Date()) {
  const sch = service.schedule || {}, tz = sch.timezone || "Asia/Dhaka";
  const local = new Date(start.getTime() + tzOffset(tz, start) * 60000);
  const day = local.getUTCDay(), min = local.getUTCHours() * 60 + local.getUTCMinutes();
  const open = hm(sch.open || "10:00"), close = hm(sch.close || "20:00"), dur = service.durationMin;
  if (!(sch.days || []).includes(day)) return "closed that day";
  if (min < open || min + dur > close) return "outside business hours";
  if ((min - open) % dur !== 0) return "not on the slot grid";
  const ymd = local.toISOString().slice(0, 10);
  if ((sch.closures || []).includes(ymd)) return "closed on that date";
  if (start.getTime() < now.getTime() + (service.leadTimeMin || 0) * 60000) return "too soon (lead time)";
  return null;
}

async function expireHolds(org, filter = {}) {
  const old = await M.AisaBooking.find({ organizationId: org, status: "hold", expiresAt: { $lte: new Date() }, ...filter }).select("_id").lean();
  for (const b of old) {
    const done = await M.AisaBooking.updateOne({ _id: b._id, organizationId: org, status: "hold" }, { $set: { status: "expired" } });
    if (done.modifiedCount) await M.AisaBookingSlot.deleteMany({ organizationId: org, bookingId: b._id });
  }
  return old.length;
}

async function activeService(org, serviceId) {
  const s = await M.AisaService.findOne({ _id: String(serviceId), organizationId: org, active: true }).lean();
  if (!s) throw fail(404, "This service is not available", "SERVICE_INACTIVE");
  return s;
}

// Free slots between from and to (≤ 14 days), local display time included
async function searchSlots(org, { serviceId, from, to, limit = 20 }) {
  const s = await activeService(org, serviceId);
  const a = from ? new Date(from) : new Date(), b = to ? new Date(to) : new Date(a.getTime() + 3 * 86400e3);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b <= a) throw fail(400, "Give a valid time range", "INVALID_RANGE");
  if (b - a > MAX_RANGE_DAYS * 86400e3) throw fail(400, `The range can be at most ${MAX_RANGE_DAYS} days`, "INVALID_RANGE");
  const resources = await M.AisaResource.find({ organizationId: org, serviceId: s._id, active: true }).lean();
  await expireHolds(org, { serviceId: s._id });
  const taken = await M.AisaBookingSlot.aggregate([{ $match: { organizationId: org, resourceId: { $in: resources.map((r) => r._id) }, slotStart: { $gte: a, $lt: b } } }, { $group: { _id: { r: "$resourceId", t: "$slotStart" }, n: { $sum: 1 } } }]);
  const used = new Map(taken.map((t) => [`${t._id.r}|${new Date(t._id.t).toISOString()}`, t.n]));
  const step = s.durationMin * 60000, out = [];
  const startGrid = Math.ceil(a.getTime() / 300000) * 300000; // slots sit on 5-minute marks (durations are multiples of 5)
  for (let t = startGrid; t < b.getTime() && out.length < Math.min(limit, 100); t += 60000 * 5) {
    const start = new Date(t);
    if (validStart(s, start)) continue;
    for (const r of resources) {
      const free = r.capacity - (used.get(`${r._id}|${start.toISOString()}`) || 0);
      if (free > 0) { out.push({ slotRef: `${r._id}@${start.toISOString()}`, resourceId: r._id, resource: r.name, startsAt: start.toISOString(), endsAt: new Date(t + step).toISOString(), free, local: start.toLocaleString("en-GB", { timeZone: s.schedule?.timezone || "Asia/Dhaka" }) }); break; }
    }
  }
  return { service: { id: s._id, name: s.name, durationMin: s.durationMin, pricePoisha: s.pricePoisha }, slots: out };
}

// Take one capacity unit of the slot for HOLD_MINUTES
async function hold(org, { serviceId, slotRef, resourceId, startsAt, contact = {}, conversationId = null }) {
  if (slotRef) { const [r, t] = String(slotRef).split("@"); resourceId = r; startsAt = t; }
  const s = await activeService(org, serviceId);
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) throw fail(400, "Invalid start time", "INVALID");
  const why = validStart(s, start);
  if (why) throw fail(422, `This time can't be booked: ${why}`, "INVALID_SLOT");
  const r = await M.AisaResource.findOne({ _id: String(resourceId), organizationId: org, serviceId: s._id, active: true }).lean();
  if (!r) throw fail(404, "Resource not found", "NOT_FOUND");
  await expireHolds(org, { resourceId: r._id });
  const b = await M.AisaBooking.create({ organizationId: org, serviceId: s._id, resourceId: r._id, conversationId, contact: { name: String(contact.name || "").slice(0, 80), phone: String(contact.phone || "").slice(0, 20) }, startsAt: start, endsAt: new Date(start.getTime() + s.durationMin * 60000), expiresAt: new Date(Date.now() + HOLD_MINUTES * 60000), status: "hold" });
  for (let unit = 0; unit < r.capacity; unit++) {
    try { await M.AisaBookingSlot.create({ organizationId: org, resourceId: r._id, slotStart: start, capacityUnit: unit, bookingId: b._id }); return b.toObject(); } catch (e) { if (!isDup(e)) throw e; }
  }
  await M.AisaBooking.updateOne({ _id: b._id, organizationId: org }, { $set: { status: "canceled" } });
  throw fail(409, "This slot was just taken; choose another time", "SLOT_TAKEN");
}

// hold → confirmed. Same confirmKey again = the same booking (idempotent). Expired hold → 409, a new hold is needed.
async function confirm(org, holdId, { confirmKey }) {
  if (!confirmKey) throw fail(400, "confirmKey is required", "REQUIRED");
  const prior = await M.AisaBooking.findOne({ organizationId: org, confirmKey: String(confirmKey) }).lean();
  if (prior) return prior;
  const ok = await M.AisaBooking.findOneAndUpdate({ _id: String(holdId), organizationId: org, status: "hold", expiresAt: { $gt: new Date() } }, { $set: { status: "confirmed", confirmKey: String(confirmKey), expiresAt: null }, $inc: { revision: 1 } }, { new: true }).lean().catch(async (e) => { if (isDup(e)) return M.AisaBooking.findOne({ organizationId: org, confirmKey: String(confirmKey) }).lean(); throw e; });
  if (ok) return ok;
  const b = await M.AisaBooking.findOne({ _id: String(holdId), organizationId: org }).lean();
  if (!b) throw fail(404, "Hold not found", "NOT_FOUND");
  if (b.status === "hold") await expireHolds(org, { _id: b._id });
  throw fail(409, b.status === "hold" || b.status === "expired" ? "The hold has expired; hold a slot again" : `This booking is ${b.status}`, b.status === "hold" || b.status === "expired" ? "HOLD_EXPIRED" : "INVALID_STATE");
}

// New slot first, then the old one goes, in one transaction: if the new slot fails the booking stays as it was
async function reschedule(org, bookingId, { startsAt, resourceId }) {
  const b = await M.AisaBooking.findOne({ _id: String(bookingId), organizationId: org, status: "confirmed" }).lean();
  if (!b) throw fail(404, "Confirmed booking not found", "NOT_FOUND");
  const s = await activeService(org, b.serviceId);
  const start = new Date(startsAt);
  const why = Number.isNaN(start.getTime()) ? "invalid time" : validStart(s, start);
  if (why) throw fail(422, `This time can't be booked: ${why}`, "INVALID_SLOT");
  const r = await M.AisaResource.findOne({ _id: String(resourceId || b.resourceId), organizationId: org, serviceId: s._id, active: true }).lean();
  if (!r) throw fail(404, "Resource not found", "NOT_FOUND");
  await expireHolds(org, { resourceId: r._id });
  return inTx(async (session) => {
    let taken = false;
    for (let unit = 0; unit < r.capacity && !taken; unit++) {
      const exists = await M.AisaBookingSlot.findOne({ organizationId: org, resourceId: r._id, slotStart: start, capacityUnit: unit }).session(session).lean();
      if (exists) continue;
      await M.AisaBookingSlot.create([{ organizationId: org, resourceId: r._id, slotStart: start, capacityUnit: unit, bookingId: b._id }], { session });
      taken = true;
    }
    if (!taken) throw fail(409, "The new time is full; the original booking is kept", "SLOT_TAKEN");
    await M.AisaBookingSlot.deleteMany({ organizationId: org, bookingId: b._id, $or: [{ resourceId: { $ne: r._id } }, { slotStart: { $ne: start } }] }, { session });
    return M.AisaBooking.findOneAndUpdate({ _id: b._id, organizationId: org, revision: b.revision }, { $set: { resourceId: r._id, startsAt: start, endsAt: new Date(start.getTime() + s.durationMin * 60000) }, $inc: { revision: 1 } }, { new: true, session }).lean();
  }).catch((e) => { if (isDup(e)) throw fail(409, "The new time is full; the original booking is kept", "SLOT_TAKEN"); throw e; });
}

const NEXT = { hold: ["canceled", "expired"], confirmed: ["checked_in", "canceled", "no_show"], checked_in: ["completed"] };
async function setStatus(org, bookingId, to) {
  const b = await M.AisaBooking.findOne({ _id: String(bookingId), organizationId: org }).lean();
  if (!b) throw fail(404, "Booking not found", "NOT_FOUND");
  if (!(NEXT[b.status] || []).includes(to)) throw fail(409, `A ${b.status} booking can't become ${to}`, "INVALID_TRANSITION");
  const out = await M.AisaBooking.findOneAndUpdate({ _id: b._id, organizationId: org, status: b.status }, { $set: { status: to }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!out) throw fail(409, "The booking changed; reload", "REVISION_CONFLICT");
  if (["canceled", "no_show", "expired"].includes(to)) await M.AisaBookingSlot.deleteMany({ organizationId: org, bookingId: b._id });
  return out;
}

module.exports = { createService, searchSlots, hold, confirm, reschedule, setStatus, expireHolds, validStart, tzOffset, HOLD_MINUTES };
