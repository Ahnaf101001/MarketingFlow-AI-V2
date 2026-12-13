// Inventory: products, variants and stock.
const router = require("express").Router();
const { Product, StockMovement, StockLevel, ProductAttributeValue, Order, Photo, ReturnRequest } = require("../models");
const { audit } = require("../platform/audit");
const { handle, fail } = require("../lib/errors");
const { escapeRegex, rowsOf } = require("../lib/utils");
const { newId } = require("../models/_base");
const stock = require("../services/stock");
const { activeOffer, cleanOffer } = require("../lib/offer");
const photos = require("../services/photos");
const { askAI, aiReady } = require("../lib/ai");
const taxonomy = require("../services/taxonomy");
const gateway = require("../ai/gateway");
const { emit } = require("../platform/events");
const { tx } = require("../lib/tx");
const time = require("../lib/time");
const { needWarehouse } = require("../platform/permissions");
const productCategory = require("../services/productCategory");

const REASONS = ["restock", "damage", "correction", "return"];

function withTotals(p) {
  const sum = (field) => p.variants.reduce((s, v) => s + (v[field] || 0), 0);
  const available = sum("available");
  const offer = activeOffer(p);
  return { ...p, onHand: sum("onHand"), reserved: sum("reserved"), available, lowStock: !p.alwaysAvailable && available <= (p.lowStockAt ?? 5),
    offerOn: !!offer, salePrice: offer ? stock.priceOf(p, null) : null, offerEnded: !!(p.offer?.value && !offer) };
}

// Turns form rows into variants. Stock of an existing variant is never changed here (use "adjust").
function cleanVariants(rows, existing = []) {
  return rowsOf(rows).map((r) => {
    const old = existing.find((v) => v._id === r.id);
    const name = String(r.name || "").trim() || "Default";
    const price = r.price === "" || r.price == null ? null : Math.max(0, Number(r.price) || 0);
    if (old) return { ...old, name, sku: String(r.sku || ""), price };
    const qty = Math.max(0, parseInt(r.stock, 10) || 0);
    return { _id: newId(), name, sku: String(r.sku || ""), price, onHand: qty, reserved: 0, available: qty };
  });
}

// Only fields that were sent are changed (the simple form doesn't send SKU, cost price…, so old values stay)
function cleanProduct(b, tz) {
  const p = { name: String(b.name || "").trim(), price: Number(b.price) };
  if (!p.name) throw fail(400, "Product name is required");
  if (!(p.price >= 0) || b.price === "" || b.price == null) throw fail(400, "Price is required");
  const text = (k) => { if (b[k] !== undefined) p[k] = String(b[k] || "").trim(); };
  ["nameBn", "sku", "description", "imageUrl"].forEach(text);
  if (b.category !== undefined) p.category = String(b.category || "").trim() || "General";
  if (b.costPrice !== undefined) p.costPrice = b.costPrice === "" || b.costPrice == null ? null : Number(b.costPrice);
  // main category / subcategory / filters: a person's choice is kept ("manual"); "" = sort it by its words again
  const cat = productCategory.fromInput(b);
  if (cat.mainCategory !== undefined) { Object.assign(p, cat); p.categorySource = cat.mainCategory ? "manual" : ""; if (!cat.mainCategory) p.subCategory = ""; }
  else if (Object.keys(cat).length) Object.assign(p, cat);
  if (b.lowStockAt !== undefined) p.lowStockAt = Math.max(0, Number(b.lowStockAt) || 0);
  if (b.offer !== undefined) p.offer = cleanOffer(b.offer, tz);
  if (b.alwaysAvailable !== undefined) p.alwaysAvailable = !!b.alwaysAvailable && b.alwaysAvailable !== "false";
  if (Array.isArray(b.info)) {
    p.info = b.info.map((r) => ({ label: String(r.label || "").trim().slice(0, 40), value: String(r.value || "").trim().slice(0, 300) }))
      .filter((r) => r.label || r.value).slice(0, 20);
  }
  return p;
}

