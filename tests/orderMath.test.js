// Order maths (AI Intent Training Specification v3.0, Section 16): the 22 calculation cases M01-M22, the quantity reader
// (spec quantity lexicon + extraction samples) and the cart changes. No database, no network.   npm run test:unit
//
// The catalogue and the pricing config below are the SPEC'S SAMPLE values (Section 16/17). A real shop's tiers, coupons
// and advance rule come from its own settings (Organization.commerce.quote); nothing set = none (see quoteEngine.js).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Q = require("../src/lib/quantity");
const { quote, maxForBudget, changeDue, pricingOf, quoteDraft } = require("../src/services/quoteEngine");

const CATALOG = {
  KS59: { name: "Beurer KS 59 Domestic Scale", price: 2400, stock: 999, unit: "piece", bulk: true },
  KS32: { name: "Beurer KS 32 Kitchen Scale", price: 1860, stock: 999, unit: "piece", bulk: true },
  NVY: { name: "Navy Polo Shirt", price: 850, stock: 999, unit: "piece", bulk: true },
  CTN: { name: "Cotton Panjabi", price: 1450, stock: 999, unit: "piece", bulk: true },
  CER: { name: "Ceramic Mug", price: 350, stock: 9999, unit: "piece", bulk: true, pack: 24 },
  DSH: { name: "Deshi Egg", price: 15, stock: 999, unit: "piece", bulk: false },
  CHG: { name: "Chinigura Rice", price: 160, stock: 999, unit: "kg", bulk: false },
  STL: { name: "Steel Bottle", price: 650, stock: 999, unit: "piece", bulk: false },
  JMD: { name: "Jamdani Saree", price: 3200, stock: 6, unit: "piece", bulk: false },
};
const PRICING = {
  bulkTiers: [[50, 8], [10, 5]],
  coupons: { EID10: { kind: "pct", value: 10, cap: 500, minSubtotal: 0 }, FLAT200: { kind: "flat", value: 200, minSubtotal: 2000 } },
  freeDeliveryMin: 5000,
  advanceOver: [20000, 10],
  advanceOutsideDelivery: true,
};
const ZONES = { inside: { key: "inside_dhaka", name: "Inside Dhaka", fee: 60 }, sub: { key: "sub_dhaka", name: "Dhaka Suburbs", fee: 100 }, outside: { key: "outside_dhaka", name: "Outside Dhaka", fee: 120 } };
const items = (list) => list.map(([sku, qty]) => ({ key: sku, ...CATALOG[sku], qty }));
const q = (list, zone, coupon) => quote(items(list), { pricing: PRICING, zone: ZONES[zone], coupon });

// [id, message, items, zone, coupon, gross, discount, total, delivery, advance, issue]
const CASES = [
  ["M01", "I would like to order 10 of Beurer KS 59 Domestic Scale and 15 of KS 32 Kitchen Scale.", [["KS59", 10], ["KS32", 15]], "inside", "", 51900, 2595, 49305, 0, 4940],
  ["M02", "Beurer KS 59 দশটা আর KS 32 পনেরোটা দেন", [["KS59", 10], ["KS32", 15]], "outside", "", 51900, 2595, 49305, 0, 4940],
  ["M03", "ks59 ×3, ks32 ×2", [["KS59", 3], ["KS32", 2]], "inside", "", 10920, 0, 10920, 0, 0],
  ["M04", "KS 32 ekta", [["KS32", 1]], "outside", "", 1860, 0, 1980, 120, 120],
  ["M05", "২টা পোলো শার্ট", [["NVY", 2]], "inside", "", 1700, 0, 1760, 60, 0],
  ["M06", "polo 2 ta, panjabi 1 ta, savar e", [["NVY", 2], ["CTN", 1]], "sub", "", 3150, 0, 3250, 100, 0],
  ["M07", "আধা ডজন পাঞ্জাবি", [["CTN", 6]], "inside", "", 8700, 0, 8700, 0, 0],
  ["M08", "এক ডজন পোলো শার্ট", [["NVY", 12]], "outside", "", 10200, 510, 9690, 0, 0],
  ["M09", "২ কার্টন মগ (১ কার্টন = ২৪টি)", [["CER", 48]], "inside", "", 16800, 840, 15960, 0, 0],
  ["M10", "৫০টা মগ, অফিসে", [["CER", 50]], "inside", "", 17500, 1400, 16100, 0, 0],
  ["M11", "৩ হালি ডিম", [["DSH", 12]], "inside", "", 180, 0, 240, 60, 0],
  ["M12", "চিনিগুঁড়া চাল ৫ কেজি", [["CHG", 5]], "inside", "", 800, 0, 860, 60, 0],
  ["M13", "৩টা বোতল, কুপন FLAT200", [["STL", 3]], "inside", "FLAT200", 1950, 0, 2010, 60, 0, "coupon FLAT200 needs minimum 2000"],
  ["M14", "৪টা বোতল, কুপন FLAT200", [["STL", 4]], "inside", "FLAT200", 2600, 200, 2460, 60, 0],
  ["M15", "৩টা শাড়ি, EID10", [["JMD", 3]], "inside", "EID10", 9600, 500, 9100, 0, 0],
  ["M16", "২০টা পাঞ্জাবি, EID10 কুপন", [["CTN", 20]], "outside", "EID10", 29000, 1950, 27050, 0, 2710],
  ["M17", "৮টা জামদানি শাড়ি", [["JMD", 8]], "inside", "", 25600, 0, 25600, 0, 2560, "JMD: requested 8, in stock 6"],
  ["M18", "KS 59 ৯টা", [["KS59", 9]], "inside", "", 21600, 0, 21600, 0, 2160],
  ["M19", "KS 59 ১০টা (৯ থেকে ১০ করলে কী হয়)", [["KS59", 10]], "inside", "", 24000, 1200, 22800, 0, 2280],
  ["M22", "KS 59 ৪টা, ১০,০০০ টাকার নোট দিলে কত ফেরত?", [["KS59", 4]], "inside", "", 9600, 0, 9600, 0, 0],
];

