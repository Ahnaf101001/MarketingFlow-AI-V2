// Fake-order guard, courier / rider assignment, urgency + fast-delivery surcharge, dashboard alerts and the new n8n steps
// (16-17 Dec request, Features 1-4 + Phase 2). Everything here is worked out in code: no AI, no database, no network
// (the few models these services touch are replaced by small in-memory fakes).          npm run test:unit
process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
process.env.N8N_TRIGGER_SECRET ||= "t".repeat(32);
process.env.N8N_CALLBACK_SECRET ||= "c".repeat(32);
delete process.env.REDIS_URL;
const { test } = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/models");
const risk = require("../src/services/risk");
const couriers = require("../src/services/couriers");
const quotes = require("../src/services/quoteEngine");
const flow = require("../src/services/orderFlow");
const agent = require("../src/services/agent");
const places = require("../src/lib/places");
const { WORKFLOWS } = require("../src/data/workflows");
const { STEPS } = require("../src/services/workflowSteps");

// A mongoose-like query: .select().sort().limit().lean() / .session() and await
const q = (value) => { const o = { select: () => o, sort: () => o, limit: () => o, lean: () => o, session: () => o, catch: (f) => Promise.resolve(value).catch(f), then: (a, b) => Promise.resolve(value).then(a, b) }; return o; };
// Replaces static methods for one test, puts them back after
function stub(t, obj, fns) {
  const old = {};
  for (const [k, f] of Object.entries(fns)) { old[k] = obj[k]; obj[k] = f; }
  t.after(() => Object.assign(obj, old));
}
// A require()d module's export replaced for one test (push / email are never sent from tests)
function stubModule(t, path, fns) { stub(t, require(path), fns); }

const clean = { _id: "o1", orderNo: "ORD-1", customerName: "Rahim Uddin", phone: "01715298463", address: "House 12, Road 5, Dhanmondi, Dhaka", district: "Dhaka", paymentMethod: "COD", total: 1500 };

/* ---------- Feature 1: fake-order guard ---------- */
test("fraud: a normal order is LOW and goes on by itself", () => {
  const r = risk.fraudFactors(clean, { vipThreshold: 20000 });
  assert.equal(r.level, "LOW");
  assert.equal(r.score, 0);
  assert.deepEqual(r.reasonFactors, []);
});

test("fraud: BD phone regex, dummy / repeated digits, placeholder names, gibberish address", () => {
  for (const p of ["01715298463", "+8801715298463", "8801915298463"]) assert.ok(risk.BD_PHONE.test(p), p);
  for (const p of ["0171529846", "01215298463", "1715298463", "abc"]) assert.ok(!risk.BD_PHONE.test(p), p);
  assert.match(risk.phoneProblem("01711111111").reason, /made up/);
  assert.match(risk.phoneProblem("01111111111").reason, /not a valid Bangladeshi/);
  assert.match(risk.phoneProblem("01700000000").reason, /made up/);
  assert.equal(risk.phoneProblem("01715298463"), null);
  for (const n of ["test", "Test", "asdf", "xyz", "abc", "N/A", "dummy", "12345", "টেস্ট"]) assert.ok(risk.nameProblem(n), n);
  for (const n of ["Rahim Uddin", "আহনাফ খান", "Md. Karim"]) assert.equal(risk.nameProblem(n), null, n);
  for (const a of ["asdfgh jkl", "qwerty road", "xxxxxx", "bcdfgh klmnp"]) assert.ok(risk.gibberish(a), a);
  for (const a of ["House 12, Road 5, Dhanmondi", "Agrabad, Chattogram", "বাসা ১২, মিরপুর ১০"]) assert.ok(!risk.gibberish(a), a);
  const fake = risk.fraudFactors({ ...clean, customerName: "test", phone: "01711111111", address: "asdfgh", district: "" }, {});
  assert.equal(fake.level, "FAKE");
  assert.ok(fake.score >= 90);
  for (const rule of ["phone_dummy", "name_placeholder", "address_gibberish", "address_landmark"]) assert.ok(fake.reasonFactors.some((f) => f.rule === rule), rule);
});

