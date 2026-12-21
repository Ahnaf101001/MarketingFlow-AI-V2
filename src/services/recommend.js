// Sales assistant (SRS FR-COM-SA-01): which products to suggest. Only rules over the catalogue: in stock, active, budget,
// category, typed values, what was bought together. No model decides this, so nothing can be made up.
const { Product, Order } = require("../models");
const stock = require("./stock");
const { normalizeText } = require("../lib/places");
const { amountsIn } = require("../ai/validate");

const sellable = (p) => p.alwaysAvailable || p.variants.some((v) => v.available > 0);
const priceFrom = (p) => Math.min(...p.variants.map((v) => stock.priceOf(p, v)));
const row = (p) => ({ _id: p._id, name: p.name, category: p.category, price: priceFrom(p), imageUrl: p.imageUrl });

async function recommend(org, { budget = 0, category = "", productId = "", text = "", limit = 12 } = {}) {
  const all = (await Product.find({ organizationId: org, archived: { $ne: true }, status: { $ne: "draft" }, ...(category ? { category: String(category) } : {}) }).lean()).filter((p) => p.variants.length && sellable(p));
  const base = productId ? await Product.findOne({ _id: productId, organizationId: org }).lean() : null;
  const words = normalizeText(text).split(" ").filter((w) => w.length > 2);
  const about = (p) => normalizeText([p.name, p.nameBn, p.category, p.description, ...Object.values(p.attributes || {}).flat(), ...(p.info || []).map((i) => i.value)].join(" "));
  const scored = all.map((p) => ({ p, price: priceFrom(p), score: words.filter((w) => about(p).includes(w)).length + (base && p.category === base.category ? 2 : 0) })).filter((x) => (!budget || x.price <= budget) && x.p._id !== base?._id);
  const best = Math.max(0, ...scored.map((x) => x.score));
  const matches = (words.length && best ? scored.filter((x) => x.score > 0) : scored).sort((a, b) => b.score - a.score || b.price - a.price).slice(0, limit).map((x) => row(x.p));
  const sold = base ? await Order.aggregate([{ $match: { organizationId: org, "items.productId": base._id, status: { $ne: "cancelled" } } }, { $unwind: "$items" }, { $match: { "items.productId": { $ne: base._id } } }, { $group: { _id: "$items.productId", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 5 }]) : [];
  const price = base?.variants.length ? priceFrom(base) : 0;
  return {
    matches,
    crossSell: sold.map((s) => scored.find((x) => x.p._id === s._id)).filter(Boolean).map((x) => row(x.p)),
    upsell: base ? scored.filter((x) => x.p.category === base.category && x.price > price && x.price <= price * 1.6).slice(0, 5).map((x) => row(x.p)) : [],
  };
}

// "৫০০০ টাকার মধ্যে কী আছে?", "suggest something", "similar to this": is the customer asking for a suggestion?
const ASKS = /(suggest|recommend|which one|best one|similar|anything else|other (product|option)|under \d|below \d|budget|সাজেস্ট|কোনটা ভালো|কোনটি ভালো|এর মধ্যে|বাজেট|একই রকম|আর কী আছে|আর কি আছে|আরও কিছু|konta valo|konta bhalo|er moddhe|budget|ar ki ache)/i;
const asksForSuggestion = (text) => ASKS.test(String(text || ""));
function budgetIn(text) {
  const t = String(text || "").replace(/[০-৯]/g, (c) => "০১২৩৪৫৬৭৮৯".indexOf(c)).replace(/(\d),(?=\d)/g, "$1");
  const own = t.match(/(?:under|below|within|budget(?: is)?)\s*(?:৳|tk\.?)?\s*(\d{2,7})|(\d{2,7})\s*(?:taka|tk|টাকা|৳)?\s*(?:er moddhe|এর মধ্যে|র মধ্যে|মধ্যে)/i);
  return own ? Number(own[1] || own[2]) : amountsIn(t)[0] || 0;
}

// Cross-sell after a product answer (R13: helpful, never pushy): ONE soft line, once per chat per product, at most twice
// in a chat, never while an order is being put together, never for a product that is out of stock. First a bundle the
// product is part of (its saving worked out in code: bundles.js), else what other customers bought with it.
//   -> { text, productIds } | null
const MAX_PER_CHAT = 2;
async function crossSell(org, { productId, conv = null, lang = "bn", busy = false } = {}) {
  if (!productId || busy) return null;
  const done = (conv?.crossSold || []).map(String);
  if (done.length >= MAX_PER_CHAT || done.includes(String(productId))) return null;
  const base = await Product.findOne({ _id: productId, organizationId: org, archived: { $ne: true } }).lean();
  if (!base || !base.variants?.length || !sellable(base)) return null;
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  const { taka } = require("../lib/utils");
  const bundles = require("./bundles");
  const b = (await bundles.containing(org, productId).catch(() => [])).filter((x) => x.productId !== String(productId)).sort((x, y) => y.savings - x.savings)[0];
  if (b) {
    const with_ = b.parts.filter((x) => x.productId !== String(productId)).map((x) => `${x.name}${x.qty > 1 ? ` × ${x.qty}` : ""}`).join(" + ");
    const save = b.savings > 0 ? { bn: ` (আলাদা কিনলে ${taka(b.separate)}, সাশ্রয় ${taka(b.savings)})`, banglish: ` (alada kinle ${taka(b.separate)}, shashroy ${taka(b.savings)})`, en: ` (${taka(b.separate)} separately: you save ${taka(b.savings)})` }[L] : "";
    const end = bundles.countdown(b.endsAt, Date.now(), L);
    const text = { bn: `💡 চাইলে কম্বো "${b.name}" নিতে পারেন: এর সাথে ${with_}, একসাথে ${taka(b.price)}${save}।`, banglish: `💡 Chaile combo "${b.name}" nite paren: er sathe ${with_}, eksathe ${taka(b.price)}${save}.`, en: `💡 There's also the combo "${b.name}": with ${with_}, ${taka(b.price)} together${save}.` }[L];
    return { text: [text, end].filter(Boolean).join(" "), productIds: [b.productId], kind: "bundle" };
  }
  const sold = await Order.aggregate([{ $match: { organizationId: org, "items.productId": String(base._id), status: { $nin: ["cancelled", "returned"] } } }, { $unwind: "$items" }, { $match: { "items.productId": { $ne: String(base._id) } } }, { $group: { _id: "$items.productId", n: { $sum: 1 } } }, { $match: { n: { $gte: 2 } } }, { $sort: { n: -1 } }, { $limit: 5 }]);
  if (!sold.length) return null;
  const others = await Product.find({ organizationId: org, _id: { $in: sold.map((s) => s._id) }, archived: { $ne: true }, status: { $ne: "draft" } }).lean();
  const pick = sold.map((s) => others.find((p) => String(p._id) === String(s._id))).find((p) => p && p.variants?.length && sellable(p));
  if (!pick) return null;
  const text = { bn: `💡 যারা এটি নেন, তাদের অনেকে সাথে ${pick.name} (${taka(priceFrom(pick))}) নেন।`, banglish: `💡 Jara eta nen, tader onekei sathe ${pick.name} (${taka(priceFrom(pick))}) nen.`, en: `💡 Customers who buy this often add ${pick.name} (${taka(priceFrom(pick))}).` }[L];
  return { text, productIds: [String(pick._id)], kind: "bought_together" };
}

module.exports = { recommend, asksForSuggestion, budgetIn, crossSell, MAX_PER_CHAT };
