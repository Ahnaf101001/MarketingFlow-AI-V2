// "Low Stock & Urgent Refill" (Feature 4): after stock moves (reserve, confirm / deduct, adjust: stock.afterChange) the
// touched products are checked against their own threshold (Product.lowStockAt, default 5) or 0. All low products live in
// ONE dashboard card (Notification dedupeKey "low_stock"): a product is added once, taken off when it is refilled, and the
// card only changes (and is pushed to the dashboards) when the list really changed. The hourly sweep rebuilds it.
const { Product, Notification } = require("../models");
const { upsertAlert } = require("./notifications");

const KEY = "low_stock";
const thresholdOf = (p) => (Number.isFinite(Number(p.lowStockAt)) ? Number(p.lowStockAt) : 5);
const availableOf = (p) => (p.variants || []).reduce((s, v) => s + (Number(v.available) || 0), 0);
const skuOf = (p) => p.sku || (p.variants || []).find((v) => v.sku)?.sku || "";

// Pure: product rows -> the low ones as card items
function lowItems(products) {
  return (products || []).filter((p) => !p.alwaysAvailable && !p.archived).map((p) => ({ productId: String(p._id), sku: skuOf(p), name: p.name, available: availableOf(p), threshold: thresholdOf(p) }))
    .filter((i) => i.available <= i.threshold || i.available <= 0);
}
// Pure: the card's items, the touched products' state now -> the new list (sorted: sold out first, then fewest left)
function mergeItems(current, touchedIds, nowLow) {
  const touched = new Set(touchedIds.map(String));
  const keep = (current || []).filter((i) => !touched.has(String(i.productId)));
  return [...keep, ...nowLow].sort((a, b) => a.available - b.available || String(a.name).localeCompare(String(b.name)));
}
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x.productId === b[i].productId && x.available === b[i].available);

async function writeCard(org, items, { moment = "" } = {}) {
  if (!items.length) {
    await Notification.updateOne({ organizationId: org, dedupeKey: KEY }, { $set: { read: true, data: { items: [] }, message: "All products are above their refill level" } });
    return { count: 0, items: [], changed: true };
  }
  const zero = items.filter((i) => i.available <= 0).length;
  const list = items.slice(0, 6).map((i) => `${i.sku || i.name} (${i.available})`).join(", ");
  const r = await upsertAlert(org, {
    dedupeKey: KEY, kind: "low_stock", priority: zero ? "high" : "normal",
    title: `📉 Low Stock & Urgent Refill: ${items.length} product${items.length === 1 ? "" : "s"}${zero ? ` · ${zero} sold out` : ""}`,
    message: `${list}${items.length > 6 ? ` +${items.length - 6} more` : ""}`, view: "inventory?low=1",
    data: { items: items.slice(0, 100), moment },
  });
  return { count: items.length, items, changed: true, created: r.created };
}

// After a stock change of these products. moment: reserve | confirm | adjust | ...
async function checkLowStock(org, productIds = [], { moment = "" } = {}) {
  const ids = [...new Set(productIds.map(String))].filter(Boolean);
  if (!ids.length) return { count: 0, changed: false };
  const [rows, card] = await Promise.all([
    Product.find({ organizationId: org, _id: { $in: ids } }).select("name sku lowStockAt variants.available variants.sku alwaysAvailable archived").lean(),
    Notification.findOne({ organizationId: org, dedupeKey: KEY }).select("data read").lean(),
  ]);
  const current = card?.data?.items || [];
  const next = mergeItems(current, ids, lowItems(rows));
  const wasOpen = card && !card.read;
  // nothing new: the same products at the same numbers, and the card is still open (or there is nothing to show)
  if (sameList(current, next) && (wasOpen || !next.length)) return { count: next.length, changed: false };
  // only numbers went UP (a refill) or a product left the list: update quietly; a NEW low product (or fewer left) opens it again
  const worse = next.some((i) => !current.find((c) => c.productId === i.productId && c.available <= i.available));
  if (card && !worse && next.length) {
    await Notification.updateOne({ organizationId: org, dedupeKey: KEY }, { $set: { "data.items": next.slice(0, 100), title: `📉 Low Stock & Urgent Refill: ${next.length} product${next.length === 1 ? "" : "s"}` } });
    return { count: next.length, changed: true, quiet: true };
  }
  return writeCard(org, next, { moment });
}

// The hourly sweep: the whole list again (catches changes made outside the stock functions)
async function sweepLowStock(org) {
  const rows = await Product.find({ organizationId: org, archived: { $ne: true }, alwaysAvailable: { $ne: true } }).select("name sku lowStockAt variants.available variants.sku alwaysAvailable archived").limit(5000).lean();
  const items = lowItems(rows).sort((a, b) => a.available - b.available || String(a.name).localeCompare(String(b.name)));
  const card = await Notification.findOne({ organizationId: org, dedupeKey: KEY }).select("data read").lean();
  if (card && sameList(card.data?.items || [], items)) return { count: items.length, changed: false };
  if (!card && !items.length) return { count: 0, changed: false };
  return writeCard(org, items, { moment: "sweep" });
}

module.exports = { checkLowStock, sweepLowStock, lowItems, mergeItems, thresholdOf, availableOf, KEY };