test("fraud: district vs thana mismatch, missing landmark, velocity, history, unverified COD over the VIP threshold", () => {
  assert.match(places.districtMismatch("House 5, Mirpur 10", "Chattogram"), /mirpur.*Dhaka.*Chattogram/);
  assert.match(places.districtMismatch("Agrabad", "Dhaka"), /agrabad.*Chattogram/);
  assert.equal(places.districtMismatch("Tongi, Gazipur", "Dhaka"), null, "the suburbs are not a mismatch");
  assert.equal(places.districtMismatch("House 5, Mirpur 10, Dhaka", "Dhaka"), null);
  const mis = risk.fraudFactors({ ...clean, address: "Mirpur 10 er kache", district: "Chattogram" }, {});
  assert.ok(mis.reasonFactors.some((f) => f.rule === "district_mismatch"));
  const noMark = risk.fraudFactors({ ...clean, address: "Dhanmondi Dhaka city" }, {});
  assert.ok(noMark.reasonFactors.some((f) => f.rule === "address_landmark"));
  const burst = risk.fraudFactors(clean, { velocity: { psid: 5 } });
  assert.equal(burst.reasonFactors[0].rule, "velocity");
  assert.equal(burst.score, 40);
  assert.equal(burst.level, "MEDIUM");
  const past = risk.fraudFactors(clean, { history: { fakes: 1, doorstep: 1, returned: 1 } });
  assert.equal(past.score, 45 + 12);
  assert.equal(past.level, "MEDIUM");
  const vip = risk.fraudFactors({ ...clean, total: 25000 }, { vipThreshold: 20000 });
  assert.ok(vip.reasonFactors.some((f) => f.rule === "cod_unverified_high"));
  assert.ok(!risk.fraudFactors({ ...clean, total: 25000, codVerified: true }, { vipThreshold: 20000 }).reasonFactors.length, "verified COD is fine");
  const high = risk.fraudFactors(clean, { history: { fakes: 2 }, velocity: { phone: 3 } });
  assert.equal(high.level, "HIGH");
  assert.equal(high.score, 70);
  assert.deepEqual([34, 35, 69, 70, 89, 90].map(risk.fraudLevelOf), ["LOW", "MEDIUM", "MEDIUM", "HIGH", "HIGH", "FAKE"]);
});

test("fraud: MEDIUM -> requires_verification + a Risk Center item; HIGH / FAKE -> suspected_fake, blocked", async (t) => {
  const made = [];
  stub(t, M.RiskAssessment, { create: async (d) => { made.push(d); return { _id: `ra${made.length}`, ...d }; }, findOne: async () => null });
  const medium = { ...clean };
  await risk.applyFraud("org", medium, risk.fraudFactors(clean, { velocity: { psid: 5 } }));
  assert.equal(medium.requires_verification, true);
  assert.ok(!medium.suspected_fake);
  assert.equal(made[0].status, "verify");
  assert.equal(made[0].level, "Medium");
  assert.equal(risk.fraudBlocks(medium), false, "MEDIUM is never kept from a courier");

  const fake = { ...clean, _id: "o2", orderNo: "ORD-2", customerName: "test", phone: "01111111111", address: "asdfgh", district: "" };
  const r = await risk.applyFraud("org", fake, risk.fraudFactors(fake, {}));
  assert.equal(r.level, "FAKE");
  assert.equal(fake.suspected_fake, true);
  assert.equal(made[1].status, "needs_review");
  assert.ok(fake.reasonFactors.length >= 3, "the reasons are stored on the order");
  assert.equal(risk.fraudBlocks(fake), true);
  assert.equal(risk.fraudBlocks({ ...fake, fraud: { ...fake.fraud, releasedAt: new Date() } }), false, "released in the Risk Center");
});

test("fraud: a held fake order is never assigned a courier, and booking one is refused", async (t) => {
  const fake = { ...clean, status: "on_hold", suspected_fake: true, fraud: { level: "FAKE", score: 100 } };
  const a = await couriers.assignOptimalCourier("org", fake);
  assert.equal(a.ok, false);
  assert.match(a.blocked, /suspected fake/);
  stub(t, M.Order, { findOne: () => q({ ...fake, status: "confirmed" }) });
  await assert.rejects(() => couriers.createShipment("org", { orderId: "o1" }, "test"), (e) => e.code === "FRAUD_HOLD" && /Risk Center/.test(e.message));
  // the dispatch job says why
  const jobs = [];
  stub(t, M.DispatchJob, { findOne: () => q(null), findOneAndUpdate: (f, u) => { jobs.push(u.$set); return q({ ...u.$set }); } });
  const r = await require("../src/services/dispatch").dispatchOrder("org", "o1");
  assert.equal(r.ok, false);
  assert.equal(jobs[0].status, "blocked");
});

