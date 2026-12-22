// Stock (SRS 9.8). Available = on hand − reserved − allocated, for every variant and every location.
//   pending order   -> reserve  (held for a limited time)
//   confirmed/paid  -> deduct   (Organization.commerce.deductAt: confirm | paid | ship)
//   not completed   -> release  (by hand, or when the time is over)
//   returned parcel -> quarantine; only the inspection puts it back as sellable (services/returns.js)
// Product.variants holds the totals of all locations, StockLevel the numbers of each location. Both change in one
// transaction with the ledger row (StockMovement, append only).
const { Product, StockMovement, StockLevel, StockReservation, Warehouse, Bundle, Batch, SerialNumber } = require("../models");
const { fail } = require("../lib/errors");
const { tx } = require("../lib/tx");
const { activeOffer, applyOffer } = require("../lib/offer");
const { runTenant } = require("../lib/tenant");

// Normal price of an option (its own price, or the product price)
const fullPriceOf = (product, variant) => (variant && variant.price != null ? Number(variant.price) : Number(product.price) || 0);
// The price the customer pays today: the normal price minus a running offer
const priceOf = (product, variant) => applyOffer(fullPriceOf(product, variant), activeOffer(product));
const labelOf = (product, variant) => (variant && variant.name !== "Default" ? `${product.name} · ${variant.name}` : product.name);

// Changes one variant's totals. `onlyIf` adds a condition (e.g. enough available stock).
async function changeVariant(org, line, change, onlyIf = {}, session = null) {
  const inc = {};
  for (const [field, n] of Object.entries(change)) if (n) inc[`variants.$.${field}`] = n;
  return Product.findOneAndUpdate(
    { _id: line.productId, organizationId: org, variants: { $elemMatch: { _id: line.variantId, ...onlyIf } } },
    { $inc: inc },
    { new: true, session }
  ).lean();
}

async function logMovement(org, product, variantId, data, session = null) {
  const variant = product.variants.find((v) => v._id === variantId);
  await StockMovement.create([{ organizationId: org, productId: product._id, variantId, label: labelOf(product, variant), ...data }], { session });
}

/* ---------- locations ---------- */
async function defaultWarehouse(org, session = null) {
  const w = await Warehouse.findOne({ organizationId: org, active: true }).sort({ isDefault: -1, createdAt: 1 }).session(session).lean();
  if (w) return w;
  await Warehouse.updateOne({ organizationId: org, name: "Main warehouse" }, { $setOnInsert: { isDefault: true } }, { upsert: true });
  return Warehouse.findOne({ organizationId: org, name: "Main warehouse" }).lean();
}

// The first time a variant is used, all its stock sits in the default location
async function ensureLevels(org, productId, variantId, session = null) {
  const rows = await StockLevel.find({ organizationId: org, variantId }).session(session).lean();
  if (rows.length) return rows;
  const p = await Product.findOne({ _id: productId, organizationId: org }).session(session).lean();
  const v = p?.variants.find((x) => x._id === variantId);
  if (!v) return [];
  const w = await defaultWarehouse(org, session);
  await StockLevel.updateOne({ organizationId: org, variantId, warehouseId: w._id }, { $setOnInsert: { productId, onHand: v.onHand || 0, reserved: v.reserved || 0 } }, { upsert: true, session });
  return StockLevel.find({ organizationId: org, variantId }).session(session).lean();
}
const free = (l) => l.onHand - l.reserved - l.allocated;

// Which locations give the units: the wanted one first, then the ones with most stock
function chooseLevels(levels, qty, wanted, force) {
  const sorted = [...levels].sort((a, b) => (b.warehouseId === wanted) - (a.warehouseId === wanted) || free(b) - free(a));
  const one = sorted.find((l) => free(l) >= qty && (!wanted || l.warehouseId === wanted)) || sorted.find((l) => free(l) >= qty);
  if (one) return [[one, qty]];
  const out = [];
  let left = qty;
  for (const l of sorted) { const take = Math.min(left, Math.max(0, free(l))); if (take) { out.push([l, take]); left -= take; } if (!left) break; }
  if (left && force) { out.push([sorted[0], left]); left = 0; }
  return left ? null : out;
}

