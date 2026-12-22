// orderMath.ts, revision 3.3. Deterministic pricing engine.
// The LLM only extracts {sku, qty}. All money is whole BDT.

export type Product = {
  sku: string; name: string; price: number; stock: number;
  unit: "piece" | "kg"; bulk: boolean; pack?: number; soldAsPair?: boolean;
};
export type Coupon = {
  kind: "pct" | "flat"; value: number; cap?: number;
  minSubtotal: number; until?: string;            // last valid day, YYYY-MM-DD
};
export type Zone = "inside_dhaka" | "sub_dhaka" | "outside_dhaka";
export type Config = {
  bulkTiers: [minQty: number, pct: number][];     // any order
  coupons: Record<string, Coupon>;                // upper-case codes
  delivery: Record<Zone, number>;
  freeDeliveryMin: number;                        // free AT or above this
  advanceOver: [minTotal: number, pct: number];   // applies AT or above this
  prepayDeliveryZones: Zone[];                    // e.g. ["outside_dhaka"]
  expressSurcharge?: Partial<Record<Zone, number>>; // zones that offer express
};
export type Speed = "standard" | "express";
export type Issue = {
  code: "UNKNOWN_SKU" | "BAD_QTY" | "LOW_STOCK" | "EMPTY_CART"
      | "COUPON_INVALID" | "COUPON_EXPIRED" | "COUPON_MIN" | "EXPRESS_UNAVAILABLE";
  sku?: string; detail: string; blocking: boolean;
};

const round = (x: number) => Math.floor(x + 0.5 + 1e-9);     // half up
export const own = <T>(o: Record<string, T>, k: string): T | undefined =>
  Object.hasOwn(o, k) ? o[k] : undefined;

// ---------- Quantity ----------
export const WORDS: Record<string, number> = {};
const add = (n: number, words: string) => {
  for (const w of words.split(" ")) WORDS[w.normalize("NFC")] = n;
};
// Bangla 1-100 in order. Ask a native speaker to confirm spellings.
("এক দুই তিন চার পাঁচ ছয় সাত আট নয় দশ এগারো বারো তেরো চৌদ্দ পনেরো ষোলো সতেরো আঠারো উনিশ বিশ " +
 "একুশ বাইশ তেইশ চব্বিশ পঁচিশ ছাব্বিশ সাতাশ আটাশ ঊনত্রিশ ত্রিশ একত্রিশ বত্রিশ তেত্রিশ চৌত্রিশ পঁয়ত্রিশ " +
 "ছত্রিশ সাঁইত্রিশ আটত্রিশ ঊনচল্লিশ চল্লিশ একচল্লিশ বিয়াল্লিশ তেতাল্লিশ চুয়াল্লিশ পঁয়তাল্লিশ ছেচল্লিশ " +
 "সাতচল্লিশ আটচল্লিশ ঊনপঞ্চাশ পঞ্চাশ একান্ন বায়ান্ন তিপ্পান্ন চুয়ান্ন পঞ্চান্ন ছাপ্পান্ন সাতান্ন আটান্ন ঊনষাট ষাট " +
 "একষট্টি বাষট্টি তেষট্টি চৌষট্টি পঁয়ষট্টি ছেষট্টি সাতষট্টি আটষট্টি ঊনসত্তর সত্তর একাত্তর বাহাত্তর তিয়াত্তর " +
 "চুয়াত্তর পঁচাত্তর ছিয়াত্তর সাতাত্তর আটাত্তর ঊনআশি আশি একাশি বিরাশি তিরাশি চুরাশি পঁচাশি ছিয়াশি সাতাশি " +
 "আটাশি ঊননব্বই নব্বই একানব্বই বিরানব্বই তিরানব্বই চুরানব্বই পঁচানব্বই ছিয়ানব্বই সাতানব্বই আটানব্বই নিরানব্বই একশ")
  .split(" ").forEach((w, i) => add(i + 1, w));
"one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
  .split(" ").forEach((w, i) => add(i + 1, w));