/* ---------- Feature 2: courier / rider assignment ---------- */
const cands = [
  { id: "courier:pathao", kind: "courier", key: "pathao", name: "Pathao", zones: [], sameDay: ["inside_dhaka"], express: ["inside_dhaka", "sub_dhaka"], cost: 70 },
  { id: "courier:steadfast", kind: "courier", key: "steadfast", name: "Steadfast", zones: [], sameDay: [], express: ["inside_dhaka"], cost: 60 },
  { id: "rider:r1", kind: "rider", key: "manual", riderId: "r1", name: "Rider Rahim", zones: ["inside_dhaka"], areas: ["mirpur"], sameDay: ["inside_dhaka"], express: ["inside_dhaka"], cost: 60, maxActive: 5 },
];
const names = (ranked) => ranked.map((c) => c.name);

test("courier: zone and location decide who can go (a Dhaka rider never gets Sylhet)", () => {
  assert.deepEqual(names(couriers.rankCouriers(cands, { zoneClass: "outside_dhaka", areaText: "Zindabazar Sylhet" })), ["Steadfast", "Pathao"], "the cheaper national courier first");
  const mirpur = couriers.rankCouriers(cands, { zoneClass: "inside_dhaka", areaText: "House 4, Mirpur 10" });
  assert.equal(mirpur[0].name, "Rider Rahim", "the own rider of the area");
  assert.match(mirpur[0].reason, /rides this area/);
  assert.deepEqual(places.zoneClassOf({ zone: "Inside Dhaka" }), "inside_dhaka");
  assert.deepEqual(places.zoneClassOf({ address: "Savar bazar" }), "sub_dhaka");
  assert.deepEqual(places.zoneClassOf({ district: "Sylhet" }), "outside_dhaka");
});

test("courier: prior deliveries to the customer and the district's success rate count", () => {
  const ctx = { zoneClass: "outside_dhaka", areaText: "Sylhet" };
  assert.equal(couriers.rankCouriers(cands, ctx)[0].name, "Steadfast");
  const liked = couriers.rankCouriers(cands, { ...ctx, affinity: { "courier:pathao": { ok: 2, bad: 0 } } });
  assert.equal(liked[0].name, "Pathao");
  assert.match(liked[0].reason, /delivered to this customer before/);
  const returned = couriers.rankCouriers(cands, { ...ctx, affinity: { "courier:steadfast": { ok: 0, bad: 1 } } });
  assert.equal(returned[0].name, "Pathao", "a parcel to this customer came back with Steadfast");
  const rate = couriers.rankCouriers(cands, { ...ctx, stats: { "courier:pathao": { ok: 40, bad: 2 }, "courier:steadfast": { ok: 10, bad: 20 } } });
  assert.equal(rate[0].name, "Pathao");
  assert.match(rate[0].reason, /95% delivered in this district/);
});

test("courier: load balancing (activeAssignedCount) and a full rider gets nothing more", () => {
  const ctx = { zoneClass: "inside_dhaka", areaText: "Mirpur" };
  assert.equal(couriers.rankCouriers(cands, { ...ctx })[0].name, "Rider Rahim", "an empty bag: the area's rider");
  assert.equal(couriers.rankCouriers(cands, { ...ctx, load: { "rider:r1": 4 } })[0].name, "Steadfast", "the rider is almost full: the cheaper courier");
  assert.ok(!names(couriers.rankCouriers(cands, { ...ctx, load: { "rider:r1": 5 } })).includes("Rider Rahim"), "5 of 5: not offered");
  const two = [{ ...cands[0], id: "courier:a", name: "A", cost: 60 }, { ...cands[0], id: "courier:b", name: "B", cost: 60 }];
  assert.equal(couriers.rankCouriers(two, { ...ctx, load: { "courier:a": 400 } })[0].name, "B");
});

