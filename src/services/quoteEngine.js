// The order quote, worked out in code (AI Intent Training Specification v3.0, Section 16; FR-COM-PAY-02): the model or
// the rules say only WHICH products and HOW MANY; every amount below comes from here, in exact poisha maths (lib/money).
// The chat reply, the summary card, conv.draft and the inbox sidebar "Order in this chat" all read the same quote, so they
// can never disagree (the screenshot that started this file showed 1 × KS 32 + 1 × KS 59 for "10 … and 15 …").
//
// Order of the steps (spec 16, "pricing order and rounding"):
//   1. line gross = unit price × quantity
//   2. bulk tier discount per line (only items marked bulk-eligible), percent rounded half up to the taka
//   3. subtotal = sum of line nets
//   4. coupon on the subtotal: minimum checked, percent rounded half up, cap applied
//   5. delivery: 0 once the amount after the coupon reaches the free-delivery minimum, else the zone's fee
//   6. total = subtotal − coupon + delivery
//   7. advance (if the shop asks for one) and the cash-on-delivery due
//
// A shop's own pricing comes from Organization.commerce.quote: { bulkTiers: [[minQty, pct], …], coupons: { CODE: { kind:
// "pct" | "flat", value, cap, minSubtotal } }, freeDeliveryMin, advanceOver: [minTotal, pct], advanceOutsideDelivery }.
// Nothing set = no tier discount, no coupon, no advance: the spec's sample tiers (5 % / 8 %), coupons and advance rule are
// SAMPLE values and are never applied to a real shop that did not set them (that would invent discounts). Zone fees and
// "free over" come from the shop's delivery zones as before.
const M = require("../lib/money");

const NO_PRICING = Object.freeze({ bulkTiers: [], coupons: {}, freeDeliveryMin: 0, advanceOver: [0, 0], advanceOutsideDelivery: false });
const pricingOf = (settings) => {
  const q = settings?.commerce?.quote || settings?.quote || {};
  const tiers = Array.isArray(q.bulkTiers) ? q.bulkTiers.filter((t) => Array.isArray(t) && t[0] > 0 && t[1] > 0).map((t) => [Number(t[0]), Number(t[1])]).sort((a, b) => b[0] - a[0]) : [];
  return {
    bulkTiers: tiers,
    coupons: q.coupons && typeof q.coupons === "object" ? q.coupons : {},
    freeDeliveryMin: Number(q.freeDeliveryMin) || 0,
    advanceOver: Array.isArray(q.advanceOver) ? [Number(q.advanceOver[0]) || 0, Number(q.advanceOver[1]) || 0] : [0, 0],
    advanceOutsideDelivery: !!q.advanceOutsideDelivery,
  };
};

// roundHalfUp of a percent of a whole-taka amount, to the whole taka (the spec shows no poisha)
const pctTaka = (amount, pct) => Math.floor(M.percent(amount, pct) + 0.5 - 1e-9);
const outside = (zone) => /outside|baire|বাইরে/i.test(String(zone?.key || zone?.name || ""));

