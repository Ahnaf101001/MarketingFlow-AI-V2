// Returns, exchanges and refunds (SRS 9.11). Eligibility and amounts come from rules and code, never from the AI.
//   requested -> approved | rejected -> pickup -> received -> inspected -> refunded | exchanged | closed
const { ReturnRequest, ReturnInspection, Order, Product } = require("../models");
const { fail } = require("../lib/errors");
const M = require("../lib/money");
const { nextNumber } = require("../lib/tx");
const { notify } = require("../lib/notify");
const { emit } = require("../platform/events");
const { audit } = require("../platform/audit");
const stock = require("./stock");
const payments = require("./payments");

const CONDITIONS = ["unopened", "opened", "used", "damaged", "wrong item"];
const CLASSES = ["Resellable", "Damaged", "Repair", "Supplier Return"];
const FIELD = { Damaged: "damaged", Repair: "repair", "Supplier Return": "supplierReturn" };

// Each rule is listed with its answer (FR-COM-RET-01)
async function eligibility(org, order, { items, reason, proof = [], condition = "" }) {
  const rules = await require("./orders").policy(org);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add("Order was delivered", ["delivered", "completed"].includes(order.status), `status: ${order.status}`);
  const at = order.deliveredAt || order.updatedAt;
  const days = Math.floor((Date.now() - new Date(at)) / 86400e3);
  add(`Within ${rules.returnDays} days`, days <= rules.returnDays, `${days} days ago`);
  add("Items belong to the order", items.every((i) => { const l = order.items.find((x) => x.variantId === i.variantId); return l && i.qty > 0 && i.qty <= l.qty; }), "");
  const before = await ReturnRequest.find({ organizationId: org, orderId: order._id, status: { $ne: "rejected" } }).lean();
  add("Not returned before", items.every((i) => { const done = before.flatMap((r) => r.items).filter((x) => x.variantId === i.variantId).reduce((n, x) => n + x.qty, 0); const l = order.items.find((x) => x.variantId === i.variantId); return l && done + i.qty <= l.qty; }), `${before.length} earlier requests`);
  const products = await Product.find({ organizationId: org, _id: { $in: order.items.map((i) => i.productId) } }).select("name attributes info").lean();
  const noReturn = products.find((p) => /no return|non[- ]?returnable|ফেরত (নয়|যোগ্য নয়|হবে না)/i.test([p.attributes?.return_policy, p.attributes?.exchange_policy, ...(p.info || []).filter((x) => /return|exchange|ফেরত/i.test(x.label)).map((x) => x.value)].filter(Boolean).join(" ")));
  add("Product policy allows it", !noReturn, noReturn ? `${noReturn.name}: not returnable` : "");
  // a damaged or wrong item is the shop's mistake and may always come back; anything else has to be in an accepted state (FR-COM-RET-01)
  const accepted = rules.returnConditions?.length ? rules.returnConditions : CONDITIONS;
  add("Item condition is accepted", !condition || accepted.includes(condition), condition ? `${condition}; accepted: ${accepted.join(", ")}` : "not stated: checked at the inspection");
  add("Reason is given", String(reason || "").trim().length > 2, "");
  if (rules.returnNeedsProof) add("Photo proof", proof.length > 0, `${proof.length} files`);
  return { ok: checks.every((c) => c.ok), checks };
}

// What the customer gets back: the price really paid for these units (after their share of the discount) plus its tax.
// The delivery fee is refunded only when the whole order comes back because of the shop's mistake.
function refundFor(order, items, { shopsFault = false } = {}) {
  const weights = order.items.map((l) => M.toMinor(M.mul(l.price, l.qty)));
  const discounts = M.split(order.discount || 0, weights), taxes = M.split(order.tax || 0, weights);
  let total = 0, all = true;
  order.items.forEach((l, i) => {
    const back = items.find((x) => x.variantId === l.variantId)?.qty || 0;
    if (back < l.qty) all = false;
    if (!back) return;
    const paid = M.add(M.sub(M.mul(l.price, l.qty), discounts[i]), taxes[i]);
    total = M.add(total, back === l.qty ? paid : M.fromMinor(Math.round((M.toMinor(paid) * back) / l.qty)));
  });
  if (all && shopsFault) total = M.add(total, order.deliveryFee || 0);
  return total;
}