for (const [id, msg, list, zone, coupon, gross, disc, total, delivery, advance, issue] of CASES) {
  test(`${id}: ${msg}`, () => {
    const r = q(list, zone, coupon);
    assert.equal(r.grossTotal, gross, "before discount");
    assert.equal(r.tierDisc + r.couponDisc, disc, "discount");
    assert.equal(r.total, total, "total");
    assert.equal(r.delivery, delivery, "delivery");
    assert.equal(r.advance, advance, "advance");
    assert.equal(r.codDue, total - advance, "cash on delivery due");
    if (issue) assert.ok(r.issues.some((i) => i.text === issue), `issue "${issue}" in ${JSON.stringify(r.issues)}`);
    else assert.deepEqual(r.issues, []);
  });
}
test("M22: change for a 10,000 note on 9,600", () => {
  assert.deepEqual(changeDue(10000, q([["KS59", 4]], "inside").total), { change: 400, more: 0 });
  assert.deepEqual(changeDue(9000, 9600), { change: 0, more: 600 }, "short: X taka more is needed");
});
test("M20: how many KS 32 for 15,000 — 8 pcs ৳14,880, ৳120 left", () => {
  assert.deepEqual(maxForBudget({ ...CATALOG.KS32 }, 15000, { pricing: PRICING }), { qty: 8, cost: 14880, left: 120 });
});
test("M21: how many polo for 5,000 — 5 pcs ৳4,250, ৳750 left", () => {
  assert.deepEqual(maxForBudget({ ...CATALOG.NVY }, 5000, { pricing: PRICING }), { qty: 5, cost: 4250, left: 750 });
});

test("recalculation after a change (spec 16): +5 KS 32, KS 59 to 8, effective unit price", () => {
  const r1 = q([["KS59", 10], ["KS32", 20]], "inside");
  assert.equal(r1.total, 58140); assert.equal(r1.advance, 5820);
  const r2 = q([["KS59", 8], ["KS32", 20]], "inside");
  assert.equal(r2.total, 54540); assert.equal(r2.advance, 5460);
  assert.equal(r2.lines[1].net, 35340); assert.equal(r2.lines[1].effectiveUnit, 1767);
  assert.equal(r2.lines[0].tierPct, 0, "8 pcs: no bulk discount (10+)");
});

test("the screenshot order: 10 × KS 59 ৳4,572 + 15 × KS 32 ৳1,858 = ৳73,590 for 25 pcs (a real shop: no tiers set)", () => {
  const live = [{ key: "a", name: "Beurer KS 59 Domestic Scale", price: 4572, qty: 10 }, { key: "b", name: "Beurer KS 32 Kitchen Scale", price: 1858, qty: 15 }];
  const r = quote(live, { pricing: pricingOf({}), zone: { name: "Inside Dhaka", fee: 60 } });
  assert.deepEqual(r.lines.map((l) => l.net), [45720, 27870]);
  assert.equal(r.subtotal, 73590); assert.equal(r.pcs, 25); assert.equal(r.delivery, 60); assert.equal(r.total, 73650);
  assert.equal(r.tierDisc + r.couponDisc + r.advance, 0, "no invented discount or advance for a shop that set none");
  const d = { items: [{ productId: "a", name: "KS 59", price: 4572, qty: 10 }, { productId: "b", name: "KS 32", price: 1858, qty: 15 }], zone: { name: "Inside Dhaka", fee: 60 } };
  assert.equal(quoteDraft(d, {}).total, 73650, "the draft quote is the same");
  assert.equal(quoteDraft({ ...d, zone: { name: "Inside Dhaka", fee: 0, baseFee: 60, freeOver: 50000 } }, {}).delivery, 0, "the zone's free-over still counts");
});

