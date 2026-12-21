// 21 Dec growth features: abandoned cart recovery, one-click reorder + TrxID checks, back-in-stock waitlist, courier sync
// + public tracking, bundles + cross-sell, daily digest, and their n8n wiring. No database, no network: the model calls
// each service makes are replaced by small stand-ins.   npm run test:unit
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.TOKEN_ENC_KEY ||= "a".repeat(64);

const models = require("../src/models");
const cartRecovery = require("../src/services/cartRecovery");
const reorder = require("../src/services/reorder");
const payments = require("../src/services/payments");
const restock = require("../src/services/restockNotify");
const tracking = require("../src/services/tracking");
const bundles = require("../src/services/bundles");
const digest = require("../src/services/dailyDigest");
const messenger = require("../src/services/messenger");

// a query stand-in: .select().sort().limit().lean() all chain, await gives the value
const chain = (v) => { const q = { select: () => q, sort: () => q, limit: () => q, lean: () => q, then: (a, b) => Promise.resolve(v).then(a, b) }; return q; };
// replaces methods for one test, puts them back after
async function withStubs(pairs, fn) {
  const kept = pairs.map(([o, k]) => [o, k, o[k]]);
  for (const [o, k, f] of pairs) o[k] = f;
  try { return await fn(); } finally { for (const [o, k, f] of kept) o[k] = f; }
}
const line = (name, qty, price) => ({ productId: name.toLowerCase().replace(/\W+/g, ""), variantId: null, name, variantName: "", qty, price, available: 50, variantCount: 1 });
const ZONES = require("../src/lib/places").DEFAULT_ZONES;

