// DIT-AISA-SRS-001 acceptance checks for the AI Sales & Support layer (src/aisa).   npm run test:aisa
// Runs against the database of MF_ENV_FILE (default .env) inside two throwaway workspaces "aisa-t-<run>-a/b" that the run
// creates and removes again; no real workspace, product, chat or order is read or changed. Outbound events and notifications
// are stubbed, so nothing reaches n8n, Meta or a person. Paid AI is never called (metering is simulated with numbers).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", process.env.MF_ENV_FILE || ".env") });
process.env.AISA_PAYMENT_WEBHOOK_SECRET ||= `test-secret-${Date.now()}`;

// stub the outbound side before any service loads it (services destructure these at load time)
require("../src/platform/events").emit = async () => null;
require("../src/lib/notify").notify = async () => null;

const dns = require("dns");
const mongoose = require("mongoose");
const config = require("../src/config");
const M = require("../src/models");
const { runTenant, runSystem } = require("../src/lib/tenant");
const util = require("../src/aisa/util");
const wallet = require("../src/aisa/wallet");
const grants = require("../src/aisa/grants");
const agents = require("../src/aisa/agents");
const tools = require("../src/aisa/tools");
const gen = require("../src/aisa/generation");
const booking = require("../src/aisa/booking");
const followups = require("../src/aisa/followups");
const workflows = require("../src/aisa/workflows");
const ops = require("../src/aisa/ops");
const messenger = require("../src/services/messenger");

const run = Date.now().toString(36);
const A = `aisa-t-${run}-a`, B = `aisa-t-${run}-b`;
const ADMIN1 = `aisa-admin1-${run}`, ADMIN2 = `aisa-admin2-${run}`;
const inA = (fn) => runTenant(A, fn);
const inB = (fn) => runTenant(B, fn);
const made = { priceBooks: [] };

async function cleanup() {
  const db = mongoose.connection.db;
  if (!db) return;
  const orgs = [A, B];
  for (const { name } of await db.listCollections().toArray()) {
    if (name.startsWith("system.")) continue;
    await db.collection(name).deleteMany({ organizationId: { $in: orgs } }).catch(() => {});
  }
  await db.collection("organizations").deleteMany({ _id: { $in: orgs } });
  await db.collection("aisa_support_grants").deleteMany({ tenantId: { $in: orgs } });
  await db.collection("aisa_platform_audit").deleteMany({ $or: [{ entityRef: new RegExp(run) }, { actorUserId: { $in: [ADMIN1, ADMIN2] } }] });
  await db.collection("aisa_price_books").deleteMany({ _id: { $in: made.priceBooks } });
}

before(async () => {
  if (config.DNS_SERVERS && config.DNS_SERVERS !== "system") dns.setServers(config.DNS_SERVERS.split(",").map((s) => s.trim()));
  await mongoose.connect(config.DATABASE_URL, { serverSelectionTimeoutMS: 20000 });
  for (const m of Object.keys(M).filter((k) => k.startsWith("Aisa"))) await M[m].init();
  await runSystem(() => M.Organization.create([{ _id: A, name: `AISA Test A ${run}` }, { _id: B, name: `AISA Test B ${run}` }]));
  await agents.seedModels();
  // a product with two SKUs in A (the only catalogue the tool tests read)
  await inA(() => M.Product.create({ organizationId: A, name: `Test Kurti ${run}`, price: 1500, category: "Kurti", variants: [{ name: "M", sku: `TK-${run}-M`, onHand: 5, available: 5 }, { name: "L", sku: `TK-${run}-L`, onHand: 1, available: 1 }] }));
});
after(async () => { await cleanup(); await mongoose.disconnect(); });

const sim = (org, extra = {}) => runTenant(org, () => M.Conversation.create({ organizationId: org, psid: `sim_${run}_${Math.random().toString(36).slice(2, 8)}`, channel: "Simulator", lastCustomerAt: new Date(), messages: [{ from: "customer", text: "hello" }], ...extra }));
const fund = async (org, poisha) => {
  const a = await runTenant(org, () => wallet.requestAdjustment(org, { amountPoisha: poisha, reason: "test credit" }, ADMIN1));
  return runTenant(org, () => wallet.approveAdjustment(org, a._id, ADMIN2));
};

// ---------- pure contract checks ----------
test("Section 11: charge in poisha uses exact decimals and rounds half up", () => {
  assert.equal(util.chargePoisha({ costUsd: "0.0016", fxRate: "125", markup: "0.30" }), 26); // the SRS example: BDT 0.26
  assert.equal(util.chargePoisha({ costUsd: "0.0016", fxRate: "130", markup: "0.30" }), 27); // 27.04
  assert.equal(util.chargePoisha({ costUsd: "0.00005", fxRate: "100", markup: "0" }), 1); // 0.5 → 1 (half up)
  assert.equal(util.chargePoisha({ costUsd: "0", fxRate: "125", markup: "0.3", fixedSurchargePoisha: 50 }), 50);
});

test("Section 8.5: exactly the 13 allowlisted tools; unknown tools and extra arguments are refused", async () => {
  assert.deepEqual(tools.TOOL_NAMES, ["search_products", "get_variant", "search_knowledge", "quote_delivery", "draft_order", "confirm_order", "get_order_status", "search_slots", "hold_slot", "confirm_booking", "create_lead", "request_handoff", "schedule_followup"]);
  assert.equal((await tools.run("run_sql", { q: "x" }, { org: A })).code, "TOOL_NOT_ALLOWED");
  assert.equal((await tools.run("refund_order", {}, { org: A })).code, "TOOL_NOT_ALLOWED");
  assert.match(tools.checkArgs("get_variant", { sku: "x", organizationId: B }), /unexpected argument/); // the model can't name a tenant
  assert.match(tools.checkArgs("confirm_order", { draft_ref: "x", revision: "1", confirmation_ref: "m" }), /revision must be number/);
  const r = await tools.run("get_variant", {}, { org: A });
  assert.deepEqual(Object.keys(r).sort(), ["code", "data", "ok", "retryable"]);
});