// Order AI spec C04: every line is rounded to the whole taka (half up), goods sold by the kilogram too; no float drift
test("money is whole taka per line (spec C04): no float drift", () => {
  assert.equal(quote([{ key: "x", price: 19.99, qty: 3 }], {}).subtotal, 60);
  assert.equal(quote([{ key: "r", price: 160, qty: 2.333, unit: "kg" }], {}).subtotal, 373);
  assert.equal(quote([{ key: "x", price: 0.1, qty: 3 }, { key: "y", price: 0.5, qty: 1 }], {}).subtotal, 1);
});

// ---------- the quantity reader ----------
const KS59 = ["Beurer KS 59 Domestic Scale", "KS 59 Domestic Scale", "KS 59"], KS32 = ["Beurer KS 32 Kitchen Scale", "KS 32 Kitchen Scale", "KS 32"];
test("spec quantity lexicon (parseQuantity)", () => {
  const cases = { "10": 10, "১০": 10, "10pcs": 10, "10 pcs": 10, x10: 10, "10x": 10, "×10": 10, দশ: 10, এগারো: 11, পঁচিশ: 25, পঞ্চাশ: 50, একশ: 100, ekta: 1, duita: 2, dosh: 10, ponero: 15, bish: 20,
    one: 1, two: 2, ten: 10, "a dozen": 12, fifteen: 15, "a hundred": 100, "এক ডজন": 12, "দুই ডজন": 24, "dui dozen": 24, "আধা ডজন": 6, "half dozen": 6, "দেড় ডজন": 18, "এক হালি": 4, "৩ হালি": 12, "3 pair": 6 };
  for (const [t, n] of Object.entries(cases)) assert.equal(Q.parseQuantity(t), n, t);
  assert.equal(Q.parseQuantity("২ কার্টন", 24), 48);
  assert.equal(Q.parseQuantity("২ কার্টন"), null, "carton without a pack size: ask");
  assert.equal(Q.parseQuantity("কয়েকটা"), null, "not a number: ask");
});

test("explicit quantities are never 1 — the screenshot messages and their variants", () => {
  for (const t of ["I would like to order 10 Beurer KS 59 Domestic Scale", "10 of Beurer KS 59 Domestic Scale", "10 x KS 59", "10 * Beurer KS 59 Domestic Scale", "10 × KS 59", "KS-59 ×10", "ks59 10ta", "Beurer KS 59 দশটা", "১০টা কেএস ৫৯", "KS 59 ১০টি", "KS 59 - 10"])
    assert.equal(Q.quantityFor(t, { strip: [...KS59, "কেএস ৫৯"] }).qty, 10, t);
  for (const t of ["15 KS 32 Kitchen Scale.", "15 of KS 32 Kitchen Scale", "KS32 x15", "KS 32 পনেরোটা দেন", "fifteen KS 32"]) assert.equal(Q.quantityFor(t, { strip: KS32 }).qty, 15, t);
});

test("extraction samples E01-E25 (quantity per item)", () => {
  const read = (t, strip, o = {}) => Q.quantityFor(t, { strip, ...o }).qty;
  assert.equal(read("one KS59", KS59), 1, "E06");
  assert.equal(read("a dozen KS32 for office", KS32), 12, "E06");
  assert.equal(read("dui dozen polo", ["polo"]), 24, "E07");
  assert.equal(read("আধা ডজন পাঞ্জাবি", ["পাঞ্জাবি"]), 6, "E08");
  assert.equal(read("দেড় ডজন পোলো", ["পোলো"]), 18, "E08");
  assert.equal(read("৩ হালি ডিম", ["ডিম"]), 12, "E09");
  assert.equal(read("২ কার্টন মগ", ["মগ"], { pack: 24 }), 48, "E10");
  assert.equal(read("চাল আড়াই কেজি", ["চাল"], { unit: "kg" }), 2.5, "E11");
  assert.equal(read("৫০০ গ্রাম চিনিগুঁড়া", ["চিনিগুঁড়া"], { unit: "kg" }), 0.5, "E12");
  assert.equal(read("polo 2", ["polo"]), 2, "E13"); assert.equal(read("panjabi 1", ["panjabi"]), 1, "E13"); assert.equal(read("bottle 3", ["bottle"]), 3, "E13");
  assert.equal(read("KS 32 Domestic Scale 5ta", KS32), 5, "E20");
  assert.equal(read("kitchen scale 3ta", ["kitchen scale"]), 3, "E21");
  assert.equal(read("KS 39 ১০টা", []), 10, "E22: the quantity is read; the product is not in the catalogue (said honestly elsewhere)");
  assert.deepEqual(Q.quantityFor("২.৫টা পোলো", { strip: ["পোলো"] }), { qty: null, invalid: "fraction" }, "E23: half a piece is invalid, ask");
  assert.equal(read("কয়েকটা স্কেল লাগবে", ["স্কেল"]), null, "E24"); assert.ok(Q.vague("কয়েকটা স্কেল লাগবে"));
  assert.equal(read("500 pcs mug for corporate gift", ["mug"]), 500, "E25");
});