"twenty thirty forty fifty sixty seventy eighty ninety".split(" ").forEach((w, i) => add((i + 2) * 10, w));
add(1, "ek a an"); add(2, "dui"); add(3, "tin"); add(4, "char"); add(5, "pach panch"); add(6, "choy");
add(7, "sat"); add(8, "at"); add(9, "noy"); add(10, "dosh"); add(11, "egaro"); add(12, "baro");
add(13, "tero"); add(14, "choddo"); add(15, "ponero"); add(16, "sholo"); add(17, "sotero");
add(18, "atharo"); add(19, "unish"); add(20, "bish"); add(25, "pochish"); add(30, "trish");
add(40, "chollish"); add(50, "ponchash"); add(29, "উনত্রিশ"); add(39, "উনচল্লিশ"); add(49, "উনপঞ্চাশ");
add(100, "একশো eksho hundred"); add(150, "দেড়শ দেড়শো dersho"); add(200, "দুইশ দুইশো");
add(250, "আড়াইশ আড়াইশো"); add(300, "তিনশ তিনশো"); add(500, "পাঁচশ পাঁচশো");
add(0.5, "আধা অর্ধেক adha half"); add(1.5, "দেড় der"); add(2.5, "আড়াই arai");

const set = (s: string) => new Set(s.split(" ").map(w => w.normalize("NFC")));
export const DOZEN = set("ডজন dozen"), HALI = set("হালি hali"), PAIR = set("জোড়া jora pair pairs");
export const CARTON = set("কার্টন বক্স carton cartons box boxes");
export const PIECE = set("টা টি খানা পিস ইউনিট ta ti pc pcs pis piece pieces x of unit units nos");
export const KG = set("কেজি kg kgs kilo"), GRAM = set("গ্রাম g gm gram grams");
const SUFFIX = /^(.+?)(টা|টি|খানা|ta)$/;

type QtyProduct = Pick<Product, "unit" | "pack" | "soldAsPair">;

/** Returns a quantity in the product's own unit, or null: ask the customer. */
export function parseQuantity(raw: string, p: QtyProduct = { unit: "piece" }): number | null {
  const text = raw.normalize("NFC").trim().toLowerCase()
    .replace(/[০-৯]/g, d => String("০১২৩৪৫৬৭৮৯".indexOf(d)))
    .replace(/(?<![\d,])\d{1,3}(,\d{2,3})*,\d{3}(?![\d,])/g, m => m.replace(/,/g, ""))
    .replace(/[×*]/g, " x ").replace(/one and a half/g, "der")
    .replace(/(\d)(?=[^\d.\s])/g, "$1 ").replace(/([^\d.\s-])(?=\d)/g, "$1 ");
  let n: number | null = null, unit: Set<string> | null = null;
  for (let t of text.replace(/([a-z])-(?=[a-z])/g, "$1 ").split(/\s+/).filter(Boolean)) {
    if (!(t in WORDS) && !PIECE.has(t)) t = t.match(SUFFIX)?.[1] ?? t;
    if (PIECE.has(t)) continue;
    const u = [DOZEN, HALI, PAIR, CARTON, KG, GRAM].find(s => s.has(t));
    if (u) { if (unit) return null; unit = u; continue; }
    const digits = /^\d+(\.\d+)?$/.test(t);
    const v = digits ? Number(t) : own(WORDS, t);
    if (v === undefined) return null;
    if (n === null) n = v;
    else if (!digits && ((n === 1 && (v === 100 || v === 0.5)) || (v === 1 && n < 1))) n = n * v;
    else if (!digits && v === 100 && n > 1 && n < 10) n = n * v;               // two hundred
    else if (!digits && v < 10 && Number.isInteger(v) && n >= 20 && n < 100 && n % 10 === 0) n += v; // twenty four
    else return null;                                        // two numbers: ask
  }
  if (n === null) { if (!unit) return null; n = 1; }         // "dozen" alone = 1 dozen
  if (unit === KG || unit === GRAM) {
    if (p.unit !== "kg") return null;
    if (unit === GRAM) n /= 1000;
  } else if (unit === DOZEN) n *= 12;
  else if (unit === HALI) n *= 4;
  else if (unit === PAIR) n *= p.soldAsPair ? 1 : 2;
  else if (unit === CARTON) { if (!p.pack) return null; n *= p.pack; }
  n = Math.round(n * 1000) / 1000;
  return n > 0 && (p.unit === "kg" || Number.isInteger(n)) ? n : null;
}