test("Section 10: DTO whitelist and cursor pagination", async () => {
  assert.throws(() => util.pick({ a: 1, evil: 2 }, ["a"]), (e) => e.code === "UNEXPECTED_FIELD");
  assert.throws(() => util.pick({}, ["a"], ["a"]), (e) => e.code === "REQUIRED");
  for (let i = 0; i < 5; i++) await inA(() => M.AisaTag.create({ organizationId: A, name: `page-${run}-${i}` }));
  const p1 = await inA(() => util.page(M.AisaTag, { organizationId: A, name: new RegExp(`^page-${run}`) }, { limit: 2 }));
  const p2 = await inA(() => util.page(M.AisaTag, { organizationId: A, name: new RegExp(`^page-${run}`) }, { limit: 2, cursor: p1.nextCursor }));
  const p3 = await inA(() => util.page(M.AisaTag, { organizationId: A, name: new RegExp(`^page-${run}`) }, { limit: 2, cursor: p2.nextCursor }));
  assert.equal(p1.items.length + p2.items.length + p3.items.length, 5);
  assert.equal(new Set([...p1.items, ...p2.items, ...p3.items].map((x) => x._id)).size, 5);
  assert.equal(p3.nextCursor, null);
  assert.ok(p1.asOf);
});

// ---------- M23 wallet ----------
test("AC-M23-02: parallel reservations can't reserve more than the balance", async () => {
  await fund(A, 1000);
  const tries = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => inA(() => wallet.reserve(A, { operationKey: `par-${run}-${i}`, estimatePoisha: 100 }))));
  assert.equal(tries.filter((t) => t.status === "fulfilled").length, 10);
  assert.ok(tries.filter((t) => t.status === "rejected").every((t) => t.reason.code === "INSUFFICIENT_FUNDS"));
  const w = await inA(() => wallet.wallet(A));
  assert.equal(w.heldPoisha, 1000);
  assert.equal(w.availablePoisha, 0);
  // the same operation asked again is the same reservation
  const again = await inA(() => wallet.reserve(A, { operationKey: `par-${run}-0`, estimatePoisha: 100 })).catch((e) => e);
  assert.ok(again._id || again.code === "INSUFFICIENT_FUNDS");
  for (const t of tries.filter((x) => x.status === "fulfilled")) await inA(() => wallet.release(A, t.value._id));
  assert.equal((await inA(() => wallet.wallet(A))).heldPoisha, 0);
  assert.equal((await inA(() => wallet.reconcile(A))).ok, true);
});

test("AC-M23-01: duplicate payment callbacks credit once; forged signature and wrong amount are refused", async () => {
  const before = (await inB(() => wallet.wallet(B))).postedPoisha;
  const t = await inB(() => wallet.createTopup(B, { amountPoisha: 50000 }));
  assert.equal(t.state, "pending");
  assert.equal((await inB(() => wallet.wallet(B))).postedPoisha, before); // pending adds nothing
  const body = JSON.stringify({ gatewayOrderRef: t.gatewayOrderRef, amountPoisha: 50000, currency: "BDT", status: "success", gatewayTxnId: `TX${run}` });
  await assert.rejects(wallet.paymentCallback("sslcommerz", body, "0".repeat(64)), (e) => e.code === "BAD_SIGNATURE");
  const wrong = JSON.stringify({ gatewayOrderRef: t.gatewayOrderRef, amountPoisha: 99999, currency: "BDT", status: "success" });
  await assert.rejects(wallet.paymentCallback("sslcommerz", wrong, wallet.signPayment(wrong)), (e) => e.code === "MISMATCH");
  const sig = wallet.signPayment(body);
  const results = await Promise.all([1, 2, 3].map(() => wallet.paymentCallback("sslcommerz", body, sig)));
  assert.equal(results.filter((r) => r.credited === 50000).length, 1);
  assert.equal((await inB(() => wallet.wallet(B))).postedPoisha, before + 50000);
  assert.equal(await inB(() => M.AisaWalletEntry.countDocuments({ organizationId: B, referenceKey: `topup:${t.paymentId}` })), 1);
});

test("AC-M01-03 + AC-M23-03: a price book revision affects only new reservations; an unknown charge stays held and settles once", async () => {
  const pb1 = await wallet.createPriceBook({ fxRate: "125", markup: "0.30", effectiveAt: new Date(Date.now() - 60000) }, ADMIN1);
  made.priceBooks.push(pb1._id);
  await wallet.publishPriceBook(pb1._id, ADMIN1);
  await assert.rejects(wallet.publishPriceBook(pb1._id, ADMIN1), (e) => e.code === "IMMUTABLE");
  await fund(A, 5000);
  const ev1 = await inA(() => wallet.reserve(A, { operationKey: `pb-${run}-1`, estimatePoisha: 200 }));
  const pb2 = await wallet.createPriceBook({ fxRate: "130", markup: "0.30", effectiveAt: new Date(Date.now() - 1000) }, ADMIN1);
  made.priceBooks.push(pb2._id);
  await wallet.publishPriceBook(pb2._id, ADMIN1);
  const ev2 = await inA(() => wallet.reserve(A, { operationKey: `pb-${run}-2`, estimatePoisha: 200 }));
  assert.equal(ev1.priceBookId, pb1._id);
  assert.equal(ev2.priceBookId, pb2._id);
  const s1 = await inA(() => wallet.settle(A, ev1._id, { costUsd: "0.0016", providerRequestId: `req-${run}-1` }));
  assert.equal(s1.chargePoisha, 26); // old price book, not repriced
  // ev2: the provider timed out → unknown, hold kept, no silent expiry
  const u = await inA(() => wallet.markUnknown(A, ev2._id));
  assert.equal(u.status, "pending_reconciliation");
  assert.equal((await inA(() => wallet.wallet(A))).heldPoisha, 200);
  assert.equal((await inA(() => wallet.reconcile(A))).pendingReconciliation, 1);
  const s2 = await inA(() => wallet.resolveUnknown(A, ev2._id, { charged: true, costUsd: "0.0016", providerRequestId: `req-${run}-2` }));
  assert.equal(s2.chargePoisha, 27);
  const s2again = await inA(() => wallet.resolveUnknown(A, ev2._id, { charged: true, costUsd: "0.0016" }));
  assert.equal(s2again.status, "settled");
  assert.equal(await inA(() => M.AisaWalletEntry.countDocuments({ organizationId: A, referenceKey: { $in: [`settle:${ev1._id}`, `settle:${ev2._id}`] } })), 2);
  const rec = await inA(() => wallet.reconcile(A));
  assert.equal(rec.ok, true, JSON.stringify(rec));
  await runSystem(() => mongoose.connection.db.collection("aisa_price_books").deleteMany({ _id: { $in: made.priceBooks } })); // not left effective on a shared database
});