test("never a quantity: phone numbers, money, sizes, times, the product's own code, 'this one'", () => {
  for (const t of ["KS 59 call 01712345678", "KS 59 er dam 4572 taka", "KS 59 ৳4,572", "KS 59 at 2 pm", "And this one?", "KS 59 size 42", "KS 59 10% off?", "KS 59 3 din e pabo?"])
    assert.equal(Q.quantityFor(t, { strip: KS59 }).qty, null, t);
});

test("cart changes (E15-E18 and spec 16 recalculation)", () => {
  assert.deepEqual(Q.cartChange("আরও ৫টা KS 32 যোগ করেন", KS32), { op: "add", n: 5 });
  assert.deepEqual(Q.cartChange("৩টা কমিয়ে দেন"), { op: "sub", n: 3 });
  assert.deepEqual(Q.cartChange("KS 32 ১০টা … না না ১২টা", KS32).n, 12, "E15: the last value");
  assert.deepEqual(Q.cartChange("না না, ১০টা না ১২টা"), { op: "set", n: 12 });
  assert.deepEqual(Q.cartChange("আর ৩টা KS32 যোগ করেন", KS32), { op: "add", n: 3 }, "E16");
  assert.deepEqual(Q.cartChange("KS 59 বাদ দেন", KS59), { op: "remove", n: 0 }, "E17");
  assert.deepEqual(Q.cartChange("দুইটাই ডাবল করে দেন"), { op: "double", n: 2 }, "E18");
  assert.deepEqual(Q.cartChange("KS 59 টা ৮টা করে দেন", KS59), { op: "set", n: 8 });
  assert.equal(Q.applyChange(10, { op: "double", n: 2 }), 20); assert.equal(Q.applyChange(15, { op: "add", n: 5 }), 20); assert.equal(Q.applyChange(2, { op: "sub", n: 3 }), 0);
  assert.equal(Q.cartChange("I want more info"), null);
});

// ---------- the chat order path (agent.js): the screenshot messages, end to end through the rules ----------
test("the screenshot: '10 … KS 59 … and 15 … KS 32' gives 10 × and 15 × (never 1 ×), and ৳73,590 for 25 pcs", () => {
  process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
  const agent = require("../src/services/agent");
  const flow = require("../src/services/orderFlow");
  const ks59 = { _id: "k59", name: "Beurer KS 59 Domestic Scale", price: 4572, variants: [{ _id: "v59", name: "Default", price: 4572, available: 50 }] };
  const ks32 = { _id: "k32", name: "Beurer KS 32 Kitchen Scale", price: 1858, variants: [{ _id: "v32", name: "Default", price: 1858, available: 50 }] };
  const bs55 = { _id: "b55", name: "Beurer BS 55 Illuminated Mirror", price: 3200, variants: [{ _id: "v55", name: "Default", price: 3200, available: 5 }] };
  const all = [ks59, ks32, bs55];
  const conv = { messages: [], lastProductIds: [], recentProductIds: [] };
  for (const t of [
    "I would like to order 10 Beurer KS 59 Domestic Scale and 15 KS 32 Kitchen Scale.",
    "I would like to order 10 of Beurer KS 59 Domestic Scale and 15 of KS 32 Kitchen Scale.",
    "I would like to order 10 x Beurer KS 59 Domestic Scale and 15 x KS 32 Kitchen Scale.",
    "I would like to order 10 * Beurer KS 59 Domestic Scale and 15 * KS 32 Kitchen Scale.",
    "ks59 10ta ar ks32 15ta",
    "KS-59 ×10 + KS32 ×15",
    "Beurer KS 59 দশটা আর KS 32 পনেরোটা দেন",
  ]) {
    const named = agent.namedProducts(all, require("../src/lib/places").normalizeText(t));
    const several = agent.severalProducts(all, conv, t, named);
    assert.ok(several, t);
    const got = Object.fromEntries(several.list.map((p) => [p._id, several.qtyOf(p)]));
    assert.deepEqual(got, { k59: 10, k32: 15 }, t);
    const d = { items: [{ productId: "k59", name: ks59.name, price: 4572, qty: got.k59 }, { productId: "k32", name: ks32.name, price: 1858, qty: got.k32 }], zone: { name: "Inside Dhaka", fee: 60 } };
    const total = agent.draftTotal(d);
    assert.equal(total.gross, 73590, t); assert.equal(total.pcs, 25); assert.equal(total.total, 73650);
    const card = flow.summaryText({ ...d, name: "A", phone: "01700000000", address: "House 1", district: "Dhaka" }, total, "en");
    assert.match(card, /Beurer KS 59 Domestic Scale: 10 × ৳4,572 = ৳45,720/); assert.match(card, /Beurer KS 32 Kitchen Scale: 15 × ৳1,858 = ৳27,870/);
    assert.match(card, /Products \(25 pcs\): ৳73,590/); assert.doesNotMatch(card, /Discount|Advance/, "no invented discount");
    assert.match(flow.itemsText(d, "en"), /Beurer KS 59 Domestic Scale: 10 × ৳4,572 = ৳45,720\nBeurer KS 32 Kitchen Scale: 15 × ৳1,858 = ৳27,870/);
  }
  assert.equal(agent.qtyFor("I would like to order 10 Beurer KS 59 Domestic Scale", ks59).qty, 10);
  assert.equal(agent.qtyFor("KS 59 er dam koto?", ks59).qty, null, "the model code is no quantity");
  assert.equal(flow.quantityIn("10 x KS 59"), 10); assert.equal(flow.quantityIn("KS 59 er dam koto?"), null); assert.equal(flow.quantityIn("a dozen please"), 12);
});