async function request(org, input, by) {
  const order = await Order.findOne({ organizationId: org, ...(input.orderId ? { _id: input.orderId } : { orderNo: String(input.orderNo || "").trim() }) }).lean();
  if (!order) throw fail(404, "Order not found");
  // the same product in two lines counts together
  const asked = new Map();
  for (const i of input.items || []) asked.set(i.variantId, (asked.get(i.variantId) || 0) + Math.max(1, Math.floor(Number(i.qty)) || 1));
  const items = (asked.size ? [...asked].map(([variantId, qty]) => ({ variantId, qty })) : order.items.map((l) => ({ variantId: l.variantId, qty: l.qty }))).map((i) => { const l = order.items.find((x) => x.variantId === i.variantId); return { variantId: i.variantId, productId: l?.productId, name: l ? `${l.name}${l.variantName ? ` (${l.variantName})` : ""}` : "", qty: Number(i.qty) || 1 }; });
  const kind = ["refund", "exchange", "return"].includes(input.kind) ? input.kind : "refund";
  const condition = input.condition ? String(input.condition) : "";
  if (condition && !CONDITIONS.includes(condition)) throw fail(400, `Condition: ${CONDITIONS.join(", ")}`);
  const e = await eligibility(org, order, { items, reason: input.reason, proof: input.proof, condition });
  const r = await ReturnRequest.create({ organizationId: org, number: await nextNumber("return", "RET-", 5, org), orderId: order._id, orderNo: order.orderNo, customerName: order.customerName, phone: order.phone, kind, items, condition, reason: String(input.reason || "").slice(0, 500), proof: input.proof || [], eligible: e.ok, eligibility: e.checks, refundAmount: kind === "refund" ? refundFor(order, items, { shopsFault: /damaged|wrong|defect|নষ্ট|ভুল|ভাঙা/i.test(input.reason || "") }) : 0, note: `by ${by}` });
  await notify(org, `↩️ Return request ${r.number}`, `${order.customerName} · #${order.orderNo} · ${e.ok ? "fits the policy" : "does not fit the policy"}`, "returns");
  await emit(org, "return.requested", { returnId: r._id, number: r.number, orderId: order._id, orderNo: order.orderNo, eligible: e.ok }, { id: `return:${r._id}` });
  return r.toObject();
}

// The courier brought a parcel back without a request
async function openForOrder(org, order, { by, reason }) {
  if (await ReturnRequest.exists({ organizationId: org, orderId: order._id, status: { $nin: ["rejected", "closed", "refunded", "exchanged"] } })) return received(org, order._id, by);
  const items = order.items.map((l) => ({ variantId: l.variantId, productId: l.productId, name: l.name, qty: l.qty }));
  return ReturnRequest.create({ organizationId: org, number: await nextNumber("return", "RET-", 5, org), orderId: order._id, orderNo: order.orderNo, customerName: order.customerName, phone: order.phone, kind: "return", items, reason, eligible: true, status: "received", note: `by ${by || "system"}` });
}

async function decide(org, id, { approve, note = "", override = false }, user) {
  const r = await ReturnRequest.findOne({ _id: id, organizationId: org });
  if (!r) throw fail(404, "Return not found");
  if (r.status !== "requested") throw fail(409, "This was already decided");
  if (approve && !r.eligible && !override) throw fail(409, "It doesn't fit the policy. Approve anyway needs a note.", "NOT_ELIGIBLE");
  if ((override || !approve) && !note.trim()) throw fail(400, "Write why");
  Object.assign(r, { status: approve ? "approved" : "rejected", decidedBy: user.name, note });
  await r.save();
  await audit(org, `return.${r.status}`, { entity: "ReturnRequest", entityId: r._id, summary: `${r.number} ${note}`, actor: user });
  return r.toObject();
}