/* ---------- 1. abandoned cart / unconfirmed quote recovery ---------- */
test("recovery: the reminder lists every saved line with its quote, in the customer's language, with Confirm / Modify", () => {
  const d = { status: "awaiting_confirm", items: [line("KS 32 Kitchen Scale", 12, 1858), line("Steel Bottle", 2, 650)], zone: { name: "Inside Dhaka", fee: 60 } };
  const total = require("../src/services/agent").draftTotal(d);
  const en = cartRecovery.recoveryText(d, total, "en");
  assert.match(en, /isn't confirmed yet/);
  assert.match(en, /KS 32 Kitchen Scale: 12 × ৳22,296|KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296/);
  assert.match(en, /Steel Bottle: 2 × ৳650 = ৳1,300/);
  assert.match(en, new RegExp(`Total with delivery ৳60: ৳${(22296 + 1300 + 60).toLocaleString("en-US")}`));
  assert.match(en, /"Confirm".*"Modify"/);
  const bn = cartRecovery.recoveryText({ ...d, status: "collecting", zone: null }, require("../src/services/agent").draftTotal({ ...d, zone: null }), "bn");
  assert.match(bn, /রাখা আছে/); assert.match(bn, /মোট \(ডেলিভারি ছাড়া\): ৳23,596/);
  assert.match(cartRecovery.recoveryText(d, total, "banglish"), /confirm kora hoyni/);
});
test("recovery: the idle window is the shop's (30 min … 20 h, default 2 h) and the 24-hour rule is in the query", () => {
  assert.equal(cartRecovery.idleMinutes({}), 120);
  assert.equal(cartRecovery.idleMinutes({ ai: { recoveryMinutes: 10 } }), 30);
  assert.equal(cartRecovery.idleMinutes({ ai: { recoveryMinutes: 5000 } }), 1200);
  assert.equal(cartRecovery.idleMinutes({ ai: { recoveryMinutes: 45 } }), 45);
  const now = Date.parse("2026-12-21T10:00:00Z"), q = cartRecovery.dueQuery("o1", 30, now);
  assert.equal(+q.lastCustomerAt.$lte, now - 30 * 60e3);
  assert.equal(+q.lastCustomerAt.$gte, now - 23 * 3600e3, "stops an hour before Meta's 24-hour window closes");
  assert.deepEqual(q["draft.status"].$in, ["collecting", "awaiting_confirm"]);
  assert.equal(q.aiPaused.$ne, true);
});
test("recovery: never twice, never when the customer spoke last, never outside the window or after stop; sent once with the buttons", async () => {
  const at = new Date(Date.now() - 3 * 3600e3);
  const conv = (extra = {}) => ({ _id: "c1", channel: "Messenger", psid: "p1", language: "en", lastCustomerAt: at, updatedAt: at, messages: [{ from: "customer", text: "2 ta", at }, { from: "ai", text: "🧾 card", at }], draft: { status: "awaiting_confirm", items: [line("Steel Bottle", 2, 650)] }, ...extra });
  const sent = [], created = [];
  let claims = 0, consent = null;
  await withStubs([
    [models.ConsentRecord, "findOne", () => chain(consent)],
    [models.Conversation, "updateOne", async () => ({ modifiedCount: ++claims === 1 ? 1 : 0 })],
    [models.Conversation, "findOne", async () => ({ ...conv(), save: async () => {} })],
    [models.RecoveryAttempt, "create", async (x) => created.push(x)],
    [messenger, "reply", async (org, c, from, text, buttons) => { sent.push({ text, buttons }); return {}; }],
    [messenger, "canReply", (c) => Date.now() - new Date(c.lastCustomerAt) < 24 * 3600e3],
  ], async () => {
    assert.equal(await cartRecovery.remindOne("o1", conv({ reminderAt: new Date() }), {}), "already reminded");
    assert.equal(await cartRecovery.remindOne("o1", conv({ messages: [{ from: "customer", text: "hm" }] }), {}), "the customer or the shop spoke last");
    assert.equal(await cartRecovery.remindOne("o1", conv({ lastCustomerAt: new Date(Date.now() - 30 * 3600e3) }), {}), "outside the 24-hour window");
    consent = { granted: false };
    assert.equal(await cartRecovery.remindOne("o1", conv(), {}), "opted out");
    consent = null;
    assert.equal(await cartRecovery.remindOne("o1", conv(), {}), "sent");
    assert.equal(await cartRecovery.remindOne("o1", conv(), {}), "claimed by another timer", "the BullMQ timer and n8n never both send it");
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].buttons, ["✅ Confirm", "✏️ Modify"]);
  assert.match(sent[0].text, /Steel Bottle: 2 × ৳650 = ৳1,300/);
  assert.equal(created.length, 1); assert.equal(created[0].total, 1300);
});
test("recovery: an order from a reminded chat counts as recovered revenue", async () => {
  let asked = null;
  await withStubs([[models.RecoveryAttempt, "findOneAndUpdate", async (q, u) => { asked = { q, u }; return { ...u }; }]], async () => {
    const r = await cartRecovery.markRecovered("o1", "c1", { _id: "ord1", orderNo: "1042", total: 1360 });
    assert.equal(r.status, "recovered"); assert.equal(r.recoveredTotal, 1360);
  });
  assert.equal(asked.q.status, "sent"); assert.ok(asked.q.sentAt.$gte > new Date(Date.now() - 8 * 86400e3));
  assert.equal(await cartRecovery.markRecovered("o1", null, {}), null);
});

/* ---------- 2. one-click reorder + Quick-Pay TrxID ---------- */
test("reorder: strong words only ('আগেরটা' alone answers previous/new and is not a reorder)", () => {
  for (const t of ["আগেরটা আবার দেন", "আগের অর্ডারটা আবার দিন", "reorder my last order", "Reorder", "order it again", "same as last time", "ager order ta abar din", "ager ta abar", "repeat my last order", "আবার আগেরটাই দেন"]) assert.ok(reorder.asksReorder(t), t);
  for (const t of ["আগেরটা", "ager ta", "previous", "KS 32 2 ta", "order korbo", "আগের মতোই"]) assert.ok(!reorder.asksReorder(t), t);
});
test("reorder: the last order at today's catalogue: gone items left out, the same item added up, the delivered order's address", () => {
  const P = (id, name, price, available = 10) => ({ _id: id, name, variants: [{ _id: `${id}v`, name: "Default", price, available }] });
  const found = {
    order: { orderNo: "1050", items: [{ productId: "a", variantId: "av", name: "Mug", qty: 2 }, { productId: "a", variantId: "av", name: "Mug", qty: 1 }, { productId: "z", name: "Old Lamp", qty: 1 }] },
    address: { customerName: "Rahim", phone: "01712345678", address: "House 5, Mirpur 10", district: "Dhaka" },
  };
  const p = reorder.plan(found, [P("a", "Mug", 350)]);
  assert.deepEqual(p.items, [{ productId: "a", variantId: "av", qty: 3 }]);
  assert.deepEqual(p.gone, ["Old Lamp"]);
  assert.deepEqual(p.details, { name: "Rahim", phone: "01712345678", address: "House 5, Mirpur 10", district: "Dhaka" });
  assert.match(reorder.introText(p, "en"), /#1050 together again, at today's prices/);
  assert.match(reorder.introText(p, "bn"), /Old Lamp এখন আর বিক্রি হচ্ছে না/);
});
test("reorder in a chat: a new draft at today's price with the saved details, then the summary card and Confirm", async () => {
  const agent = require("../src/services/agent"), catalogue = require("../src/services/catalogue"), taxonomy = require("../src/services/taxonomy"), gateway = require("../src/ai/gateway");
  const SHOP = [{ _id: "mug", name: "Ceramic Mug", price: 380, variants: [{ _id: "mugv", name: "Default", price: 380, available: 40 }] }];
  const sent = [];
  const conv = { _id: "c-re", psid: "sim_re", language: "en", markModified() {}, messages: [], draft: { items: [], status: "placed", orderNo: "1050", version: 3 } };
  await withStubs([
    [catalogue, "onSale", async () => SHOP], [taxonomy, "orderBlocks", async () => []], [gateway, "ruleAnswer", () => {}],
    [reorder, "lastOrderFor", async () => ({ order: { orderNo: "1050", items: [{ productId: "mug", variantId: "mugv", name: "Ceramic Mug", qty: 4, price: 350 }] }, address: { customerName: "Rahim", phone: "01712345678", address: "House 5, Road 3, Mirpur 10", district: "Dhaka" } })],
    [messenger, "reply", async (org, c, from, text, buttons) => { sent.push({ text, buttons: buttons || [] }); return messenger.addMessage(c, from, text); }],
  ], async () => {
    assert.equal(await agent._test.reorderTurn("shop", { zones: ZONES, ai: {} }, conv, "reorder my last order", conv.draft), true);
  });
  assert.deepEqual(conv.draft.items.map((i) => [i.name, i.qty, i.price]), [["Ceramic Mug", 4, 380]], "today's price (৳380), not the old ৳350");
  assert.equal(conv.draft.phone, "01712345678");
  assert.equal(conv.draft.status, "awaiting_confirm");
  const all = sent.map((s) => s.text).join("\n");
  assert.match(all, /#1050 together again/); assert.match(all, /Ceramic Mug: 4 × ৳380 = ৳1,520/);
  assert.deepEqual(sent[sent.length - 1].buttons, ["✅ Confirm", "✏️ Change"]);
});
test("TrxID: read from Bangla / Banglish / English messages and receipts, with the amount when said", () => {
  assert.deepEqual(payments.parseTrxClaim("bKash TrxID 9JK3ABCD1E, 1,500 taka pathiyechi"), { trxId: "9JK3ABCD1E", wallet: "bkash", amount: 1500 });
  assert.deepEqual(payments.parseTrxClaim("Nagad e ৳২২৬২৫ dilam, Trx ID: 7HG5KL21"), { trxId: "7HG5KL21", wallet: "nagad", amount: 22625 });
  assert.deepEqual(payments.parseTrxClaim("sent 2000 tk, trx 9JK3ABCD1E"), { trxId: "9JK3ABCD1E", wallet: null, amount: 2000 });
  assert.equal(payments.parseTrxClaim("KS 32 2 ta lagbe"), null);
  assert.equal(payments.parseTrxClaim("আমার ফোন 01712345678"), null);
});
test("TrxID: format and used-before are checked before any order is touched; a matching claim waits for a person", async () => {
  let exists = false;
  const created = [];
  await withStubs([
    [models.Payment, "exists", async () => exists],
    [models.Payment, "create", async (x) => { created.push(x); return { _id: "pay1", ...x }; }],
    [models.Order, "findOne", () => chain({ _id: "ord1", orderNo: "1042", status: "pending", total: 1360, paidAmount: 0, refundedAmount: 0 })],
    [models.Order, "updateOne", async () => ({})],
    [require("../src/lib/notify"), "notify", async () => {}],
  ], async () => {
    assert.equal((await payments.claimTrx("o1", { orderId: "ord1", trxId: "12AB", wallet: "bkash" })).status, "bad_format");
    assert.equal((await payments.claimTrx("o1", { orderId: "ord1", trxId: "ABCDEFGHIJ", wallet: "bkash" })).status, "bad_format", "a TrxID has digits");
    exists = true;
    assert.equal((await payments.claimTrx("o1", { orderId: "ord1", trxId: "9JK3ABCD1E", wallet: "bkash" })).status, "duplicate");
    exists = false;
    const ok = await payments.claimTrx("o1", { orderId: "ord1", trxId: "9JK3ABCD1E", wallet: "bkash", amount: 1360 });
    assert.equal(ok.status, "submitted"); assert.equal(ok.amountMatches, true); assert.equal(ok.expected, 1360);
    const off = await payments.claimTrx("o1", { orderId: "ord1", trxId: "9JK3ABCD2E", wallet: "bkash", amount: 1000 });
    assert.equal(off.amountMatches, false);
  });
  assert.equal(created[0].status, "submitted"); assert.equal(created[0].gateway, "bkash_trx"); assert.equal(created[0].providerRef, "9JK3ABCD1E");
});

/* ---------- 3. back-in-stock waitlist ---------- */
test("waitlist: 'notify me' words, or a plain yes right after the restock offer", () => {
  const offer = "Steel Bottle: ৳650, out of stock\nI can let you know when it's back in stock.";
  for (const t of ["notify me", "stock e ashle janaben", "স্টকে এলে জানাবেন", "জানিয়ে দিবেন প্লিজ", "please let me know"]) assert.ok(restock.wantsNotify(t, ""), t);
  for (const t of ["yes", "ha", "হ্যাঁ", "ok"]) { assert.ok(restock.wantsNotify(t, offer), t); assert.ok(!restock.wantsNotify(t, "Anything else?"), `${t} without the offer`); }
  assert.ok(!restock.wantsNotify("KS 32 er dam koto?", offer));
});
test("waitlist: one entry per chat and product; the back-in-stock message has the price and the order link", async () => {
  let row = null;
  await withStubs([
    [models.RestockWaitlist, "findOne", () => chain(row)],
    [models.RestockWaitlist, "create", async (x) => { row = { _id: "w1", ...x }; return row; }],
  ], async () => {
    const product = { _id: "bt", name: "Steel Bottle" }, conv = { _id: "c9", customerName: "Rina", channel: "Messenger", draft: {} };
    const a = await restock.join("o1", { product, conv });
    assert.equal(a.joined, true); assert.equal(row.status, "waiting"); assert.equal(row.productId, "bt");
    const b = await restock.join("o1", { product, conv });
    assert.equal(b.already, true);
  });
  assert.match(restock.joinedText("Steel Bottle", "bn"), /স্টকে এলেই/);
  const back = restock.backText({ name: "Steel Bottle", variants: [{ _id: "v", price: 650, available: 5 }] }, "en", "https://shop.example/shop/abc123def456");
  assert.match(back, /Steel Bottle is back in stock \(৳650\)/); assert.match(back, /https:\/\/shop\.example\/shop\/abc123def456/);
});
test("waitlist: outside Meta's 24-hour window the entry keeps waiting; inside it is told once and marked notified", async () => {
  const updates = [], sent = [];
  let lastAt = new Date(Date.now() - 40 * 3600e3);
  await withStubs([
    [models.Conversation, "findOne", async () => ({ _id: "c9", language: "bn", lastCustomerAt: lastAt, save: async () => {} })],
    [models.ConsentRecord, "findOne", () => chain(null)],
    [models.RestockWaitlist, "updateOne", async (q, u) => { updates.push(u); return { modifiedCount: 1 }; }],
    [messenger, "canReply", (c) => Date.now() - new Date(c.lastCustomerAt) < 24 * 3600e3],
    [messenger, "reply", async (o, c, f, text) => sent.push(text)],
  ], async () => {
    const p = { _id: "bt", name: "Steel Bottle", variants: [{ _id: "v", price: 650, available: 5 }] };
    assert.equal(await restock.notifyOne("o1", { _id: "w1", conversationId: "c9" }, p, ""), "waiting");
    lastAt = new Date();
    assert.equal(await restock.notifyOne("o1", { _id: "w1", conversationId: "c9" }, p, ""), "notified");
  });
  assert.equal(sent.length, 1); assert.match(sent[0], /আবার স্টকে এসেছে \(৳650\)/);
  assert.equal(updates[0].status, undefined); assert.equal(updates[1].status, "notified");
});

/* ---------- 4. courier sync, COD, public tracking ---------- */
test("courier webhooks: Pathao, Steadfast and RedX words become one parcel state (unknown words are never guessed)", () => {
  const n = tracking.normalizeCourierEvent;
  assert.deepEqual([n("pathao", { consignment_id: "DL1", order_status: "Picked" }).status, n("pathao", { consignment_id: "DL1", order_status: "Assigned_for_Delivery" }).status, n("pathao", { consignment_id: "DL1", order_status: "Delivered", collected_amount: 1360 }).collected], ["picked", "out_for_delivery", 1360]);
  assert.equal(n("pathao", { consignment_id: "DL1", event: "order.in_transit" }).status, "in_transit");
  assert.equal(n("steadfast", { consignment_id: 77, status: "partial_delivered", cod_amount: 500 }).status, "partial");
  assert.equal(n("steadfast", { tracking_code: "SF1", status: "cancelled" }).status, "returning");
  assert.equal(n("redx", { tracking_number: "RX1", status: "delivery-in-progress" }).status, "out_for_delivery");
  assert.equal(n("redx", { tracking_number: "RX1", status: "agent-returning" }).status, "returning");
  assert.equal(n("redx", { tracking_number: "RX1", status: "returned" }).status, "returned");
  assert.equal(n("redx", { tracking_number: "RX1", status: "teleported" }).status, null);
  assert.equal(n("redx", { tracking_number: "RX1", status: "delivered", timestamp: "t1" }).eventId, "redx:RX1:delivered:t1", "the same event twice is one event");
});
test("courier sync: the customer hears each state once, in their language; delivered / returned come from the order's own message", async () => {
  let told = {};
  const sent = [];
  await withStubs([
    [models.Order, "findOneAndUpdate", (q, u) => { const k = Object.keys(u.$set)[0]; if (told[k]) return chain(null); told[k] = true; return chain({ _id: "ord1", orderNo: "1042", conversationId: "c1", paymentMethod: "COD", total: 1360, paidAmount: 0 }); }],
    [models.Conversation, "findOne", async () => ({ _id: "c1", language: "banglish", lastCustomerAt: new Date(), save: async () => {} })],
    [models.ConsentRecord, "findOne", () => chain(null)],
    [models.Organization, "findById", () => chain({ widgetKey: "abcdefghij12" })],
    [messenger, "canReply", () => true],
    [messenger, "reply", async (o, c, f, text) => { sent.push(text); return {}; }],
  ], async () => {
    assert.equal((await tracking.tellCustomer("o1", { orderId: "ord1", status: "out_for_delivery" })).sent, true);
    assert.equal((await tracking.tellCustomer("o1", { orderId: "ord1", status: "out_for_delivery" })).why, "already told");
    assert.equal((await tracking.tellCustomer("o1", { orderId: "ord1", status: "delivered" })).sent, false);
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /delivery er jonno ber hoyeche/); assert.match(sent[0], /cash on delivery ৳1,360/);
});
test("COD reconciliation: what the courier collected against what the order owes, in code", async () => {
  const alerts = [];
  await withStubs([
    [require("../src/services/notifications"), "upsertAlert", async (o, a) => alerts.push(a)],
    [require("../src/services/crm"), "recount", async () => ({})],
    [models.Order, "updateOne", async () => ({})],
  ], async () => {
    const order = { _id: "ord1", orderNo: "1042", status: "delivered", phone: "01712345678", paymentMethod: "COD", total: 1360, paidAmount: 0 };
    assert.equal((await tracking.afterStatus("o1", { order, status: "delivered", collected: 1360, courier: "pathao" })).cod.diff, 0);
    assert.equal(alerts.length, 0);
    assert.equal((await tracking.afterStatus("o1", { order, status: "delivered", collected: 1200, courier: "pathao" })).cod.diff, -160);
  });
  assert.equal(alerts.length, 1); assert.equal(alerts[0].kind, "cod_mismatch"); assert.match(alerts[0].message, /collected ৳1,200, the order owed ৳1,360/);
});
test("public tracking: order number + phone's last 4; no name, phone, address or price on the page", async () => {
  const order = { _id: "ord1", organizationId: "o1", orderNo: "1042", status: "shipped", phone: "01712345678", customerName: "Rahim", address: "House 5", total: 1360, items: [{ name: "Mug", variantName: "Blue", qty: 2, price: 380 }], createdAt: new Date("2026-12-20T05:00:00Z") };
  await withStubs([
    [models.Organization, "findOne", () => chain({ _id: "o1" })],
    [models.Organization, "findById", () => chain({ name: "Rongdhonu", logoUrl: "" })],
    [models.Order, "find", () => chain([order])],
    [models.Shipment, "findOne", () => chain({ _id: "s1", courierKey: "pathao", trackingNo: "DL1", status: "out_for_delivery" })],
    [models.TrackingEvent, "find", () => chain([{ status: "picked", at: new Date("2026-12-20T09:00:00Z") }, { status: "out_for_delivery", at: new Date("2026-12-21T04:00:00Z") }])],
  ], async () => {
    assert.equal(await tracking.publicView({ orderNo: "1042", digits: "0000", shopKey: "abcdefghij12" }), null, "wrong digits: nothing");
    assert.equal(await tracking.publicView({ orderNo: "1042", digits: "56" }), null);
    const v = await tracking.publicView({ orderNo: "1042", digits: "5678", shopKey: "abcdefghij12" });
    assert.equal(v.label, "Out for delivery");
    assert.deepEqual(v.steps.filter((s) => s.done).map((s) => s.key), ["placed", "confirmed", "picked", "in_transit", "out_for_delivery"]);
    assert.deepEqual(v.items, [{ name: "Mug", option: "Blue", qty: 2 }]);
    const json = JSON.stringify(v);
    for (const secret of ["01712345678", "5678", "Rahim", "House 5", "1360", "380"]) assert.ok(!json.includes(secret), `no ${secret} on the page`);
  });
});

/* ---------- 5. bundles + cross-sell ---------- */
test("bundles: the saving, the stock the parts allow and the offer countdown are worked out in code", () => {
  const P = (id, name, price, available, offer) => ({ _id: id, name, ...(offer ? { offer } : {}), variants: [{ _id: `${id}v`, name: "Default", price, available }] });
  const until = new Date(Date.now() + (2 * 24 + 4) * 3600e3 + 60e3);
  const byId = new Map([P("combo", "Tea Combo", 1000, 99, { kind: "amount", value: 0.0001, until }), P("mug", "Mug", 380, 10), P("tea", "Tea 250g", 420, 3)].map((p) => [p._id, p]));
  byId.get("combo").offer = { kind: "amount", value: 50, until };
  const b = bundles.priced({ _id: "b1", productId: "combo", name: "Tea Combo", parts: [{ productId: "mug", variantId: "mugv", qty: 2 }, { productId: "tea", variantId: "teav", qty: 1 }] }, byId);
  assert.equal(b.separate, 380 * 2 + 420);
  assert.equal(b.price, 950, "the bundle product's own offer price");
  assert.equal(b.savings, 1180 - 950); assert.equal(b.savingsPct, Math.round((230 / 1180) * 100));
  assert.equal(b.available, 3, "min(10/2, 3/1)");
  assert.match(bundles.countdown(b.endsAt, Date.now(), "en"), /Offer ends in 2d 4h/);
  assert.equal(bundles.countdown(new Date(Date.now() - 1000)), "");
});
test("cross-sell: one soft line after a product answer, once per product, never in an order or for a sold-out product", async () => {
  const recommend = require("../src/services/recommend");
  const mug = { _id: "mug", name: "Mug", variants: [{ _id: "mugv", name: "Default", price: 380, available: 10 }] };
  const combo = { id: "b1", productId: "combo", name: "Tea Combo", price: 950, separate: 1180, savings: 230, available: 3, active: true, endsAt: null, parts: [{ productId: "mug", name: "Mug", qty: 2 }, { productId: "tea", name: "Tea 250g", qty: 1 }] };
  await withStubs([[models.Product, "findOne", () => chain(mug)], [bundles, "containing", async () => [combo]]], async () => {
    const r = await recommend.crossSell("o1", { productId: "mug", conv: {}, lang: "en" });
    assert.match(r.text, /combo "Tea Combo": with Tea 250g, ৳950 together \(৳1,180 separately: you save ৳230\)/);
    assert.equal(await recommend.crossSell("o1", { productId: "mug", conv: { crossSold: ["mug"] } }), null, "once per product");
    assert.equal(await recommend.crossSell("o1", { productId: "x", conv: { crossSold: ["a", "b"] } }), null, "twice a chat at most");
    assert.equal(await recommend.crossSell("o1", { productId: "mug", conv: {}, busy: true }), null, "not while an order is being put together");
  });
  await withStubs([[models.Product, "findOne", () => chain({ ...mug, variants: [{ _id: "mugv", price: 380, available: 0 }] })]], async () => {
    assert.equal(await recommend.crossSell("o1", { productId: "mug", conv: {} }), null, "sold out: no suggestion");
  });
});

/* ---------- 6. daily digest ---------- */
test("daily digest: yesterday's numbers counted in code (orders, revenue, pending COD, urgent, fakes, low stock, containment)", async () => {
  const orders = [
    { status: "confirmed", total: 1000, priority: "urgent", source: "ai_chat" }, { status: "delivered", total: 2500, deliverySpeed: "express", source: "manual" },
    { status: "on_hold", total: 900, suspected_fake: true, source: "ai_chat" }, { status: "cancelled", total: 700, source: "comment" },
  ];
  await withStubs([
    [models.Organization, "findById", () => chain({ name: "Test shop", timezone: "Asia/Dhaka" })],
    [models.Order, "find", () => chain(orders)],
    [models.Conversation, "countDocuments", async (q) => (q.$or ? 1 : 8)],
    [models.Product, "find", () => chain([{ name: "Mug", lowStockAt: 5, variants: [{ available: 2 }] }, { name: "Tea", variants: [{ available: 50 }] }])],
    [models.RecoveryAttempt, "find", () => chain([{ recoveredTotal: 1360 }])],
    [tracking, "pendingCod", async () => ({ orders: 3, amount: 4200 })],
  ], async () => {
    const x = await digest.build("o1", "2026-12-20");
    assert.deepEqual([x.day, x.orders, x.confirmedOrders, x.confirmedRevenue, x.pendingCod, x.urgent, x.fakesBlocked, x.lowStock, x.containment, x.recoveredRevenue], ["2026-12-20", 4, 2, 3500, 4200, 2, 1, 1, 87.5, 1360]);
    const text = digest.text(x);
    assert.match(text, /Confirmed revenue: ৳3,500/); assert.match(text, /AI containment: 87.5% of 8 chats/); assert.match(text, /Pending COD: ৳4,200 in 3 parcels/);
  });
});

/* ---------- n8n + step engine wiring ---------- */
test("workflows: the Zone 5 timers and events of the new features run steps of the one step engine; n8n has the notify tool", () => {
  const { WORKFLOWS } = require("../src/data/workflows");
  const { STEPS } = require("../src/services/workflowSteps");
  const w = (k) => WORKFLOWS.find((x) => x.key === k);
  assert.equal(w("WF-COM-014").schedule, "15m");
  assert.deepEqual([w("WF-COM-021").schedule, w("WF-COM-021").steps], ["daily", ["digest.daily"]]);
  assert.deepEqual([w("WF-COM-022").event, w("WF-COM-022").steps], ["shipment.status_changed", ["shipment.status_update"]]);
  assert.deepEqual([w("WF-COM-023").event, w("WF-COM-023").schedule, w("WF-COM-023").steps], ["stock.back_in_stock", "15m", ["restock.notify"]]);
  for (const k of ["cart.followup", "digest.daily", "shipment.status_update", "restock.notify"]) assert.equal(typeof STEPS[k], "function", k);
  const wf = require("../n8n/MarketingFlow-AI-V2.json");
  const tool = wf.nodes.find((n) => n.name === "notify_when_available");
  assert.match(tool.parameters.url, /\/internal\/n8n\/notify-me$/);
  assert.equal(tool.credentials.httpHeaderAuth.id, "MfV2StepKeyHdr01");
  assert.equal(wf.connections.notify_when_available.ai_tool[0][0].node, wf.connections.calculate_order_quote.ai_tool[0][0].node, "a tool of the same agent");
});
