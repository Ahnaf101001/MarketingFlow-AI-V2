// What a reply says about stock, everywhere the same (comments, Messenger, the photo matcher, the n8n agent's facts):
//   available = onHand - reserved - allocated, per variant, never below 0 (what can still be sold right now)
//   out      available <= 0                      -> "out of stock right now" + a restock offer + similar products in stock
//   limited  1 <= available <= lowStockAt (5)    -> "limited stock: only N left, so it's best to confirm soon"
//   in       available > lowStockAt              -> "in stock"
// A product the shop sells to order (alwaysAvailable) is always "in". Only the database is read: never a guess.
const { taka } = require("./utils");
const { priceOf } = require("../services/stock");

const LOW_DEFAULT = 5;
const L = (lang) => (["bn", "banglish", "en"].includes(lang) ? lang : "bn");

function unitsOf(v) {
  const onHand = Number.isFinite(v?.onHand) ? v.onHand : null;
  const counted = onHand == null ? Number(v?.available) || 0 : onHand - (Number(v.reserved) || 0) - (Number(v.allocated) || 0);
  // the stored "available" is kept by every stock move; it never says more than the counted units
  const stored = Number.isFinite(v?.available) ? v.available : counted;
  return Math.max(0, Math.min(stored, counted));
}
// the units that can be sold now (Infinity for a product sold to order)
const availableOf = (p) => (p?.alwaysAvailable ? Infinity : (p?.variants || []).reduce((s, v) => s + unitsOf(v), 0));

function stockState(p) {
  const n = availableOf(p);
  if (n === Infinity) return { state: "in", available: null };
  if (n <= 0) return { state: "out", available: 0 };
  return n <= (Number.isFinite(p.lowStockAt) ? p.lowStockAt : LOW_DEFAULT) ? { state: "limited", available: n } : { state: "in", available: n };
}
const inStock = (p) => stockState(p).state !== "out";

// "stock e ache ✅" / "limited stock: matro 3 ti stock-e baki ase…" / "ekhon stock e nei 🙏"
function stockLine(p, lang) {
  const s = stockState(p), n = s.available;
  return {
    in: { bn: "স্টকে আছে ✅", banglish: "stock e ache ✅", en: "in stock ✅" },
    limited: { bn: `সীমিত স্টক: মাত্র ${n}টি বাকি আছে, তাই দ্রুত অর্ডার কনফার্ম করলে ভালো হয়`, banglish: `limited stock: matro ${n} ti stock-e baki ase, tai druto order confirm korle bhalo hoy`, en: `limited stock: only ${n} left, so it's best to confirm your order soon` },
    out: { bn: "এই মুহূর্তে স্টকে নেই 🙏", banglish: "ekhon stock e nei 🙏", en: "out of stock right now 🙏" },
  }[s.state][L(lang)];
}
const restockOffer = (lang) => ({ bn: "স্টকে এলে আপনাকে জানাতে পারি, চাইলে বলুন।", banglish: "Stock e ashle apnake janate pari, chaile bolun.", en: "I can let you know when it's back in stock." })[L(lang)];

// the lowest and highest price of what can be sold now ("৳1,200" or "৳1,200 – ৳1,500")
function priceText(p) {
  const prices = [...new Set((p.variants || []).map((v) => priceOf(p, v)).filter((x) => Number.isFinite(x)))].sort((a, b) => a - b);
  if (!prices.length) return "";
  return prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0]);
}
const sellable = (p) => !p.archived && !["draft", "archived"].includes(p.status) && (p.variants || []).some((v) => priceOf(p, v) > 0);

// Up to n products of the same kind that are in stock: same subcategory, then category, then main category
function similarInStock(p, all, n = 3) {
  if (!p) return [];
  const others = (all || []).filter((x) => String(x._id) !== String(p._id) && sellable(x) && inStock(x));
  const out = [];
  for (const key of ["subCategory", "category", "mainCategory"]) {
    if (!p[key]) continue;
    for (const x of others) if (out.length < n && x[key] === p[key] && !out.includes(x)) out.push(x);
    if (out.length >= n) break;
  }
  return out;
}
const listLine = (p, lang) => `• ${p.name}: ${priceText(p)} (${stockLine(p, lang).replace(/[,:].*$/, "").replace(/ ✅| 🙏/g, "")})`;
function similarText(list, lang) {
  if (!list.length) return "";
  const head = { bn: "একই ধরনের যা স্টকে আছে:", banglish: "Same dhoroner ja stock e ache:", en: "Similar products in stock:" }[L(lang)];
  return `${head}\n${list.map((x) => `• ${x.name}: ${priceText(x)}`).join("\n")}`;
}

// One product, the facts a customer asks for: "BY 40 Electric Breast Pump Basic er dam ৳12,858, stock e ache ✅"
// count: also the exact number in stock when there is plenty ("stock e ache ✅ (50 ti)"): the answer to a photo of
// one product, where the customer asked "how much / is it there" about exactly that one
function productFacts(p, lang, { all = [], similar = true, count = false } = {}) {
  const lg = L(lang), s = stockState(p), price = priceText(p);
  const line = stockLine(p, lg) + (count && s.state === "in" && Number.isFinite(s.available) ? { bn: ` (${s.available}টি)`, banglish: ` (${s.available} ti)`, en: ` (${s.available} available)` }[lg] : "");
  const head = { bn: `${p.name} এর দাম ${price}, ${line}`, banglish: `${p.name} er dam ${price}, ${line}`, en: `${p.name}: ${price}, ${line}` }[lg];
  if (s.state !== "out") return head;
  const alt = similar ? similarText(similarInStock(p, all), lg) : "";
  return [head, restockOffer(lg), alt].filter(Boolean).join("\n");
}

// The shop does not carry it: said honestly, with its real categories and a few products in stock
function notCarriedText(what, all, lang) {
  const lg = L(lang), open = (all || []).filter((p) => sellable(p) && inStock(p));
  const counts = new Map();
  for (const p of open) { const c = p.mainCategory || p.category; if (c) counts.set(c, (counts.get(c) || 0) + 1); }
  const cats = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => c);
  const top = open.slice().sort((a, b) => (b.popularity?.score || 0) - (a.popularity?.score || 0)).slice(0, 3);
  const sorry = { bn: `দুঃখিত, আমরা ${what} বিক্রি করি না 🙏`, banglish: `Dukkhito, amra ${what} bikri kori na 🙏`, en: `Sorry, we don't carry ${what} 🙏` }[lg];
  const catLine = cats.length ? { bn: `আমাদের আছে: ${cats.join(", ")}।`, banglish: `Amader ache: ${cats.join(", ")}.`, en: `We have: ${cats.join(", ")}.` }[lg] : "";
  const topLine = top.length ? `${{ bn: "জনপ্রিয় কিছু পণ্য:", banglish: "Kichu jonopriyo product:", en: "A few popular ones:" }[lg]}\n${top.map((p) => `• ${p.name}: ${priceText(p)}`).join("\n")}` : "";
  return [sorry, catLine, topLine].filter(Boolean).join("\n");
}

module.exports = { availableOf, stockState, stockLine, inStock, restockOffer, priceText, similarInStock, similarText, productFacts, notCarriedText, listLine, sellable, LOW_DEFAULT };