// A bundle is sold as one product but its parts leave the stock
const partsOf = (line) => (line.parts?.length ? line.parts.map((p) => ({ productId: p.productId, variantId: p.variantId, qty: p.qty * line.qty, always: line.always })) : [line]);

/* ---------- reserve / release / deduct / restore ---------- */
// New order: hold units so nobody else can buy them. All lines or none. Returns false if there is not enough stock.
async function reserveAll(org, lines, { orderNo, orderId = null, minutes = 0, warehouseId = null }) {
  const missing = { line: null };
  const done = await tx(async (session) => {
    for (const line of lines.flatMap((l) => partsOf(l).map((p) => ({ ...p, label: l.name })))) {
      const levels = await ensureLevels(org, line.productId, line.variantId, session);
      const p = await changeVariant(org, line, { reserved: line.qty, available: -line.qty }, line.always ? {} : { available: { $gte: line.qty } }, session);
      const picks = p && levels.length ? chooseLevels(levels, line.qty, warehouseId, true) : null;
      if (!p) { missing.line = line; throw Object.assign(new Error("no stock"), { noStock: true }); }
      for (const [level, qty] of picks || []) {
        await StockLevel.updateOne({ _id: level._id, organizationId: org }, { $inc: { reserved: qty } }, { session });
        await StockReservation.create([{ organizationId: org, orderId, orderNo, productId: line.productId, variantId: line.variantId, warehouseId: level.warehouseId, qty, expiresAt: minutes ? new Date(Date.now() + minutes * 60e3) : null }], { session });
      }
      await logMovement(org, p, line.variantId, { reservedChange: line.qty, reason: "order_reserve", orderNo, refId: orderId }, session);
    }
    return true;
  }).catch((e) => { if (e.noStock) return false; throw e; });
  if (done) await afterChange(org, lines, "reserve");
  return done ? { ok: true } : { ok: false, line: missing.line };
}

// Closes the held reservations of an order. outcome: "released" (back to the shelf) or "deducted" (leaves the stock)
async function closeReservations(org, orderNo, outcome, { reason, refId = null, onlyVariants = null } = {}) {
  const touched = [];
  await tx(async (session) => {
    touched.length = 0;
    const rows = await StockReservation.find({ organizationId: org, orderNo, status: "held", ...(onlyVariants ? { variantId: { $in: onlyVariants } } : {}) }).session(session).lean();
    for (const r of rows) {
      const claimed = await StockReservation.updateOne({ _id: r._id, organizationId: org, status: "held" }, { status: outcome }, { session });
      if (!claimed.modifiedCount) continue;
      const out = outcome === "deducted";
      const p = await changeVariant(org, r, out ? { reserved: -r.qty, onHand: -r.qty } : { reserved: -r.qty, available: r.qty }, {}, session);
      await StockLevel.updateOne({ organizationId: org, variantId: r.variantId, warehouseId: r.warehouseId }, { $inc: out ? { reserved: -r.qty, onHand: -r.qty } : { reserved: -r.qty } }, { session });
      if (p) await logMovement(org, p, r.variantId, { reservedChange: -r.qty, onHandChange: out ? -r.qty : 0, reason: reason || (out ? "order_deduct" : "order_release"), orderNo, refId, warehouseId: r.warehouseId }, session);
      if (out) await takeFromBatches(org, r, session);
      touched.push(r);
    }
  });
  if (touched.length) await afterChange(org, touched, outcome === "deducted" ? "confirm" : outcome || "release");
  return touched;
}