router.get("/", handle(async (req, res) => {
  const q = { organizationId: req.org, archived: req.query.archived === "1" ? true : { $ne: true } };
  if (req.query.q) { const re = new RegExp(escapeRegex(req.query.q), "i"); q.$or = [{ name: re }, { nameBn: re }, { sku: re }, { category: re }, { mainCategory: re }, { subCategory: re }, { "info.value": re }, { "variants.name": re }]; }
  if (req.query.main !== undefined) q.mainCategory = String(req.query.main); // "" = not sorted yet
  if (req.query.sub) q.subCategory = String(req.query.sub);
  for (const k of ["format", "platform", "audience"]) if (req.query[k]) q[k] = String(req.query[k]);
  if (req.query.popular === "1") q.isPopular = true;
  const rows = (await Product.find(q).sort({ createdAt: -1 }).lean()).map(withTotals);
  res.json(req.query.low === "1" ? rows.filter((p) => p.lowStock) : rows);
}));

// The product-category tree with this workspace's counts: { categories, facets, counts: { main: { n, subs: { sub: n } } } }
router.get("/categories", handle(async (req, res) => {
  const rows = await Product.aggregate([{ $match: { organizationId: req.org, archived: { $ne: true } } }, { $group: { _id: { m: "$mainCategory", s: "$subCategory" }, n: { $sum: 1 } } }]);
  const counts = {};
  for (const r of rows) { const m = r._id.m || ""; counts[m] = counts[m] || { n: 0, subs: {} }; counts[m].n += r.n; counts[m].subs[r._id.s || ""] = (counts[m].subs[r._id.s || ""] || 0) + r.n; }
  res.json({ ...productCategory.tree(), counts });
}));

// Move many products to one category at once: { ids, mainCategory, subCategory? } (a person's choice: kept from now on)
router.post("/categorize", handle(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).slice(0, 2000);
  if (!ids.length) throw fail(400, "Choose the products first");
  const cat = productCategory.fromInput({ mainCategory: req.body.mainCategory ?? "", subCategory: req.body.subCategory ?? "", ...(req.body.format !== undefined ? { format: req.body.format } : {}), ...(req.body.platform !== undefined ? { platform: req.body.platform } : {}), ...(req.body.audience !== undefined ? { audience: req.body.audience } : {}) });
  if (!cat.mainCategory) throw fail(400, "Choose a main category");
  const r = await Product.updateMany({ organizationId: req.org, _id: { $in: ids } }, { $set: { ...cat, categorySource: "manual" } });
  await gateway.invalidate(req.org, ...ids.map((id) => `product:${id}`));
  res.json({ ok: true, changed: r.modifiedCount ?? 0 });
}));

// Dynamic fields (SRS 6): the values are checked against the template, variant axes make the variants
async function dynamic(req, existing = null) {
  if (req.body.attributes === undefined) return {};
  const form = await taxonomy.formFields(req.org, req.body.businessTypeKey || existing?.businessTypeKey || "");
  const attributes = taxonomy.cleanAttributes(form.fields, req.body.attributes);
  const built = taxonomy.buildVariants(form.fields, attributes, existing?.variants || [], { sku: req.body.sku, stock: Math.max(0, parseInt(req.body.stockPerVariant, 10) || 0) });
  const regulated = req.body.regulated !== undefined ? (req.body.regulated && Object.values(req.body.regulated).some(Boolean) ? req.body.regulated : null) : taxonomy.regulatedFrom(form.fields, attributes);
  return { fields: form.fields, set: { businessTypeKey: form.businessTypeKey, attributes, regulated }, variants: built };
}
const extras = (b) => ({ ...(b.taxCategory !== undefined ? { taxCategory: String(b.taxCategory) } : {}), ...(b.weightKg !== undefined ? { weightKg: Math.max(0, Number(b.weightKg) || 0.5) } : {}), ...(["active", "draft"].includes(b.status) ? { status: b.status } : {}), ...(b.digital !== undefined ? { digital: digitalOf(b.digital) } : {}) });
// SRS 9.10: a product sold as a download (a https link; a file of the library can be added as fileKey)
function digitalOf(d) { if (!d || (!d.url && !d.fileKey)) return null; const url = String(d.url || "").trim(); if (url && !/^https:\/\/[^\s]+$/.test(url)) throw fail(400, "The download link must start with https://"); return { url, fileKey: String(d.fileKey || ""), note: String(d.note || "").slice(0, 200) }; }
const changed = (org, id) => gateway.invalidate(org, `product:${id}`, "products"); // answers and texts that used the old price are forgotten