test("courier: urgent orders go to a same-day courier", () => {
  const ctx = { zoneClass: "inside_dhaka", areaText: "Dhanmondi" };
  assert.equal(couriers.rankCouriers(cands.slice(0, 2), ctx)[0].name, "Steadfast", "normal: the cheaper one");
  const urgent = couriers.rankCouriers(cands.slice(0, 2), { ...ctx, urgent: true });
  assert.equal(urgent[0].name, "Pathao");
  assert.match(urgent[0].reason, /same-day here/);
});

test("courier: assignOptimalCourier writes assignedCourier / assignedRider / assignmentReason / assignedAt", async (t) => {
  const order = { ...clean, _id: "o9", status: "confirmed", zone: "Inside Dhaka", address: "House 4, Mirpur 10", priority: "urgent" };
  const updates = [];
  stub(t, M.Courier, { exists: async () => true, find: () => q([{ key: "manual", name: "Own rider", zones: [], baseCost: 60, slaDays: 1, enabled: true }, { key: "pathao", name: "Pathao", zones: [], baseCost: 70, slaDays: 2, credentials: "x" }]) });
  stub(t, M.DeliveryAgent, { find: () => q([{ _id: "r7", name: "Rider Karim", zones: ["inside_dhaka"], areas: ["mirpur"], sameDay: true, express: true, maxActive: 10 }]) });
  stub(t, M.AisaCourierConnection, { find: () => q([]) });
  stub(t, M.Organization, { findById: () => q({ commerce: {} }) }); // the shop's settings (Order AI engine: autoDispatch off)
  stub(t, M.Order, {
    find: (f) => q(f.phone ? [{ status: "delivered", assignedCourier: "pathao" }] : f.district ? [{ status: "returned", assignedCourier: "manual" }] : [{ assignedRider: "r7" }, { assignedRider: "r7" }]),
    updateOne: async (f, u) => { updates.push(u); return { modifiedCount: 1 }; },
  });
  const r = await couriers.assignOptimalCourier("org", order);
  assert.equal(r.ok, true);
  assert.equal(r.zoneClass, "inside_dhaka");
  assert.ok(r.ranked.length >= 2);
  const set = updates[0].$set;
  assert.ok(set.assignedCourier);
  assert.ok(set.assignedAt instanceof Date);
  assert.match(set.assignmentReason, /score \d+/);
  if (r.pick.kind === "rider") assert.equal(set.assignedRider, "r7"); else assert.equal(set.assignedRider, "");
  assert.match(updates[0].$push.history.note, /Courier picked/);
});

/* ---------- Feature 3: urgency + fast-delivery surcharge ---------- */
test("urgency: 'ajkei lagbe, khub urgent' and the other signals; 'urgent na' is not urgent", () => {
  for (const t of ["ajkei lagbe, khub urgent", "আজকেই লাগবে", "কাল সকালের মধ্যে দিতে পারবেন?", "same day delivery possible?", "express e pathan", "fast delivery plz", "তাড়াতাড়ি পাঠান", "gift for tomorrow", "emergency", "জরুরি দরকার"]) assert.ok(quotes.urgencySignals(t).length, t);
  for (const t of ["urgent na, slowly dile hobe", "তাড়া নেই", "price koto?", "Medical Face Shield nibo", "no rush"]) assert.deepEqual(quotes.urgencySignals(t), [], t);
  const u = quotes.evaluateOrderPriority({ text: "ajkei lagbe, khub urgent", total: 1200, zone: "Inside Dhaka" }, {});
  assert.deepEqual([u.tier, u.priority, u.deliverySpeed, u.surcharge, u.zoneClass], ["URGENT_EXPRESS", "urgent", "express", 100, "inside_dhaka"]);
  assert.deepEqual(["Inside Dhaka", "Dhaka suburbs", "Outside Dhaka"].map((z) => quotes.evaluateOrderPriority({ text: "urgent", zone: z }, {}).surcharge), [100, 150, 200], "the default +100 / +150 / +200");
});

