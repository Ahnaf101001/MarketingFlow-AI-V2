// Customer-facing filters over the typed field values (SRS 6.2 "Filterable"): ?size=M&ram=8GB&minPrice=&maxPrice=&q=
// Used by the dashboard (/api/catalogue/search) and by the shop's public pages (widget catalogue, /shop/:key).
const M = require("../models");
const taxonomy = require("./taxonomy");
const stock = require("./stock");
const { escapeRegex } = require("../lib/utils");

// The business type with the most products of this shop: its fields are the filters when none is asked for
async function mainType(org) {
  const [top] = await M.Product.aggregate([{ $match: { organizationId: org, archived: { $ne: true }, businessTypeKey: { $nin: ["", null] } } }, { $group: { _id: "$businessTypeKey", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 1 }]);
  return top?._id || "";
}
async function search(org, query = {}, { limit = 200 } = {}) {
  const type = String(query.type || "") || (await mainType(org));
  const { fields } = await taxonomy.formFields(org, type);
  let ids = null;
  for (const f of fields.filter((x) => x.filterable && query[x.key])) {
    const v = String(query[f.key]);
    const q = f.type === "number" ? { number: Number(v) } : f.type === "boolean" ? { bool: v === "true" } : ["dropdown", "multiselect"].includes(f.type) ? { optionRefs: v } : { text: new RegExp(escapeRegex(v), "i") };
    const found = new Set(await M.ProductAttributeValue.distinct("productId", { organizationId: org, fieldKey: f.key, ...q }));
    ids = ids ? ids.filter((x) => found.has(x)) : [...found];
  }
  const q = { organizationId: org, archived: { $ne: true }, status: { $ne: "draft" }, ...(ids ? { _id: { $in: ids } } : {}) };
  if (query.q) { const re = new RegExp(escapeRegex(String(query.q).slice(0, 80)), "i"); const at = await M.ProductAttributeValue.distinct("productId", { organizationId: org, text: re }); q.$or = [{ name: re }, { nameBn: re }, { category: re }, { _id: { $in: at } }]; }
  const rows = (await M.Product.find(q).limit(limit).lean()).filter((p) => { const price = stock.priceOf(p, p.variants[0]); return (!query.minPrice || price >= Number(query.minPrice)) && (!query.maxPrice || price <= Number(query.maxPrice)); });
  return { type, rows, filters: fields.filter((f) => f.filterable).map((f) => ({ key: f.key, name: f.name, options: f.options })) };
}
// What a visitor may see of a product: no cost price, no stock numbers
const publicRow = (p) => ({ id: p._id, name: p.name, nameBn: p.nameBn || "", category: p.category, price: stock.priceOf(p, p.variants[0]), image: p.images?.[0] || p.imageUrl || "", inStock: p.alwaysAvailable || p.variants.some((v) => v.available > 0), options: p.variants.filter((v) => v.name !== "Default").map((v) => v.name).slice(0, 12) });

module.exports = { search, publicRow, mainType };