// Popularity counted in code from orders, chats and post engagement (services/productPopularity.js)
const popularity = require("../services/productPopularity");
router.get("/popularity", handle(async (req, res) => res.json(await popularity.list(req.org))));
router.post("/popularity/refresh", handle(async (req, res) => res.json(await popularity.refresh(req.org, { explain: req.body?.explain === true, by: { id: req.user.id, name: req.user.name } }))));
router.put("/popularity/settings", handle(async (req, res) => res.json(await popularity.saveSettings(req.org, req.body || {}))));

router.post("/", handle(async (req, res) => {
  const dyn = await dynamic(req);
  const variants = dyn.variants || cleanVariants(req.body.variants?.length ? req.body.variants : [{ name: "Default", stock: req.body.stock }]);
  const fields = cleanProduct(req.body, await time.tzOf(req.org));
  if (req.body.category === undefined && fields.subCategory) fields.category = fields.subCategory; // the old category word follows the chosen subcategory
  const product = await Product.create({ ...fields, ...extras(req.body), ...(dyn.set || {}), organizationId: req.org, variants });
  if (dyn.fields) await taxonomy.saveAttributes(req.org, product._id, dyn.fields, dyn.set.attributes);
  await emit(req.org, "product.created", { productId: product._id, name: product.name });
  for (const v of variants) {
    if (v.onHand) await StockMovement.create({ organizationId: req.org, productId: product._id, variantId: v._id, label: stock.labelOf(product, v), onHandChange: v.onHand, reason: "initial" });
  }
  res.json(withTotals(product.toObject()));
}));

router.put("/:id", handle(async (req, res) => {
  // In a transaction: the form writes all options at once, and an order may reserve stock at the same moment
  const product = await tx((session) => saveProduct(req, session));
  await changed(req.org, product._id);
  res.json(withTotals(product.toObject()));
}));
async function saveProduct(req, session) {
  const product = await Product.findOne({ _id: req.params.id, organizationId: req.org }).session(session);
  if (!product) throw fail(404, "Product not found");
  Object.assign(product, cleanProduct(req.body, await time.tzOf(req.org)), extras(req.body));
  const dyn = await dynamic(req, product.toObject());
  if (dyn.set) { Object.assign(product, dyn.set); product.markModified("attributes"); product.markModified("regulated"); await taxonomy.saveAttributes(req.org, product._id, dyn.fields, dyn.set.attributes); if (dyn.variants) { const gone = product.toObject().variants.filter((v) => !dyn.variants.some((n) => n._id === v._id) && (v.onHand > 0 || v.reserved > 0)); product.variants = [...dyn.variants, ...gone]; } }
  if (Array.isArray(req.body.variants) && !dyn.variants) {
    const existing = product.toObject().variants;
    const next = cleanVariants(req.body.variants, existing);
    const removed = existing.filter((v) => !next.some((n) => n._id === v._id));
    const busy = removed.find((v) => v.onHand > 0 || v.reserved > 0);
    if (busy) throw fail(400, `"${busy.name}" still has stock. Set its stock to 0 first.`);
    if (!next.length) throw fail(400, "A product needs at least one option");
    product.variants = next;
    for (const v of next.filter((n) => !existing.some((e) => e._id === n._id) && n.onHand)) {
      await StockMovement.create([{ organizationId: req.org, productId: product._id, variantId: v._id, label: stock.labelOf(product, v), onHandChange: v.onHand, reason: "initial" }], { session });
    }
  }
  await product.save({ session });
  return product;
}