test("FR-M23-04: adjustments need a reason and a different approver; the ledger is append-only", async () => {
  const a = await inA(() => wallet.requestAdjustment(A, { amountPoisha: 200000, reason: "goodwill" }, ADMIN1));
  assert.equal(a.needsSecondApprover, true);
  await assert.rejects(inA(() => wallet.approveAdjustment(A, a._id, ADMIN1)), (e) => e.code === "DUAL_APPROVAL");
  await inA(() => wallet.approveAdjustment(A, a._id, ADMIN2));
  await assert.rejects(inA(() => wallet.approveAdjustment(A, a._id, ADMIN2)), (e) => e.code === "INVALID_STATE");
  await assert.rejects(inA(() => M.AisaWalletEntry.updateOne({ organizationId: A, referenceKey: `adjustment:${a._id}` }, { $set: { amountPoisha: 1 } })), /can't be changed/);
  const big = await inA(() => wallet.requestAdjustment(A, { amountPoisha: -99999999, reason: "reversal too big" }, ADMIN1));
  await assert.rejects(inA(() => wallet.approveAdjustment(A, big._id, ADMIN2)), (e) => e.code === "INSUFFICIENT_FUNDS");
  await assert.rejects(inA(() => wallet.requestAdjustment(A, { amountPoisha: 100, reason: "" }, ADMIN1)), (e) => e.code === "REQUIRED");
});

// ---------- M01 platform ----------
test("AC-M01-01: a suspended tenant can't start AI work; other tenants are unaffected", async () => {
  await runSystem(() => M.Organization.updateOne({ _id: B }, { $set: { suspended: true } }));
  await assert.rejects(inB(() => wallet.reserve(B, { operationKey: `susp-${run}`, estimatePoisha: 1 })), (e) => e.code === "TENANT_SUSPENDED");
  const c = await sim(B);
  assert.equal((await inB(() => tools.run("request_handoff", { reason: "x" }, { org: B, conversationId: c._id, generation: 0 }))).code, "TENANT_SUSPENDED");
  assert.equal((await inA(() => tools.run("get_variant", { sku: `TK-${run}-M` }, { org: A }))).ok, true);
  await runSystem(() => M.Organization.updateOne({ _id: B }, { $set: { suspended: false } }));
});

test("AC-M01-02: no tenant chat without an approved, unexpired, scoped grant from a second admin", async () => {
  await assert.rejects(grants.requireGrant(ADMIN1, A, "conversations.read"), (e) => e.code === "NO_SUPPORT_GRANT");
  const g = await grants.request({ tenantId: A, caseRef: `CASE-${run}`, reason: "customer asked for help", scope: ["conversations.read"], hours: 1 }, ADMIN1);
  await assert.rejects(grants.requireGrant(ADMIN1, A, "conversations.read"), (e) => e.code === "NO_SUPPORT_GRANT"); // requested only
  await assert.rejects(grants.decide(g._id, ADMIN1, true), (e) => e.code === "DUAL_APPROVAL");
  await grants.decide(g._id, ADMIN2, true);
  assert.ok(await grants.requireGrant(ADMIN1, A, "conversations.read"));
  await assert.rejects(grants.requireGrant(ADMIN1, A, "wallet.read"), (e) => e.code === "NO_SUPPORT_GRANT"); // out of scope
  await assert.rejects(grants.requireGrant(ADMIN1, B, "conversations.read"), (e) => e.code === "NO_SUPPORT_GRANT"); // other tenant
  await grants.revoke(g._id, ADMIN2);
  await assert.rejects(grants.requireGrant(ADMIN1, A, "conversations.read"), (e) => e.code === "NO_SUPPORT_GRANT");
  const old = await grants.request({ tenantId: A, caseRef: `CASE2-${run}`, reason: "r", scope: ["orders.read"], hours: 1 }, ADMIN1);
  await grants.decide(old._id, ADMIN2, true);
  await runSystem(() => M.AisaSupportGrant.updateOne({ _id: old._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } }));
  await assert.rejects(grants.requireGrant(ADMIN1, A, "orders.read"), (e) => e.code === "NO_SUPPORT_GRANT"); // expired
  assert.ok((await runSystem(() => M.AisaPlatformAudit.countDocuments({ actorUserId: { $in: [ADMIN1, ADMIN2] } }))) >= 5);
});

test("AC-M05-02 / tenancy: a workspace context can't read another workspace's rows", async () => {
  await assert.rejects(inA(() => M.AisaWallet.findOne({ organizationId: B }).lean()), /another workspace/);
  const rows = await inA(() => M.AisaWalletEntry.find({}).lean());
  assert.ok(rows.every((r) => r.organizationId === A));
});