// Orders from before this version have no reservation rows: move the totals only
async function legacyMove(org, lines, orderNo, change, reason) {
  for (const l of lines.flatMap(partsOf)) {
    const p = await changeVariant(org, l, change(l.qty));
    if (p) await logMovement(org, p, l.variantId, { reservedChange: change(l.qty).reserved || 0, onHandChange: change(l.qty).onHand || 0, reason, orderNo });
    const w = await defaultWarehouse(org);
    const c = change(l.qty);
    await StockLevel.updateOne({ organizationId: org, variantId: l.variantId, warehouseId: w._id }, { $inc: { reserved: c.reserved || 0, onHand: c.onHand || 0 } });
  }
}
async function release(org, lines, orderNo) {
  const closed = await closeReservations(org, orderNo, "released");
  if (!closed.length && !(await StockReservation.exists({ organizationId: org, orderNo }))) await legacyMove(org, lines, orderNo, (q) => ({ reserved: -q, available: q }), "order_release");
}
async function deduct(org, lines, orderNo, reason = "order_deduct") {
  const closed = await closeReservations(org, orderNo, "deducted", { reason });
  if (!closed.length && !(await StockReservation.exists({ organizationId: org, orderNo }))) await legacyMove(org, lines, orderNo, (q) => ({ reserved: -q, onHand: -q }), reason);
}
// A confirmed order is cancelled after its stock was deducted: the units never left the shop
async function restore(org, lines, orderNo, warehouseId = null) {
  for (const l of lines.flatMap(partsOf)) await putBack(org, l, orderNo, { reason: "order_restore", warehouseId });
}

// First expiring, first out (FEFO, FR-COM-INV-04)
async function takeFromBatches(org, r, session) {
  let left = r.qty;
  const batches = await Batch.find({ organizationId: org, variantId: r.variantId, status: "active", qty: { $gt: 0 } }).sort({ expiresAt: 1, createdAt: 1 }).session(session).lean();
  for (const b of batches) {
    if (!left) break;
    const n = Math.min(left, b.qty);
    await Batch.updateOne({ _id: b._id, organizationId: org }, { $inc: { qty: -n } }, { session });
    left -= n;
  }
}

// Units back on the shelf, sellable at once (after inspection, or a corrected cancellation)
async function putBack(org, line, orderNo, { reason = "return", warehouseId = null, by = "" } = {}) {
  await tx(async (session) => {
    await ensureLevels(org, line.productId, line.variantId, session);
    const p = await changeVariant(org, line, { onHand: line.qty, available: line.qty }, {}, session);
    if (!p) return;
    const w = warehouseId || (await defaultWarehouse(org, session))._id;
    await StockLevel.updateOne({ organizationId: org, variantId: line.variantId, warehouseId: w }, { $inc: { onHand: line.qty }, $setOnInsert: { productId: line.productId } }, { upsert: true, session });
    await logMovement(org, p, line.variantId, { onHandChange: line.qty, reason, orderNo, warehouseId: w, by }, session);
  });
  await afterChange(org, [line]);
}

// Stock that is in the building but can't be sold: quarantine | damaged | repair | supplierReturn
async function moveUnsellable(org, line, field, delta, { orderNo = null, reason, warehouseId = null, by = "" }) {
  await tx(async (session) => {
    await ensureLevels(org, line.productId, line.variantId, session);
    const w = warehouseId || (await defaultWarehouse(org, session))._id;
    const p = await Product.findOne({ _id: line.productId, organizationId: org }).session(session).lean();
    await StockLevel.updateOne({ organizationId: org, variantId: line.variantId, warehouseId: w }, { $inc: { [field]: delta }, $setOnInsert: { productId: line.productId } }, { upsert: true, session });
    if (p) await logMovement(org, p, line.variantId, { reason, orderNo, warehouseId: w, note: `${field} ${delta > 0 ? "+" : ""}${delta}`, by }, session);
  });
}

