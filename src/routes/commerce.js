// Catalogue extras, inventory, payments, fulfilment, returns, risk, CRM, leads, support, knowledge
const express = require("express");
const multer = require("multer");
const M = require("../models");
const { handle, fail } = require("../lib/errors");
const { pick, escapeRegex, rowsOf } = require("../lib/utils");
const { crud } = require("../lib/crud");
const { nextNumber } = require("../lib/tx");
const Money = require("../lib/money");
const { tenantRoute, runSystem } = require("../lib/tenant");
const { need, can, branchFilter, branchOf, branchWarehouses, needWarehouse, needOrder } = require("../platform/permissions");
const { audit } = require("../platform/audit");
const storage = require("../platform/storage");
const taxonomy = require("../services/taxonomy");
const stock = require("../services/stock");
const orders = require("../services/orders");
const payments = require("../services/payments");
const couriers = require("../services/couriers");
const metaCatalogue = require("../services/metaCatalogue");
const returns = require("../services/returns");
const risk = require("../services/risk");
const crm = require("../services/crm");
const leads = require("../services/leads");
const support = require("../services/support");
const knowledge = require("../services/knowledge");
const metrics = require("../services/metrics2");
const agent = require("../services/agent");
const { recommend } = require("../services/recommend");

const upload = [multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }).single("file"), tenantRoute];
const own = (req, id) => ({ _id: id, organizationId: req.org });
const sendFile = (res, key, body) => { const type = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", pdf: "application/pdf", mp4: "video/mp4" }[key.split(".").pop()]; res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Content-Type", type || "application/octet-stream"); if (!type) res.setHeader("Content-Disposition", "attachment"); res.send(body); };