// ---------- FIX 1-4 (17 Dec, Youth Extract chat): unit words, line totals, the previous-order guard ----------
test("every unit word, before or after the product: unit/units/item/items/qty/set/pack/pc/piece/ta/ti/pis/টা/টি/পিস/dozen/hali/carton/box/pair/kg/gm", () => {
  for (const [t, n] of Object.entries({ "12 units": 12, "12 unit": 12, "12 items": 12, "12 item": 12, "qty 12": 12, "quantity 12": 12, "2 sets": 2, "1 set": 1, "3 packs": 3, "3 pack": 3,
    "5 pc": 5, "5 pcs": 5, "5 piece": 5, "5 pieces": 5, "5 ta": 5, "5 ti": 5, "5 pis": 5, "৫টা": 5, "৫টি": 5, "৫ পিস": 5, "1 dozen": 12, "এক ডজন": 12, "2 hali": 8, "২ হালি": 8, "3 pair": 6, "২ জোড়া": 4, "5 kg": 5, "৫ কেজি": 5, "500 gm": 0.5, "৫০০ গ্রাম": 0.5 }))
    assert.equal(Q.parseQuantity(t), n, t);
  assert.equal(Q.parseQuantity("2 carton", 24), 48); assert.equal(Q.parseQuantity("২ কার্টন", 12), 24); assert.equal(Q.parseQuantity("2 box", 6), 12); assert.equal(Q.parseQuantity("২ বক্স", 6), 12);
  for (const t of ["12 units of KS 32 Kitchen Scale", "KS 32 Kitchen Scale 12 units", "KS 32 12 units", "12 items of KS 32", "KS 32 qty 12", "quantity: 12 KS 32", "12 pcs KS 32", "KS 32 ১২টা", "১২ পিস KS 32", "a dozen KS 32", "12 sets of KS 32", "12 packs KS 32"])
    assert.equal(Q.quantityFor(t, { strip: KS32 }).qty, 12, t);
  const flow = require("../src/services/orderFlow");
  for (const t of ["12 units of KS 32 Kitchen Scale", "KS 32 12 units", "2 sets of KS 32", "3 packs KS 32"]) assert.ok(flow.quantityIn(t) > 0, t);
});

test("extractItems: '10 of Beurer KS 59 and 15 of KS 32', '12 units of KS 32', 'KS 32 12 units' (quantity before or after the product)", () => {
  process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
  const agent = require("../src/services/agent");
  const p = (id, name, price) => ({ _id: id, name, price, variants: [{ _id: id + "v", name: "Default", price, available: 100 }] });
  const all = [p("k32", "KS 32 Kitchen Scale", 1858), p("k59", "Beurer KS 59 Domestic Scale", 4572)];
  assert.deepEqual(agent.extractItems(all, "10 of Beurer KS 59 and 15 of KS 32").items, [{ productId: "k59", qty: 10 }, { productId: "k32", qty: 15 }]);
  for (const t of ["12 units of KS 32 Kitchen Scale", "KS 32 12 units", "12 items of KS 32", "KS 32 qty 12", "KS 32 Kitchen Scale 12 pcs"]) assert.deepEqual(agent.extractItems(all, t).items, [{ productId: "k32", qty: 12 }], t);
});