async function schedulePickup(org, id, { pickupAt, courierKey }, by) {
  const r = await ReturnRequest.findOne({ _id: id, organizationId: org });
  if (!r || r.status !== "approved") throw fail(400, "Approve the return first");
  const s = await require("./couriers").createShipment(org, { orderId: r.orderId, courierKey, kind: "return", items: r.items, pickupAt }, by);
  Object.assign(r, { status: "pickup", pickupAt: pickupAt || new Date() });
  await r.save();
  return { ...r.toObject(), shipment: s };
}

// The parcel is here: it waits in quarantine, not in the sellable stock
// A bundle comes back as its parts
async function unitsOf(org, orderId) {
  const order = await Order.findOne({ _id: orderId, organizationId: org }).select("items").lean();
  return (item, qty = item.qty) => { const l = order?.items.find((x) => x.variantId === item.variantId); return stock.partsOf({ productId: item.productId, variantId: item.variantId, parts: l?.parts, qty }); };
}
async function received(org, orderId, by) {
  const units = await unitsOf(org, orderId);
  const rows = await ReturnRequest.find({ organizationId: org, orderId, status: { $in: ["approved", "pickup"] } });
  for (const r of rows) {
    const claimed = await ReturnRequest.updateOne({ _id: r._id, organizationId: org, status: { $in: ["approved", "pickup"] } }, { status: "received" });
    if (!claimed.modifiedCount) continue;
    for (const l of r.items.flatMap((i) => units(i))) await stock.moveUnsellable(org, l, "quarantine", l.qty, { orderNo: r.orderNo, reason: "return_received", by });
  }
  return rows.length;
}
async function receive(org, id, by) {
  const r = await ReturnRequest.findOne({ _id: id, organizationId: org }).lean();
  if (!r) throw fail(404, "Return not found");
  if (!["approved", "pickup"].includes(r.status)) throw fail(400, "Approve the return first");
  await received(org, r.orderId, by);
  return ReturnRequest.findOne({ _id: id, organizationId: org }).lean();
}

// results: [{ variantId, qty, condition, stockClass, note }]. Only "Resellable" goes back to the sellable stock (rule 5).
async function inspect(org, id, { results }, user) {
  const r = await ReturnRequest.findOne({ _id: id, organizationId: org });
  if (!r) throw fail(404, "Return not found");
  if (r.status !== "received") throw fail(400, "Mark the parcel as received first");
  for (const x of results || []) {
    if (!CONDITIONS.includes(x.condition) || !CLASSES.includes(x.stockClass)) throw fail(400, "Choose a condition and a stock class for every item");
    if (!r.items.some((i) => i.variantId === x.variantId) || !(Number.isInteger(Number(x.qty)) && Number(x.qty) > 0)) throw fail(400, "Write a whole number of units for the items of this return");
  }
  const perItem = (v) => (results || []).filter((x) => x.variantId === v).reduce((n, x) => n + (Number(x.qty) || 0), 0);
  if (r.items.some((i) => perItem(i.variantId) !== i.qty)) throw fail(400, "Inspect every unit that came back");
  const claimed = await ReturnRequest.updateOne({ _id: r._id, organizationId: org, status: "received" }, { status: "inspected", inspectedAt: new Date() });
  if (!claimed.modifiedCount) throw fail(409, "Already inspected");
  const units = await unitsOf(org, r.orderId);
  for (const x of results) {
    const item = r.items.find((i) => i.variantId === x.variantId);
    const line = { productId: item.productId, variantId: x.variantId, qty: Number(x.qty) };
    await ReturnInspection.create({ organizationId: org, returnId: r._id, ...line, condition: x.condition, stockClass: x.stockClass, note: x.note || "", inspector: user.name });
    for (const u of units(line)) {
      await stock.moveUnsellable(org, u, "quarantine", -u.qty, { orderNo: r.orderNo, reason: "return_inspected", by: user.name });
      if (x.stockClass === "Resellable") await stock.putBack(org, u, r.orderNo, { reason: "return_resellable", by: user.name });
      else await stock.moveUnsellable(org, u, FIELD[x.stockClass], u.qty, { orderNo: r.orderNo, reason: `return_${FIELD[x.stockClass]}`, by: user.name });
    }
  }
  await audit(org, "return.inspected", { entity: "ReturnRequest", entityId: r._id, summary: r.number, after: results, actor: user });
  await require("./crm").recount(org, r.phone).catch(() => {});
  return ReturnRequest.findOne({ _id: id, organizationId: org }).lean();
}

