// Smart bundles / combos (21 Dec). A bundle is a product of its own (its price is that product's price, so the chat's
// quote, n8n's calculate_order_quote and the order use it like any product: no special maths anywhere) with its parts
// (Bundle.parts: [{ productId, variantId, qty }]) leaving the stock when it is sold (stock.withBundles).
// Worked out here, in code: what the parts would cost one by one, the saving, how many bundles the parts' stock allows,
// and the flash / promo countdown (the bundle product's own offer end: product.offer.until).
const { Bundle, Product } = require("../models");
const { priceOf } = require("./stock");
const { activeOffer } = require("../lib/offer");

const round = (x) => Math.round(x * 100) / 100;
const variantOf = (p, id) => (p?.variants || []).find((v) => String(v._id) === String(id || "")) || p?.variants?.[0] || null;
const lowestPrice = (p) => Math.min(...(p.variants || []).map((v) => priceOf(p, v)).filter(Number.isFinite));

// One bundle with its numbers -> { id, productId, name, price, separate, savings, savingsPct, available, parts, endsAt }
function priced(b, byId, now = new Date()) {
  const own = byId.get(String(b.productId));
  if (!own) return null;
  const parts = (b.parts || []).map((x) => {
    const p = byId.get(String(x.productId)), v = variantOf(p, x.variantId), qty = Math.max(1, Number(x.qty) || 1);
    return p && v ? { productId: String(p._id), name: p.name, option: v.name && v.name !== "Default" ? v.name : "", qty, unit: priceOf(p, v), available: p.alwaysAvailable ? 999 : Math.max(0, v.available || 0) } : null;
  });
  if (!parts.length || parts.some((x) => !x)) return null;
  const price = lowestPrice(own);
  const separate = round(parts.reduce((s, x) => s + x.unit * x.qty, 0));
  const savings = round(Math.max(0, separate - price));
  const offer = activeOffer(own, now);
  return {
    id: String(b._id), productId: String(own._id), name: b.name || own.name, active: b.active !== false && own.archived !== true,
    price, separate, savings, savingsPct: separate ? Math.round((savings / separate) * 100) : 0,
    available: Math.min(...parts.map((x) => Math.floor(x.available / x.qty))), parts,
    endsAt: offer?.until || null,
  };
}

async function list(org, { activeOnly = false } = {}) {
  const rows = await Bundle.find({ organizationId: org, ...(activeOnly ? { active: true } : {}) }).limit(200).lean();
  if (!rows.length) return [];
  const ids = [...new Set(rows.flatMap((b) => [b.productId, ...(b.parts || []).map((x) => x.productId)]).map(String))];
  const byId = new Map((await Product.find({ organizationId: org, _id: { $in: ids } }).lean()).map((p) => [String(p._id), p]));
  return rows.map((b) => priced(b, byId)).filter(Boolean);
}

// Bundles a product is a part of, that can be sold now (Overview / cross-sell)
async function containing(org, productId) {
  return (await list(org, { activeOnly: true })).filter((b) => b.active && b.available > 0 && b.parts.some((x) => x.productId === String(productId)));
}

// "⏳ ends in 2 days 4 h" from the offer end (code, not a model)
function countdown(endsAt, now = Date.now(), lang = "bn") {
  if (!endsAt) return "";
  const ms = new Date(endsAt).getTime() - now;
  if (!(ms > 0)) return "";
  const d = Math.floor(ms / 86400e3), h = Math.floor((ms % 86400e3) / 3600e3), m = Math.floor((ms % 3600e3) / 60e3);
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  const parts = { bn: [d && `${d} দিন`, h && `${h} ঘণ্টা`, !d && m && `${m} মিনিট`], banglish: [d && `${d} din`, h && `${h} ghonta`, !d && m && `${m} min`], en: [d && `${d}d`, h && `${h}h`, !d && m && `${m}m`] }[L].filter(Boolean).join(" ");
  return { bn: `⏳ অফার শেষ হতে বাকি ${parts}`, banglish: `⏳ Offer shesh hote baki ${parts}`, en: `⏳ Offer ends in ${parts}` }[L];
}

module.exports = { list, containing, priced, countdown };