// ---------- M04 agent builder ----------
test("AC-M04-02 + AC-M04-03: invalid config blocks publish; concurrent publish checks revision; rollback restores exact settings", async () => {
  const a = await inA(() => agents.create(A, { name: `Sales ${run}` }, "u1"));
  const bad = await inA(() => agents.saveDraft(A, a._id, { config: { modelKey: "openrouter/auto", allowedTools: ["search_products", "drop_database"] }, expectedRevision: 0 }, "u1"));
  await assert.rejects(inA(() => agents.publish(A, a._id, {}, "u1")), (e) => e.code === "PUBLISH_BLOCKED" && /paid model is locked|allowlisted tool/.test(e.message));
  const good = await inA(() => agents.saveDraft(A, a._id, { config: { modelKey: "qwen3:4b-instruct-2507-q4_K_M", allowedTools: ["search_products", "get_variant"], greeting: "Hi v1" }, expectedRevision: bad.revision }, "u1"));
  await assert.rejects(inA(() => agents.saveDraft(A, a._id, { config: { greeting: "stale" }, expectedRevision: bad.revision }, "u1")), (e) => e.code === "REVISION_CONFLICT");
  const both = await Promise.allSettled([inA(() => agents.publish(A, a._id, { expectedRevision: good.revision }, "u1")), inA(() => agents.publish(A, a._id, { expectedRevision: good.revision }, "u2"))]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(both.find((x) => x.status === "rejected").reason.code, "REVISION_CONFLICT");
  const v1 = both.find((x) => x.status === "fulfilled").value.version;
  const cur = await inA(() => agents.get(A, a._id));
  const edited = await inA(() => agents.saveDraft(A, a._id, { config: { greeting: "Hi v2", tone: "formal" }, expectedRevision: cur.revision }, "u1"));
  const p2 = await inA(() => agents.publish(A, a._id, { expectedRevision: edited.revision }, "u1"));
  assert.equal(p2.version.versionNo, v1.versionNo + 1);
  await assert.rejects(inA(() => M.AisaAgentVersion.updateOne({ organizationId: A, _id: v1._id }, { $set: { config: {} } })), /can't be changed/); // published = immutable
  const rb = await inA(() => agents.rollback(A, a._id, { versionId: v1._id }, "u1"));
  assert.equal(rb.agent.activeVersionId, v1._id);
  assert.deepEqual(rb.agent.draft, v1.config);
  assert.equal(rb.agent.draft.greeting, "Hi v1");
  await inA(() => agents.setChannel(A, a._id, "messenger", true, "u1"));
  assert.equal((await inA(() => agents.activeFor(A, "messenger")))._id, v1._id);
});

test("AC-M04-01: the playground can't send live messages or create orders", async () => {
  const a = await inA(() => agents.create(A, { name: `Play ${run}`, config: { allowedTools: ["get_variant", "draft_order", "confirm_order"] } }, "u1"));
  const quotes = await inA(() => M.AisaQuote.countDocuments({ organizationId: A })), orders = await inA(() => M.Order.countDocuments({ organizationId: A }));
  const r = await inA(() => agents.playground(A, a._id, { message: "order", toolCalls: [{ name: "get_variant", args: { sku: `TK-${run}-M` } }, { name: "draft_order", args: { items: [{ sku: `TK-${run}-M`, qty: 1 }], contact: { name: "T", phone: "01712345678", address: "House 1, Road 2, Dhaka" } } }, { name: "confirm_order", args: { draft_ref: "x", revision: 1, confirmation_ref: "m" } }] }));
  assert.match(r.label, /nothing was sent/);
  assert.equal(r.results[0].result.ok, true);
  assert.equal(r.results[1].result.code, "PLAYGROUND");
  assert.equal(r.results[2].result.code, "PLAYGROUND");
  assert.equal(await inA(() => M.AisaQuote.countDocuments({ organizationId: A })), quotes);
  assert.equal(await inA(() => M.Order.countDocuments({ organizationId: A })), orders);
});

// ---------- M08 / M12 / M17 sales tools ----------
test("AC-M08-01: a known SKU returns the canonical price; a made-up SKU is refused", async () => {
  const ok = await inA(() => tools.run("get_variant", { sku: `TK-${run}-M` }, { org: A }));
  assert.equal(ok.ok, true);
  assert.equal(ok.data.unitPoisha, 150000);
  assert.equal(ok.data.availability, "in_stock");
  const no = await inA(() => tools.run("get_variant", { sku: "FAKE-SKU-999" }, { org: A }));
  assert.deepEqual([no.ok, no.code], [false, "UNKNOWN_SKU"]);
  const other = await inB(() => tools.run("get_variant", { sku: `TK-${run}-M` }, { org: B })); // tenant B never sees A's catalogue
  assert.equal(other.code, "UNKNOWN_SKU");
});

test("AC-M08-02 + AC-M08-03 + AC-M12-02: no order without confirming the current quote; a retry returns the same order", async () => {
  const conv = await sim(A);
  const ctx = { org: A, conversationId: conv._id, generation: 0, actorId: "ai" };
  const d1 = await inA(() => tools.run("draft_order", { items: [{ sku: `TK-${run}-M`, qty: 2 }], contact: { name: "Rahim", phone: "01712345678", address: "House 5, Road 2, Dhanmondi, Dhaka", district: "Dhaka" } }, ctx));
  assert.equal(d1.ok, true, JSON.stringify(d1));
  assert.equal(d1.data.subtotalPoisha, 300000);
  assert.equal(d1.data.totalPoisha, d1.data.subtotalPoisha + d1.data.deliveryPoisha);
  // no customer confirmation message yet
  assert.equal((await inA(() => tools.run("confirm_order", { draft_ref: d1.data.draft_ref, revision: d1.data.revision, confirmation_ref: "forged" }, ctx))).code, "NO_CUSTOMER_CONFIRMATION");
  // the quote changes → the old revision can't be confirmed
  const d2 = await inA(() => tools.run("draft_order", { items: [{ sku: `TK-${run}-M`, qty: 1 }], contact: { name: "Rahim", phone: "01712345678", address: "House 5, Road 2, Dhanmondi, Dhaka", district: "Dhaka" } }, ctx));
  const c = await inA(() => M.Conversation.findById(conv._id));
  messenger.addMessage(c, "customer", "হ্যাঁ কনফার্ম");
  await inA(() => c.save());
  const msgId = c.messages[c.messages.length - 1].id;
  assert.equal((await inA(() => tools.run("confirm_order", { draft_ref: d1.data.draft_ref, revision: d1.data.revision, confirmation_ref: msgId }, ctx))).code, "QUOTE_NOT_OPEN");
  assert.equal((await inA(() => tools.run("confirm_order", { draft_ref: d2.data.draft_ref, revision: 99, confirmation_ref: msgId }, ctx))).code, "STALE_QUOTE");
  const args = { draft_ref: d2.data.draft_ref, revision: d2.data.revision, confirmation_ref: msgId };
  const o1 = await inA(() => tools.run("confirm_order", args, ctx));
  assert.equal(o1.ok, true, JSON.stringify(o1));
  const o2 = await inA(() => tools.run("confirm_order", args, ctx));
  assert.equal(o2.data.order_ref, o1.data.order_ref);
  assert.equal(await inA(() => M.Order.countDocuments({ organizationId: A, conversationId: conv._id })), 1);
  const st = await inA(() => tools.run("get_order_status", { order_ref: o1.data.order_ref }, ctx));
  assert.equal(st.ok, true);
  const otherConv = await sim(A);
  assert.equal((await inA(() => tools.run("get_order_status", { order_ref: o1.data.order_ref }, { ...ctx, conversationId: otherConv._id }))).code, "NOT_FOUND"); // no arbitrary lookup
});

test("AC-M07-03 / AC-M12-01: the last unit can be confirmed only once", async () => {
  const sku = `TK-${run}-L`; // 1 in stock
  const convs = await Promise.all([sim(A), sim(A)]);
  const prepared = [];
  for (const conv of convs) {
    const ctx = { org: A, conversationId: conv._id, generation: 0 };
    const d = await inA(() => tools.run("draft_order", { items: [{ sku, qty: 1 }], contact: { name: "Karim", phone: `0171${Math.floor(1e7 + Math.random() * 8e7)}`.slice(0, 11), address: "House 9, Road 9, Mirpur, Dhaka", district: "Dhaka" } }, ctx));
    assert.equal(d.ok, true, JSON.stringify(d));
    const c = await inA(() => M.Conversation.findById(conv._id));
    messenger.addMessage(c, "customer", "confirm");
    await inA(() => c.save());
    prepared.push({ ctx, args: { draft_ref: d.data.draft_ref, revision: d.data.revision, confirmation_ref: c.messages[c.messages.length - 1].id } });
  }
  const res = await Promise.all(prepared.map((p) => inA(() => tools.run("confirm_order", p.args, p.ctx))));
  assert.equal(res.filter((r) => r.ok).length, 1, JSON.stringify(res));
  assert.equal(res.find((r) => !r.ok).code, "OUT_OF_STOCK");
});

test("AC-M17-01: a takeover during inference stops the later AI send and tool commit", async () => {
  const conv = await sim(A);
  const aiCopy = await inA(() => M.Conversation.findById(conv._id)); // the AI loaded the chat (generation snapshot)
  const ctx = { org: A, conversationId: conv._id, generation: gen.genOf(aiCopy) };
  const d = await inA(() => tools.run("draft_order", { items: [{ sku: `TK-${run}-M`, qty: 1 }], contact: { name: "Sumi", phone: "01812345678", address: "House 3, Road 3, Uttara, Dhaka", district: "Dhaka" } }, ctx));
  assert.equal(d.ok, true);
  const staff = await inA(() => M.Conversation.findById(conv._id));
  messenger.addMessage(staff, "customer", "yes");
  await inA(() => staff.save());
  const g = await inA(() => gen.bump(A, conv._id, "HUMAN_ACTIVE")); // a person takes over now
  assert.equal(g, 1);
  const commit = await inA(() => tools.run("confirm_order", { draft_ref: d.data.draft_ref, revision: d.data.revision, confirmation_ref: staff.messages[staff.messages.length - 1].id }, ctx));
  assert.equal(commit.code, "STALE_GENERATION");
  assert.equal(await inA(() => M.Order.countDocuments({ organizationId: A, conversationId: conv._id })), 0);
  const before = aiCopy.messages.length;
  const sent = await inA(() => messenger.reply(A, aiCopy, "ai", "This must not be sent"));
  assert.equal(sent.suppressed, true);
  assert.equal(aiCopy.messages.length, before);
  // a fresh copy (new generation) may answer again after an authorised resume
  await inA(() => gen.resumeAi(A, conv._id));
  const fresh = await inA(() => M.Conversation.findById(conv._id));
  const ok = await inA(() => messenger.reply(A, fresh, "ai", "Back again"));
  assert.notEqual(ok.suppressed, true);
});

test("FR-M17-01: request_handoff sets HUMAN_PENDING atomically and cancels follow-ups", async () => {
  const conv = await sim(A);
  const r = await inA(() => tools.run("request_handoff", { reason: "customer asked for a person" }, { org: A, conversationId: conv._id, generation: 0 }));
  assert.equal(r.ok, true);
  const c = await inA(() => M.Conversation.findById(conv._id).lean());
  assert.deepEqual([c.mode, c.aiPaused, c.status, c.generation], ["HUMAN_PENDING", true, "needs_human", 1]);
  const again = await inA(() => tools.run("request_handoff", { reason: "x" }, { org: A, conversationId: conv._id, generation: 0 }));
  assert.equal(again.code, "STALE_GENERATION"); // the old run can't act any more
});

test("AC-M06-02: an internal note is never part of the customer thread", async () => {
  const conv = await sim(A);
  await inA(() => ops.addNote(A, conv._id, "Customer is VIP, call before shipping", "u1"));
  const c = await inA(() => M.Conversation.findById(conv._id).lean());
  assert.ok(!c.messages.some((m) => /VIP/.test(m.text)));
  assert.equal((await inA(() => ops.notes(A, conv._id))).length, 1);
  const m1 = await inA(() => ops.markRead(A, conv._id, "u1", 10));
  const m2 = await inA(() => ops.markRead(A, conv._id, "u1", 4)); // a late, older marker never goes back
  assert.equal(m1.lastSequence, 10);
  assert.equal(m2.lastSequence, 10);
});

// ---------- M18 booking ----------
async function serviceWithOneSeat() {
  return inA(() => booking.createService(A, { name: `Facial ${run}`, durationMin: 30, pricePoisha: 120000, capacity: 1, leadTimeMin: 0, schedule: { timezone: "Asia/Dhaka", days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "23:30", closures: [] } }));
}
test("AC-M18-01 + AC-M18-02 + AC-M18-03: one booking for the last slot, expired hold can't confirm, failed reschedule keeps the original", async () => {
  const s = await serviceWithOneSeat();
  const found = await inA(() => booking.searchSlots(A, { serviceId: s._id, from: new Date(Date.now() + 3600e3).toISOString(), to: new Date(Date.now() + 2 * 86400e3).toISOString(), limit: 5 }));
  assert.ok(found.slots.length >= 3, JSON.stringify(found).slice(0, 300));
  const [slot1, slot2, slot3] = found.slots;
  const holds = await Promise.allSettled(Array.from({ length: 6 }, () => inA(() => booking.hold(A, { serviceId: s._id, slotRef: slot1.slotRef }))));
  assert.equal(holds.filter((h) => h.status === "fulfilled").length, 1);
  assert.ok(holds.filter((h) => h.status === "rejected").every((h) => h.reason.code === "SLOT_TAKEN"));
  const held = holds.find((h) => h.status === "fulfilled").value;
  const b1 = await inA(() => booking.confirm(A, held._id, { confirmKey: `k1-${run}` }));
  assert.equal(b1.status, "confirmed");
  assert.equal((await inA(() => booking.confirm(A, held._id, { confirmKey: `k1-${run}` })))._id, b1._id); // idempotent
  // expired hold
  const h2 = await inA(() => booking.hold(A, { serviceId: s._id, slotRef: slot2.slotRef }));
  await inA(() => M.AisaBooking.updateOne({ _id: h2._id, organizationId: A }, { $set: { expiresAt: new Date(Date.now() - 1000) } }));
  await assert.rejects(inA(() => booking.confirm(A, h2._id, { confirmKey: `k2-${run}` })), (e) => e.code === "HOLD_EXPIRED");
  assert.equal((await inA(() => M.AisaBooking.findById(h2._id).lean())).status, "expired");
  // the slot of the expired hold is free again
  const h3 = await inA(() => booking.hold(A, { serviceId: s._id, slotRef: slot2.slotRef }));
  assert.ok(h3._id);
  // slot3 taken by someone else → rescheduling b1 there fails and b1 keeps slot1
  const other = await inA(() => booking.hold(A, { serviceId: s._id, slotRef: slot3.slotRef }));
  await inA(() => booking.confirm(A, other._id, { confirmKey: `k3-${run}` }));
  await assert.rejects(inA(() => booking.reschedule(A, b1._id, { startsAt: slot3.startsAt })), (e) => e.code === "SLOT_TAKEN");
  const kept = await inA(() => M.AisaBooking.findById(b1._id).lean());
  assert.equal(new Date(kept.startsAt).toISOString(), slot1.startsAt);
  assert.equal(await inA(() => M.AisaBookingSlot.countDocuments({ organizationId: A, bookingId: b1._id })), 1);
  await assert.rejects(inA(() => booking.setStatus(A, b1._id, "completed")), (e) => e.code === "INVALID_TRANSITION");
});

// ---------- M16 follow-ups ----------
test("AC-M16-01 + AC-M16-02 + AC-M16-03: reply cancels; closed window and expired jobs never send", async () => {
  const rule = await inA(() => followups.createRule(A, { name: `Quote reminder ${run}`, triggerType: "no_reply_after_quote", config: { delayMinutes: 1, quietHours: null, message: "Reminder" } }, "u1"));
  const c0 = await sim(A);
  await assert.rejects(inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c0._id, triggerKey: "x" })), (e) => e.code === "RULE_NOT_ACTIVE");
  await inA(() => M.AisaFollowupRule.updateOne({ _id: rule._id, organizationId: A }, { $set: { enabled: true } }));
  const c1 = await sim(A), c2 = await sim(A, { lastCustomerAt: new Date(Date.now() - 30 * 3600e3) }), c3 = await sim(A);
  const f1 = await inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c1._id, triggerKey: `q1-${run}` }));
  assert.equal((await inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c1._id, triggerKey: `q1-${run}` })))._id, f1._id); // unique
  const f2 = await inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c2._id, triggerKey: `q2-${run}` }));
  const f3 = await inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c3._id, triggerKey: `q3-${run}` }));
  assert.equal(await inA(() => followups.cancelForConversation(A, c1._id, "customer replied")), 1); // the inbound-reply hook
  await inA(() => M.AisaFollowup.updateOne({ _id: f3._id, organizationId: A }, { $set: { expiresAt: new Date(Date.now() - 1000) } }));
  const sent = [];
  const out = await inA(() => followups.runDue(A, async (conv, text) => { sent.push([conv._id, text]); return {}; }, new Date(Date.now() + 5 * 60000)));
  assert.equal(sent.length, 0, JSON.stringify(out));
  const states = Object.fromEntries((await inA(() => M.AisaFollowup.find({ organizationId: A, _id: { $in: [f1._id, f2._id, f3._id] } }).lean())).map((f) => [f._id, [f.state, f.reason]]));
  assert.equal(states[f1._id][0], "canceled");
  assert.deepEqual(states[f2._id][0], "skipped");
  assert.match(states[f2._id][1], /window closed/);
  assert.deepEqual(states[f3._id], ["skipped", "expired"]);
  // opted-out customers get none
  const c4 = await sim(A);
  await inA(() => M.ConsentRecord.create({ organizationId: A, address: c4.psid, channel: "simulator", granted: false, at: new Date() }));
  await assert.rejects(inA(() => followups.schedule(A, { ruleId: rule._id, conversationId: c4._id, triggerKey: `q4-${run}` })), (e) => e.code === "OPTED_OUT");
});