/* ---------- /api/catalogue ---------- */
const catalogue = express.Router();
catalogue.get("/form", handle(async (req, res) => res.json({ ...(await taxonomy.formFields(req.org, String(req.query.type || ""))), types: await M.BusinessType.find({ active: true }).sort({ name: 1 }).select("key name kind").lean() })));
// Customer-facing filters over the typed values (services/catalogueSearch.js): ?size=M&ram=8GB&minPrice=&maxPrice=
catalogue.get("/search", handle(async (req, res) => { const r = await require("../services/catalogueSearch").search(req.org, req.query); res.json({ rows: r.rows, filters: r.filters }); }));
catalogue.post("/file", upload, handle(async (req, res) => {
  if (!req.file) throw fail(400, "Choose a file");
  const type = storage.sniff(req.file.buffer);
  if (!["image/png", "image/jpeg", "image/webp", "application/pdf"].includes(type)) throw fail(400, "Upload a photo or a PDF");
  res.json({ file: await storage.put(req.org, "product-files", req.file.buffer, type) });
}));
catalogue.get("/file", handle(async (req, res) => { const key = storage.checkKey(req.query.key, req.org); if (/\/prescriptions\//.test(key)) need(req, "regulated.approve"); sendFile(res, key, await storage.get(key)); }));
crud(catalogue, "/price-lists", M.PriceList, { fields: ["name", "kind", "rows", "active"], required: ["name"], before: (d) => { if (d.rows) d.rows = rowsOf(d.rows).filter((r) => r.productId && Number(r.price) > 0).map((r) => ({ productId: r.productId, variantId: r.variantId || null, minQty: Math.max(1, Number(r.minQty) || 1), price: Money.add(r.price) })); } });
crud(catalogue, "/promotions", M.Promotion, { fields: ["name", "code", "kind", "value", "minSubtotal", "maxDiscount", "startsAt", "endsAt", "segment", "usageLimit", "perCustomer", "aiMayOffer", "status", "terms"], required: ["name"], before: (d, req, old) => { if (d.code !== undefined) d.code = String(d.code).trim().toUpperCase().replace(/[^A-Z0-9]/g, ""); const kind = d.kind || old?.kind || "percent"; if (d.value !== undefined && (!(Number(d.value) > 0) || (kind === "percent" && Number(d.value) > 90))) throw fail(400, "Write a value (percent: at most 90)"); if (d.status && !["draft", "active", "paused", "ended"].includes(d.status)) throw fail(400, "Unknown status"); } });
crud(catalogue, "/services", M.ServicePackage, { fields: ["name", "tier", "kind", "durationMin", "price", "capacity", "branchId", "schedule", "documents", "staff", "bookingPolicy", "cancellationPolicy", "active"], required: ["name"] });
crud(catalogue, "/bookings", M.Booking, {
  fields: ["packageId", "customerName", "phone", "slot", "seats", "status", "notes"], required: ["packageId", "customerName", "slot"], sort: { slot: 1 },
  before: async (d, req, old) => {
    const p = await M.ServicePackage.findOne(own(req, d.packageId || old?.packageId)).lean();
    if (!p) throw fail(400, "Choose a service");
    const slot = new Date(d.slot || old?.slot), seats = Number(d.seats ?? old?.seats ?? 1), end = new Date(+slot + p.durationMin * 60e3);
    const near = await M.Booking.find({ organizationId: req.org, packageId: p._id, status: { $in: ["pending", "confirmed"] }, slot: { $gt: new Date(+slot - p.durationMin * 60e3), $lt: end }, ...(old ? { _id: { $ne: old._id } } : {}) }).lean();
    if (!["cancelled", "done"].includes(d.status) && near.reduce((n, b) => n + b.seats, 0) + seats > p.capacity) throw fail(409, "No free place at this time", "SLOT_FULL");
    d.total = Money.mul(p.price, seats);
    if (d.phone) d.customerId = (await crm.upsert(req.org, { name: d.customerName, phone: d.phone, source: "booking" }))._id;
  },
});
crud(catalogue, "/quotations", M.Quotation, { fields: ["customerName", "phone", "email", "items", "discount", "validUntil", "notes", "status"], required: ["customerName"], before: async (d, req, old) => { if (d.items) { const q = await orders.priceOrder(req.org, { items: d.items, discount: d.discount ?? old?.discount ?? 0, tier: req.body.tier || "wholesale", phone: d.phone }); Object.assign(d, { items: q.lines.map(({ available, always, ...l }) => l), subtotal: q.subtotal, tax: q.tax, total: Money.sub(q.total, q.deliveryFee) }); } if (!old) d.number = await nextNumber("quote", "QT-", 5, req.org); } });
catalogue.post("/quotations/:id/order", handle(async (req, res) => {
  const q = await M.Quotation.findOne(own(req, req.params.id));
  if (!q) throw fail(404, "Quotation not found");
  if (q.validUntil && q.validUntil < new Date()) throw fail(400, "The quotation is over");
  const o = await orders.createOrder(req.org, { customerName: q.customerName, phone: q.phone, address: req.body.address, district: req.body.district, items: q.items, discount: q.discount, tier: "wholesale", source: "manual", allowDouble: true, notes: `Quotation ${q.number}`, idemKey: `quote:${q._id}` }, req.user.name);
  Object.assign(q, { status: "ordered", orderId: o._id }); await q.save();
  res.json(o);
}));
catalogue.get("/sync", handle(async (req, res) => res.json(await M.CatalogueSync.find({ organizationId: req.org }).lean())));
catalogue.put("/sync", handle(async (req, res) => { const FIELDS = ["name", "price", "stock", "images", "description"]; const truth = Object.fromEntries(FIELDS.map((f) => [f, ["website", "erp", "here", "meta", "ask"].includes(req.body.fieldTruth?.[f]) ? req.body.fieldTruth[f] : "here"])); res.json(await M.CatalogueSync.findOneAndUpdate({ organizationId: req.org, source: String(req.body.source || "website") }, { fieldTruth: truth }, { upsert: true, new: true }).lean()); }));
// ERP / POS push: { source, rows: [{ sku, price?, stock? }] }. The field's source of truth decides; the rest is listed as a conflict.
catalogue.post("/sync/push", handle(async (req, res) => {
  const source = String(req.body.source || "erp");
  const cfg = (await M.CatalogueSync.findOne({ organizationId: req.org, source }).lean()) || { fieldTruth: { stock: "here", price: "here" } };
  const conflicts = [];
  let changed = 0;
  for (const r of rowsOf(req.body.rows).slice(0, 5000)) {
    const p = await M.Product.findOne({ organizationId: req.org, "variants.sku": String(r.sku) });
    const v = p?.variants.find((x) => x.sku === String(r.sku));
    if (!v) { conflicts.push({ sku: r.sku, field: "sku", theirs: r.sku, ours: null, note: "unknown SKU" }); continue; }
    if ((r.price != null && !(Number(r.price) >= 0)) || (r.stock != null && !Number.isInteger(Number(r.stock)))) { conflicts.push({ sku: r.sku, field: "row", theirs: JSON.stringify(r).slice(0, 80), ours: null, note: "not a valid number" }); continue; }
    if (r.price != null && Number(r.price) !== Number(v.price ?? p.price)) { if (cfg.fieldTruth?.price === source) { v.price = Number(r.price); await p.save(); changed++; } else conflicts.push({ sku: r.sku, field: "price", ours: v.price ?? p.price, theirs: r.price }); }
    if (r.stock != null && Number(r.stock) !== v.available) {
      if (cfg.fieldTruth?.stock === source) { try { await stock.adjust(req.org, p._id, v._id, Number(r.stock) - v.available, "correction", `sync ${source}`, { by: source }); changed++; } catch (e) { conflicts.push({ sku: r.sku, field: "stock", ours: v.available, theirs: r.stock, note: e.message }); } } else { conflicts.push({ sku: r.sku, field: "stock", ours: v.available, theirs: r.stock }); await M.StockDiscrepancy.findOneAndUpdate({ organizationId: req.org, variantId: v._id, status: "open" }, { productId: p._id, label: `${p.name} ${v.name}`, source, ours: v.available, theirs: Number(r.stock) }, { upsert: true }); }
    }
  }
  for (const c of conflicts.slice(0, 200)) { const p = c.field !== "sku" ? await M.Product.findOne({ organizationId: req.org, "variants.sku": String(c.sku) }).select("name variants").lean() : null; await metaCatalogue.conflict(req.org, { source, sku: String(c.sku), field: c.field, ours: c.ours, theirs: c.note && c.field === "sku" ? c.note : c.theirs, productId: p?._id, variantId: p?.variants.find((v) => v.sku === String(c.sku))?._id, label: p?.name || String(c.sku) }); }
  await M.CatalogueSync.updateOne({ organizationId: req.org, source }, { lastRunAt: new Date(), conflicts: conflicts.slice(0, 200), status: conflicts.length ? "conflicts" : "ok" }, { upsert: true });
  res.json({ changed, conflicts });
}));

// Meta catalogue + every difference that waits for a person
catalogue.get("/meta", handle(async (req, res) => res.json({ config: await metaCatalogue.config(req.org), fields: metaCatalogue.FIELDS, defaults: metaCatalogue.DEFAULT_TRUTH })));
catalogue.get("/meta/catalogues", handle(async (req, res) => res.json(await metaCatalogue.catalogues(req.org))));
catalogue.put("/meta", handle(async (req, res) => res.json(await metaCatalogue.save(req.org, req.body))));
catalogue.post("/meta/sync", handle(async (req, res) => res.json(await metaCatalogue.sync(req.org))));
catalogue.get("/conflicts", handle(async (req, res) => res.json(await M.CatalogueConflict.find({ organizationId: req.org, status: req.query.status === "resolved" ? "resolved" : "open" }).sort({ seenAt: -1, createdAt: -1 }).limit(300).lean())));
catalogue.post("/conflicts/:id/resolve", handle(async (req, res) => { const c = await metaCatalogue.resolveConflict(req.org, req.params.id, req.body, req.user); await audit(req.org, "catalogue.conflict", { entity: "CatalogueConflict", entityId: c._id, actor: req.user, summary: `${c.label || c.sku} ${c.field}: ${c.decision}`, before: { ours: c.ours, theirs: c.theirs } }); res.json(c); }));

/* ---------- /api/regulated ---------- */
const regulated = express.Router();
regulated.get("/prescriptions", handle(async (req, res) => { need(req, "regulated.approve"); res.json(await M.Prescription.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(200).lean()); }));
regulated.post("/prescriptions", upload, handle(async (req, res) => {
  const type = req.file && storage.sniff(req.file.buffer);
  if (!req.file || !["image/png", "image/jpeg", "image/webp", "application/pdf"].includes(type)) throw fail(400, "Upload a photo or PDF of the prescription");
  res.json(await M.Prescription.create({ organizationId: req.org, productId: String(req.body.productId), orderId: req.body.orderId || null, customerPhone: String(req.body.phone || ""), file: await storage.put(req.org, "prescriptions", req.file.buffer, type), createdBy: req.user.id }));
}));
regulated.post("/prescriptions/:id/decide", handle(async (req, res) => {
  const p = await M.Prescription.findOne(own(req, req.params.id));
  if (!p) throw fail(404, "Prescription not found");
  Object.assign(p, { status: req.body.approve ? "approved" : "rejected", reviewedBy: req.user.name, reviewedAt: new Date(), note: String(req.body.note || "") });
  await p.save();
  await audit(req.org, `prescription.${p.status}`, { entity: "Prescription", entityId: p._id, actor: req.user, summary: p.note });
  if (req.body.approve) for (const o of await M.Order.find({ organizationId: req.org, phone: p.customerPhone, status: "on_hold" }).select("_id").lean()) await orders.tryRelease(req.org, o._id, req.user.name, "Prescription verified");
  res.json(p);
}));

/* ---------- /api/inventory ---------- */
const inventory = express.Router();
inventory.get("/", handle(async (req, res) => {
  const mine = await branchWarehouses(req);
  const [levels, warehouses, products, lots] = await Promise.all([M.StockLevel.find({ organizationId: req.org, ...(mine ? { warehouseId: { $in: mine } } : {}) }).lean(), M.Warehouse.find({ organizationId: req.org, ...branchFilter(req) }).lean(), M.Product.find({ organizationId: req.org, archived: { $ne: true } }).select("name variants lowStockAt alwaysAvailable imageUrl").lean(), M.StockDiscrepancy.countDocuments({ organizationId: req.org, status: "open" })]);
  const rows = products.flatMap((p) => p.variants.map((v) => { const here = levels.filter((l) => l.variantId === v._id); const n = mine ? { onHand: here.reduce((s, l) => s + l.onHand, 0), reserved: here.reduce((s, l) => s + l.reserved, 0), available: here.reduce((s, l) => s + stock.free(l), 0) } : v; return { productId: p._id, variantId: v._id, name: p.name, variant: v.name === "Default" ? "" : v.name, sku: v.sku, onHand: n.onHand, reserved: n.reserved, available: n.available, low: !p.alwaysAvailable && n.available <= (p.lowStockAt ?? 5), locations: here.map((l) => ({ warehouseId: l.warehouseId, warehouse: warehouses.find((w) => w._id === l.warehouseId)?.name, onHand: l.onHand, reserved: l.reserved, allocated: l.allocated, available: stock.free(l), quarantine: l.quarantine, damaged: l.damaged, repair: l.repair, supplierReturn: l.supplierReturn, reorderPoint: l.reorderPoint })) }; }));
  res.json({ rows, warehouses, discrepancies: lots });
}));
crud(inventory, "/warehouses", M.Warehouse, { scope: branchFilter, before: (d, req, old) => { if (!req.branchIds?.length) return; const b = d.branchId ?? old?.branchId; if (!b || !req.branchIds.includes(String(b))) throw fail(403, "Choose one of your branches", "NO_BRANCH"); }, fields: ["name", "branchId", "address", "isDefault", "active"], required: ["name"], after: async (d, req) => { if (d.isDefault) await M.Warehouse.updateMany({ organizationId: req.org, _id: { $ne: d._id } }, { isDefault: false }); }, canDelete: async (req) => { if (await M.StockLevel.exists({ organizationId: req.org, warehouseId: req.params.id, $or: [{ onHand: { $gt: 0 } }, { reserved: { $gt: 0 } }] })) throw fail(400, "Move the stock out first"); } });
inventory.post("/adjust", handle(async (req, res) => { const b = req.body; if (!["restock", "damage", "correction", "count"].includes(b.reason)) throw fail(400, "Choose a reason"); await needWarehouse(req, b.warehouseId); res.json(await stock.adjust(req.org, b.productId, b.variantId, parseInt(b.change, 10), b.reason, String(b.note || ""), { warehouseId: b.warehouseId || null, by: req.user.name })); }));
inventory.get("/ledger", handle(async (req, res) => { const q = { organizationId: req.org }; for (const k of ["productId", "variantId", "reason", "orderNo", "warehouseId"]) if (req.query[k]) q[k] = String(req.query[k]); const mine = await branchWarehouses(req); if (mine) q.warehouseId = { $in: q.warehouseId ? mine.filter((x) => x === q.warehouseId) : mine }; res.json(await M.StockMovement.find(q).sort({ createdAt: -1 }).limit(500).lean()); }));
inventory.get("/reservations", handle(async (req, res) => { const mine = await branchWarehouses(req); return res.json(await M.StockReservation.find({ organizationId: req.org, status: req.query.status || "held", ...(mine ? { warehouseId: { $in: mine } } : {}) }).sort({ createdAt: -1 }).limit(300).lean()); }));
inventory.get("/transfers", handle(async (req, res) => { const mine = await branchWarehouses(req); return res.json(await M.StockTransfer.find({ organizationId: req.org, ...(mine ? { $or: [{ fromId: { $in: mine } }, { toId: { $in: mine } }] } : {}) }).sort({ createdAt: -1 }).limit(100).lean()); }));
inventory.post("/transfers", handle(async (req, res) => {
  const { fromId, toId, lines = [] } = req.body;
  await needWarehouse(req, fromId);
  if (fromId === toId || (await M.Warehouse.countDocuments({ organizationId: req.org, _id: { $in: [fromId, toId] }, active: true })) !== 2) throw fail(400, "Choose two different locations");
  const clean = lines.filter((l) => l.variantId && Number(l.qty) > 0).map((l) => ({ productId: l.productId, variantId: l.variantId, qty: Math.floor(Number(l.qty)) }));
  if (!clean.length) throw fail(400, "Add at least one product");
  const t = await M.StockTransfer.create({ organizationId: req.org, number: await nextNumber("transfer", "TR-", 5, req.org), fromId, toId, lines: clean, note: String(req.body.note || ""), createdBy: req.user.id });
  const moved = [];
  try { for (const l of clean) { await stock.transfer(req.org, l, fromId, toId, t.number, req.user.name); moved.push(l); } } catch (e) { // all lines or none
    for (const l of moved) await stock.transfer(req.org, l, toId, fromId, t.number, "system");
    await M.StockTransfer.updateOne(own(req, t._id), { status: "cancelled", note: e.message });
    throw e;
  }
  Object.assign(t, { status: "done", sentAt: new Date(), receivedAt: new Date() }); await t.save();
  res.json(t);
}));
crud(inventory, "/batches", M.Batch, { scope: async (req) => { const mine = await branchWarehouses(req); return mine ? { warehouseId: { $in: [...mine, null] } } : {}; }, before: async (d, req) => { if (d.warehouseId) await needWarehouse(req, d.warehouseId); }, fields: ["productId", "variantId", "warehouseId", "batchNo", "expiresAt", "qty", "status"], required: ["productId", "variantId", "batchNo"], sort: { expiresAt: 1 } });
inventory.get("/expiring", handle(async (req, res) => res.json(await M.Batch.find({ organizationId: req.org, ...((m) => (m ? { warehouseId: { $in: [...m, null] } } : {}))(await branchWarehouses(req)), status: "active", qty: { $gt: 0 }, expiresAt: { $ne: null, $lt: new Date(Date.now() + (Number(req.query.days) || 30) * 86400e3) } }).sort({ expiresAt: 1 }).lean())));
inventory.get("/serials", handle(async (req, res) => res.json(await M.SerialNumber.find({ organizationId: req.org, ...(req.query.q ? { serial: new RegExp(escapeRegex(req.query.q), "i") } : {}) }).sort({ createdAt: -1 }).limit(200).lean())));
inventory.post("/serials", handle(async (req, res) => { const list = [].concat(req.body.serials || []).flatMap((s) => String(s).split(/[\s,]+/)).filter(Boolean); if (!list.length || !req.body.variantId) throw fail(400, "Write the serial numbers"); res.json(await M.SerialNumber.insertMany(list.map((serial) => ({ organizationId: req.org, productId: req.body.productId, variantId: req.body.variantId, serial, receivedAt: new Date() })))); }));
inventory.post("/serials/sell", handle(async (req, res) => res.json(await stock.sellSerial(req.org, req.body.serial, req.body.orderNo, Number(req.body.warrantyMonths) || 0))));
crud(inventory, "/bundles", M.Bundle, { fields: ["productId", "name", "parts", "active"], required: ["productId"], before: async (d, req) => { if (d.parts) { if (d.parts.some((p) => p.productId === d.productId)) throw fail(400, "A bundle can't hold itself"); for (const p of d.parts) { p.qty = Math.max(1, parseInt(p.qty, 10) || 1); const pr = await M.Product.findOne(own(req, p.productId)).lean(); if (!pr) throw fail(400, "Choose the parts"); p.variantId ||= pr.variants[0]._id; } } } });
crud(inventory, "/suppliers", M.Supplier, { fields: ["name", "phone", "email", "address", "leadDays", "active"], required: ["name"], search: ["name", "phone"] });
crud(inventory, "/requisitions", M.PurchaseRequisition, { fields: ["supplierId", "lines", "status", "expectedAt", "note"], before: async (d, req, old) => { if (old?.status === "received") throw fail(400, "Already received"); if (d.status === "received") throw fail(400, "Use Receive"); if (d.lines) d.total = (d.lines = rowsOf(d.lines)).reduce((t, l) => Money.add(t, Money.mul(l.cost || 0, l.qty || 0)), 0); if (!old) d.number = await nextNumber("pr", "PR-", 5, req.org); } });
inventory.post("/requisitions/:id/receive", handle(async (req, res) => {
  await needWarehouse(req, req.body.warehouseId);
  const before = await M.PurchaseRequisition.findOne(own(req, req.params.id)).lean();
  if (!before) throw fail(404, "Not found");
  for (const l of before.lines || []) { // checked before anything is booked
    if (!(Math.floor(Number(l.qty)) > 0)) throw fail(400, `${l.name || "A line"}: write how many came`);
    if (!(await M.Product.exists({ ...own(req, l.productId), "variants._id": l.variantId }))) throw fail(400, `${l.name || "A product"} does not exist any more`);
  }
  const claimed = await M.PurchaseRequisition.findOneAndUpdate({ ...own(req, req.params.id), status: { $in: ["draft", "approved", "ordered"] } }, { status: "received", receivedAt: new Date() }, { new: true }).lean();
  if (!claimed) throw fail(409, "Already received");
  for (const l of claimed.lines) { await stock.adjust(req.org, l.productId, l.variantId, Math.floor(Number(l.qty)), "restock", claimed.number, { warehouseId: req.body.warehouseId || null, by: req.user.name, refId: claimed._id }); if (l.batchNo) await M.Batch.findOneAndUpdate({ organizationId: req.org, variantId: l.variantId, batchNo: l.batchNo }, { $inc: { qty: Number(l.qty) }, $setOnInsert: { productId: l.productId, expiresAt: l.expiresAt || null } }, { upsert: true }); }
  res.json(claimed);
}));
inventory.get("/forecast", handle(async (req, res) => {
  const [f, products, suppliers] = await Promise.all([metrics.demand(req.org), M.Product.find({ organizationId: req.org, archived: { $ne: true } }).select("name variants lowStockAt").lean(), M.Supplier.find({ organizationId: req.org, active: true }).sort({ leadDays: 1 }).lean()]);
  const lead = suppliers[0]?.leadDays ?? 7;
  res.json(products.flatMap((p) => p.variants.map((v) => { const x = f.find((y) => y.variantId === v._id); const perDay = x?.perDay || 0; const daysLeft = perDay ? Math.floor(Math.max(0, v.available) / perDay) : null; const reorderAt = Math.ceil(perDay * lead + (p.lowStockAt ?? 5)); return { productId: p._id, variantId: v._id, name: p.name, variant: v.name, available: v.available, perDay, next14: x?.next14 || 0, daysLeft, stockoutOn: daysLeft != null ? new Date(Date.now() + daysLeft * 86400e3) : null, reorderAt, suggest: v.available <= reorderAt && perDay ? Math.max(1, Math.ceil(perDay * (lead + 14)) - v.available) : 0, method: x?.method || "no sales in 60 days" }; })).sort((a, b) => (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999)));
}));
inventory.get("/discrepancies", handle(async (req, res) => res.json(await M.StockDiscrepancy.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(200).lean())));
inventory.post("/discrepancies/:id/resolve", handle(async (req, res) => {
  const d = await M.StockDiscrepancy.findOne({ ...own(req, req.params.id), status: "open" });
  if (!d) throw fail(404, "Not found");
  if (req.body.use === "theirs") { if (req.branchIds?.length) throw fail(403, "A person with access to all branches has to do this", "NO_BRANCH"); const p = await M.Product.findOne(own(req, d.productId)).lean(); const v = p?.variants.find((x) => x._id === d.variantId); if (v && d.theirs !== v.available) await stock.adjust(req.org, d.productId, d.variantId, d.theirs - v.available, "correction", `difference with ${d.source}`, { by: req.user.name }); }
  Object.assign(d, { status: "resolved", resolvedBy: req.user.name, note: String(req.body.note || "") }); await d.save();
  res.json(d);
}));

/* ---------- /api/payments ---------- */
const pay = express.Router();
pay.param("id", branchOf("Payment", "Refund"));
pay.get("/", handle(async (req, res) => res.json({ payments: await M.Payment.find({ organizationId: req.org, ...branchFilter(req), ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ createdAt: -1 }).limit(200).lean(), refunds: await M.Refund.find({ organizationId: req.org, ...branchFilter(req) }).sort({ createdAt: -1 }).limit(100).lean() })));
pay.get("/gateways", handle(async (req, res) => res.json(await payments.gateways(req.org))));
pay.put("/gateways", handle(async (req, res) => { need(req, "settings.edit"); await payments.saveGateway(req.org, req.body); res.json({ ok: true }); }));
pay.post("/start", handle(async (req, res) => { await needOrder(req, req.body.orderId); res.json(await payments.start(req.org, req.body)); }));
pay.post("/confirm", handle(async (req, res) => { await needOrder(req, req.body.orderId); res.json(await payments.confirmByHand(req.org, req.body, req.user)); }));
pay.post("/:id/verify", handle(async (req, res) => { if (!(await M.Payment.exists(own(req, req.params.id)))) throw fail(404, "Payment not found"); res.json(await payments.callback(req.params.id, req.body, "manual check")); }));
pay.post("/refunds", handle(async (req, res) => { await needOrder(req, req.body.orderId); res.json(await payments.refundRequest(req.org, req.body, req.user)); }));
const allBranches = (req) => { if (req.branchIds?.length) throw fail(403, "This needs access to all branches", "NO_BRANCH"); };
pay.post("/reconcile", handle(async (req, res) => allBranches(req) || res.json(await payments.reconcile(req.org, req.body))));
pay.get("/reconciliations", handle(async (req, res) => allBranches(req) || res.json(await M.Reconciliation.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(50).lean())));
pay.get("/revenue", handle(async (req, res) => { const days = Math.min(366, Number(req.query.days) || 30); const p = metrics.period(days); allBranches(req); res.json(await payments.revenue(req.org, p.from, p.to)); }));
pay.get("/due", handle(async (req, res) => res.json(await M.Order.find({ organizationId: req.org, ...branchFilter(req), paid: false, status: { $in: orders.AFTER_CONFIRM } }).select("orderNo customerName phone total paidAmount status createdAt").sort({ createdAt: 1 }).limit(300).lean())));
crud(pay, "/tax-rules", M.TaxRule, { fields: ["name", "percent", "category", "inclusive", "active"], required: ["name"], before: (d) => { if (d.percent !== undefined && !(Number(d.percent) >= 0 && Number(d.percent) <= 100)) throw fail(400, "Percent must be 0 to 100"); } });

/* ---------- /api/fulfilment ---------- */
const fulfilment = express.Router();
fulfilment.param("id", branchOf("Shipment"));
fulfilment.get("/", handle(async (req, res) => res.json({ shipments: await M.Shipment.find({ organizationId: req.org, ...branchFilter(req), ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ createdAt: -1 }).limit(200).lean(), states: couriers.STATES, ready: await M.Order.find({ organizationId: req.org, ...branchFilter(req), status: { $in: ["confirmed", "processing", "packed"] } }).select("orderNo customerName district total status weightKg").sort({ createdAt: 1 }).limit(100).lean() })));
// One view of delivery, returns and answers (Operations → Dashboard)
fulfilment.get("/operations", handle(async (req, res) => res.json(await require("../services/operations").dashboard(req.org, { days: Math.max(1, Math.min(365, Number(req.query.days) || 30)), branch: branchFilter(req) }))));
fulfilment.get("/couriers", handle(async (req, res) => res.json((await couriers.list(req.org)).map(({ credentials, ...c }) => c))));
fulfilment.put("/couriers", handle(async (req, res) => { await couriers.save(req.org, req.body); res.json({ ok: true }); }));
// Own riders (couriers.assignOptimalCourier) and the dispatch jobs (services/dispatch.js)
crud(fulfilment, "/riders", M.DeliveryAgent, { fields: ["name", "phone", "branchId", "zones", "areas", "sameDay", "express", "maxActive", "active"], required: ["name"], before: (d) => { for (const k of ["zones", "areas"]) if (d[k] !== undefined) d[k] = [].concat(d[k] || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 50); if (d.maxActive !== undefined) d.maxActive = Math.max(1, Math.min(500, Number(d.maxActive) || 15)); } });
fulfilment.get("/dispatch", handle(async (req, res) => res.json(await M.DispatchJob.find({ organizationId: req.org, ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ updatedAt: -1 }).limit(200).lean())));
fulfilment.post("/dispatch/:orderId", handle(async (req, res) => res.json(await require("../services/dispatch").dispatchOrder(req.org, String(req.params.orderId), { by: req.user.name, force: !!req.body?.again }))));
fulfilment.get("/quote/:orderId", handle(async (req, res) => { await needOrder(req, req.params.orderId); const o = await M.Order.findOne(own(req, req.params.orderId)).lean(); if (!o) throw fail(404, "Order not found"); res.json({ problems: couriers.addressProblems(o), options: (await couriers.choose(req.org, o)).map((x) => ({ key: x.courier.key, name: x.courier.name, cost: x.cost, days: x.courier.slaDays })) }); }));
fulfilment.post("/shipments", handle(async (req, res) => { await needOrder(req, req.body.orderId); res.json(await couriers.createShipment(req.org, req.body, req.user.name)); }));
fulfilment.get("/shipments/:id", handle(async (req, res) => { const s = await M.Shipment.findOne(own(req, req.params.id)).lean(); if (!s) throw fail(404, "Parcel not found"); res.json({ ...s, events: await M.TrackingEvent.find({ organizationId: req.org, shipmentId: s._id }).sort({ at: 1 }).lean() }); }));
fulfilment.post("/shipments/:id/track", handle(async (req, res) => res.json(await couriers.trackOne(req.org, req.params.id))));
fulfilment.post("/shipments/:id/status", handle(async (req, res) => res.json(await couriers.update(req.org, req.params.id, pick(req.body, ["status", "note"]), req.user.name))));
fulfilment.post("/shipments/:id/cancel", handle(async (req, res) => res.json(await couriers.cancel(req.org, req.params.id, req.user.name, { byHand: req.body.byHand === true }))));
fulfilment.get("/shipments/:id/label", handle(async (req, res) => res.type("html").send(await couriers.label(req.org, req.params.id))));

/* ---------- /api/returns ---------- */
const ret = express.Router();
ret.param("id", branchOf("ReturnRequest"));
ret.get("/", handle(async (req, res) => res.json({ rows: await M.ReturnRequest.find({ organizationId: req.org, ...branchFilter(req), ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ createdAt: -1 }).limit(200).lean(), conditions: returns.CONDITIONS, classes: returns.CLASSES })));
ret.get("/analytics", handle(async (req, res) => res.json({ ...(await returns.analytics(req.org)), patterns: await risk.returnPatterns(req.org) })));
ret.post("/", handle(async (req, res) => { await needOrder(req, req.body.orderId || (await M.Order.findOne({ organizationId: req.org, orderNo: String(req.body.orderNo || "").trim() }).select("_id").lean())?._id); res.json(await returns.request(req.org, req.body, req.user.name)); }));
ret.post("/:id/decide", handle(async (req, res) => res.json(await returns.decide(req.org, req.params.id, { ...req.body, note: String(req.body.note || "") }, req.user))));
ret.post("/:id/pickup", handle(async (req, res) => res.json(await returns.schedulePickup(req.org, req.params.id, req.body, req.user.name))));
ret.post("/:id/receive", handle(async (req, res) => res.json(await returns.receive(req.org, req.params.id, req.user.name))));
ret.post("/:id/inspect", handle(async (req, res) => res.json(await returns.inspect(req.org, req.params.id, req.body, req.user))));
ret.post("/:id/finish", handle(async (req, res) => res.json(await returns.finish(req.org, req.params.id, req.body, req.user))));
ret.post("/:id/dispute", handle(async (req, res) => res.json(await returns.dispute(req.org, req.params.id, String(req.body.note || ""), { open: req.body.open !== false && req.body.open !== "false", user: req.user }))));

/* ---------- /api/risk ---------- */
const riskRoutes = express.Router();
riskRoutes.param("id", branchOf("RiskAssessment"));
riskRoutes.get("/", handle(async (req, res) => res.json({ rows: await M.RiskAssessment.find({ organizationId: req.org, ...branchFilter(req), ...(req.query.all ? {} : { status: { $in: ["needs_review", "verify"] } }) }).sort({ score: -1, createdAt: -1 }).limit(200).lean(), rules: await risk.rulesOf(req.org) })));
riskRoutes.get("/analytics", handle(async (req, res) => res.json(await risk.analytics(req.org, Number(req.query.days) || 30))));
riskRoutes.post("/:id/review", handle(async (req, res) => res.json(await risk.review(req.org, req.params.id, { decision: req.body.decision, note: String(req.body.note || ""), user: req.user }))));
riskRoutes.put("/rules/:key", handle(async (req, res) => { need(req, "settings.edit"); const r = risk.RULES.find((x) => x.key === req.params.key); if (!r) throw fail(404, "Unknown rule"); await M.RiskRule.updateOne({ organizationId: req.org, key: r.key }, { name: r.name, weight: Math.max(0, Math.min(100, Number(req.body.weight) || 0)), enabled: req.body.enabled !== false, params: { ...r.params, ...(req.body.params || {}) } }, { upsert: true }); res.json({ ok: true }); }));

/* ---------- /api/crm ---------- */
const crmRoutes = express.Router();
crmRoutes.get("/", handle(async (req, res) => res.json(await crm.list(req.org, { ...req.query, page: Math.max(1, Number(req.query.page) || 1) }))));
crmRoutes.get("/pipeline", handle(async (req, res) => {
  const p = (await M.Pipeline.findOne({ organizationId: req.org, isDefault: true }).lean()) || { stages: ["new", "contacted", "qualified", "proposal", "won", "lost"] };
  const rows = await M.Customer.find({ organizationId: req.org, mergedInto: null, $or: [{ stage: { $in: ["lead", "buyer"] } }, { pipelineStage: { $ne: "new" } }], ...(req.query.mine ? { assignedTo: req.user.id } : {}) }).sort({ score: -1 }).limit(400).select("name phone score pipelineStage source assignedTo updatedAt").lean();
  res.json({ stages: p.stages, rows });
}));
// Voice calls and the appointments made in them (FlowMind brief). OUTCOMES are the result of a call.
const OUTCOMES = ["answered", "no_answer", "busy", "voicemail", "booked", "ordered", "failed"];
const callFields = (b) => {
  const d = pick(b, ["direction", "phone", "customerName", "startedAt", "durationSec", "outcome", "agent", "summary", "transcript", "recordingUrl", "provider", "providerCallId", "orderId"]);
  if (d.direction && !["inbound", "outbound"].includes(d.direction)) throw fail(400, "Direction is inbound or outbound");
  if (d.outcome && !OUTCOMES.includes(d.outcome)) throw fail(400, `Outcome is one of: ${OUTCOMES.join(", ")}`);
  if (d.recordingUrl && !/^https:\/\//.test(d.recordingUrl)) throw fail(400, "The recording link must start with https://");
  if ("durationSec" in d) d.durationSec = Math.max(0, Math.round(Number(d.durationSec) || 0));
  if (d.startedAt) d.startedAt = new Date(d.startedAt);
  return d;
};
crmRoutes.get("/calls", handle(async (req, res) => {
  const q = { organizationId: req.org };
  if (req.query.outcome) q.outcome = String(req.query.outcome);
  if (req.query.phone) q.phone = require("../lib/utils").normalizePhone(req.query.phone);
  res.json(await M.CallLog.find(q).sort({ startedAt: -1 }).limit(300).lean());
}));
// numbers for the voice call report: calculated by the database, never by a model
crmRoutes.get("/calls/report", handle(async (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30)), from = new Date(Date.now() - days * 86400e3);
  const rows = await M.CallLog.aggregate([{ $match: { organizationId: req.org, startedAt: { $gte: from } } }, { $group: { _id: { outcome: "$outcome", direction: "$direction", agent: { $cond: [{ $eq: ["$agent", "ai"] }, "ai", "staff"] } }, n: { $sum: 1 }, seconds: { $sum: "$durationSec" } } }]);
  const total = rows.reduce((a, r) => a + r.n, 0), talked = rows.filter((r) => ["answered", "booked", "ordered"].includes(r._id.outcome));
  const sum = (f) => rows.filter(f).reduce((a, r) => a + r.n, 0);
  res.json({ days, total, answered: talked.reduce((a, r) => a + r.n, 0), answerRate: total ? Math.round((talked.reduce((a, r) => a + r.n, 0) / total) * 1000) / 10 : null, avgSeconds: talked.length ? Math.round(talked.reduce((a, r) => a + r.seconds, 0) / talked.reduce((a, r) => a + r.n, 0)) : 0, booked: sum((r) => r._id.outcome === "booked"), ordered: sum((r) => r._id.outcome === "ordered"), byAgent: { ai: sum((r) => r._id.agent === "ai"), staff: sum((r) => r._id.agent === "staff") }, inbound: sum((r) => r._id.direction === "inbound"), outbound: sum((r) => r._id.direction === "outbound"), rows });
}));
crmRoutes.post("/calls", handle(async (req, res) => {
  need(req, "customers.edit");
  const d = callFields(req.body);
  d.phone = require("../lib/utils").normalizePhone(d.phone);
  if (!d.phone) throw fail(400, "Write the phone number of the call");
  if (d.providerCallId) { const was = await M.CallLog.findOne({ organizationId: req.org, providerCallId: String(d.providerCallId) }).lean(); if (was) return res.json(was); } // a telephone system may send a call twice
  const customer = await crm.upsert(req.org, { phone: d.phone, name: d.customerName || "", touch: { kind: "call", at: new Date() } }).catch(() => null);
  const row = await M.CallLog.create({ ...d, organizationId: req.org, customerId: customer?._id || null, customerName: d.customerName || customer?.name || "", startedAt: d.startedAt || new Date(), createdBy: req.user.id });
  if (customer) await M.Activity.create({ organizationId: req.org, customerId: customer._id, kind: "call", text: `${d.direction === "outbound" ? "Called" : "Call from"} ${d.phone}: ${d.outcome || "answered"}${d.summary ? ` · ${d.summary.slice(0, 120)}` : ""}`, by: req.user.name }).catch(() => {});
  res.json(row);
}));
crmRoutes.put("/calls/:id", handle(async (req, res) => { need(req, "customers.edit"); const r = await M.CallLog.findOneAndUpdate(own(req, req.params.id), callFields(req.body), { new: true }).lean(); if (!r) throw fail(404, "Call not found"); res.json(r); }));
// an appointment made during the call: a booking of a service package, with the same free-place check as Catalogue -> Bookings
crmRoutes.post("/calls/:id/book", handle(async (req, res) => {
  need(req, "customers.edit");
  const call = await M.CallLog.findOne(own(req, req.params.id));
  if (!call) throw fail(404, "Call not found");
  const p = await M.ServicePackage.findOne(own(req, String(req.body.packageId || ""))).lean();
  if (!p) throw fail(400, "Choose a service");
  const slot = new Date(req.body.slot), seats = Math.max(1, Number(req.body.seats) || 1);
  if (Number.isNaN(+slot) || slot < new Date()) throw fail(400, "Choose a time in the future");
  const end = new Date(+slot + p.durationMin * 60e3);
  const near = await M.Booking.find({ organizationId: req.org, packageId: p._id, status: { $in: ["pending", "confirmed"] }, slot: { $gt: new Date(+slot - p.durationMin * 60e3), $lt: end } }).lean();
  if (near.reduce((n, b) => n + b.seats, 0) + seats > p.capacity) throw fail(409, "No free place at this time", "SLOT_FULL");
  const b = await M.Booking.create({ organizationId: req.org, packageId: p._id, customerId: call.customerId, customerName: call.customerName || call.phone, phone: call.phone, slot, seats, status: "confirmed", notes: `Booked on a call${req.body.notes ? `: ${String(req.body.notes).slice(0, 200)}` : ""}`, createdBy: req.user.id });
  Object.assign(call, { bookingId: b._id, outcome: "booked" }); await call.save();
  res.json({ call: call.toObject(), booking: b.toObject() });
}));
crmRoutes.get("/duplicates", handle(async (req, res) => { const x = Number(req.query.threshold); res.json(await crm.duplicates(req.org, x >= 0.5 && x <= 1 ? x : null)); }));
// Ready-made segments: a click adds one
const PRESET_SEGMENTS = [
  { name: "Win back", rules: [{ field: "lastOrderAt", op: "older_than_days", value: 90 }, { field: "orderCount", op: "gte", value: 1 }], retention: { on: false, channel: "whatsapp", template: "win_back", text: "আপনার জন্য নতুন কালেকশন এসেছে, {name}!", everyDays: 60 } },
  { name: "Time to buy again", rules: [{ field: "repeatDue", op: "gte", value: 0.9 }, { field: "churnRisk", op: "ne", value: "high" }], retention: { on: false, channel: "whatsapp", template: "repeat_purchase", text: "{name}, আপনার {product} কি শেষ হয়ে এসেছে? আবার অর্ডার করতে লিখুন 😊", everyDays: 30 } },
  { name: "VIP", rules: [{ field: "totalSpent", op: "gte", value: 20000 }], retention: { on: false, channel: "whatsapp", template: "vip", text: "{name}, আমাদের বিশেষ ক্রেতা হিসেবে আপনার জন্য নতুন কিছু আছে!", everyDays: 60 } },
  { name: "First order only", rules: [{ field: "orderCount", op: "eq", value: 1 }, { field: "lastOrderAt", op: "older_than_days", value: 30 }], retention: { on: false, channel: "whatsapp", template: "second_order", text: "{name}, আপনার আগের {product} কেমন লাগলো? নতুন কালেকশন দেখতে লিখুন।", everyDays: 45 } },
];
crmRoutes.post("/segments/presets", handle(async (req, res) => { need(req, "customers.edit"); let added = 0; for (const p of PRESET_SEGMENTS) if (!(await M.Segment.exists({ organizationId: req.org, name: p.name }))) { await M.Segment.create({ ...p, organizationId: req.org, createdBy: req.user.id }); added++; } await crm.refreshSegments(req.org); res.json({ added }); }));
crmRoutes.post("/merge", handle(async (req, res) => res.json(await crm.merge(req.org, req.body.keep, req.body.drop, "by hand", req.user.name))));
crmRoutes.get("/fields", (req, res) => res.json(crm.SEGMENT_FIELDS));
crud(crmRoutes, "/segments", M.Segment, { fields: ["name", "rules", "retention"], required: ["name"], before: (d) => { if (d.rules) crm.segmentQuery(d.rules); if (d.retention) { const r = d.retention; if (!["whatsapp", "email"].includes(r.channel || "whatsapp")) throw fail(400, "Channel: whatsapp or email"); d.retention = { on: !!r.on, channel: r.channel || "whatsapp", template: String(r.template || "win_back").slice(0, 60), subject: String(r.subject || "").slice(0, 120), text: String(r.text || "").slice(0, 600), everyDays: Math.max(7, Math.min(365, Number(r.everyDays) || 60)) }; if (d.retention.on && !d.retention.text.trim()) throw fail(400, "Write the message"); } }, after: (d, req) => crm.refreshSegments(req.org) });
crud(crmRoutes, "/follow-ups", M.FollowUp, { fields: ["customerId", "channel", "dueAt", "text", "status", "assignedTo"], required: ["customerId", "dueAt"], sort: { dueAt: 1 } });
crud(crmRoutes, "/assignment-rules", M.AssignmentRule, { fields: ["name", "match", "userIds", "order", "active"], required: ["name"], sort: { order: 1 }, before: async (d, req) => { for (const id of d.userIds || []) if (!(await support.isMember(req.org, id))) throw fail(400, "Choose people of your team"); } });
crmRoutes.post("/", handle(async (req, res) => res.json(await crm.upsert(req.org, { ...pick(req.body, ["name", "phone", "email", "district", "address"]), source: "manual" }))));
crmRoutes.get("/:id", handle(async (req, res) => res.json(await crm.profile(req.org, req.params.id))));
crmRoutes.put("/:id", handle(async (req, res) => { const d = pick(req.body, ["name", "email", "district", "address", "tags", "notes", "assignedTo", "priceTier", "language"]); if (d.tags && !Array.isArray(d.tags)) d.tags = String(d.tags).split(",").map((t) => t.trim()).filter(Boolean); const c = await M.Customer.findOneAndUpdate(own(req, req.params.id), d, { new: true }).lean(); if (!c) throw fail(404, "Customer not found"); res.json(c); }));
crmRoutes.post("/:id/stage", handle(async (req, res) => res.json(await crm.moveStage(req.org, req.params.id, req.body.stage, req.user.name))));
crmRoutes.post("/:id/activity", handle(async (req, res) => { if (!String(req.body.text || "").trim()) throw fail(400, "Write a note"); res.json(await M.Activity.create({ organizationId: req.org, customerId: req.params.id, kind: req.body.kind || "note", text: String(req.body.text).slice(0, 2000), by: req.user.name })); }));
crmRoutes.post("/:id/consent", handle(async (req, res) => { const c = await M.Customer.findOne(own(req, req.params.id)).lean(); if (!c) throw fail(404, "Customer not found"); res.json(await crm.setConsent(req.org, { customerId: c._id, address: c.phone || c.email, channel: req.body.channel || "all", granted: !!req.body.granted, source: "staff", basis: String(req.body.basis || "") })); }));
crmRoutes.get("/:id/export", handle(async (req, res) => { need(req, "data.export"); const p = await crm.profile(req.org, req.params.id); await audit(req.org, "customer.export", { entity: "Customer", entityId: p._id, actor: req.user, ip: req.ip, requestId: req.requestId, summary: "all data of one customer" }); res.setHeader("Content-Disposition", 'attachment; filename="customer.json"'); res.json(p); }));

/* ---------- /api/leads ---------- */
const leadRoutes = express.Router();
leadRoutes.get("/", handle(async (req, res) => {
  const rows = await M.LeadSubmission.find({ organizationId: req.org, ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ createdAt: -1 }).limit(200).lean();
  const customers = await M.Customer.find({ organizationId: req.org, _id: { $in: rows.map((r) => r.customerId).filter(Boolean) } }).select("name phone email pipelineStage assignedTo score").lean();
  res.json(rows.map((r) => ({ ...r, customer: customers.find((c) => c._id === r.customerId) || null })));
}));
leadRoutes.post("/", handle(async (req, res) => res.json(await leads.createManual(req.org, { ...pick(req.body, ["name", "phone", "email", "district", "message", "consent"]), source: "manual" }))));
leadRoutes.post("/:id/process", handle(async (req, res) => res.json(await leads.process(req.org, req.params.id))));
crud(leadRoutes, "/forms", M.LeadForm, { fields: ["formId", "name", "pageId", "fieldMap", "active"], required: ["formId"] });
leadRoutes.post("/forms/import", handle(async (req, res) => {
  const page = await M.SocialAccount.findOne({ organizationId: req.org, platform: "Facebook", ...(req.body.pageId ? { accountId: String(req.body.pageId) } : {}) }).select("+accessToken");
  if (!page) throw fail(400, "Connect a Page first");
  const rows = await require("../services/social").leadForms(req.org, page);
  for (const f of rows) await M.LeadForm.updateOne({ organizationId: req.org, formId: f.id }, { $set: { name: f.name, pageId: page.accountId, active: f.status === "ACTIVE" }, $setOnInsert: { fieldMap: Object.fromEntries((f.questions || []).map((q) => [q.key, leads.LEAD_MAP[String(q.key).toLowerCase()] || ""]).filter(([, v]) => v)) } }, { upsert: true });
  res.json({ imported: rows.length });
}));

/* ---------- /api/support ---------- */
const supportRoutes = express.Router();
supportRoutes.get("/tickets", handle(async (req, res) => res.json(await M.SupportTicket.find({ organizationId: req.org, ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ dueAt: 1 }).limit(200).lean())));
supportRoutes.post("/tickets", handle(async (req, res) => { if (!String(req.body.subject || "").trim()) throw fail(400, "Write the subject"); res.json(await support.openTicket(req.org, pick(req.body, ["subject", "body", "kind", "priority", "department", "conversationId", "customerId", "orderId", "assignedTo"]))); }));
supportRoutes.put("/tickets/:id", handle(async (req, res) => {
  const t = await M.SupportTicket.findOne(own(req, req.params.id));
  if (!t) throw fail(404, "Ticket not found");
  Object.assign(t, pick(req.body, ["status", "priority", "department", "assignedTo"]));
  if (req.body.note) { t.notes = [...t.notes, { by: req.user.name, text: String(req.body.note).slice(0, 1000), at: new Date() }]; t.firstResponseAt ||= new Date(); }
  if (["resolved", "closed"].includes(t.status) && !t.resolvedAt) t.resolvedAt = new Date();
  await t.save();
  res.json(t);
}));
supportRoutes.get("/performance", handle(async (req, res) => { need(req, "analytics.view"); res.json(await support.performance(req.org, Number(req.query.days) || 30)); }));
supportRoutes.get("/feedback", handle(async (req, res) => res.json(await M.Feedback.find({ organizationId: req.org, answeredAt: { $ne: null } }).sort({ answeredAt: -1 }).limit(100).lean())));
crud(supportRoutes, "/sla", M.SlaPolicy, { fields: ["name", "priority", "firstResponseMin", "resolutionMin", "active"], required: ["name"] });
crud(supportRoutes, "/quick-answers", M.CannedReply, { fields: ["title", "keywords", "question", "answer", "intent", "active"], required: ["title", "answer"] });
crud(supportRoutes, "/auto-reply", M.AutoReplyRule, { fields: ["channel", "intent", "mode", "threshold"], required: ["mode"], before: (d) => { if (d.mode && !["off", "suggest", "auto"].includes(d.mode)) throw fail(400, "Choose off, suggest or auto"); d.channel ||= "*"; d.intent ||= "*"; } });
supportRoutes.get("/agents", handle(async (req, res) => { const ms = await M.Membership.find({ organizationId: req.org, status: "active" }).lean(); const us = await runSystem(() => M.User.find({ $or: [{ _id: { $in: ms.map((m) => m.userId) } }, { organizationId: req.org }] }).select("name").lean()); res.json(us.map((u) => ({ _id: u._id, name: u.name, online: ms.find((m) => m.userId === u._id)?.online ?? true }))); }));
supportRoutes.get("/recommend", handle(async (req, res) => res.json(await recommend(req.org, { budget: Number(req.query.budget) || 0, category: req.query.category || "", productId: req.query.productId || "", text: String(req.query.text || "") })))); // rules only (FR-COM-SA-01)
supportRoutes.post("/test-answer", handle(async (req, res) => { const text = String(req.body.text || ""); res.json({ quick: await support.cannedAnswer(req.org, text), direct: await agent.directAnswer(req.org, await agent.aiSettings(req.org), text, { items: [] }), knowledge: await knowledge.search(req.org, text) }); }));

/* ---------- /api/knowledge ---------- */
const kb = express.Router();
kb.get("/", handle(async (req, res) => res.json({ topics: knowledge.TOPICS, sources: await M.KnowledgeSource.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(), items: await M.KnowledgeItem.find({ organizationId: req.org, ...(req.query.status ? { status: String(req.query.status) } : {}) }).sort({ updatedAt: -1 }).limit(400).lean(), conflicts: await M.KnowledgeConflict.find({ organizationId: req.org, status: "open" }).lean() })));
kb.post("/sources", handle(async (req, res) => {
  const { kind, url = "", title = "", syncEveryHours = 0 } = req.body;
  if (!["website", "facebook", "text", "api"].includes(kind)) throw fail(400, "Choose a source");
  if (["website", "api"].includes(kind) && !/^https?:\/\//.test(url)) throw fail(400, "Write the address like https://…");
  if (kind === "website" && !req.body.permission) throw fail(400, "Confirm that you may use this website");
  const s = await M.KnowledgeSource.create({ organizationId: req.org, kind, url, title: title || url || kind, syncEveryHours: Math.max(0, Number(syncEveryHours) || 0), createdBy: req.user.id });
  await require("../platform/queue").enqueue("ai", "knowledge", { org: req.org, id: s._id });
  res.json(s);
}));
kb.post("/upload", upload, handle(async (req, res) => {
  if (!req.file) throw fail(400, "Choose a file");
  const sniffed = storage.sniff(req.file.buffer);
  const ext = req.file.originalname.split(".").pop().toLowerCase();
  const mime = sniffed === "application/pdf" ? sniffed : sniffed === "application/zip" && ["docx", "xlsx"].includes(ext) ? { docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }[ext] : !sniffed && ["csv", "txt"].includes(ext) ? "text/csv" : null;
  if (!mime) throw fail(400, "Upload PDF, DOCX, XLSX, CSV or TXT");
  const s = await M.KnowledgeSource.create({ organizationId: req.org, kind: "file", title: req.file.originalname.slice(0, 120), url: mime, file: await storage.put(req.org, "knowledge", req.file.buffer, mime), createdBy: req.user.id });
  await require("../platform/queue").enqueue("ai", "knowledge", { org: req.org, id: s._id });
  res.json(s);
}));
kb.post("/sources/:id/sync", handle(async (req, res) => { if (!(await M.KnowledgeSource.exists(own(req, req.params.id)))) throw fail(404, "Source not found"); await require("../platform/queue").enqueue("ai", "knowledge", { org: req.org, id: req.params.id }); res.json({ ok: true }); }));
kb.delete("/sources/:id", handle(async (req, res) => { await M.KnowledgeSource.deleteOne(own(req, req.params.id)); await M.KnowledgeItem.updateMany({ organizationId: req.org, sourceId: req.params.id, status: "pending" }, { status: "rejected" }); res.json({ ok: true }); }));
kb.post("/items", handle(async (req, res) => res.json(await knowledge.save(req.org, req.body, req.user))));
kb.put("/items/:id", handle(async (req, res) => res.json(await knowledge.save(req.org, { ...req.body, id: req.params.id }, req.user))));
kb.post("/items/:id/approve", handle(async (req, res) => res.json(await knowledge.approve(req.org, req.params.id, req.user))));
kb.post("/items/:id/reject", handle(async (req, res) => res.json(await knowledge.reject(req.org, req.params.id, req.user))));
kb.post("/conflicts/:id/resolve", handle(async (req, res) => res.json(await knowledge.resolveConflict(req.org, req.params.id, req.body.keep, req.user))));
kb.get("/search", handle(async (req, res) => res.json(await knowledge.search(req.org, String(req.query.q || "")))));

module.exports = { catalogue, regulated, inventory, pay, fulfilment, ret, riskRoutes, crmRoutes, leadRoutes, supportRoutes, kb, can };