// Finish: ask for the refund (approval flow), make the exchange order, or just close
async function finish(org, id, { action, amount, items }, user) {
  const r = await ReturnRequest.findOne({ _id: id, organizationId: org });
  if (!r) throw fail(404, "Return not found");
  if (r.status !== "inspected") throw fail(400, "Inspect the parcel first");
  if (r.disputed) throw fail(409, "The customer disputes this. A person has to solve it first.");
  if (action === "refund") {
    const order = await Order.findOne({ _id: r.orderId, organizationId: org }).lean();
    const max = refundFor(order, r.items, { shopsFault: true });
    const value = amount === undefined || amount === "" ? r.refundAmount || refundFor(order, r.items) : Number(amount);
    if (M.cmp(value, max) > 0) throw fail(400, `The refund can be at most ${max}`);
    // claimed first, so two clicks ask for one refund
    const claimed = await ReturnRequest.updateOne({ _id: r._id, organizationId: org, status: "inspected" }, { status: "refunded", refundAmount: value });
    if (!claimed.modifiedCount) throw fail(409, "This return was just finished");
    const refund = await payments.refundRequest(org, { orderId: r.orderId, amount: value, reason: `Return ${r.number}: ${r.reason}`, returnId: r._id }, user)
      .catch(async (e) => { await ReturnRequest.updateOne({ _id: r._id, organizationId: org }, { status: "inspected" }); throw e; });
    Object.assign(r, { status: "refunded", refundAmount: value });
    return { ...r.toObject(), refund };
  }
  if (action === "exchange") {
    const o = await Order.findOne({ _id: r.orderId, organizationId: org }).lean();
    const credit = refundFor(o, r.items);
    const order = await require("./orders").createOrder(org, { customerName: o.customerName, phone: o.phone, address: o.address, district: o.district, items: items?.length ? items : r.items, discount: credit, source: "manual", allowDouble: true, notes: `Exchange for ${r.orderNo} (${r.number})`, conversationId: o.conversationId, psid: o.psid, idemKey: `exchange:${r._id}` }, user.name);
    Object.assign(r, { status: "exchanged", exchangeOrderId: order._id });
    await r.save();
    return { ...r.toObject(), exchangeOrder: order.orderNo };
  }
  r.status = "closed";
  await r.save();
  return r.toObject();
}

async function dispute(org, id, note, { open = true, user = null } = {}) {
  if (!String(note || "").trim()) throw fail(400, open ? "Write what the customer disputes" : "Write how it was solved");
  const r = await ReturnRequest.findOneAndUpdate({ _id: id, organizationId: org, disputed: !open }, { disputed: open, note }, { new: true }).lean();
  if (!r) throw (await ReturnRequest.exists({ _id: id, organizationId: org })) ? fail(409, open ? "It is already disputed" : "It is not disputed") : fail(404, "Return not found");
  await audit(org, open ? "return.disputed" : "return.dispute_closed", { entity: "ReturnRequest", entityId: r._id, summary: `${r.number} ${note}`, actor: user });
  if (!open) { await notify(org, `Refund dispute closed: ${r.number}`, note, "returns"); return r; }
  await notify(org, `⚠️ Refund dispute ${r.number}`, note || r.reason, "returns");
  await emit(org, "refund.disputed", { returnId: r._id, orderNo: r.orderNo });
  return r;
}

async function analytics(org, days = 90) {
  const since = new Date(Date.now() - days * 86400e3);
  const [reasons, kinds, classes, orders] = await Promise.all([
    ReturnRequest.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since } } }, { $group: { _id: "$reason", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 15 }]),
    ReturnRequest.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    ReturnInspection.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since } } }, { $group: { _id: "$stockClass", n: { $sum: "$qty" } } }]),
    Order.countDocuments({ organizationId: org, deliveredAt: { $gte: since } }),
  ]);
  return { reasons, kinds, classes, delivered: orders };
}

module.exports = { CONDITIONS, CLASSES, eligibility, refundFor, request, openForOrder, decide, schedulePickup, received, receive, inspect, finish, dispute, analytics };