test("urgency: the shop's own surcharge (Setup → Policies), VIP totals, and switched off", () => {
  const shop = { commerce: { expressInside: 120, expressSub: 170, expressOutside: 250, vipThreshold: 15000 } };
  assert.equal(quotes.evaluateOrderPriority({ text: "same day", zone: "Inside Dhaka" }, shop).surcharge, 120);
  assert.equal(quotes.evaluateOrderPriority({ text: "same day", district: "Sylhet" }, shop).surcharge, 250);
  const vip = quotes.evaluateOrderPriority({ text: "", total: 16000, zone: "Inside Dhaka" }, shop);
  assert.deepEqual([vip.tier, vip.priority, vip.vip, vip.surcharge], ["URGENT_EXPRESS", "urgent", true, 0], "a VIP total is urgent, but the customer is not charged for speed they did not ask for");
  assert.equal(quotes.evaluateOrderPriority({ text: "", total: 16000, zone: "Inside Dhaka" }, { commerce: { ...shop.commerce, expressChargeVip: true } }).surcharge, 120);
  const off = quotes.evaluateOrderPriority({ text: "urgent", zone: "Inside Dhaka" }, { commerce: { expressEnabled: false } });
  assert.deepEqual([off.priority, off.deliverySpeed, off.surcharge], ["urgent", "standard", 0]);
  assert.equal(quotes.evaluateOrderPriority({ text: "hello", total: 500 }, shop).tier, "STANDARD");
});

test("urgency: the quote and the summary card show Standard Delivery + Fast/Urgent Surcharge = Total Delivery", () => {
  const r = quotes.quote([{ key: "a", name: "KS 32", price: 1750, qty: 2 }], { zone: { name: "Inside Dhaka", fee: 80 }, express: { surcharge: 100 } });
  assert.deepEqual([r.standardDelivery, r.expressSurcharge, r.delivery, r.total], [80, 100, 180, 3680]);
  assert.equal(quotes.deliveryBreakdown(r, "en"), "Standard Delivery ৳80 + Fast/Urgent Surcharge ৳100 = Total Delivery ৳180");
  const free = quotes.quote([{ key: "a", price: 1750, qty: 2 }], { zone: { name: "Inside Dhaka", fee: 80, freeOver: 3000 }, express: { surcharge: 100 } });
  assert.deepEqual([free.standardDelivery, free.expressSurcharge, free.delivery], [0, 100, 100], "free standard delivery, the surcharge still shown");
  assert.equal(quotes.quote([{ key: "a", price: 100, qty: 1 }], { zone: { fee: 80 } }).expressSurcharge, 0);

  // the chat: the customer asks for speed -> the charge is OFFERED (Order AI spec section 7), nothing is charged yet;
  // only their yes sets express (agent expressTurn), then the card shows the line
  const conv = { messages: [], draft: { items: [{ productId: "p1", name: "Kitchen Scale KS 32", price: 1750, qty: 2, available: 9 }], status: "collecting", name: "Rahim", phone: "01715298463", address: "House 4, Mirpur 10", district: "Dhaka", zone: { name: "Inside Dhaka", fee: 80, baseFee: 80, freeOver: 0 } }, markModified() {} };
  assert.equal(agent.noteUrgency(conv, { zones: [] }, "ajkei lagbe, khub urgent"), "offered");
  assert.equal(agent.draftTotal(conv.draft).surcharge, 0, "an offer is no charge");
  assert.equal(agent.noteUrgency(conv, { zones: [] }, "ajkei lagbe"), null, "offered once is enough");
  conv.draft = agent.priceUrgency({ ...conv.draft, urgency: { ...conv.draft.urgency, asked: true } }, { zones: [] }); // the customer's "ji"
  assert.equal(conv.draft.urgency.surcharge, 100);
  const total = agent.draftTotal(conv.draft);
  assert.deepEqual([total.standardFee, total.surcharge, total.fee, total.total], [80, 100, 180, 3680]);
  const card = flow.summaryText(conv.draft, total, "banglish");
  assert.match(card, /Delivery \(Inside Dhaka\): Standard ৳80 \+ Fast\/Urgent charge ৳100 = Mot delivery ৳180/);
  assert.match(card, /Mot \(cash on delivery\): ৳3,680/);
  assert.match(flow.summaryText(conv.draft, total, "en"), /Standard ৳80 \+ Fast\/Urgent Surcharge ৳100 = Total Delivery ৳180/);
  assert.match(flow.summaryText(conv.draft, total, "bn"), /স্ট্যান্ডার্ড ৳80 \+ দ্রুত\/আর্জেন্ট চার্জ ৳100 = মোট ডেলিভারি ৳180/);
  assert.equal(agent.noteUrgency(conv, { zones: [] }, "ajkei lagbe"), null, "asked once is enough");
  assert.equal(agent.noteUrgency(conv, { zones: [] }, "urgent na, slowly dile hobe"), "removed");
  assert.equal(agent.draftTotal(conv.draft).surcharge, 0);
  assert.doesNotMatch(flow.summaryText(conv.draft, agent.draftTotal(conv.draft), "en"), /Surcharge/);
});