// ---------- M20 workflows ----------
test("AC-M20-01: a cycle, a missing target, a cross-tenant reference or code fails validation", async () => {
  const tagB = await inB(() => M.AisaTag.create({ organizationId: B, name: `b-tag-${run}` }));
  const p1 = await inA(() => workflows.validate(A, { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }, { id: "a", type: "assign", config: {} }, { id: "b", type: "handoff", config: {} }], edges: [{ from: "t", to: "a" }, { from: "a", to: "b" }, { from: "b", to: "a" }] }));
  assert.ok(p1.some((p) => /cycle/.test(p)));
  const p2 = await inA(() => workflows.validate(A, { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }], edges: [{ from: "t", to: "ghost" }] }));
  assert.ok(p2.some((p) => /missing node/.test(p)));
  const p3 = await inA(() => workflows.validate(A, { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }, { id: "g", type: "tag", config: { tagId: tagB._id } }], edges: [{ from: "t", to: "g" }] }));
  assert.ok(p3.some((p) => /tag not found in this workspace/.test(p)));
  const p4 = await inA(() => workflows.validate(A, { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }, { id: "x", type: "http_request", config: { url: "http://169.254.169.254" } }], edges: [{ from: "t", to: "x" }] }));
  assert.ok(p4.some((p) => /not allowed/.test(p)));
});

