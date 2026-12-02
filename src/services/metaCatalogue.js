// The product catalogue at Meta (SRS FR-COM-CAT-02): for every field the shop says whose value counts.
//   here = ours is sent to Meta, meta = Meta's is taken over, ask = the difference waits for a person
const { CatalogueSync, CatalogueConflict, Product, MetaConnection, BusinessPortfolio, Organization } = require("../models");
const { graph, graphAll, isDemo } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const { emit } = require("../platform/events");
const { runSystem, runTenant } = require("../lib/tenant");
const { withLock } = require("../platform/queue");
const { PUBLIC_BASE_URL } = require("../config");
const stock = require("./stock");
const photos = require("./photos");

const FIELDS = ["name", "price", "stock", "images", "description"];
const DEFAULT_TRUTH = { name: "here", price: "here", stock: "here", images: "here", description: "ask" };

async function tokenOf(org) {
  const c = await MetaConnection.findOne({ organizationId: org, status: "Connected" }).select("+token").lean();
  if (!c?.token) throw fail(400, "Connect Facebook first (Setup → Connections → Catalogue permission)");
  if (c.scopes?.length && !c.scopes.includes("catalog_management")) throw fail(400, "Connect again and allow \"catalog_management\"");
  return decrypt(c.token);
}
async function catalogues(org) {
  const token = await tokenOf(org);
  const out = [];
  for (const b of await BusinessPortfolio.find({ organizationId: org }).lean()) {
    if (isDemo(b.businessId)) continue;
    for (const c of await graphAll(`/${b.businessId}/owned_product_catalogs`, { token, params: { fields: "id,name,product_count,vertical", limit: 50 } }).catch(() => [])) out.push({ id: c.id, name: c.name, products: c.product_count, business: b.name });
  }
  return out;
}
const config = async (org) => ({ source: "meta", on: false, catalogId: "", ...((await CatalogueSync.findOne({ organizationId: org, source: "meta" }).lean()) || {}) });
async function save(org, { catalogId, on, fieldTruth }) {
  const set = {};
  if (catalogId !== undefined) { if (catalogId && !/^(\d{5,}|demo-.*)$/.test(String(catalogId))) throw fail(400, "Write the catalogue id"); set.catalogId = String(catalogId || ""); }
  if (on !== undefined) set.on = !!on;
  if (fieldTruth) set.fieldTruth = Object.fromEntries(FIELDS.map((f) => [f, ["here", "meta", "ask"].includes(fieldTruth[f]) ? fieldTruth[f] : DEFAULT_TRUTH[f]]));
  return CatalogueSync.findOneAndUpdate({ organizationId: org, source: "meta" }, { $set: set, $setOnInsert: fieldTruth ? {} : { fieldTruth: DEFAULT_TRUTH } }, { upsert: true, new: true }).lean();
}

// The id of one option at Meta: its SKU, otherwise our own ids
const retailerId = (p, v) => v.sku || `${p._id}_${v._id}`;
const num = (s) => Number(String(s ?? "").replace(/[^\d.]/g, "")) || 0;
const ourRow = (p, v, currency) => ({
  retailerId: retailerId(p, v), name: `${p.name}${v.name !== "Default" ? ` · ${v.name}` : ""}`.slice(0, 200), price: stock.fullPriceOf(p, v), sale: stock.priceOf(p, v), currency,
  stock: p.alwaysAvailable || v.available > 0 ? "in stock" : "out of stock", quantity: p.alwaysAvailable ? null : Math.max(0, v.available), images: photos.publicPhotoUrl(p.imageUrl) || "", description: (p.description || p.storeText || p.name).slice(0, 5000),
});
const theirRow = (x) => ({ name: x.name, price: num(x.price), stock: x.availability, images: x.image_url || "", description: x.description || "" });
const same = (field, a, b) => (field === "price" ? Math.abs(Number(a) - Number(b)) < 0.005 : field === "images" ? !a || a === b || /fbcdn|facebook/.test(b) : String(a || "").trim() === String(b || "").trim());