// The 17 Dec chat replayed through the rules (agent.draftTurn / orderTurn), no database, no model
async function ytChat(fn) {
  process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
  const agent = require("../src/services/agent"), messenger = require("../src/services/messenger"), catalogue = require("../src/services/catalogue");
  const taxonomy = require("../src/services/taxonomy"), gateway = require("../src/ai/gateway"), { Cart } = require("../src/models");
  const item = (id, name, price) => ({ _id: id, name, price, variants: [{ _id: id + "v", name: "Default", price, available: 100 }] });
  const SHOP = [item("ks32", "KS 32 Kitchen Scale", 1858), item("ks59", "Beurer KS 59 Domestic Scale", 4572)];
  const keep = [catalogue.onSale, messenger.reply, taxonomy.orderBlocks, gateway.ruleAnswer, Cart.updateMany];
  const sent = [];
  catalogue.onSale = async () => SHOP; taxonomy.orderBlocks = async () => []; gateway.ruleAnswer = () => {}; Cart.updateMany = async () => ({});
  messenger.reply = async (org, conv, from, text, buttons) => { sent.push({ text, buttons: buttons || [] }); return messenger.addMessage(conv, from, text); };
  const settings = { zones: require("../src/lib/places").DEFAULT_ZONES, ai: {} };
  const conv = { _id: "c-yt", psid: "sim_yt", language: "en", markModified() {}, messages: [], draft: { items: [], status: "collecting", version: 1 } };
  const say = async (t) => {
    sent.length = 0; conv.messages.push({ from: "customer", text: t });
    let ok = (conv.draft.items || []).length ? await agent._test.draftTurn("shop", settings, conv, t, conv.draft, false) : false;
    if (!ok) ok = await agent._test.orderTurn("shop", settings, conv, t, conv.draft, { orders: [], known: null });
    return { ok, text: sent.map((s) => s.text).join("\n---\n"), buttons: sent.flatMap((s) => s.buttons) };
  };
  const items = () => conv.draft.items.map((i) => `${i.name} × ${i.qty}`);
  try { await fn({ agent, conv, say, items }); } finally { [catalogue.onSale, messenger.reply, taxonomy.orderBlocks, gateway.ruleAnswer, Cart.updateMany] = keep; }
}

test("FIX 1/3: '12 units of KS 32 Kitchen Scale' after 'forget the previous ones' is 12 × ৳1,858 = ৳22,296; 'What am I ordering now?' says it line by line", async () => {
  await ytChat(async ({ agent, conv, say, items }) => {
    await say("10 of KS 32 and 10 of Beurer KS 59");
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10", "Beurer KS 59 Domestic Scale × 10"]);
    const c = await say("I want to make a new order, so forget the previous ones");
    assert.match(c.text, /cancelled that order/); assert.deepEqual(items(), []);
    const r = await say("12 units of KS 32 Kitchen Scale");
    assert.equal(r.ok, true, "the rules answer it (it went to the model before)");
    assert.match(r.text, /KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296/);
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 12"], "no old item leaks in");
    assert.equal(agent.draftTotal(conv.draft).gross, 22296);
    const w = await say("What am I ordering now?");
    assert.match(w.text, /You are ordering:\n• KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296\nProducts \(12 pcs\): ৳22,296/);
    assert.doesNotMatch(w.text, /each\)|KS 59/, "never a unit price without the quantity, never the old order");
    // with the delivery zone known: the delivery fee and the total
    conv.draft = { ...conv.draft, name: "Test", phone: "01712345678", address: "House 1, Mirpur 10", district: "Dhaka", zone: { name: "Inside Dhaka", fee: 80, baseFee: 80 } };
    const z = await say("what's in my cart?");
    assert.match(z.text, /Delivery \(Inside Dhaka\): ৳80\nTotal: ৳22,376/);
    for (const t of ["ami ki order korchi?", "আমি কী অর্ডার করছি?"]) assert.match((await say(t)).text, /KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296/, t);
  });
});

test("FIX 1: a price question with a quantity stays a question ('12 units of KS 32 er dam koto?' starts no order)", async () => {
  await ytChat(async ({ conv, say }) => {
    const r = await say("12 units of KS 32 er dam koto?");
    assert.equal(r.ok, false); assert.deepEqual(conv.draft.items, []);
  });
});

test("FIX 2/4 PREVIOUS_ORDER_GUARD: another product while an order is open asks previous / new / both; 'new' drops the old draft completely", async () => {
  await ytChat(async ({ conv, say, items }) => {
    await say("10 of KS 32 Kitchen Scale");
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10"]);
    const ask = await say("I need 15 pcs Beurer KS 59");
    assert.match(ask.text, /unconfirmed order:\n• KS 32 Kitchen Scale: 10 × ৳1,858 = ৳18,580\nAnd now you asked for:\n• Beurer KS 59 Domestic Scale: 15 × ৳4,572 = ৳68,580/);
    assert.match(ask.text, /continue the previous order, make this a new order .*or combine both/);
    assert.deepEqual(ask.buttons, ["↩️ Previous order", "🆕 New order", "➕ Combine both"]);
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10"], "nothing replaced or mixed before they choose");
    assert.ok(conv.draft.pendingNew);
    const n = await say("🆕 New order");
    assert.deepEqual(items(), ["Beurer KS 59 Domestic Scale × 15"], "the old draft is gone completely");
    assert.match(n.text, /Beurer KS 59 Domestic Scale: 15 × ৳4,572 = ৳68,580/); assert.doesNotMatch(n.text, /KS 32/);
    assert.equal(conv.draft.pendingNew, undefined);
    assert.ok(conv.messages.some((m) => m.from === "system" && /Previous unconfirmed order discarded/.test(m.text)));
    const w = await say("What am I ordering now?");
    assert.doesNotMatch(w.text, /KS 32/); assert.match(w.text, /Products \(15 pcs\): ৳68,580/);
  });
});