// Manual change (restock, damage, count correction)
async function adjust(org, productId, variantId, change, reason, note = "", { warehouseId = null, by = "", refId = null } = {}) {
  if (!Number.isInteger(change) || change === 0) throw fail(400, "Enter a whole number, e.g. 10 or -2");
  const p = await tx(async (session) => {
    const levels = await ensureLevels(org, productId, variantId, session);
    const w = warehouseId || (levels.find((l) => change > 0 || free(l) >= -change) || levels[0])?.warehouseId || (await defaultWarehouse(org, session))._id;
    const level = levels.find((l) => l.warehouseId === w);
    if (change < 0 && (!level || free(level) < -change)) throw fail(400, "Not enough available stock here (units held by open orders can't be removed)");
    const product = await changeVariant(org, { productId, variantId }, { onHand: change, available: change }, change < 0 ? { available: { $gte: -change } } : {}, session);
    if (!product) throw fail(400, change < 0 ? "Not enough available stock (units held by open orders can't be removed)" : "Variant not found");
    await StockLevel.updateOne({ organizationId: org, variantId, warehouseId: w }, { $inc: { onHand: change }, $setOnInsert: { productId } }, { upsert: true, session });
    await logMovement(org, product, variantId, { onHandChange: change, reason, note, warehouseId: w, by, refId }, session);
    return product;
  });
  await afterChange(org, [{ productId, variantId }], "adjust");
  return p;
}

// Between two locations. The totals don't change.
async function transfer(org, { productId, variantId, qty }, fromId, toId, number, by) {
  await tx(async (session) => {
    const levels = await ensureLevels(org, productId, variantId, session);
    const from = levels.find((l) => l.warehouseId === fromId);
    if (!from || free(from) < qty) throw fail(400, "Not enough available stock in the first location");
    const ok = await StockLevel.updateOne({ _id: from._id, organizationId: org, $expr: { $gte: [{ $subtract: ["$onHand", { $add: ["$reserved", "$allocated"] }] }, qty] } }, { $inc: { onHand: -qty } }, { session });
    if (!ok.modifiedCount) throw fail(409, "The stock just changed. Try again.");
    await StockLevel.updateOne({ organizationId: org, variantId, warehouseId: toId }, { $inc: { onHand: qty }, $setOnInsert: { productId } }, { upsert: true, session });
    const p = await Product.findOne({ _id: productId, organizationId: org }).session(session).lean();
    await logMovement(org, p, variantId, { reason: "transfer_out", note: `${number} −${qty}`, warehouseId: fromId, by }, session);
    await logMovement(org, p, variantId, { reason: "transfer_in", note: `${number} +${qty}`, warehouseId: toId, by }, session);
  });
}

/* ---------- time is over ---------- */
// Pending orders whose reservation ran out: the stock goes back and the order is cancelled (rule 3)
async function expireReservations() {
  const { Order } = require("../models");
  const { runSystem } = require("../lib/tenant");
  const due = await runSystem(() => Order.find({ status: { $in: ["pending", "draft"] }, stockState: "reserved", reserveUntil: { $lt: new Date(), $ne: null } }).select("organizationId orderNo").limit(200).lean());
  let n = 0;
  for (const o of due) {
    n += await runTenant(o.organizationId, async () => {
      const claimed = await Order.updateOne({ _id: o._id, organizationId: o.organizationId, status: { $in: ["pending", "draft"] }, stockState: "reserved" }, { $set: { status: "cancelled", stockState: "released" }, $push: { history: { status: "cancelled", by: "system", note: "The reservation time is over: the stock was released", at: new Date() } } });
      if (!claimed.modifiedCount) return 0;
      const order = await Order.findOne({ _id: o._id, organizationId: o.organizationId }).lean();
      await release(o.organizationId, order.items, o.orderNo);
      await require("../platform/events").emit(o.organizationId, "order.reservation_expired", { orderId: o._id, orderNo: o.orderNo, conversationId: order.conversationId });
      return 1;
    }).catch((e) => { console.error("expire reservation:", e.message); return 0; });
  }
  return n;
}