// Archived products disappear from the shop and the AI but stay on old orders
// One offer for many products at once: { kind, value, until, ids? } (no ids = every product). value 0 = stop the offers.
// "✨ Sort with AI": a product post written any way (every page writes differently) ->
// options with their own price, details (name: value) and the rest as notes. Nothing is saved here.
router.post("/sort-text", handle(async (req, res) => {
  const text = String(req.body.text || "").trim().slice(0, 4000);
  if (text.length < 5) throw fail(400, "Paste or write the product text first");
  if (!aiReady()) throw fail(400, "The AI is not set up");
  const out = await askAI({
    task: "content.sort", temperature: 0, maxTokens: 1200,
    system: `You sort the text of ONE product from a Bangladeshi online shop (often copied from a Facebook post) into a form.
- "options": things the customer chooses between, each with its own price (e.g. "শুধু বোরকা" 950, "বোরকা + হিজাব" 1250) or sizes/colours listed as choices. price = number in taka or null when it has no own price. Max 20.
- "details": facts customers ask about, as short label + value (কাপড়, ঘের, লম্বা, বডি, হাতা, সাইজ, ওয়ারেন্টি…). Split lines that hold several facts. Keep the shop's own words and language; drop emoji.
- "notes": anything else useful for answering customers, short, in the shop's words.
- "price": the main/lowest price as a number, or null.
- Leave OUT delivery charges and shop-wide policies (they belong to the shop settings): put them in "left_out".
- Never invent anything that is not in the text.
Return JSON only: {"price":null,"options":[{"name":"","price":null}],"details":[{"label":"","value":""}],"notes":"","left_out":[""]}`,
    user: text,
  });
  const num = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Math.round(Number(x)) : null);
  res.json({
    price: num(out.price),
    options: (Array.isArray(out.options) ? out.options : []).filter((o) => o?.name).slice(0, 20).map((o) => ({ name: String(o.name).slice(0, 60), price: num(o.price) })),
    details: (Array.isArray(out.details) ? out.details : []).filter((d) => d?.label && d?.value).slice(0, 30).map((d) => ({ label: String(d.label).slice(0, 40), value: String(d.value).slice(0, 200) })),
    notes: String(out.notes || "").slice(0, 1500),
    leftOut: (Array.isArray(out.left_out) ? out.left_out : []).filter(Boolean).map(String).slice(0, 5),
  });
}));

router.post("/offer", handle(async (req, res) => {
  const offer = cleanOffer(req.body, await time.tzOf(req.org));
  const q = { organizationId: req.org, archived: { $ne: true } };
  if (Array.isArray(req.body.ids) && req.body.ids.length) q._id = { $in: req.body.ids.map(String) };
  const r = await Product.updateMany(q, { $set: { offer } });
  await gateway.invalidate(req.org, ...(await Product.find(q).select("_id").lean()).map((p) => `product:${p._id}`));
  res.json({ ok: true, changed: r.modifiedCount ?? r.nModified ?? 0 });
}));