// items: [{ key, name, price, qty, unit, bulk, stock, variantName }]; zone: { name, fee, freeOver }; coupon: "EID10"
function quote(items, { pricing = NO_PRICING, zone = null, coupon = "" } = {}) {
  const cfg = { ...NO_PRICING, ...pricing };
  const issues = [];
  const lines = (items || []).map((it) => {
    const qty = Number(it.qty);
    const price = Number(it.price) || 0;
    if (!(qty > 0)) issues.push({ code: "invalid_qty", key: it.key, text: `${it.key || it.name}: invalid quantity` });
    else if (it.unit !== "kg" && !Number.isInteger(qty)) issues.push({ code: "fraction", key: it.key, text: `${it.key || it.name}: a piece item cannot be ${qty}` });
    if (Number.isFinite(it.stock) && qty > it.stock) issues.push({ code: "stock", key: it.key, have: it.stock, text: `${it.key || it.name}: requested ${qty}, in stock ${it.stock}` });
    const gross = M.mul(price, qty > 0 ? qty : 0);
    const pct = it.bulk ? cfg.bulkTiers.find(([min]) => qty >= min)?.[1] || 0 : 0;
    const tierDisc = pct ? pctTaka(gross, pct) : 0;
    const net = M.sub(gross, tierDisc);
    return { ...it, qty, unitPrice: price, gross, tierPct: pct, tierDisc, net, effectiveUnit: qty > 0 ? Math.round(net / qty) : price };
  });
  const grossTotal = M.add(...lines.map((l) => l.gross), 0);
  const subtotal = M.add(...lines.map((l) => l.net), 0);

  let couponDisc = 0;
  const code = String(coupon || "").trim().toUpperCase();
  if (code) {
    const c = cfg.coupons[code];
    if (!c) issues.push({ code: "coupon_invalid", text: `coupon ${code} invalid` });
    else if (subtotal < (Number(c.minSubtotal) || 0)) issues.push({ code: "coupon_min", min: Number(c.minSubtotal), text: `coupon ${code} needs minimum ${c.minSubtotal}` });
    else {
      couponDisc = c.kind === "pct" ? pctTaka(subtotal, c.value) : Number(c.value) || 0;
      if (c.cap !== undefined && c.cap !== null) couponDisc = Math.min(couponDisc, Number(c.cap));
      couponDisc = Math.min(couponDisc, subtotal);
    }
  }
  const afterCoupon = M.sub(subtotal, couponDisc);
  const fee = Number(zone?.fee) || 0;
  const free = (cfg.freeDeliveryMin > 0 && afterCoupon >= cfg.freeDeliveryMin) || (Number(zone?.freeOver) > 0 && afterCoupon >= Number(zone.freeOver));
  const delivery = !zone || free ? 0 : fee;
  const total = M.add(afterCoupon, delivery);

  const [advMin, advPct] = cfg.advanceOver;
  let advance = advMin > 0 && advPct > 0 && total >= advMin ? Math.ceil(M.percent(total, advPct) / 10) * 10 : 0;
  if (cfg.advanceOutsideDelivery && outside(zone) && delivery > 0) advance = Math.max(advance, delivery);
  const pcs = lines.reduce((n, l) => n + (l.unit === "kg" ? 0 : l.qty > 0 ? l.qty : 0), 0);
  return { lines, pcs, grossTotal, tierDisc: M.sub(grossTotal, subtotal), subtotal, couponDisc, coupon: couponDisc ? code : "", afterCoupon, delivery, total, advance, codDue: M.sub(total, advance), issues };
}

// "15 hajar takay koyta KS 32 hobe?": the most whole pieces the budget buys, tiers included, and what is left
function maxForBudget(item, budget, { pricing = NO_PRICING } = {}) {
  let best = 0, cost = 0;
  const per = Number(item.price) || 0;
  if (per <= 0 || !(budget > 0)) return { qty: 0, cost: 0, left: Number(budget) || 0 };
  const cap = Math.min(Math.floor(budget / per) * 2 + 2, Number.isFinite(item.stock) ? item.stock : 1e6);
  for (let q = 1; q <= cap; q++) {
    const c = quote([{ ...item, qty: q }], { pricing }).subtotal;
    if (c <= budget) { best = q; cost = c; }
  }
  return { qty: best, cost, left: M.sub(budget, cost) };
}

// "10,000 takar note dile koto ferot?": change = paid − total; negative = still needed
const changeDue = (paid, total) => { const d = M.sub(paid, total); return d >= 0 ? { change: d, more: 0 } : { change: 0, more: -d }; };

// A chat draft (conv.draft) as quote lines: the draft keeps price and qty per line, the product row tells bulk / unit
const draftItems = (d, products = []) => (d?.items || []).map((i) => {
  const p = products.find((x) => String(x._id) === String(i.productId));
  return { key: String(i.productId), name: i.name, variantName: i.variantName || "", price: Number(i.price) || 0, qty: Number(i.qty) || 0, unit: p?.unit === "kg" ? "kg" : "piece", bulk: p ? p.bulkEligible !== false : true, stock: i.available ?? undefined };
});
function quoteDraft(d, settings = {}, products = []) {
  return quote(draftItems(d, products), { pricing: pricingOf(settings), zone: d?.zone ? { name: d.zone.name, fee: d.zone.baseFee ?? d.zone.fee, freeOver: d.zone.freeOver || 0 } : null, coupon: d?.coupon || "" });
}

module.exports = { quote, quoteDraft, maxForBudget, changeDue, pricingOf, draftItems, NO_PRICING };