// After stock moved: forget AI answers about these products, and tell the shop when it is low
async function afterChange(org, lines, moment = "") {
  const ids = [...new Set(lines.flatMap(partsOf).map((l) => l.productId))];
  require("../ai/gateway").invalidate(org, ...ids.map((i) => `product:${i}`)).catch(() => {});
  const rows = await Product.find({ organizationId: org, _id: { $in: ids }, alwaysAvailable: { $ne: true } }).select("name lowStockAt variants").lean();
  for (const p of rows) {
    const available = p.variants.reduce((s, v) => s + (v.available || 0), 0);
    if (available <= (p.lowStockAt ?? 5)) await require("../platform/events").emit(org, "stock.low", { productId: p._id, name: p.name, available, reorderPoint: p.lowStockAt ?? 5 }, { id: `low:${p._id}:${new Date().toISOString().slice(0, 10)}` });
  }
  // the dashboard's "Low Stock & Urgent Refill" card (one card, deduplicated): services/inventory.js
  await require("./inventory").checkLowStock(org, ids, { moment }).catch((e) => console.warn("low stock card:", e.message));
  // back in stock for someone waiting (services/restockNotify.js): WF-COM-023 tells them (n8n, or here when it is down)
  await require("./restockNotify").announce(org, ids).catch((e) => console.warn("restock:", e.message));
}

/* ---------- lines ---------- */
// { productId, variantId | variant name, qty } -> a clean order line with the price from the database
function resolveLine(products, item, { priceFor = null } = {}) {
  const product = products.find((p) => p._id === String(item.productId));
  if (!product || product.archived || product.status === "draft") throw fail(400, "Product not found");
  const variants = product.variants || [];
  let variant = variants.find((v) => v._id === String(item.variantId || ""));
  if (!variant && variants.length === 1) variant = variants[0];
  if (!variant && item.variantName) variant = variants.find((v) => v.name.toLowerCase() === String(item.variantName).toLowerCase());
  if (!variant) throw fail(400, `Choose an option for ${product.name}`);
  // Order AI spec section 3: a missing or unclear quantity is an error to fix, never a silent 1
  const qty = Number(item.qty);
  if (!(qty > 0) || (!Number.isInteger(qty) && product.unit !== "kg")) throw fail(400, `Write how many ${product.name} (a whole number)`);
  if (qty > 99999) throw fail(400, `${product.name}: at most 99,999`);
  const listed = priceFor?.(product._id, variant._id, qty);
  return { productId: product._id, variantId: variant._id, name: product.name, variantName: variant.name === "Default" ? "" : variant.name, qty, price: listed ?? priceOf(product, variant), fullPrice: listed != null || activeOffer(product) ? fullPriceOf(product, variant) : null, available: product.alwaysAvailable ? 99999 : variant.available, always: !!product.alwaysAvailable, taxCategory: product.taxCategory || "", weightKg: product.weightKg || 0.5 };
}

async function withBundles(org, lines) {
  const bundles = await Bundle.find({ organizationId: org, productId: { $in: lines.map((l) => l.productId) }, active: true }).lean();
  return lines.map((l) => { const b = bundles.find((x) => x.productId === l.productId); return b?.parts?.length ? { ...l, parts: b.parts } : l; });
}

async function sellSerial(org, serial, orderNo, warrantyMonths = 0) {
  const s = await SerialNumber.findOneAndUpdate({ organizationId: org, serial, status: "in_stock" }, { status: "sold", orderNo, soldAt: new Date(), warrantyUntil: warrantyMonths ? new Date(Date.now() + warrantyMonths * 30 * 86400e3) : null }, { new: true }).lean();
  if (!s) throw fail(400, `Serial number ${serial} is not in stock`);
  return s;
}

module.exports = { priceOf, fullPriceOf, labelOf, reserveAll, release, deduct, restore, putBack, moveUnsellable, adjust, transfer, resolveLine, withBundles, partsOf, ensureLevels, defaultWarehouse, expireReservations, sellSerial, free };