// "Archive all" (Products → All): every active product of this workspace, or only the ones the search / category shows.
// Archived products leave the shop and the AI at once; orders keep them, and stock held for orders stays held (those
// orders still need it: an unpaid hold ends by itself when its time is over, services/stock.js expireReservations).
// { q?, main?, sub?, dryRun? } -> { archived, ids }. One audit entry for the whole action.
function bulkQuery(org, b, archived) {
  const q = { organizationId: org, archived: archived ? true : { $ne: true } };
  if (b.q) { const re = new RegExp(escapeRegex(String(b.q).slice(0, 100)), "i"); q.$or = [{ name: re }, { nameBn: re }, { sku: re }, { category: re }, { mainCategory: re }, { subCategory: re }, { "info.value": re }, { "variants.name": re }]; }
  if (b.main !== undefined && b.main !== null && b.main !== "*") q.mainCategory = b.main === "Not sorted" ? "" : String(b.main);
  if (b.sub) q.subCategory = String(b.sub) === "Other" ? "" : String(b.sub);
  if (Array.isArray(b.ids) && b.ids.length) q._id = { $in: b.ids.map(String).slice(0, 5000) }; // exactly the rows the page shows
  return q;
}
router.post("/bulk-archive", handle(async (req, res) => {
  const q = bulkQuery(req.org, req.body || {}, false);
  const ids = (await Product.find(q).select("_id").limit(5000).lean()).map((p) => p._id);
  if (req.body?.dryRun) return res.json({ archived: 0, count: ids.length });
  if (!ids.length) return res.json({ archived: 0, ids: [] });
  const r = await Product.updateMany({ organizationId: req.org, _id: { $in: ids }, archived: { $ne: true } }, { $set: { archived: true } });
  await gateway.invalidate(req.org, "products", ...ids.map((id) => `product:${id}`)); // answers that named them are forgotten
  await audit(req.org, "product.bulk_archive", { entity: "product", summary: `Archive all: ${r.modifiedCount ?? ids.length} products archived${req.body?.q || req.body?.main || req.body?.ids?.length ? " (the products shown)" : ""}`, after: { count: r.modifiedCount ?? ids.length, ids: ids.slice(0, 500), filter: { q: req.body?.q || "", main: req.body?.main ?? "", sub: req.body?.sub || "" } }, actor: { id: req.user.id, name: req.user.name } });
  res.json({ archived: r.modifiedCount ?? ids.length, ids });
}));

// "Delete all" (Products → Archived): every archived product goes for good, with its stock rows, field values and the
// pictures no other product uses. A product that is on an order, a return or a quotation stays archived instead, so
// old orders keep their own copy AND the product they point to (the same rule as deleting one product).
// The stock ledger is append-only and stays. -> { deleted, kept, photos }
router.delete("/archived", handle(async (req, res) => {
  const all = await Product.find({ organizationId: req.org, archived: true }).select("_id name imageUrl images").limit(5000).lean();
  if (!all.length) return res.json({ deleted: 0, kept: 0, photos: 0 });
  const ids = all.map((p) => p._id);
  const used = new Set([
    ...(await Order.distinct("items.productId", { organizationId: req.org, "items.productId": { $in: ids } })),
    ...(await ReturnRequest.distinct("items.productId", { organizationId: req.org, "items.productId": { $in: ids } }).catch(() => [])),
  ].map(String));
  if (req.query.dryRun === "1") return res.json({ deleted: 0, count: all.length, kept: all.filter((p) => used.has(p._id)).length });
  const gone = all.filter((p) => !used.has(p._id)), goneIds = gone.map((p) => p._id);
  if (goneIds.length) {
    await Product.deleteMany({ organizationId: req.org, _id: { $in: goneIds }, archived: true });
    await StockLevel.deleteMany({ organizationId: req.org, productId: { $in: goneIds } });
    await ProductAttributeValue.deleteMany({ organizationId: req.org, productId: { $in: goneIds } });
  }
  // pictures: only saved ones (/photos/<id>) that no remaining product shows
  const photoIds = [...new Set(gone.flatMap((p) => photos.picturesOf(p)).filter((u) => String(u).startsWith("/photos/")).map((u) => u.split("/").pop()))];
  let removedPhotos = 0;
  if (photoIds.length) {
    const stillUsed = new Set((await Product.find({ organizationId: req.org, $or: [{ imageUrl: { $in: photoIds.map((x) => `/photos/${x}`) } }, { images: { $in: photoIds.map((x) => `/photos/${x}`) } }] }).select("imageUrl images").lean()).flatMap((p) => photos.picturesOf(p)).map((u) => String(u).split("/").pop()));
    const free = photoIds.filter((x) => !stillUsed.has(x));
    if (free.length) removedPhotos = (await Photo.deleteMany({ organizationId: req.org, _id: { $in: free }, kind: { $in: ["product", "import"] } })).deletedCount || 0;
  }
  await gateway.invalidate(req.org, "products", ...goneIds.map((id) => `product:${id}`));
  await audit(req.org, "product.bulk_delete_archived", { entity: "product", summary: `Delete all archived: ${goneIds.length} products deleted for good${used.size ? `, ${all.length - goneIds.length} kept archived (on orders or returns)` : ""}, ${removedPhotos} pictures removed`, before: { products: gone.slice(0, 500).map((p) => ({ id: p._id, name: p.name })) }, after: { deleted: goneIds.length, kept: all.length - goneIds.length, photos: removedPhotos }, actor: { id: req.user.id, name: req.user.name } });
  res.json({ deleted: goneIds.length, kept: all.length - goneIds.length, photos: removedPhotos });
}));