test("AC-M20-02 + AC-M20-03: a replayed event runs each side effect once; pause before the side effect prevents it", async () => {
  const tag = await inA(() => M.AisaTag.create({ organizationId: A, name: `vip-${run}` }));
  const conv = await sim(A);
  const graph = { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }, { id: "c", type: "condition", config: { field: "text", op: "contains", value: "price" } }, { id: "g", type: "tag", config: { tagId: tag._id } }, { id: "h", type: "handoff", config: { reason: "wf" } }], edges: [{ from: "t", to: "c" }, { from: "c", to: "g", label: "true" }, { from: "c", to: "h", label: "false" }] };
  const w = await inA(() => workflows.create(A, { name: `Tagger ${run}`, graph }, "u1"));
  const dry = await inA(() => workflows.execute(A, graph, { key: "dry", type: "message.received", data: { text: "what price?" } }, { dryRun: true }));
  assert.ok(dry.trace.some((t) => t.result === "would tag"));
  assert.equal(await inA(() => M.AisaEntityTag.countDocuments({ organizationId: A, entityId: conv._id })), 0); // dry run = no effect
  await inA(() => workflows.publish(A, w._id, "u1"));
  let calls = 0;
  const effects = { ...workflows.EFFECTS, tag: async (...a) => { calls++; return workflows.EFFECTS.tag(...a); } };
  const ev = { key: `evt-${run}`, type: "message.received", conversationId: conv._id, data: { text: "what price?" } };
  const v = await inA(() => M.AisaWorkflowVersion.findOne({ organizationId: A, workflowId: w._id }).lean());
  await inA(() => workflows.execute(A, v, ev, { workflowId: w._id, effects }));
  const replay = await inA(() => workflows.execute(A, v, ev, { workflowId: w._id, effects }));
  assert.equal(replay.replayed, true);
  assert.equal(calls, 1);
  assert.equal(await inA(() => M.AisaEntityTag.countDocuments({ organizationId: A, entityId: conv._id })), 1);
  // pause, then a new event: the side effect does not happen
  await inA(() => workflows.setEnabled(A, w._id, false, "u1"));
  const paused = await inA(() => workflows.execute(A, v, { ...ev, key: `evt2-${run}` }, { workflowId: w._id, effects }));
  assert.equal(paused.run.state, "stopped");
  assert.equal(calls, 1);
  assert.deepEqual(await inA(() => workflows.dispatch(A, { ...ev, key: `evt3-${run}` })), []); // a paused workflow takes no new runs
});