async function conflict(org, { source = "meta", productId, variantId, sku, label, field, ours, theirs }) {
  await CatalogueConflict.updateOne({ organizationId: org, source, sku: String(sku), field, status: "open" }, { $set: { productId: productId || null, variantId: variantId || null, label: label || "", ours: String(ours ?? "").slice(0, 1000), theirs: String(theirs ?? "").slice(0, 1000), seenAt: new Date() } }, { upsert: true });
}
// Meta's value becomes ours
async function takeOver(org, { productId, variantId, field, theirs }, by) {
  const p = await Product.findOne({ _id: productId, organizationId: org });
  const v = p?.variants.find((x) => String(x._id) === String(variantId));
  if (!p || !v) throw fail(404, "The product does not exist any more");
  if (field === "name") p.name = String(theirs).split(" · ")[0].slice(0, 200) || p.name;
  if (field === "price") { const n = Number(theirs); if (!(n > 0)) throw fail(400, "Not a price"); if (p.variants.length === 1 || v.price == null) p.price = n; else v.price = n; }
  if (field === "description") p.description = String(theirs).slice(0, 5000);
  if (field === "images" && /^https:\/\//.test(theirs)) { p.imageUrl = theirs; p.images = [theirs, ...(p.images || []).filter((u) => u !== theirs)].slice(0, 10); }
  if (field === "stock") { // "out of stock" there = nothing can be sold here
    if (/out/i.test(theirs) && v.available > 0) { await stock.adjust(org, p._id, v._id, -v.available, "correction", "Meta catalogue says out of stock", { by }); return; }
    throw fail(400, "Meta only says in stock or not. Write the quantity in Inventory.");
  }
  await p.save();
  await require("../ai/gateway").invalidate(org, `product:${p._id}`, "products");
}
const payload = (o) => ({ id: o.retailerId, title: o.name, description: o.description, availability: o.stock, condition: "new", price: `${o.price} ${o.currency}`, ...(o.sale < o.price ? { sale_price: `${o.sale} ${o.currency}` } : {}), ...(o.quantity != null ? { inventory: o.quantity } : {}), link: PUBLIC_BASE_URL || "https://m.me/", ...(o.images ? { image_link: o.images } : {}) });

async function sync(org) {
  const r = await withLock(`catalogue:${org}`, 10 * 60e3, () => syncNow(org));
  if (!r) throw fail(409, "A sync is running right now");
  return r;
}
async function syncNow(org) {
  const cfg = await config(org);
  if (!cfg.catalogId) throw fail(400, "Choose the catalogue first");
  const token = await tokenOf(org);
  const truth = { ...DEFAULT_TRUTH, ...(cfg.fieldTruth || {}) };
  const out = { sent: 0, taken: 0, conflicts: 0, unknown: 0 };
  try {
    const currency = (await Organization.findById(org).select("currency").lean())?.currency || "BDT";
    const theirs = new Map((await graphAll(`/${cfg.catalogId}/products`, { token, params: { fields: "id,retailer_id,name,price,availability,image_url,description", limit: 200 } }, 5000)).map((x) => [String(x.retailer_id), x]));
    const products = await Product.find({ organizationId: org, archived: { $ne: true }, status: { $ne: "draft" } }).lean();
    const updates = [];
    for (const p of products) for (const v of p.variants) {
      const o = ourRow(p, v, currency), t = theirs.get(o.retailerId);
      if (!t) { if (o.images) updates.push({ method: "CREATE", data: payload(o) }); continue; }
      theirs.delete(o.retailerId);
      const x = theirRow(t), change = {};
      for (const f of FIELDS) {
        if (same(f, f === "price" ? o.price : o[f], x[f])) { await CatalogueConflict.updateMany({ organizationId: org, source: "meta", sku: o.retailerId, field: f, status: "open" }, { status: "resolved", resolvedBy: "the same again" }); continue; }
        if (truth[f] === "here") change[f] = true;
        else if (truth[f] === "meta") { try { await takeOver(org, { productId: p._id, variantId: v._id, field: f, theirs: x[f] }, "Meta catalogue"); out.taken++; } catch (e) { await conflict(org, { productId: p._id, variantId: v._id, sku: o.retailerId, label: o.name, field: f, ours: o[f], theirs: `${x[f]} (${e.message})` }); out.conflicts++; } }
        else { await conflict(org, { productId: p._id, variantId: v._id, sku: o.retailerId, label: o.name, field: f, ours: o[f], theirs: x[f] }); out.conflicts++; }
      }
      if (Object.keys(change).length) {
        // fields that are not ours keep Meta's value
        const data = payload({ ...o, ...Object.fromEntries(FIELDS.filter((f) => !change[f] && truth[f] !== "here").map((f) => [f, x[f]])) });
        updates.push({ method: "UPDATE", data });
      }
    }
    for (const [id, x] of [...theirs].slice(0, 100)) { out.unknown++; await conflict(org, { sku: id, label: x.name, field: "product", ours: "", theirs: x.name }); }
    for (let i = 0; i < updates.length; i += 500) { await graph(`/${cfg.catalogId}/items_batch`, { token, method: "POST", body: { item_type: "PRODUCT_ITEM", allow_upsert: true, requests: updates.slice(i, i + 500) } }); out.sent += Math.min(500, updates.length - i); }
    await CatalogueSync.updateOne({ organizationId: org, source: "meta" }, { lastRunAt: new Date(), lastError: "", status: out.conflicts + out.unknown ? "conflicts" : "ok", result: out });
    if (out.conflicts) await notify(org, `${out.conflicts} differences with the Meta catalogue`, "Decide whose value counts", "catalogue", { push: false });
    await emit(org, "catalogue.synced", out);
    return out;
  } catch (e) {
    await CatalogueSync.updateOne({ organizationId: org, source: "meta" }, { lastRunAt: new Date(), lastError: e.message, status: "failed" });
    throw e;
  }
}

// A person decides: "ours" goes to the other side with the next sync, "theirs" is taken over now
async function resolveConflict(org, id, { use, note = "" }, user) {
  const c = await CatalogueConflict.findOne({ _id: id, organizationId: org, status: "open" });
  if (!c) throw fail(404, "This difference was already decided");
  if (!["ours", "theirs", "ignore"].includes(use)) throw fail(400, "Choose ours, theirs or ignore");
  if (use === "theirs") {
    if (!c.productId) throw fail(400, "This product only exists there: add it in Products first");
    await takeOver(org, c, user.name);
  }
  if (use === "ours" && c.source === "meta" && c.productId) {
    const cfg = await config(org), p = await Product.findOne({ _id: c.productId, organizationId: org }).lean(), v = p?.variants.find((x) => x._id === c.variantId);
    if (!v) throw fail(404, "The product does not exist any more");
    const currency = (await Organization.findById(org).select("currency").lean())?.currency || "BDT";
    await graph(`/${cfg.catalogId}/items_batch`, { token: await tokenOf(org), method: "POST", body: { item_type: "PRODUCT_ITEM", requests: [{ method: "UPDATE", data: payload(ourRow(p, v, currency)) }] } });
  }
  Object.assign(c, { status: "resolved", decision: use, resolvedBy: user.name, resolvedAt: new Date(), note: String(note).slice(0, 300) });
  await c.save();
  return c.toObject();
}

async function syncAll() {
  for (const c of await runSystem(() => CatalogueSync.find({ source: "meta", on: true, catalogId: { $nin: ["", null], $not: /^demo-/ } }).lean())) await runTenant(c.organizationId, () => sync(c.organizationId)).catch((e) => console.warn("meta catalogue:", e.message));
}

module.exports = { FIELDS, DEFAULT_TRUTH, catalogues, config, save, sync, resolveConflict, conflict, syncAll, ourRow, same, payload };