router.post("/:id/archive", handle(async (req, res) => {
  const product = await Product.findOneAndUpdate({ _id: req.params.id, organizationId: req.org }, { archived: req.body.archived !== false }, { new: true });
  if (!product) throw fail(404, "Product not found");
  await changed(req.org, product._id); // the AI stops (or starts again) quoting it at once
  res.json({ ok: true });
}));

// The product's photo: { image: "data:image/jpeg;base64,..." } (made small in the browser). The AI sends it in chats.
router.post("/:id/photo", handle(async (req, res) => {
  res.json({ imageUrl: await photos.setProductPhoto(req.org, req.params.id, req.body.image) });
}));

router.delete("/:id/photo", handle(async (req, res) => {
  const product = await Product.findOne({ _id: req.params.id, organizationId: req.org }).lean();
  if (!product) throw fail(404, "Product not found");
  await photos.setPictures(req.org, product._id, photos.picturesOf(product).filter((u) => u !== product.imageUrl)); // the next picture becomes the cover
  res.json({ ok: true });
}));
router.get("/:id/photos", handle(async (req, res) => { const p = await Product.findOne({ _id: req.params.id, organizationId: req.org }).select("imageUrl images").lean(); if (!p) throw fail(404, "Product not found"); res.json({ images: photos.picturesOf(p) }); }));
router.post("/:id/photos", handle(async (req, res) => res.json({ images: await photos.addPicture(req.org, req.params.id, req.body.image) })));
router.put("/:id/photos", handle(async (req, res) => res.json({ images: await photos.setPictures(req.org, req.params.id, req.body.images) })));

router.delete("/:id", handle(async (req, res) => {
  if (await Order.exists({ organizationId: req.org, "items.productId": req.params.id })) throw fail(400, "This product is on orders. Archive it instead.");
  const product = await Product.findOne({ _id: req.params.id, organizationId: req.org });
  if (!product) throw fail(404, "Product not found");
  await photos.setPictures(req.org, product._id, []); // its saved pictures go too
  await Product.deleteOne({ _id: req.params.id, organizationId: req.org });
  await StockLevel.deleteMany({ organizationId: req.org, productId: req.params.id }); // the ledger stays (append only)
  await ProductAttributeValue.deleteMany({ organizationId: req.org, productId: req.params.id });
  res.json({ ok: true });
}));

// { variantId, change: +10 / -2, reason, note }
router.post("/:id/adjust", handle(async (req, res) => {
  if (!REASONS.includes(req.body.reason)) throw fail(400, "Choose a reason");
  await needWarehouse(req, req.body.warehouseId);
  const p = await stock.adjust(req.org, req.params.id, req.body.variantId, parseInt(req.body.change, 10), req.body.reason, String(req.body.note || "").slice(0, 200), { warehouseId: req.body.warehouseId || null, by: req.user.name });
  res.json(withTotals(p));
}));

router.get("/:id/history", handle(async (req, res) => {
  res.json(await StockMovement.find({ organizationId: req.org, productId: req.params.id }).sort({ createdAt: -1 }).limit(200).lean());
}));

module.exports = router;