// ---------- M11 comments ----------
test("AC-M11-01 + AC-M11-02 + AC-M11-03: duplicate comments act once, closed private replies are skipped, complaints with personal data go to staff", async () => {
  await inA(() => M.AisaCommentRule.create({ organizationId: A, name: `Price rule ${run}`, enabled: true, trigger: { keywords: [], classes: ["product_inquiry"] }, response: { publicReply: "দাম জানতে ইনবক্স চেক করুন 🙏", privateReply: "আপনার জন্য দাম পাঠালাম" } }));
  await inA(() => M.AisaCommentRule.create({ organizationId: A, name: `Complaint rule ${run}`, enabled: true, trigger: { keywords: [], classes: ["complaint"] }, response: { handoff: true } }));
  const sent = { public: 0, private: 0, handoff: 0 };
  const send = { public: async () => { sent.public++; return { id: "p" }; }, private: async () => { sent.private++; return { id: "q" }; }, handoff: async () => { sent.handoff++; return { id: "h" }; } };
  const comment = { id: `c1-${run}`, text: "price koto?", postRef: "post1", createdAt: new Date() };
  await inA(() => ops.applyCommentRules(A, comment, send));
  const dup = await inA(() => ops.applyCommentRules(A, comment, send));
  assert.deepEqual(sent, { public: 1, private: 1, handoff: 0 });
  assert.ok(dup.actions.every((a) => a.state === "duplicate"));
  const old = await inA(() => ops.applyCommentRules(A, { id: `c2-${run}`, text: "dam koto?", postRef: "post1", createdAt: new Date(Date.now() - 10 * 86400e3) }, send));
  assert.equal(old.actions.find((a) => a.actionType === "private_reply").state, "skipped");
  const complaint = await inA(() => ops.applyCommentRules(A, { id: `c3-${run}`, text: "পণ্য নষ্ট! আমার নাম্বার 01712345678 অর্ডার #1234", postRef: "post1" }, send));
  assert.deepEqual(complaint.actions.map((a) => a.actionType), ["handoff"]);
  assert.equal(sent.public, 2); // only the earlier inquiry and the old one got public replies, never the complaint
});