// ---------- Quote ----------
export function quote(
  items: { sku: string; qty: number }[], catalog: Record<string, Product>,
  cfg: Config, zone: Zone, coupon?: string, today = dhakaToday(),
  speed: Speed = "standard",                                 // "express" only if the customer asks
) {
  const issues: Issue[] = [];
  const cart = new Map<string, number>();                    // merge repeated SKUs
  for (const { sku, qty } of items) {
    const p = own(catalog, sku);
    if (!p) issues.push({ code: "UNKNOWN_SKU", sku, detail: "not in catalogue", blocking: true });
    else if (!Number.isFinite(qty) || qty <= 0 || (p.unit === "piece" && !Number.isInteger(qty)))
      issues.push({ code: "BAD_QTY", sku, detail: `invalid quantity ${qty}`, blocking: true });
    else cart.set(sku, Math.round(((cart.get(sku) ?? 0) + qty) * 1000) / 1000); // to 1 g
  }
  if (!cart.size) issues.push({ code: "EMPTY_CART", detail: "nothing to price", blocking: true });

  const tiers = [...cfg.bulkTiers].sort((a, b) => b[0] - a[0]);
  const lines = [...cart].map(([sku, qty]) => {
    const p = catalog[sku]!;
    if (qty > p.stock) issues.push({ code: "LOW_STOCK", sku,
      detail: `requested ${qty}, in stock ${p.stock}`, blocking: true });
    const gross = round(p.price * qty);                      // whole taka, kg included
    const tierPct = p.bulk ? (tiers.find(([min]) => qty >= min)?.[1] ?? 0) : 0;
    const tierDisc = round((gross * tierPct) / 100);
    const net = gross - tierDisc;
    return { sku, name: p.name, qty, unit: p.unit, unitPrice: p.price, gross,
      tierPct, tierDisc, net, effectiveUnitPrice: round(net / qty) };
  });
  const grossTotal = lines.reduce((a, l) => a + l.gross, 0);
  const subtotal = lines.reduce((a, l) => a + l.net, 0);

  let couponDisc = 0;
  const code = coupon?.trim().toUpperCase();
  if (code) {
    const c = own(cfg.coupons, code);
    const fail = (k: Issue["code"], detail: string) =>
      issues.push({ code: k, detail, blocking: false });     // order can go on without it
    if (!c) fail("COUPON_INVALID", `${code} is not valid`);
    else if (c.until && today > c.until) fail("COUPON_EXPIRED", `${code} ended ${c.until}`);
    else if (subtotal < c.minSubtotal) fail("COUPON_MIN", `${code} needs minimum ${c.minSubtotal}`);
    else couponDisc = Math.min(c.kind === "pct" ? round((subtotal * c.value) / 100) : c.value,
      c.cap ?? Infinity, subtotal);
  }
  const afterCoupon = subtotal - couponDisc;
  const standardDelivery =
    !cart.size || afterCoupon >= cfg.freeDeliveryMin ? 0 : cfg.delivery[zone];
  const extra = cfg.expressSurcharge?.[zone];
  const express = speed === "express" && extra !== undefined && cart.size > 0;
  if (speed === "express" && extra === undefined)
    issues.push({ code: "EXPRESS_UNAVAILABLE", detail: `no express in ${zone}`, blocking: false });
  const expressSurcharge = express ? extra : 0;              // still due when delivery is free
  const delivery = standardDelivery + expressSurcharge;
  const total = afterCoupon + delivery;

  const [advMin, advPct] = cfg.advanceOver;
  let advance = total >= advMin ? Math.ceil((total * advPct) / 1000) * 10 : 0;
  if (cfg.prepayDeliveryZones.includes(zone)) advance = Math.max(advance, delivery);
  advance = Math.min(advance, total);

  return { lines, grossTotal, tierDisc: grossTotal - subtotal, subtotal, couponDisc,
    standardDelivery, expressSurcharge, delivery,
    deliverySpeed: (express ? "express" : "standard") as Speed,
    total, advance, codDue: total - advance, issues,
    orderable: !issues.some(i => i.blocking) };              // create_order only if true
}

// ---------- Questions customers ask about money ----------
/** Most pieces a budget buys. Pass a zone to include delivery. */
export function maxQtyForBudget(sku: string, budget: number,
  catalog: Record<string, Product>, cfg: Config, zone?: Zone) {
  const p = own(catalog, sku);
  if (!p || p.unit !== "piece" || !(p.price > 0)) return null;
  const best = Math.max(0, ...cfg.bulkTiers.map(t => t[1]));
  const limit = Math.min(p.stock, Math.ceil(budget / (p.price * (1 - best / 100))) + 1);
  for (let qty = limit; qty > 0; qty--) {
    const q = quote([{ sku, qty }], catalog, cfg, zone ?? "inside_dhaka");
    const cost = zone ? q.total : q.subtotal;
    if (cost <= budget) return { qty, cost, left: budget - cost };
  }
  return { qty: 0, cost: 0, left: budget };
}
/** Positive: change to return. Negative: amount still needed. */
export const changeDue = (paid: number, total: number) => paid - total;
/** Half now, half in cash. An odd taka goes to the cash part. */
export const splitHalf = (total: number) =>
  ({ now: Math.floor(total / 2), cash: Math.ceil(total / 2) });

function dhakaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}
