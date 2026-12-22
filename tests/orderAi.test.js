// Order AI (Order AI Master Specification, Book 1 section 11 and Book 2 sections 13, 16, A3, C2), against the CommonJS
// build in src/lib/order-ai that the platform loads. No database, no network.   npm run test:unit
//
//   1. the build is current (scripts/build-order-ai.js --check)
//   2. the module's own five suites (reader 92, messy 38, session 36, fulfilment 72, pricing 25 + 97 phrases), run on
//      the built JavaScript, not on the TypeScript
//   3. the 396 labelled training messages (training_orders.jsonl) through orderStep / isUrgent
//   4. extraction samples E01-E25, calculation tests M20-M22 + C2 budget/payment, the 11 A3 cases
//   5. the six live chat checks of section 11, risk examples of section 6, courier example of section 8, stock alerts
//   6. the platform's side: catalogOf, readQty (no default 1), promptLine, quote through orderMath, the express offer,
//      the ৳10,000 approval, the session after placed / shipped / cancelled, and no "|| 1" left on an order path
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { stripTypeScriptTypes } = require("node:module");

const ROOT = path.join(__dirname, "..");
const LIB = path.join(ROOT, "src", "lib", "order-ai");
const reader = require("../src/lib/order-ai/orderReader");
const math = require("../src/lib/order-ai/orderMath");
const ful = require("../src/lib/order-ai/fulfilment");