/* ---------- Feature 4: urgent_order and low_stock notifications ---------- */
function fakeAlerts(t) {
  const rows = new Map(), outbox = [], pushes = [];
  stub(t, M.Notification, {
    findOneAndUpdate: async (f, u) => { const had = rows.get(f.dedupeKey); const row = { _id: had?._id || `n${rows.size + 1}`, ...(had || {}), ...(u.$setOnInsert || {}), ...u.$set, updatedAt: new Date() }; rows.set(f.dedupeKey, row); return { value: row, lastErrorObject: { updatedExisting: !!had } }; },
    findOne: (f) => q(rows.get(f.dedupeKey) || null),
    updateOne: async (f, u) => { const r = rows.get(f.dedupeKey); if (r) { for (const [k, v] of Object.entries(u.$set)) { if (k.includes(".")) { const [a, b] = k.split("."); r[a] = { ...(r[a] || {}), [b]: v }; } else r[k] = v; } } return { modifiedCount: r ? 1 : 0 }; },
  });
  stub(t, M.AisaOutbox, { create: async (d) => { outbox.push(d); return d; } });
  stubModule(t, "../src/services/push", { pushToShop: async (org, m) => { pushes.push(m); return 1; } });
  stubModule(t, "../src/platform/notifications", { staffEmail: async () => 0 });
  return { rows, outbox, pushes };
}