test("PREVIOUS_ORDER_GUARD: 'previous' keeps the old order, 'combine both' adds up, 'aro / also' adds without asking, Bangla/Banglish answers", async () => {
  await ytChat(async ({ conv, say, items }) => {
    await say("10 pcs KS 32 Kitchen Scale");
    await say("I need 15 pcs Beurer KS 59");
    await say("continue the previous one");
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10"]); assert.equal(conv.draft.pendingNew, undefined);
    await say("I need 15 pcs Beurer KS 59");
    const c = await say("Combine both");
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10", "Beurer KS 59 Domestic Scale × 15"]);
    assert.match(c.text, /KS 32 Kitchen Scale: 10 × ৳1,858 = ৳18,580\nBeurer KS 59 Domestic Scale: 15 × ৳4,572 = ৳68,580/);
  });
  await ytChat(async ({ say, items }) => {
    await say("10 pcs KS 32 Kitchen Scale");
    const a = await say("aro 2 ta Beurer KS 59 nibo");
    assert.doesNotMatch(a.text, /unconfirmed/); assert.deepEqual(items(), ["KS 32 Kitchen Scale × 10", "Beurer KS 59 Domestic Scale × 2"]);
  });
  await ytChat(async ({ conv, say, items }) => {
    await say("KS 32 10 ta nibo");
    const ask = await say("Beurer KS 59 5 ta nibo");
    assert.match(ask.text, /Apnar ekta order ekhono confirm hoyni/); assert.deepEqual(ask.buttons, ["↩️ Ager order", "🆕 Notun order", "➕ Duita eksathe"]);
    await say("agerta bad den");
    assert.deepEqual(items(), ["Beurer KS 59 Domestic Scale × 5"]);
    await say("KS 32 ৩টা নিব");
    await say("দুটো একসাথে");
    assert.deepEqual(items(), ["Beurer KS 59 Domestic Scale × 5", "KS 32 Kitchen Scale × 3"]);
    // a bare "cancel" while the question is open drops everything (no guess)
    await say("KS 32 Kitchen Scale 4 ta nibo"); // the same product: a quantity change, no question
    assert.deepEqual(items(), ["Beurer KS 59 Domestic Scale × 5", "KS 32 Kitchen Scale × 4"]);
    assert.equal(conv.draft.pendingNew, undefined);
  });
});

// ---------- 20 Dec (Youth Extract): "Swing Breastpump" next to "Swing Maxi Breastpump" was left out of the order ----------
const PUMPS = [["bags", "Breast Milk Storage Bags 50 Pcs/Pack (EN DE)", 7515], ["swing", "Swing Breastpump (EN NL)", 48115], ["maxi", "Swing Maxi Breastpump (Uk/Jp) EN NL", 66200], ["by15", "BY 15 Breast Pump", 4429],
  ["by40", "BY 40 Electric Breast Pump Basic", 12858], ["by60", "BY 60 Electric Breast Pump", 10715], ["old", "Electric Breast Pump", 12858, 0], ["harm", "Harmony Manual Breast Pump", 5715]]
  .map(([id, name, price, n = 50]) => ({ _id: id, name, price, variants: [{ _id: id + "v", name: "Default", sku: `MED-${price}-X`, price, available: n }] })); // with SKUs, like a real shop