// ---------- the module's own tests, converted to CommonJS against the build ----------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "orderai-test-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
function toCjs(file) {
  let js = stripTypeScriptTypes(fs.readFileSync(file, "utf8"), { mode: "strip" });
  const lib = (m) => JSON.stringify(path.join(LIB, `${m}.js`));
  js = js.replace(/import\s*\*\s*as\s+(\w+)\s+from\s*['"]\.\.\/(\w+)\.ts['"];?/g, (m, id, mod) => `const ${id} = require(${lib(mod)});`)
    .replace(/import\s+type\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];?/g, "")
    .replace(/import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/(\w+)\.ts['"];?/g, (m, list, mod) => `const {${list.split(",").filter((x) => !/^\s*type\s/.test(x)).join(",")}} = require(${lib(mod)});`)
    .replace(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/sampleCatalog\.ts['"];?/g, (m, list) => `const {${list}} = require("./sampleCatalog.cjs");`)
    .replace(/^export\s+const\s+(\w+)/m, "const $1 = module.exports.$1");
  assert.doesNotMatch(js, /^\s*(import|export)\s/m, `${path.basename(file)} converted`);
  return js;
}
const TS = path.join(LIB, "ts", "tests");
fs.writeFileSync(path.join(TMP, "sampleCatalog.cjs"), toCjs(path.join(TS, "sampleCatalog.ts")));
const { cat } = require(path.join(TMP, "sampleCatalog.cjs"));

test("the build in src/lib/order-ai is the one its TypeScript makes", () => {
  const { build } = require("../scripts/build-order-ai");
  for (const [f, js] of Object.entries(build())) assert.equal(fs.readFileSync(path.join(LIB, `${f}.js`), "utf8"), js, `${f}.js is out of date: node scripts/build-order-ai.js`);
});

for (const [file, want] of [["reader", /reader 92 \/ 92/], ["messy", /blind 38 \/ 38/], ["oneOrder", /session 36 \/ 36/], ["fulfilment", /fulfilment 72 \/ 72/], ["pricing", /price 25 25[\s\S]*qtyfail 0 97/]]) {
  test(`order-ai's own suite on the build: ${file}.test.ts`, () => {
    const out = path.join(TMP, `${file}.test.cjs`);
    fs.writeFileSync(out, toCjs(path.join(TS, `${file}.test.ts`)));
    const text = execFileSync(process.execPath, [out], { cwd: TMP, encoding: "utf8" }); // throws on a non-zero exit
    assert.match(text, want);
    assert.doesNotMatch(text, /✗/, text);
  });
}

// ---------- 396 training examples ----------
const TRAIN = fs.readFileSync(path.join(LIB, "training_orders.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
function sessionFor(ctx) {
  let s = reader.newSession();
  const items = (list) => Object.fromEntries(list.map((i) => [i.sku, i.qty]));
  if (ctx.open_order) { s.orders.push({ id: "D1", status: ctx.open_order.status, items: items(ctx.open_order.items), updatedAt: 0 }); s.activeId = "D1"; s.seq = 1; s.discussed = ctx.open_order.items.map((i) => i.sku); }
  if (ctx.last_product) s.discussed = [ctx.last_product];
  if (ctx.waiting) s.waiting = ctx.waiting.map((i) => ({ op: "set", sku: i.sku, qty: i.qty }));
  if (ctx.asked === "PREVIOUS_OR_NEW") s.asking = true;
  return s;
}
function check(x) {
  const step = x.label.next_steps[0];
  if (step === "OFFER_EXPRESS") return ful.isUrgent(x.text) === true;
  if (step === "KEEP_STANDARD") return ful.isUrgent(x.text) === false;
  const s = sessionFor(x.context);
  const r = reader.orderStep(s, x.text, cat, 1);
  const a = reader.activeOrder(r.session);
  const want = Object.fromEntries((x.label.entities.items || []).map((i) => [i.sku, i.qty]));
  if (step === "ASK_HOW_MANY") return r.next === "ASK_DETAILS" && r.asks.some((q) => q.code === "HOW_MANY") && !(a && Object.values(a.items).includes(1) && !x.context.open_order);
  if (step === "ASK_PREVIOUS_OR_NEW") {
    const held = Object.fromEntries((r.session.waiting || []).map((l) => [l.sku, l.qty]));
    return r.next === "ASK_PREVIOUS_OR_NEW" && JSON.stringify(Object.entries(held).sort()) === JSON.stringify(Object.entries(want).sort());
  }
  // SHOW_SUMMARY
  if (x.label.entities.order_choice === "previous") return r.next === "SHOW_SUMMARY" && a?.id === "D1";
  if (x.label.entities.order_choice === "new") return r.next === "SHOW_SUMMARY" && a?.id !== "D1" && JSON.stringify(a.items) === JSON.stringify(Object.fromEntries((x.context.waiting || []).map((i) => [i.sku, i.qty])));
  if (r.next !== "SHOW_SUMMARY" || !a) return false;
  // an edit (INB_QTY_MODIFY) on an open order: the label gives the line the customer named
  return Object.entries(want).every(([k, v]) => a.items[k] === v);
}
test("training_orders.jsonl: 396 labelled messages (130 Bangla, 145 Banglish, 121 English), every one as labelled", () => {
  assert.equal(TRAIN.length, 396);
  const lang = TRAIN.reduce((m, x) => ((m[x.language] = (m[x.language] || 0) + 1), m), {});
  assert.deepEqual(lang, { banglish: 145, bn: 130, en: 121 });
  const bad = TRAIN.filter((x) => !check(x)).map((x) => `${x.id} ${x.text} -> ${x.label.next_steps}`);
  assert.deepEqual(bad, [], `${TRAIN.length - bad.length}/396`);
});
test("training labels use the C12 next_steps field and the Book 2 intent names", () => {
  for (const x of TRAIN) {
    assert.ok(Array.isArray(x.label.next_steps) && x.label.next_steps.length, x.id);
    assert.ok(x.label.intents.every((i) => /^INB_[A-Z_]+$/.test(i)), x.id);
    assert.ok(!("recommended_actions" in x.label) || x.label.recommended_actions.every((a) => require("../src/services/intentSpec").NINE.includes(a)), x.id);
  }
});

// ---------- E01-E25 (Book 2 section 16, against the spec's sample catalogue) ----------
const K = "BEU-KS59", k = "BEU-KS32", p = "POLO-NVY", j = "PANJ-CTN", m = "MUG-CER", e = "EGG-DSH", r = "RICE-CHG", b = "BTL-STL";
const lines = (t, discussed = []) => { const x = reader.readOrder(t, cat, discussed); return { x, got: Object.fromEntries(x.lines.map((l) => [l.sku, l.op === "set" ? l.qty : `${l.op}:${l.qty}`])) }; };
const E = [
  ["E01", "I would like to order 10 of Beurer KS 59 Domestic Scale and 15 of KS 32 Kitchen Scale.", { [K]: 10, [k]: 15 }],
  ["E02", "ks59 10ta ar ks32 15ta", { [K]: 10, [k]: 15 }],
  ["E03", "Beurer KS 59 দশটা আর KS 32 পনেরোটা দেন", { [K]: 10, [k]: 15 }],
  ["E04", "১০টা কেএস ৫৯, ১৫টা কেএস ৩২", { [K]: 10, [k]: 15 }],
  ["E05", "KS-59 ×10 + KS32 ×15", { [K]: 10, [k]: 15 }],
  ["E06", "one KS59 and a dozen KS32 for office", { [K]: 1, [k]: 12 }],
  ["E07", "dui dozen polo", { [p]: 24 }],
  ["E08", "আধা ডজন পাঞ্জাবি আর দেড় ডজন পোলো", { [j]: 6, [p]: 18 }],
  ["E09", "৩ হালি ডিম", { [e]: 12 }],
  ["E10", "২ কার্টন মগ", { [m]: 48 }],
  ["E11", "চাল আড়াই কেজি", { [r]: 2.5 }],
  ["E12", "৫০০ গ্রাম চিনিগুঁড়া", { [r]: 0.5 }],
  ["E13", "polo 2, panjabi 1, bottle 3", { [p]: 2, [j]: 1, [b]: 3 }],
  ["E15", "KS 32 ১০টা … না না ১২টা", { [k]: 12 }],
  ["E16", "২টা KS32 দেন … আর ৩টা KS32 যোগ করেন", { [k]: 5 }, [], "add"],
  ["E17", "KS 59 বাদ দেন", { [K]: "remove:0" }, [K, k]],
  ["E18", "দুইটাই ডাবল করে দেন", { [K]: "double:2", [k]: "double:2" }, [K, k]],
  ["E19", "10 of each", { [K]: 10, [k]: 10 }, [K, k]],
  ["E20", "KS 32 Domestic Scale 5ta", { [k]: 5 }],
  ["E21", "kitchen scale 3ta", { [k]: 3 }],
  ["E25", "500 pcs mug for corporate gift", { [m]: 500 }],
];
test("extraction samples E01-E25 (E14 is the reorder path, E22-E24 ask)", () => {
  for (const [id, t, want, discussed = [], op] of E) {
    const { x, got } = lines(t, discussed);
    if (op === "add") { assert.equal(x.lines.reduce((n, l) => n + (l.sku === k ? l.qty : 0), 0), 5, id); continue; }
    assert.deepEqual(got, want, `${id} ${t}`);
    assert.deepEqual(x.asks, [], `${id} asks nothing`);
  }
  assert.equal(require("../src/services/reorder").asksReorder("আগেরটাই আবার দেন, একই পরিমাণ"), true, "E14: the last order again");
  assert.deepEqual(reader.readOrder("KS 39 ১০টা", cat).asks.map((a) => a.code), ["UNKNOWN_PRODUCT"], "E22");
  const e23 = reader.readOrder("২.৫টা পোলো", cat);
  assert.ok(e23.lines.every((l) => l.qty === null) && e23.asks.some((a) => a.code === "HOW_MANY"), "E23: a part piece is asked");
  const e24 = reader.readOrder("কয়েকটা স্কেল লাগবে", cat);
  assert.ok(e24.lines.every((l) => l.qty === null) && e24.asks.length, "E24: qty = null, asked");
});

// ---------- M20-M22, C2 budget and payment, A3 ----------
const P = (sku, price, stock = 999, unit = "piece", bulk = true, pack) => ({ sku, name: sku, price, stock, unit, bulk, ...(pack ? { pack } : {}) });
const PC = { KS59: P("KS59", 2400), KS32: P("KS32", 1860), POLO: P("POLO", 850), PANJ: P("PANJ", 1450), MUG: P("MUG", 350, 999, "piece", true, 24), RICE: P("RICE", 160, 999, "kg", false), SAREE: P("SAREE", 3200, 6) };
const CFG = { bulkTiers: [[10, 5], [50, 8]], coupons: { EID10: { kind: "pct", value: 10, cap: 500, minSubtotal: 0, until: "2027-01-10" }, FLAT200: { kind: "flat", value: 200, minSubtotal: 2000 }, TINY200: { kind: "flat", value: 200, minSubtotal: 0 } }, delivery: { inside_dhaka: 60, sub_dhaka: 100, outside_dhaka: 120 }, freeDeliveryMin: 5000, advanceOver: [20000, 10], prepayDeliveryZones: ["outside_dhaka"] };
const Q = (items, zone = "inside_dhaka", coupon, today = "2026-12-22") => math.quote(Object.entries(items).map(([sku, qty]) => ({ sku, qty })), PC, CFG, zone, coupon, today);
test("M20, M21, M22 and the C2 budget / payment answers", () => {
  assert.deepEqual(math.maxQtyForBudget("KS32", 15000, PC, CFG), { qty: 8, cost: 14880, left: 120 }, "M20");
  assert.deepEqual(math.maxQtyForBudget("POLO", 5000, PC, CFG), { qty: 5, cost: 4250, left: 750 }, "M21 goods only");
  assert.deepEqual(math.maxQtyForBudget("POLO", 5000, PC, CFG, "inside_dhaka"), { qty: 5, cost: 4310, left: 690 }, "C17: delivered inside Dhaka");
  assert.equal(Q({ KS59: 4 }).total, 9600, "M22 order");
  assert.equal(math.changeDue(10000, 9600), 400, "M22 change");
  assert.deepEqual(math.splitHalf(9691), { now: 4845, cash: 4846 });
  for (const [items, zone, total, advance] of [[{ KS59: 10, KS32: 20 }, "inside_dhaka", 58140, 5820], [{ KS59: 8, KS32: 20 }, "inside_dhaka", 54540, 5460], [{ POLO: 12, MUG: 48 }, "sub_dhaka", 25650, 2570], [{ SAREE: 1 }, "inside_dhaka", 3260, 0], [{ SAREE: 6 }, "inside_dhaka", 19200, 0]]) {
    const q = Q(items, zone);
    assert.deepEqual([q.total, q.advance], [total, advance], JSON.stringify(items));
  }
});
test("A3: the 11 cases the original code got wrong", () => {
  const two = math.quote([{ sku: "KS59", qty: 5 }, { sku: "KS59", qty: 5 }], PC, CFG, "inside_dhaka");
  assert.equal(two.subtotal, 22800, "KS 59 5, then 5 more: merged, bulk discount");
  const saree = math.quote([{ sku: "SAREE", qty: 4 }, { sku: "SAREE", qty: 4 }], PC, CFG, "inside_dhaka");
  assert.equal(saree.orderable, false); assert.ok(saree.issues.some((i) => i.code === "LOW_STOCK"));
  const half = Q({ POLO: 2.5 });
  assert.equal(half.orderable, false); assert.ok(half.issues.some((i) => i.code === "BAD_QTY"));
  assert.equal(Q({ RICE: 2.333 }).subtotal, 373, "kg goods rounded to the whole taka");
  const unknown = math.quote([{ sku: "NOPE", qty: 1 }], PC, CFG, "inside_dhaka");
  assert.equal(unknown.orderable, false); assert.ok(unknown.issues.some((i) => i.code === "UNKNOWN_SKU"));
  const ctor = Q({ POLO: 2 }, "inside_dhaka", "constructor");
  assert.equal(ctor.total, 1760); assert.ok(ctor.issues.some((i) => i.code === "COUPON_INVALID"));
  const flat = Q({ POLO: 2, MUG: 2 }, "inside_dhaka", "flat200");
  assert.equal(flat.couponDisc, 200, "lower-case code accepted"); assert.equal(flat.total, 2400 - 200 + 60);
  assert.ok(Q({ POLO: 2 }, "inside_dhaka", "EID10", "2027-01-11").issues.some((i) => i.code === "COUPON_EXPIRED"), "the day after it ends");
  const tiny = math.quote([{ sku: "T", qty: 1 }], { T: P("T", 30) }, CFG, "inside_dhaka", "TINY200");
  assert.equal(tiny.total, 60, "a flat coupon never above the cart: delivery only");
  const empty = math.quote([], PC, CFG, "outside_dhaka");
  assert.equal(empty.orderable, false); assert.ok(empty.issues.some((i) => i.code === "EMPTY_CART"));
  const tiers = { ...CFG, bulkTiers: [[10, 5], [50, 8]] };
  assert.equal(math.quote([{ sku: "MUG", qty: 50 }], PC, tiers, "inside_dhaka").subtotal, 16100, "tiers in any order: 8% for 50");
});

// ---------- Book 1 section 11: the six live chat checks, as engine steps ----------
test("section 11 live checks: price then 12 units, two products, previous/new, express offer, 'কয়েকটা মগ'", () => {
  const run = (msgs) => { let s = reader.newSession(), last; for (const t of msgs) { last = reader.orderStep(s, t, cat, 1); s = last.session; } return { last, a: reader.activeOrder(s), s }; };
  assert.deepEqual(run(["KS 32 er dam koto?", "12 units"]).a.items, { [k]: 12 });
  assert.deepEqual(run(["12 ta polo, ar 5 ta mug"]).a.items, { [p]: 12, [m]: 5 });
  const asked = run(["polo 10ta", "KS 32 12 units"]);
  assert.equal(asked.last.next, "ASK_PREVIOUS_OR_NEW");
  const prev = run(["polo 10ta", "KS 32 12 units", "আগেরটা"]);
  assert.deepEqual(prev.a.items, { [p]: 10 }, "only polo × 10 is active");
  assert.deepEqual(prev.s.waiting.map((l) => [l.sku, l.qty]), [[k, 12]], "the new items are kept aside");
  const fresh = run(["polo 10ta", "KS 32 12 units", "New one"]);
  assert.deepEqual(fresh.a.items, { [k]: 12 }); assert.equal(fresh.s.orders[0].status, "parked");
  assert.equal(ful.isUrgent("polo 2ta, ajkei lagbe"), true);
  const q2 = math.quote([{ sku: "POLO", qty: 2 }], PC, { ...CFG, expressSurcharge: { inside_dhaka: 100 } }, "inside_dhaka");
  assert.equal(q2.total, 1760, "standard unless the customer says yes");
  const q3 = math.quote([{ sku: "POLO", qty: 2 }], PC, { ...CFG, expressSurcharge: { inside_dhaka: 100 } }, "inside_dhaka", undefined, undefined, "express");
  assert.deepEqual([q3.expressSurcharge, q3.total], [100, 1860], "the offer's numbers: +৳100, total ৳1,860");
  const few = run(["কয়েকটা মগ লাগবে"]);
  assert.equal(few.last.next, "ASK_DETAILS"); assert.ok(few.last.asks.some((a) => a.code === "HOW_MANY"), "How many?");
});

// ---------- section 6 risk, section 8 courier, section 9 stock ----------
const O = (x = {}) => ({ id: "O1", name: "Rakib Hasan", phone: "01712349876", address: "House 12, Road 5, Mirpur 10", zone: "inside_dhaka", area: "Mirpur", total: 1780, codDue: 1780, createdAt: 1e9, speed: "standard", ...x });
const H = (x = {}) => ({ delivered: 0, refused: 0, recentOrders: [], ...x });
test("section 6: the risk examples, the weak-sign cap, and neutral words only", () => {
  assert.deepEqual([ful.scoreRisk(O(), H()).score, ful.scoreRisk(O(), H()).level], [0, "low"]);
  assert.equal(ful.scoreRisk(O({ address: "Gram Charpara" }), H()).score, 10, "short village address only");
  const big = O({ total: 15000, codDue: 15000 });
  assert.deepEqual([ful.scoreRisk(big, H()).score, ful.scoreRisk(big, H()).level], [20, "low"]);
  assert.equal(ful.canDispatch({ ...big, risk: ful.scoreRisk(big, H()) }), "waiting for approval", "৳10,000+: a person approves");
  const fake = O({ name: "test", phone: "01700000000", address: "dhaka" });
  assert.deepEqual([ful.scoreRisk(fake, H()).score, ful.scoreRisk(fake, H()).level], [70, "hold"]);
  assert.deepEqual([ful.scoreRisk(O(), H({ refused: 3, recentOrders: [1e9 - 60000, 1e9 - 120000] })).score], [75]);
  assert.equal(ful.scoreRisk(big, H({ delivered: 6 })).score, 0, "loyal customer");
  // the customer never hears "fake" or "fraud" (prompt rule 5)
  const agent = require("../src/services/agent");
  for (const f of ["src/services/agent.js", "scripts/build-n8n.js"]) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), "utf8"), /tell the customer[^\n]{0,40}(fake|fraud)/i, f);
  assert.ok(String(agent._test.handoffReasonFor({ orderNo: "X", total: 10000 }, { commerce: {} })).includes("approves"), "at ৳10,000 exactly (C16)");
  assert.equal(agent._test.handoffReasonFor({ orderNo: "X", total: 9999 }, { commerce: {} }), null);
});
test("section 8: couriers scored 35 / 20 / 20 / 15 / 10, express only where offered, booking stays with staff", () => {
  assert.deepEqual(ful.DEFAULTS.courier, { sameArea: 35, sameZone: 15, knownCustomer: 15, success: 20, load: 20, sameRoute: 10 });
  assert.equal(ful.DEFAULTS.autoDispatch, false);
  const C = (id, x) => ({ id, name: id, active: true, zones: ["inside_dhaka"], areas: [], expressZones: [], maxCod: 1e9, capacity: 10, current: [], record: {}, customersServed: [], ...x });
  const o = { ...O(), risk: { score: 0, level: "low", reasons: [] } };
  const list = [C("A", { areas: ["Mirpur"], current: Array(8).fill({ area: "Uttara" }) }), C("B", { areas: ["Mirpur"], current: Array(2).fill({ area: "Uttara" }), customersServed: ["01712349876"] }), C("C", { capacity: 100, current: Array(20).fill({ area: "" }), expressZones: ["inside_dhaka"] })];
  const pick = ful.assignCourier(o, list);
  assert.equal(pick.courierId, "B"); assert.equal(pick.book, false);
  assert.equal(ful.assignCourier({ ...o, speed: "express" }, list).courierId, "C", "fast order: only a courier with express");
  assert.equal(ful.assignCourier({ ...o, risk: { score: 70, level: "hold", reasons: [] } }, list).courierId, null, "a held order gets no courier");
});
test("section 9: stock alerts left = in stock - reserved, one per product, posted / updated / closed", () => {
  const a = ful.stockAlerts([{ sku: "MUG", name: "Ceramic Mug", onHand: 10, reserved: 6, alertAt: 5 }]);
  assert.deepEqual(a.map((x) => [x.type, x.text]), [["LOW_STOCK", "Low stock: Ceramic Mug, 4 left"]]);
  const out = ful.stockAlerts([{ sku: "MUG", name: "Ceramic Mug", onHand: 6, reserved: 6, alertAt: 5 }]);
  assert.deepEqual(out.map((x) => [x.type, x.level]), [["OUT_OF_STOCK", "critical"]]);
  const s = ful.syncAlerts(a, out);
  assert.deepEqual([s.post.length, s.update.length, s.close.length], [0, 1, 0], "the same card, updated");
  assert.deepEqual(ful.syncAlerts(out, []).close, ["stock:MUG"], "closed when stock recovers");
});

// ---------- the platform side ----------
const orderAi = require("../src/services/orderAi");
const PRODUCTS = [
  { _id: "a", name: "Beurer KS 59 Domestic Scale", price: 2400, variants: [{ _id: "av", name: "Default", available: 40, onHand: 45, reserved: 5 }] },
  { _id: "b", name: "Beurer KS 32 Kitchen Scale", price: 1860, variants: [{ _id: "bv", name: "Default", available: 30, onHand: 30, reserved: 0 }] },
  { _id: "c", name: "Navy Polo Shirt", nameBn: "পোলো শার্ট", price: 850, variants: [{ _id: "cv", name: "Default", available: 50 }] },
  { _id: "d", name: "Ceramic Mug", nameBn: "মগ", price: 350, variants: [{ _id: "dv", name: "Default", available: 9 }] },
];
test("catalogOf: whole BDT, stock = onHand - reserved, model codes, customer words, brand", () => {
  const c = orderAi.catalogOf(PRODUCTS);
  assert.deepEqual([c.a.price, c.a.stock, c.a.codes, c.a.brand], [2400, 40, ["ks 59"], "beurer"]);
  assert.ok(c.b.names.includes("kitchen scale") && c.c.names.includes("polo") && c.d.names.includes("মগ"));
  assert.equal(c.a.bulk, false, "no tier discount unless the shop set tiers");
  assert.equal(orderAi.catalogOf(PRODUCTS, { commerce: { quote: { bulkTiers: [[10, 5]] } } }).a.bulk, true);
});
test("step 3: no default 1 — '12 units', '12 nos', '১২ ইউনিট' are 12; unclear numbers ask; no number at all = 1, assumed", () => {
  const q = (t, id, d = []) => orderAi.readQty(orderAi.read(t, PRODUCTS, d), id);
  assert.deepEqual(q("12 units", "b", ["b"]), { qty: 12, assumed: false });
  assert.deepEqual(q("12 nos mug", "d"), { qty: 12, assumed: false });
  assert.deepEqual(q("১২ ইউনিট kitchen scale", "b"), { qty: 12, assumed: false });
  assert.deepEqual(q("polo 10 or 12?", "c"), { qty: null, ask: true });
  assert.deepEqual(q("কয়েকটা মগ লাগবে", "d"), { qty: null, ask: true });
  assert.deepEqual(q("polo nibo", "c"), { qty: 1, assumed: true });
  assert.deepEqual(orderAi.read("I would like to order 10 Beurer KS 59 Domestic Scale and 15 KS 32 Kitchen Scale.", PRODUCTS).lines.map((l) => [l.sku, l.qty]), [["a", 10], ["b", 15]]);
  const agent = require("../src/services/agent")._test;
  assert.equal(agent.readerQty(PRODUCTS, "polo 10 or 12?", PRODUCTS[2]), null);
  assert.equal(agent.readerQty(PRODUCTS, "এই পোলো শার্টটা নিব", PRODUCTS[2]), 1);
  const ex = agent.extractItems(PRODUCTS.map((x) => ({ ...x, variants: x.variants.map((v) => ({ ...v })) })), "কয়েকটা মগ লাগবে");
  assert.ok(!ex.items.some((i) => i.qty === 1), "never a silent 1");
});
test("step 3 audit: no quantity '|| 1' / '?? 1' left on an order path", () => {
  const files = ["src/services/agent.js", "src/services/stock.js", "src/aisa/tools.js", "src/services/quoteEngine.js", "src/services/orderAi.js", "src/routes/internal.js"];
  for (const f of files) {
    const bad = fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").filter((l) => /\bqty\b[^;\n]{0,60}(?:\|\||\?\?)\s*1\b(?!\d)/.test(l) && !/^\s*\/\//.test(l));
    assert.deepEqual(bad, [], f);
  }
});
test("steps 1, 6, 9: the chat's session — orderStep, placed + resumeWaiting, shipped / cancelled", async (t) => {
  const conv = { _id: "conv1", draft: { items: [], status: "collecting" }, markModified() {} };
  orderAi.step(conv, "polo 10ta", PRODUCTS);
  conv.draft = { items: [{ productId: "c", qty: 10 }], status: "collecting" };
  const r = orderAi.step(conv, "KS 32 12 units", PRODUCTS);
  assert.equal(r.next, "ASK_PREVIOUS_OR_NEW");
  assert.match(orderAi.promptLine(conv), /ASK_PREVIOUS_OR_NEW/);
  orderAi.step(conv, "আগেরটা", PRODUCTS);
  const next = orderAi.placed(conv, "ORD-1");
  assert.deepEqual(next, [{ productId: "b", qty: 12 }], "the kept-aside items open next");
  assert.equal(conv.orderSession.orders.find((o) => o.orderNo === "ORD-1").status, "placed");
  const M = require("../src/models");
  const saved = [];
  t.mock.method(M.Conversation, "findOne", () => ({ select: async () => ({ _id: "conv1", orderSession: conv.orderSession }) }));
  t.mock.method(M.Conversation, "updateOne", async (f, u) => { saved.push(u.$set.orderSession); return {}; });
  assert.equal(await orderAi.statusChanged("org", { conversationId: "conv1", orderNo: "ORD-1" }, "shipped"), true);
  assert.equal(saved[0].orders.find((o) => o.orderNo === "ORD-1").status, "shipped", "the AI stops asking about it");
  assert.equal(await orderAi.statusChanged("org", { conversationId: "conv1", orderNo: "ORD-1" }, "packed"), false, "other statuses change nothing");
});
test("step 4: quoteEngine prices through orderMath.quote (rev 3.3) and keeps its own shape", () => {
  const quotes = require("../src/services/quoteEngine");
  const r = quotes.quote([{ key: "KS59", name: "KS 59", price: 2400, qty: 10, bulk: true }, { key: "KS32", name: "KS 32", price: 1860, qty: 15, bulk: true }], { pricing: { bulkTiers: [[10, 5], [50, 8]], freeDeliveryMin: 5000, advanceOver: [20000, 10] }, zone: { name: "Inside Dhaka", fee: 60 } });
  assert.deepEqual([r.grossTotal, r.tierDisc, r.total, r.advance, r.pcs, r.orderable], [51900, 2595, 49305, 4940, 25, true], "M01");
  const two = quotes.quote([{ key: "x", price: 850, qty: 1 }, { key: "x", price: 850, qty: 1 }], {});
  assert.deepEqual([two.lines.length, two.lines[0].qty, two.subtotal], [1, 2, 1700], "the same product on two lines is merged (C03)");
  assert.equal(quotes.quote([{ key: "x", price: 850, qty: 2 }], { zone: { name: "Inside Dhaka", fee: 60 }, express: { surcharge: 100 } }).total, 1860);
});
test("step 4: fast delivery is offered with the charge and the new total; only a yes sets it", () => {
  const agent = require("../src/services/agent");
  const conv = { messages: [], draft: { items: [{ productId: "c", name: "Navy Polo Shirt", price: 850, qty: 2, available: 9 }], status: "collecting", zone: { name: "Inside Dhaka", fee: 60, baseFee: 60, freeOver: 0 }, district: "Dhaka" }, markModified() {} };
  assert.equal(agent.noteUrgency(conv, { zones: [] }, "polo 2ta, ajkei lagbe"), "offered");
  assert.equal(agent.draftTotal(conv.draft).surcharge, 0, "no charge before the yes");
  assert.equal(agent._test.expressOfferText(conv.draft, { zones: [] }, "banglish"), "⚡ Fast delivery nite chaile extra ৳100 lagbe. Total hobe ৳1,860. Fast delivery dibo?");
  for (const yes of ["ji", "yes", "হ্যাঁ", "fast delivery dibo"]) assert.match(yes, agent._test.EXPRESS_YES, yes);
  for (const no of ["no", "na", "লাগবে না", "standard"]) assert.match(no, agent._test.EXPRESS_NO, no);
  assert.equal(agent.noteUrgency({ draft: {}, markModified() {} }, { commerce: { expressEnabled: false } }, "ajkei lagbe"), null, "a shop without fast delivery offers none");
});
test("WF-COM-024 Order AI Review runs on order.created through the signed step loop", () => {
  const { WORKFLOWS } = require("../src/data/workflows");
  const { STEPS } = require("../src/services/workflowSteps");
  const w = WORKFLOWS.find((x) => x.key === "WF-COM-024");
  assert.equal(w.event, "order.created");
  assert.deepEqual(w.steps, ["orderai.risk", "orderai.courier", "orderai.alerts"]);
  for (const s of [...w.steps, "orderai.stock_alerts"]) assert.equal(typeof STEPS[s], "function", s);
});
test("prompt rules (section 4) are in the chat prompt and in n8n's agent prompt", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/services/agent.js"), "utf8");
  for (const w of ["never count, add up or calculate yourself", "never assume a quantity of 1", "ASK_PREVIOUS_OR_NEW", "wait for a clear yes", "needs a quick check", "language and script"]) assert.ok(src.includes(w), w);
  const n8n = fs.readFileSync(path.join(ROOT, "scripts/build-n8n.js"), "utf8");
  for (const w of ["never count or calculate yourself", "never assume 1", "previous order or new order?", "wait for a clear yes", "needs a quick check"]) assert.ok(n8n.includes(w), w);
});
test("orderai.risk on an order made before 22 Dec (orderAi: null): it is made {} before orderAi.risk is set (MongoDB refuses a field inside null)", async (t) => {
  const M = require("../src/models");
  const { STEPS } = require("../src/services/workflowSteps");
  const calls = [];
  const order = { _id: "o1", organizationId: "org", total: 1780, phone: "01712349876", name: "Rakib", address: "House 12, Road 5, Mirpur 10", district: "Dhaka", status: "pending", orderAi: null, items: [] };
  t.mock.method(M.Order, "findOne", () => ({ lean: async () => order, select: () => ({ lean: async () => order }) }));
  const chain = () => new Proxy({}, { get: (o, k) => (k === "then" ? (res) => res([]) : k === "lean" ? async () => [] : () => chain()) });
  t.mock.method(M.Order, "find", () => chain());
  t.mock.method(M.Order, "countDocuments", async () => 0);
  t.mock.method(M.Organization, "findById", () => ({ select: () => ({ lean: async () => ({ commerce: {} }) }) }));
  t.mock.method(M.Order, "updateOne", async (f, u) => { calls.push({ f, u }); return {}; });
  const r = await STEPS["orderai.risk"]("org", { orderId: "o1" });
  assert.equal(typeof r.riskScore, "number");
  assert.deepEqual(calls[0].u, { $set: { orderAi: {} } }, "null made {} first");
  assert.ok(calls[0].f.$or, "only where it is null or missing");
  assert.ok("orderAi.risk" in calls[1].u.$set);
  // live 22 Dec: a default is written by the next save() of a loaded order and wiped the risk n8n had just stored
  assert.equal(M.Order.schema.path("orderAi").defaultValue, undefined, "no default, so a later order.save() can't reset orderAi");
  const loaded = M.Order.hydrate({ _id: "6b2a41c52783033efb0ee2e5", organizationId: "org", orderNo: "X1", status: "pending" });
  loaded.status = "confirmed";
  assert.ok(!Object.keys(loaded.$__delta()?.[1]?.$set || {}).includes("orderAi"), "saving a loaded order does not touch orderAi");
});
test("D-05: a paid (cloud) model call is capped near 2,000 input / 300 output tokens; the rules' start and the newest words are kept", () => {
  process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
  const { capped } = require("../src/ai/paidProvider");
  const r = capped({ messages: [{ role: "system", content: "RULES " + "r".repeat(9000) }, { role: "user", content: "old ".repeat(800) }, { role: "assistant", content: "a".repeat(900) }, { role: "user", content: "f".repeat(5000) + " KS 32 er dam koto?" }], maxTokens: 800 }, "openai/gpt-oss-120b");
  assert.equal(r.maxTokens, 300);
  const chars = r.messages.reduce((n, m) => n + m.content.length, 0);
  assert.ok(chars <= 6000 + 10, `about 2,000 tokens (${chars} characters)`);
  assert.ok(r.messages[0].content.startsWith("RULES"), "the rules stay");
  assert.ok(r.messages.at(-1).content.endsWith("KS 32 er dam koto?"), "the newest words stay");
  assert.equal(r.extra.reasoning_effort, "low");
  assert.equal(capped({ messages: [{ role: "user", content: "hi" }], maxTokens: 120 }, "llama").maxTokens, 120, "a smaller request stays as it is");
  // live 22 Dec: trimming cut the "Reply as JSON" line off the end of a long prompt and Groq refused the JSON answer
  const j = capped({ json: true, messages: [{ role: "system", content: "Rules. " + "x".repeat(9000) + " Reply as JSON." }, { role: "user", content: "কয়েকটা মগ লাগবে" }] }, "openai/gpt-oss-120b");
  assert.ok(j.messages.some((m) => /json/i.test(m.content)), "a JSON answer keeps the word json after trimming");
});