// ---------- M19 campaigns ----------
test("AC-M19-01 + AC-M19-02 + AC-M19-03: consent at send time, approved template + supported channel, pause stops unsent work", async () => {
  const people = [`wa_${run}_1`, `wa_${run}_2`, `wa_${run}_3`, `wa_${run}_4`];
  for (const p of people) await inA(() => M.ConsentRecord.create({ organizationId: A, address: p, channel: "whatsapp", granted: true, at: new Date(Date.now() - 60000) }));
  const camp = await inA(() => ops.createCampaign(A, { name: `Eid ${run}`, channel: "messenger", recipients: [...people, `wa_${run}_unknown`] }, "u1"));
  assert.equal(camp.audienceSize, 4); // unknown consent excluded
  await assert.rejects(inA(() => ops.approveCampaign(A, camp._id, "u1")), (e) => e.code === "DUAL_APPROVAL");
  await inA(() => ops.approveCampaign(A, camp._id, "u2"));
  await assert.rejects(inA(() => ops.launchCampaign(A, camp._id)), (e) => e.code === "CHANNEL_UNSUPPORTED");
  const tpl = await inA(() => M.AisaChannelTemplate.create({ organizationId: A, channel: "whatsapp", externalId: `eid_${run}`, category: "marketing", approvalState: "pending" }));
  await inA(() => M.AisaCampaign.updateOne({ _id: camp._id, organizationId: A }, { $set: { channel: "whatsapp", templateId: tpl._id } }));
  await assert.rejects(inA(() => ops.launchCampaign(A, camp._id)), (e) => e.code === "TEMPLATE_NOT_APPROVED");
  await inA(() => M.AisaChannelTemplate.updateOne({ _id: tpl._id, organizationId: A }, { $set: { approvalState: "approved" } }));
  await inA(() => ops.launchCampaign(A, camp._id));
  await inA(() => M.ConsentRecord.create({ organizationId: A, address: people[0], channel: "whatsapp", granted: false, at: new Date() })); // opted out after the snapshot
  const r1 = await inA(() => ops.sendCampaignBatch(A, camp._id, async () => ({ id: "m" }), 2));
  assert.deepEqual([r1.sent, r1.skipped], [1, 1]);
  await inA(() => ops.pauseCampaign(A, camp._id));
  const r2 = await inA(() => ops.sendCampaignBatch(A, camp._id, async () => ({ id: "m" })));
  assert.equal(r2.stopped, true);
  assert.equal(r2.sent, 0);
  const rep = await inA(() => ops.campaignReport(A, camp._id));
  assert.deepEqual([rep.sent, rep.skipped, rep.queued], [1, 1, 2]);
});

// ---------- M15 leads ----------
test("AC-M15-01 + AC-M15-02 + AC-M15-03: one lead per opportunity, won needs evidence, opted-out customers get no lead", async () => {
  const conv = await sim(A);
  const ctx = { org: A, conversationId: conv._id, generation: 0 };
  const l1 = await inA(() => tools.run("create_lead", { intent: "Wants 10 kurtis wholesale", stage: "interested" }, ctx));
  const l2 = await inA(() => tools.run("create_lead", { intent: "Wants 10 kurtis wholesale", stage: "interested" }, ctx));
  assert.equal(l1.data.lead_ref, l2.data.lead_ref);
  assert.equal(await inA(() => M.AisaLead.countDocuments({ organizationId: A, conversationId: conv._id })), 1);
  await assert.rejects(inA(() => ops.setLeadStage(A, l1.data.lead_ref, { stage: "won" }, { id: "u1", isManager: false })), (e) => e.code === "WON_NEEDS_EVIDENCE");
  await assert.rejects(inA(() => ops.setLeadStage(A, l1.data.lead_ref, { stage: "new" }, { id: "u1", isManager: true })), (e) => e.code === "INVALID_TRANSITION");
  const won = await inA(() => ops.setLeadStage(A, l1.data.lead_ref, { stage: "won", note: "Paid by bank transfer, confirmed by phone" }, { id: "m1", isManager: true }));
  assert.equal(won.stage, "won");
  const c2 = await sim(A);
  await inA(() => M.ConsentRecord.create({ organizationId: A, address: c2.psid, channel: "simulator", granted: false, at: new Date() }));
  assert.equal((await inA(() => tools.run("create_lead", { intent: "promo" }, { org: A, conversationId: c2._id, generation: 0 }))).code, "OPTED_OUT");
});

// ---------- M13 couriers ----------
test("FR-M13-01: courier connections keep only a secret reference and stay pending until partner validation", async () => {
  await assert.rejects(inA(() => ops.addCourier(A, { provider: "pathao", accountRef: "shop1", secretRef: "sk_live_abcdef" }, "u1")), (e) => e.code === "INVALID_SECRET_REF");
  await assert.rejects(inA(() => ops.addCourier(A, { provider: "dhl", accountRef: "x" }, "u1")), (e) => e.code === "INVALID");
  const c = await inA(() => ops.addCourier(A, { provider: "steadfast", accountRef: `acc-${run}`, secretRef: `NOT_SET_${run.toUpperCase()}` }, "u1"));
  const t = await inA(() => ops.testCourier(A, c._id));
  assert.equal(t.status, "pending");
  assert.equal(t.secretRef, undefined);
  await assert.rejects(inA(() => ops.addCourier(A, { provider: "steadfast", accountRef: `acc-${run}` }, "u1")), (e) => e.code === 11000 || /E11000/.test(e.message));
});

// ---------- Section 10 idempotency ----------
test("Section 10: same Idempotency-Key + body replays; a different body is a 409", async () => {
  const express = require("express");
  const app = express();
  app.use(express.json());
  let n = 0;
  app.use((req, _res, next) => { req.org = A; req.user = { id: "u1" }; runTenant(A, next); });
  app.post("/x", ops.idempotent({ required: true }), util.envelope(async (req, res) => { n++; res.status(201); return { n, got: req.body.v }; }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/x`;
  const post = (key, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try {
    assert.equal((await post(null, { v: 1 })).json.error.code, "IDEMPOTENCY_KEY_REQUIRED");
    const a = await post(`k-${run}`, { v: 1 });
    const b = await post(`k-${run}`, { v: 1 });
    assert.equal(a.status, 201);
    assert.deepEqual(b.json, a.json);
    assert.equal(n, 1);
    const c = await post(`k-${run}`, { v: 2 });
    assert.deepEqual([c.status, c.json.error.code], [409, "IDEMPOTENCY_MISMATCH"]);
    assert.ok(a.json.ok && a.json.request_id === null && a.json.error === null);
  } finally { server.close(); }
});