async function pumpChat(fn) {
  const catalogue = require("../src/services/catalogue");
  await ytChat(async (c) => { const keep = catalogue.onSale; catalogue.onSale = async () => PUMPS; const qty = () => Object.fromEntries(c.conv.draft.items.map((i) => [i.productId, i.qty])); try { await fn({ ...c, qty }); } finally { catalogue.onSale = keep; } });
}
test("a product whose whole name is said is that one, not 'ambiguous' with a longer name", () => {
  const agent = require("../src/services/agent"), { normalizeText } = require("../src/lib/places");
  for (const [t, ids] of [["1 unit Swing Breastpump", ["swing"]], ["swing breast pump", ["swing"]], ["Swing Maxi Breastpump", ["maxi"]], ["How about a 40 Electric Breast Pump Basic? Or do you have any other products?", ["by40"]], ["breast pump ache?", []]])
    assert.deepEqual(agent.namedProducts(PUMPS, normalizeText(t)).map((p) => p._id), ids, t);
  const x = agent.extractItems(PUMPS, "3 units of Breast Milk Storage Bags and 2 units of breast pump");
  assert.deepEqual(x.items, [{ productId: "bags", qty: 3 }]); assert.equal(x.unclear[0].qty, 2);
});
test("the 20 Dec chat: both items with their own quantity; 'Add the 1 unit of Swing Breastpump' adds the pump, never a 4th bag", async () => {
  for (const m of ["I want 3 units of Breast Milk Storage Bags and 1 unit Swing Breastpump", "I want 3 units of Breast Milk Storage Bags and 1 of unit Swing Breastpump"]) {
    await pumpChat(async ({ say, qty }) => { const r = await say(m); assert.deepEqual(qty(), { bags: 3, swing: 1 }); assert.match(r.text, /3 × ৳7,515 = ৳22,545\nSwing Breastpump \(EN NL\): 1 × ৳48,115 = ৳48,115/); });
    await pumpChat(async ({ say, qty }) => { await say("I want 3 units of Breast Milk Storage Bags"); const r = await say(m); assert.deepEqual(qty(), { bags: 3, swing: 1 }, "the order said again in full"); assert.doesNotMatch(r.text, /unconfirmed/); });
  }
  await pumpChat(async ({ say, qty }) => {
    await say("I want 3 units of Breast Milk Storage Bags");
    await say("Add the 1 unit of Swing Breastpump to the order"); assert.deepEqual(qty(), { bags: 3, swing: 1 });
    await say("add 2 more Swing Breastpump"); assert.deepEqual(qty(), { bags: 3, swing: 3 });
  });
  await pumpChat(async ({ say, qty }) => { await say("3 units of Breast Milk Storage Bags"); await say("add 2 more"); assert.deepEqual(qty(), { bags: 5 }, "no product said: the one in the order"); });
});
test("an item that fits several products (or none) is asked about, never left out or added to another line", async () => {
  await pumpChat(async ({ conv, say, qty }) => {
    const r = await say("3 units of Breast Milk Storage Bags and 2 units of breast pump");
    assert.deepEqual(qty(), { bags: 3 }); assert.match(r.text, /Which one do you mean by "breast pump"\?\n1\. /); assert.doesNotMatch(r.text, /• Electric|\. Electric Breast Pump:/, "nothing out of stock offered");
    const second = PUMPS.find((p) => p._id === conv.draft.pendingPick.options[1]);
    await say("2"); assert.deepEqual(qty(), { bags: 3, [second._id]: 2 }); assert.equal(conv.draft.pendingPick, undefined);
  });
  await pumpChat(async ({ say, qty }) => { await say("3 units of Breast Milk Storage Bags"); await say("add 1 unit of breast pump"); assert.deepEqual(qty(), { bags: 3 }); await say("Harmony Manual Breast Pump"); assert.deepEqual(qty(), { bags: 3, harm: 1 }); });
  await pumpChat(async ({ conv, say, qty }) => { await say("3 units of Breast Milk Storage Bags"); await say("add 1 unit of breast pump"); await say("cancel"); assert.deepEqual(qty(), {}); assert.equal(conv.draft.pendingPick, undefined); });
  await pumpChat(async ({ say, qty }) => {
    const r = await say("3 units of Breast Milk Storage Bags and 2 units of flying carpet"); assert.deepEqual(qty(), { bags: 3 }); assert.match(r.text, /couldn't find "flying carpet"/);
    const d = await say("Nam Rahim, phone 01712345678, address House 5, Road 3, Mirpur 10, Dhaka"); assert.match(d.text, /🧾/); assert.doesNotMatch(d.text, /khuje paini|couldn't find/);
  });
});

// Order AI Book 1 section 11, live check 1 (22 Dec): a price question, then only a number
test("'KS 32 er dam koto?' then '12 units' (or '১২টা') is KS 32 × 12; a bare number never fills a cart without a product", async () => {
  await ytChat(async ({ conv, say, items }) => {
    conv.lastProductIds = ["ks32"]; // the price answer names one product
    const r = await say("12 units");
    assert.equal(r.ok, true);
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 12"]);
    assert.match(r.text, /KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296/);
  });
  await ytChat(async ({ conv, say, items }) => {
    conv.lastProductIds = ["ks32"];
    await say("১২টা");
    assert.deepEqual(items(), ["KS 32 Kitchen Scale × 12"]);
  });
  await ytChat(async ({ conv, say, items }) => {
    conv.lastProductIds = ["ks32", "ks59"]; // two products discussed: which one?
    await say("12 units");
    assert.deepEqual(items(), []);
  });
});