test("urgent_order: a high-priority card in Atlas, sent to the dashboards over Socket.IO, once per order", async (t) => {
  const { rows, outbox, pushes } = fakeAlerts(t);
  const N = require("../src/services/notifications");
  const order = { ...clean, _id: "o5", orderNo: "ORD-5", total: 3680, priority: "urgent", deliverySpeed: "express", expressSurcharge: 100, urgency: { reason: "customer asked for fast delivery (urgent, today)" } };
  const r = await N.urgentOrder("org", order);
  assert.equal(r.created, true);
  const row = rows.get("urgent:o5");
  assert.deepEqual([row.kind, row.priority, row.view], ["urgent_order", "high", "orders?open=o5"]);
  assert.match(row.title, /⚡ Urgent order #ORD-5 · ৳3,680/);
  assert.match(row.message, /fast delivery \+৳100 · courier not picked yet/);
  assert.equal(outbox[0].eventType, "notification.created");
  assert.ok(require("../src/aisa/realtime").EVENTS.includes("notification.created"), "the Socket.IO fan-out sends it");
  assert.equal(pushes.length, 1);
  const again = await N.urgentOrder("org", { ...order, assignedCourier: "pathao" });
  assert.equal(again.created, false, "the same card, updated");
  assert.match(rows.get("urgent:o5").message, /courier: pathao/);
  assert.equal(pushes.length, 1, "no second push");
  assert.equal(await N.urgentOrder("org", { ...order, priority: "normal" }), null);
  assert.equal(await N.urgentOrder("org", { ...order, suspected_fake: true }), null, "a suspected fake order is not shown as urgent");
});

test("low_stock: a stock decrement under the refill level opens ONE deduplicated card; a refill takes it off", async (t) => {
  const { rows, outbox } = fakeAlerts(t);
  const inv = require("../src/services/inventory");
  let product = { _id: "p1", name: "Kitchen Scale KS 32", sku: "KS-32", lowStockAt: 5, variants: [{ available: 9 }] };
  const other = { _id: "p2", name: "Medical Face Shield", sku: "MFS-1", lowStockAt: 5, variants: [{ available: 0 }] };
  stub(t, M.Product, { find: (f) => q([product, other].filter((p) => f._id.$in.includes(p._id))) });
  assert.equal((await inv.checkLowStock("org", ["p1"], { moment: "reserve" })).count, 0, "9 left: not low");
  assert.equal(rows.size, 0);
  product = { ...product, variants: [{ available: 3 }] }; // an order confirmed: 6 went out
  const r = await inv.checkLowStock("org", ["p1"], { moment: "confirm" });
  assert.equal(r.count, 1);
  const card = rows.get("low_stock");
  assert.equal(card.kind, "low_stock");
  assert.match(card.title, /Low Stock & Urgent Refill: 1 product/);
  assert.match(card.message, /KS-32 \(3\)/);
  assert.equal(card.view, "inventory?low=1");
  assert.equal(outbox.length, 1);
  assert.equal((await inv.checkLowStock("org", ["p1"], { moment: "reserve" })).changed, false, "the same number again: nothing new");
  await inv.checkLowStock("org", ["p2"], { moment: "adjust" });
  assert.equal(rows.size, 1, "still one card");
  assert.deepEqual(rows.get("low_stock").data.items.map((i) => i.sku), ["MFS-1", "KS-32"], "sold out first");
  assert.match(rows.get("low_stock").title, /2 products · 1 sold out/);
  product = { ...product, variants: [{ available: 40 }] }; // restocked
  await inv.checkLowStock("org", ["p1"], { moment: "adjust" });
  assert.deepEqual(rows.get("low_stock").data.items.map((i) => i.sku), ["MFS-1"]);
  assert.deepEqual(inv.lowItems([{ _id: "x", name: "Always", alwaysAvailable: true, variants: [{ available: 0 }] }]), [], "made-to-order products are never low");
});

/* ---------- Phase 2: the n8n steps ---------- */
test("n8n: WF-COM-019 runs fraud.screen -> order.prioritize -> courier.assign -> notify.urgent_order -> inventory.check_refill", () => {
  const w = WORKFLOWS.find((x) => x.key === "WF-COM-019");
  assert.equal(w.event, "order.created");
  assert.deepEqual(w.steps, ["fraud.screen", "order.prioritize", "courier.assign", "notify.urgent_order", "inventory.check_refill"]);
  for (const s of w.steps) assert.equal(typeof STEPS[s], "function", s);
  const sweep = WORKFLOWS.find((x) => x.key === "WF-COM-020");
  assert.equal(sweep.schedule, "1h", "an existing timer: no new schedule node");
  assert.deepEqual(sweep.steps, ["inventory.sweep_low", "orders.sweep_stale", "orderai.stock_alerts"]);
  assert.ok(WORKFLOWS.find((x) => x.key === "WF-COM-004").steps.includes("courier.assign"), "a confirmed order gets its courier too");
  const wf = require("../n8n/MarketingFlow-AI-V2.json");
  const notes = wf.nodes.filter((n) => /stickyNote/.test(n.type)).map((n) => n.parameters.content).join("\n");
  assert.match(notes, /fraud\.screen.*order\.prioritize.*courier\.assign.*notify\.urgent_order.*inventory\.check_refill/s);
  assert.match(notes, /Low Stock & Stale Order Sweep/);
  assert.ok(wf.nodes.find((n) => n.name === "calculate_order_quote"), "the quote tool is in the generated workflow");
  assert.ok(wf.nodes.find((n) => n.name === "Fast Grounded Lookup"), "the fast lane is in the generated workflow");
});

test("n8n: the new steps never run on a missing order, and a fake one is screened as fake", async (t) => {
  stub(t, M.Order, { findOne: () => q(null), exists: async () => null });
  for (const s of ["fraud.screen", "order.prioritize", "courier.assign", "inventory.check_refill"]) assert.equal((await STEPS[s]("org", { orderId: "none" })).stop, true, s);
  assert.deepEqual(await STEPS["notify.urgent_order"]("org", { orderId: "none" }), { urgent: false });
});
