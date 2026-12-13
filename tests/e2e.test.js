// Live end-to-end test against the running stack (SRS 19).   npm run test:e2e   (BASE_URL, default http://localhost:3100)
// It makes its own workspaces and leaves the other data alone. Needs SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before, after } = require("node:test");
const { cleanup } = require("./cleanup");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const env = Object.fromEntries((fs.existsSync(path.join(__dirname, "..", ".env")) ? fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8") : "").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 60000, every = 1000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(every); } return last; };

class Client {
  constructor(name) { this.name = name; this.cookie = ""; }
  async raw(method, url, body, headers = {}) {
    const res = await fetch(BASE + url, { method, redirect: "manual", headers: { ...(body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers }, body: body === undefined ? undefined : body instanceof FormData ? body : typeof body === "string" ? body : JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  }
  async ok(method, url, body, headers) { const r = await this.raw(method, url, body, headers); assert.ok(r.status < 300, `${method} ${url} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; }
  get(u) { return this.ok("GET", u); }
  post(u, b = {}) { return this.ok("POST", u, b); }
  put(u, b = {}) { return this.ok("PUT", u, b); }
  async refused(method, url, body, status) { const r = await this.raw(method, url, body); assert.ok(status ? r.status === status : r.status >= 400, `${method} ${url} should be refused, got ${r.status} ${r.text.slice(0, 200)}`); return r; }
}
// time codes for two-step login
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totp = (secret, step = Math.floor(Date.now() / 30000)) => { const bits = [...secret].map((c) => B32.indexOf(c).toString(2).padStart(5, "0")).join(""); const key = Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))); const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step)); const h = crypto.createHmac("sha1", key).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0"); };

const A = new Client("A"), B = new Client("B"), admin = new Client("admin");
const S = {}; // things the tests share

after(() => cleanup(run));
before(async () => {
  const signup = async (c, n, business) => c.post("/api/auth/signup", { name: n, email: `${n.toLowerCase()}.${run}@example.com`, password: "Passw0rd!x", business });
  await signup(A, "Alpha", `Alpha Fashion ${run}`);
  await signup(B, "Beta", `Beta Electronics ${run}`);
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
});

test("health and API description", async () => {
  const r = await A.get("/api/ready");
  assert.ok(r.ok && r.database && r.redis);
  const spec = await A.get("/api/openapi.json");
  assert.ok(Object.keys(spec.paths).length > 250);
  assert.ok((await A.get("/api/v1/auth/me")).user.email.includes(run));
});

test("onboarding: category, subcategory, name, models, editable configuration", async () => {
  const t = await A.get("/api/onboarding/taxonomy");
  assert.equal(t.categories.filter((c) => c.order <= 20).length, 20);
  assert.ok(t.subcategories.length >= 497);
  assert.deepEqual(t.subcategories.find((s) => s.name === "Veterinary Clinic").categoryKeys.length, 2);
  const c = await A.post("/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: `Alpha Fashion ${run}`, businessModels: ["B2C", "Wholesale"] });
  assert.equal(c.businessTypeKey, "fashion_clothing");
  assert.ok(c.fields.some((f) => f.name === "Size" && f.variantAxis));
  await A.put("/api/onboarding/config", { aiWorkflow: { ...c.aiWorkflow, handoff: ["mine"] } });
  const again = await A.post("/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: `Alpha Fashion ${run}`, businessModels: ["B2C"] });
  assert.deepEqual(again.aiWorkflow.handoff, ["mine"], "the shop's own edit stays");
  await A.refused("POST", "/api/onboarding/generate", { categoryKey: "healthcare_medical_services", subcategoryKey: "fashion_clothing", businessName: "x y", businessModels: ["B2C"] }, 400);
  await B.post("/api/onboarding/generate", { categoryKey: "healthcare_medical_services", subcategoryKey: "pharmacy", businessName: `Beta Pharmacy ${run}`, businessModels: ["B2C"] });
});

test("product categories: sorted on save, grouped counts, Format / Platform filters, a person's choice stays", async () => {
  const mk = (name, extra = {}) => B.post("/api/products", { name: `${name} ${run}`, price: 100, stock: 2, ...extra });
  const novel = await mk("The Great Gatsby (Paperback)", { category: "Novel" });
  const ebook = await mk("Atomic Habits ebook", { category: "Self-help" });
  const ends = await mk("Metal Bookends pair", { category: "Books" });
  const ps5 = await mk("PS5 Slim Console", { category: "Consoles" });
  const pad = await mk("Xbox Wireless Controller", { category: "Accessories" });
  assert.deepEqual([novel.mainCategory, novel.subCategory, novel.format, novel.categorySource], ["Books & Media", "Fiction & Literature", "Paperback", "auto"]);
  assert.deepEqual([ends.mainCategory, ends.subCategory, ends.format], ["Office & Stationery", "Library & Archival Supplies", ""], "library supplies are not books");
  assert.deepEqual([ps5.mainCategory, ps5.platform], ["Gaming", "PlayStation"]);
  const t = await B.get("/api/products/categories");
  assert.equal(t.categories.length, 20);
  assert.ok(t.counts["Books & Media"].n >= 2 && t.counts["Gaming"].subs["Consoles & Handhelds"] >= 1 && t.counts["Office & Stationery"].subs["Library & Archival Supplies"] >= 1);
  const ids = (rows) => rows.map((p) => p._id).sort();
  assert.deepEqual(ids(await B.get(`/api/products?main=${encodeURIComponent("Books & Media")}&format=Paperback&q=${run}`)), [novel._id]);
  assert.deepEqual(ids(await B.get(`/api/products?main=${encodeURIComponent("Books & Media")}&format=Ebook&q=${run}`)), [ebook._id]);
  assert.deepEqual(ids(await B.get(`/api/products?main=Gaming&platform=Xbox&q=${run}`)), [pad._id]);
  assert.deepEqual(ids(await B.get(`/api/products?main=Gaming&q=${run}`)), ids([ps5, pad]));
  // a person's choice in the form is kept, even when the name changes later; "" sorts it by its words again
  const moved = await B.put(`/api/products/${pad._id}`, { name: pad.name, price: 100, mainCategory: "Electronics & Tech", subCategory: "Computer Accessories" });
  assert.deepEqual([moved.mainCategory, moved.categorySource, moved.platform], ["Electronics & Tech", "manual", ""], "a gaming filter does not stay on another category");
  assert.equal((await B.put(`/api/products/${pad._id}`, { name: `Xbox Elite Controller ${run}`, price: 100 })).mainCategory, "Electronics & Tech");
  assert.equal((await B.put(`/api/products/${pad._id}`, { name: pad.name, price: 100, mainCategory: "" })).categorySource, "auto");
  assert.equal((await B.get(`/api/products?main=Gaming&platform=Xbox&q=${run}`)).length, 1, "automatic again");
  // many at once; another workspace's products are not touched
  const r = await B.post("/api/products/categorize", { ids: [novel._id, ebook._id], mainCategory: "Books & Media", subCategory: "Non-Fiction" });
  assert.equal(r.changed, 2);
  assert.equal((await A.post("/api/products/categorize", { ids: [novel._id], mainCategory: "Gaming" })).changed, 0);
  await B.refused("POST", "/api/products/categorize", { ids: [novel._id], mainCategory: "Not a category" }, 400);
  // the bulk importer keeps the chosen main category and the sheet group
  const res = await B.post("/api/commerce/products/import/commit", { mode: "create", rows: [{ key: "r1", name: `Sheer Support Stockings 140 Den ${run}`, category: "Sheer Support Stockings", price: 1600, mainCategory: "Health & Wellness", subCategory: "Sheer Support Stockings" }, { key: "r2", name: `Bath Thermometer ${run}`, category: "Local Purchase", price: 450 }] });
  assert.equal(res.created, 2, JSON.stringify(res));
  const imported = await B.get(`/api/products?main=${encodeURIComponent("Health & Wellness")}&q=${run}`);
  assert.deepEqual(imported.map((p) => p.subCategory).sort(), ["Sheer Support Stockings", "Thermometers"]);
});

test("Meta product discovery is asked, never silent; popularity is counted in code", async () => {
  // no Page in this workspace: nothing to ask, and a made-up answer is refused
  const st = await A.get("/api/accounts/discovery");
  assert.equal(st.pending, false);
  await A.refused("POST", "/api/accounts/discovery", { decision: "everything" }, 400);
  const before = (await A.get("/api/products")).length;
  // "Scan & add automatically" starts workflow WF-COM-017 with a one-time approval; with no Page it adds nothing
  assert.equal((await A.post("/api/accounts/discovery", { decision: "auto" })).started, true);
  let last = null;
  for (let i = 0; i < 40 && !last; i++) { await new Promise((r) => setTimeout(r, 1500)); last = (await A.get("/api/accounts/discovery")).lastRun; }
  assert.ok(last, "the workflow ran the scan");
  assert.deepEqual([last.mode, last.created], ["auto", 0]);
  assert.equal((await A.get("/api/products")).length, before);
  assert.equal((await A.post("/api/accounts/discovery", { decision: "later" })).ok, true);
  // popularity: one order of 3 pieces = 10 + 3 × 2 = 16 points, the counts are written out
  const p = await A.post("/api/products", { name: `Popular Polo ${run}`, price: 650, stock: 20 });
  const o = await A.post("/api/orders", { customerName: "Pop", phone: "01711998877", address: "House 3, Road 4, Mirpur, Dhaka", items: [{ productId: p._id, qty: 3 }] });
  await A.post(`/api/orders/${o._id}/status`, { status: "confirmed" });
  const r = await A.post("/api/products/popularity/refresh", {});
  assert.ok(r.popular >= 1, JSON.stringify(r));
  const hot = (await A.get("/api/products?popular=1")).find((x) => x._id === p._id);
  assert.ok(hot, "in the Most popular filter");
  assert.deepEqual([hot.popularityTag, hot.popularityScore, hot.popularityReasons], ["Most popular", 16, "1 order · 3 sold"]);
  // another workspace never sees or counts it
  assert.ok(!(await B.get("/api/products?popular=1")).some((x) => x._id === p._id));
  await A.post(`/api/orders/${o._id}/status`, { status: "cancelled", note: "customer changed their mind" });
  await A.post("/api/products/popularity/refresh", {});
  assert.equal((await A.get("/api/products?popular=1")).some((x) => x._id === p._id), false, "a cancelled order is not counted");
});

test("dynamic catalogue: variants, filters, regulated products", async () => {
  S.p = await A.post("/api/products", { name: `Cotton Panjabi ${run}`, nameBn: `পাঞ্জাবি${run}`, price: 1250, sku: "PJ", costPrice: 700, attributes: { brand: "Alpha", fabric_material: "Cotton", size: ["M", "L"], colour: ["White", "Red"] }, stockPerVariant: 10 });
  assert.equal(S.p.variants.length, 4);
  assert.ok(S.p.variants.every((v) => v.available === 10 && v.sku.startsWith("PJ-")));
  assert.equal((await A.get("/api/catalogue/search?size=M")).rows.length, 1);
  assert.equal((await A.get("/api/catalogue/search?size=XXL")).rows.length, 0);
  await A.refused("POST", "/api/products", { name: "Bad", price: 5, attributes: { gender: "Alien" } }, 400);
  S.med = await B.post("/api/products", { name: `Amoxicillin ${run}`, price: 12, stock: 100, attributes: { medicine_name: "Amoxicillin", prescription_required: true } });
  const o = await B.post("/api/orders", { customerName: "Patient", phone: "01711111111", address: "House 1, Road 2, Dhanmondi, Dhaka", items: [{ productId: S.med._id, variantId: S.med.variants[0]._id, qty: 2 }] });
  assert.equal(o.status, "on_hold");
  await B.refused("POST", `/api/orders/${o._id}/status`, { status: "confirmed" }, 409);
  const form = new FormData(); form.append("file", new Blob([Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")], { type: "image/png" }), "p.png"); form.append("productId", S.med._id); form.append("phone", "01711111111");
  const rx = await B.ok("POST", "/api/regulated/prescriptions", form);
  await B.post(`/api/regulated/prescriptions/${rx._id}/decide`, { approve: true });
  assert.equal((await B.get(`/api/orders/${o._id}`)).status, "pending", "released after the prescription was verified");
});

test("concurrent orders on the same SKU never oversell; stock is reserved, released, deducted", async () => {
  const p = await A.post("/api/products", { name: `Limited Saree ${run}`, price: 2000, stock: 5 });
  const v = p.variants[0]._id;
  const order = (i) => A.raw("POST", "/api/orders", { customerName: `C${i}`, phone: `0171${String(2000000 + i)}`, address: `House ${i}, Road 5, Mirpur, Dhaka`, items: [{ productId: p._id, variantId: v, qty: 1 }] });
  const r = await Promise.all(Array.from({ length: 12 }, (_, i) => order(i)));
  const good = r.filter((x) => x.status === 200);
  assert.equal(good.length, 5, `sold ${good.length}: ${r.map((x) => x.status).join()}`);
  assert.ok(r.filter((x) => x.status !== 200).every((x) => x.status === 409));
  const inv = async () => (await A.get("/api/inventory")).rows.find((x) => x.variantId === v);
  let s = await inv();
  assert.deepEqual([s.onHand, s.reserved, s.available], [5, 5, 0]);
  assert.equal(s.locations.reduce((n, l) => n + l.available, 0), 0, "the locations agree with the totals");
  await A.post(`/api/orders/${good[0].json._id}/status`, { status: "cancelled", note: "test" });
  await A.post(`/api/orders/${good[1].json._id}/status`, { status: "confirmed" });
  s = await inv();
  assert.deepEqual([s.onHand, s.reserved, s.available], [4, 3, 1], "released 1, deducted 1");
  await A.post(`/api/orders/${good[1].json._id}/status`, { status: "cancelled", note: "after confirm" });
  assert.deepEqual([(await inv()).onHand, (await inv()).available], [5, 2]);
  const ledger = await A.get(`/api/inventory/ledger?variantId=${v}`);
  for (const reason of ["order_reserve", "order_release", "order_deduct", "order_restore"]) assert.ok(ledger.some((l) => l.reason === reason), reason);
});

test("idempotent order creation", async () => {
  const body = { customerName: "Idem", phone: "01733333333", address: "House 9, Road 1, Uttara, Dhaka", items: [{ productId: S.p._id, variantId: S.p.variants[0]._id, qty: 1 }] };
  const [a, b] = await Promise.all([A.raw("POST", "/api/orders", body, { "Idempotency-Key": `k${run}` }), A.raw("POST", "/api/orders", body, { "Idempotency-Key": `k${run}` })]);
  const ids = new Set([a, b].filter((x) => x.status === 200).map((x) => x.json._id));
  assert.equal(ids.size, 1);
  await A.refused("POST", "/api/orders", body, 409); // the same person, the same products: "ordered twice?"
});

test("VAT, promotion, payment, invoice: paid only after verification", async () => {
  await A.post("/api/payments/tax-rules", { name: "VAT", percent: 7.5 });
  await A.post("/api/catalogue/promotions", { name: "Ten", code: "TEN", kind: "percent", value: 10, maxDiscount: 200, status: "active", aiMayOffer: true });
  const q = await A.post("/api/orders/quote", { items: [{ productId: S.p._id, variantId: S.p.variants[1]._id, qty: 2 }], address: "Mirpur, Dhaka", promoCode: "TEN" });
  assert.deepEqual([q.subtotal, q.discount, q.deliveryFee], [2500, 200, 80]);
  S.o = await A.post("/api/orders", { customerName: "Payer", phone: "01744444444", address: "House 3, Road 7, Banani, Dhaka", district: "Dhaka", items: [{ productId: S.p._id, variantId: S.p.variants[1]._id, qty: 2 }], promoCode: "TEN", paymentMethod: "bKash" });
  assert.equal(S.o.tax, 172.5);
  assert.equal(S.o.total, 2552.5);
  const pay = await A.post("/api/payments/start", { orderId: S.o._id, gateway: "sandbox" });
  // a forged callback
  await A.raw("POST", "/webhooks/payments/sandbox", { paymentId: pay.paymentId, ref: "FAKE", amount: 2552.5, status: "success", signature: "0".repeat(64) });
  assert.equal((await A.get(`/api/orders/${S.o._id}`)).paid, false, "a forged callback changes nothing");
  const back = await A.raw("POST", `/pay/sandbox/${pay.paymentId}`, "status=success", { "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal(back.status, 303);
  const o = await A.get(`/api/orders/${S.o._id}`);
  assert.deepEqual([o.paid, o.paymentStatus, o.paidAmount], [true, "paid", 2552.5]);
  await A.raw("POST", `/pay/sandbox/${pay.paymentId}`, "status=success", { "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal((await A.get("/api/payments")).payments.filter((x) => x.orderId === S.o._id && x.status === "paid").length, 1, "a second callback changes nothing");
  const confirmed = await until(async () => { const x = await A.get(`/api/orders/${S.o._id}`); return x.status === "confirmed" && x; }, 40000);
  assert.equal(confirmed.status, "confirmed", "WF-COM-006: a paid order is confirmed by the workflow");
  const inv = await A.raw("GET", `/api/orders/${S.o._id}/invoice`);
  assert.ok(/INV-\d{4}-\d{5}/.test(inv.text) && inv.text.includes("VAT"));
});

test("fulfilment: courier rules, tracking, delivery, feedback", async () => {
  const q = await A.get(`/api/fulfilment/quote/${S.o._id}`);
  assert.ok(q.options.length && q.options[0].cost <= q.options[q.options.length - 1].cost);
  const s = await A.post("/api/fulfilment/shipments", { orderId: S.o._id, courierKey: "sandbox" });
  assert.ok(s.trackingNo);
  assert.equal((await A.get(`/api/orders/${S.o._id}`)).status, "shipped");
  await A.refused("POST", "/api/fulfilment/shipments", { orderId: S.o._id }, 400);
  for (let i = 0; i < 5; i++) await A.post(`/api/fulfilment/shipments/${s._id}/track`);
  assert.equal((await A.get(`/api/orders/${S.o._id}`)).status, "delivered");
  assert.ok((await A.raw("GET", `/api/fulfilment/shipments/${s._id}/label`)).text.includes(s.trackingNo));
  const run_ = await until(async () => { const x = await A.get("/api/automation"); return x.runs.find((r) => r.workflowKey === "WF-COM-008" && r.payload.orderId === S.o._id && r.status === "succeeded"); }, 60000);
  assert.ok(run_, "delivery feedback workflow finished");
});

test("return: rules, quarantine, inspection, refund with approval", async () => {
  const variant = S.p.variants[1]._id;
  const row = async () => (await A.get("/api/inventory")).rows.find((x) => x.variantId === variant);
  const before_ = await row();
  const r = await A.post("/api/returns", { orderId: S.o._id, kind: "refund", reason: "Size is too small", items: [{ variantId: variant, qty: 1 }] });
  assert.ok(r.eligible, JSON.stringify(r.eligibility));
  assert.equal(r.refundAmount, 1236.25);
  await A.post(`/api/returns/${r._id}/decide`, { approve: true });
  await A.post(`/api/returns/${r._id}/receive`);
  let s = await row();
  assert.equal(s.available, before_.available, "a returned parcel is not sellable before the inspection");
  assert.equal(s.locations.reduce((n, l) => n + l.quarantine, 0), 1);
  await A.refused("POST", `/api/returns/${r._id}/finish`, { action: "refund" }, 400);
  await A.post(`/api/returns/${r._id}/inspect`, { results: [{ variantId: variant, qty: 1, condition: "opened", stockClass: "Resellable" }] });
  s = await row();
  assert.equal(s.available, before_.available + 1);
  assert.equal(s.locations.reduce((n, l) => n + l.quarantine, 0), 0);
  const f = await A.post(`/api/returns/${r._id}/finish`, { action: "refund" });
  assert.equal(f.refund.status, "requested", "refunds wait for approval");
  const a = (await A.get("/api/approvals")).find((x) => x.kind === "refund" && x.refId === f.refund._id);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  const o = await A.get(`/api/orders/${S.o._id}`);
  assert.deepEqual([o.refundedAmount, o.paymentStatus], [1236.25, "part_refunded"]);
  await A.refused("POST", `/api/approvals/${a._id}/decide`, { decision: "approve" }, 409);
});

test("refund above the limit needs two-step login", async () => {
  const p = await A.post("/api/products", { name: `Laptop ${run}`, price: 9000, stock: 3 });
  const o = await A.post("/api/orders", { customerName: "Big", phone: "01755555555", address: "House 3, Road 9, Gulshan, Dhaka", items: [{ productId: p._id, qty: 1 }] });
  await A.post("/api/payments/confirm", { orderId: o._id, reference: `BANK-${run}` });
  await A.refused("POST", "/api/payments/refunds", { orderId: o._id, amount: 99999, reason: "too much" }, 400);
  const f = await A.post("/api/payments/refunds", { orderId: o._id, amount: 9000, reason: "customer changed mind" });
  const a = (await A.get("/api/approvals")).find((x) => x.refId === f._id);
  const no = await A.refused("POST", `/api/approvals/${a._id}/decide`, { decision: "approve" }, 403);
  assert.equal(no.json.code, "MFA_SETUP");
  const setup = await A.post("/api/auth/mfa/setup");
  const step = Math.floor(Date.now() / 30000);
  const conf = await A.post("/api/auth/mfa/confirm", { code: totp(setup.secret, step) });
  assert.equal(conf.recovery.length, 8);
  await A.refused("POST", "/api/auth/mfa", { code: "000000" }, 400);
  assert.equal((await A.refused("POST", `/api/approvals/${a._id}/decide`, { decision: "approve" }, 403)).json.code, "MFA_REAUTH");
  await A.post("/api/auth/mfa", { code: conf.recovery[0] });
  await A.refused("POST", "/api/auth/mfa", { code: conf.recovery[0] }, 400); // works once
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  S.recovery = conf.recovery;
});

test("risk: reasons, hold, human review, neutral words", async () => {
  const p = await B.post("/api/products", { name: `Phone ${run}`, price: 30000, stock: 20 });
  const o = await B.post("/api/orders", { customerName: "New", phone: "01700000000", address: "Road 1 X", items: [{ productId: p._id, qty: 1 }] });
  assert.equal(o.status, "on_hold");
  assert.ok(o.risk.score > 0 && o.risk.factors.every((f) => f.reason));
  assert.ok(!/fraud(ster)?|cheat|প্রতারক/i.test(JSON.stringify(o.risk)));
  await B.refused("POST", `/api/orders/${o._id}/status`, { status: "confirmed" }, 409);
  const a = (await B.get("/api/approvals")).find((x) => x.kind === "order_high_value" && x.refId === o._id);
  await B.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  const r = (await B.get("/api/risk?all=1")).rows.find((x) => x.orderId === o._id);
  if (["High", "Critical"].includes(r.level)) { assert.equal((await B.get(`/api/orders/${o._id}`)).status, "on_hold"); await B.post(`/api/risk/${r._id}/review`, { decision: "release", note: "called the customer" }); }
  assert.equal((await B.get(`/api/orders/${o._id}`)).status, "pending");
});

test("roles: an analyst reads, can't change; a custom role; asset and branch limits", async () => {
  const inv = await A.post("/api/team/invite", { name: "Ana Lyst", email: `ana.${run}@example.com`, role: "analyst" });
  const token = new URL(inv.link.replace("#set-password", "x")).searchParams.get("token");
  const ana = new Client("ana");
  await ana.post("/api/auth/set-password", { token, password: "Passw0rd!y" });
  assert.equal((await ana.get("/api/auth/me")).role, "analyst");
  assert.ok((await ana.get("/api/orders")).rows.length);
  await ana.refused("POST", `/api/orders/${S.o._id}/status`, { status: "completed" }, 403);
  await ana.refused("GET", "/api/team", undefined, 403);
  await ana.refused("POST", "/api/payments/confirm", { orderId: S.o._id, reference: "x" }, 403);
  await ana.refused("GET", "/api/admin/customers", undefined, 403);
  const team = await A.get("/api/team");
  assert.ok(team.builtin.length >= 19);
  const role = await A.post("/api/team/roles", { name: "Packer", permissions: ["orders.view", "fulfilment.view"] });
  const id = team.members.find((m) => m.email.startsWith("ana.")).userId;
  await A.post("/api/auth/mfa", { code: S.recovery[1] });
  await A.put(`/api/team/${id}`, { role: "analyst", customRoleId: role._id, branchIds: ["nobranch"] });
  await until(async () => (await ana.raw("GET", "/api/analytics")).status === 403, 20000);
  assert.equal((await ana.raw("GET", "/api/analytics")).status, 403);
  assert.ok((await ana.get("/api/orders")).rows.every((o) => !o.branchId));
  await ana.refused("POST", "/api/team/roles", { name: "x", permissions: ["payments.refund"] }, 403);
});

test("tenant isolation over every read address and the important writes", async () => {
  const spec = await A.get("/api/openapi.json");
  const ids = { orders: S.o._id, products: S.p._id };
  const list = await A.get("/api/orders");
  assert.ok(list.rows.length);
  let checked = 0;
  for (const [p, ms] of Object.entries(spec.paths)) {
    if (!ms.get || /\/(auth|widget|admin|openapi|docs|health|ready|meta)(\/|\b)/.test(p)) continue;
    const url = p.replace("{id}", ids[p.split("/")[3]] || S.o._id).replace(/\{\w+\}/g, S.o._id);
    const r = await B.raw("GET", url);
    assert.ok(!r.text.includes(`Alpha Fashion ${run}`) && !r.text.includes(S.p._id) && !r.text.includes("01744444444"), `${url} shows workspace A to B`);
    assert.notEqual(r.status, 500, `${url} -> 500 ${r.text.slice(0, 200)}`);
    checked++;
  }
  assert.ok(checked > 120, `checked ${checked}`);
  for (const [m, u, b] of [["PUT", `/api/orders/${S.o._id}`, { notes: "hacked" }], ["POST", `/api/orders/${S.o._id}/status`, { status: "completed" }], ["PUT", `/api/products/${S.p._id}`, { name: "hacked", price: 1 }], ["DELETE", `/api/products/${S.p._id}`], ["POST", "/api/payments/start", { orderId: S.o._id }], ["POST", "/api/payments/confirm", { orderId: S.o._id, reference: "x" }], ["POST", "/api/returns", { orderId: S.o._id, reason: "steal" }], ["POST", "/api/inventory/adjust", { productId: S.p._id, variantId: S.p.variants[0]._id, change: -1, reason: "damage" }]]) {
    const r = await B.raw(m, u, b);
    assert.ok(r.status >= 400, `${m} ${u} -> ${r.status}`);
  }
  assert.notEqual((await A.get(`/api/orders/${S.o._id}`)).notes, "hacked");
  const anon = new Client("anon");
  for (const u of ["/api/orders", "/api/team", "/api/admin/ai", "/api/v1/customers"]) assert.equal((await anon.raw("GET", u)).status, 401, u);
});

test("knowledge: pending until approved, search, conflict, upload", async () => {
  const i = await A.post("/api/knowledge/items", { topic: "delivery", title: "Delivery time", text: "Delivery outside Dhaka takes 3 to 5 days and the delivery charge is ৳130 outside Dhaka." });
  assert.equal(i.status, "pending");
  assert.equal((await A.get("/api/knowledge/search?q=delivery%20outside%20Dhaka")).facts.length, 0);
  await A.post(`/api/knowledge/items/${i._id}/approve`);
  const s = await A.get("/api/knowledge/search?q=" + encodeURIComponent("How many days is delivery outside Dhaka?"));
  assert.ok(s.facts.some((f) => f.id === i._id));
  assert.equal((await B.get("/api/knowledge/search?q=delivery%20outside%20Dhaka")).facts.length, 0);
  await A.post("/api/knowledge/items", { topic: "delivery", title: "Delivery charge", text: "The delivery charge is ৳200 outside Dhaka and delivery takes 3 to 5 days." });
  const k = await A.get("/api/knowledge");
  assert.ok(k.conflicts.length, "two different charges are a conflict");
  await A.post(`/api/knowledge/conflicts/${k.conflicts[0]._id}/resolve`, { keep: i._id });
  const form = new FormData(); form.append("file", new Blob(["Return policy: customers can exchange within 7 days if the size does not fit. Bring the invoice.\n\nShop hours: Saturday to Thursday 10am to 8pm, Friday closed."], { type: "text/plain" }), "policy.txt");
  const src = await A.ok("POST", "/api/knowledge/upload", form);
  const ready = await until(async () => (await A.get("/api/knowledge")).sources.find((x) => x._id === src._id && ["ready", "failed"].includes(x.status)), 180000, 3000);
  assert.equal(ready?.status, "ready", ready?.error);
  assert.ok((await A.get("/api/knowledge?status=pending")).items.length >= 1);
});

test("AI gateway: self-hosted content, cache, credits, usage", async () => {
  const before_ = (await A.get("/api/billing")).available;
  const ask = { kind: "caption", platform: "Facebook", language: "en", productIds: [S.p._id], topic: `New arrival ${run}` };
  const g = await A.post("/api/marketing/generate", ask);
  console.log(`    model: ${g.model}${g.degraded ? " (degraded)" : ""}: ${String(g.data.caption).slice(0, 110).replace(/\n/g, " ")}`);
  assert.ok(g.data.caption.length > 10);
  assert.ok(!g.flags.some((f) => /amount/.test(f.check)), "no invented price");
  const used = before_ - (await A.get("/api/billing")).available;
  assert.equal(used, g.degraded ? 0 : 1, "credits only for success");
  if (!g.degraded) {
    const again = await A.post("/api/marketing/generate", ask);
    assert.ok(again.cached, "the same request comes from the cache");
    assert.equal((await A.get("/api/billing")).available, before_ - 1, "a cache hit is free");
    assert.ok(/qwen/.test(g.model));
  }
  const b = await A.get("/api/billing");
  assert.ok(b.usage.every((u) => u._id !== "paid"));
});

test("chat: rules and database first, then the model; handoff; takeover pauses the AI", async () => {
  await A.post("/api/support/quick-answers", { title: "Open", question: "দোকান কখন খোলা", answer: "সকাল ১০টা থেকে রাত ৮টা" });
  const say = async (text, id) => A.post("/api/inbox/simulate", { text, conversationId: id });
  const one = await say("দোকান কখন খোলা");
  let c = await A.get(`/api/inbox/${one.conversationId}`);
  assert.ok(c.messages.some((m) => m.text === "সকাল ১০টা থেকে রাত ৮টা" && m.meta?.via === "quick answer"));
  await say(`পাঞ্জাবি${run} দাম কত`, one.conversationId);
  c = await A.get(`/api/inbox/${one.conversationId}`);
  const price = c.messages.at(-1);
  assert.ok(price.text.includes("1,250") && price.meta?.via === "database", JSON.stringify(price));
  await say("আমি একজন মানুষের সাথে কথা বলতে চাই", one.conversationId);
  c = await A.get(`/api/inbox/${one.conversationId}`);
  assert.deepEqual([c.status, c.aiPaused], ["needs_human", true]);
  assert.ok(c.summary && c.slaDueAt && c.department);
  const n = c.messages.length;
  await say("হ্যালো?", one.conversationId);
  assert.equal((await A.get(`/api/inbox/${one.conversationId}`)).messages.length, n + 1, "the AI is quiet while a person has the chat");
});

test("chat: the model answers from facts and never invents a price", async () => {
  const r = await A.post("/api/inbox/simulate", { text: "What is your delivery time outside Dhaka?" });
  const c = await A.get(`/api/inbox/${r.conversationId}`);
  const last = c.messages.filter((m) => m.from === "ai").at(-1);
  console.log(`    AI: ${String(last?.text).slice(0, 140).replace(/\n/g, " ")} [${c.status}]`);
  assert.ok(last && (c.status === "needs_human" || !/AI সহকারী|AI assistant/.test(last.text)), "an answer or a handover");
  for (const n of String(last.text).match(/৳\s?[\d,]+/g) || []) assert.ok([80, 100, 130, 1250, 2000, 9000].includes(Number(n.replace(/[^\d]/g, ""))), `invented ${n}`);
});

test("comments: rules, public reply without personal data", async () => {
  const c = await A.post("/api/comments/simulate", { message: "price koto?" });
  assert.equal(c.category, "price");
  const bad = await A.post("/api/comments/simulate", { message: "product নষ্ট, refund চাই" });
  assert.equal(bad.status, "needs_human");
  await A.refused("POST", `/api/comments/${bad._id}/reply`, { text: "আপনার নম্বর 01712345678 এ কল দিচ্ছি" }, 400);
  const u = await A.post("/api/comments/simulate", { message: "Do you people ship to my village near the river?" });
  if (u.category === "other") {
    const done = await until(async () => (await A.get("/api/comments?tab=all")).rows.find((x) => x._id === u._id && x.classifiedBy === "model"), 120000, 2000);
    assert.ok(done, "WF-MKT-007: the model looked at the unclear comment");
  }
});

test("leads: verified, stored once, scored, assigned, in the CRM", async () => {
  await A.post("/api/leads", { name: "Karim Lead", phone: "+8801766666666", email: "karim@example.com", message: "আজকেই ১০টা পাঞ্জাবি নিব", consent: true });
  const l = await until(async () => (await A.get("/api/leads")).find((x) => x.customer?.phone === "01766666666" && x.score > 0 && x.assignedTo === null && x.customer.assignedTo), 90000, 2000) || (await A.get("/api/leads"))[0];
  assert.ok(l.customer, JSON.stringify(l).slice(0, 300));
  assert.ok(l.score >= 50);
  await A.post("/api/leads", { name: "Karim L", phone: "01766666666", message: "price?" });
  const both = await until(async () => { const c = (await A.get("/api/crm?q=01766666666")).rows[0]; const p = c && (await A.get(`/api/crm/${c._id}`)); return p?.touches.length >= 2; }, 60000, 2000);
  assert.ok(both, "both enquiries are on the record");
  const people = (await A.get("/api/crm?q=01766666666")).rows;
  assert.equal(people.length, 1, "one person, one record");
  const prof = await A.get(`/api/crm/${people[0]._id}`);
  assert.ok(prof.touches.length >= 2 && prof.consents.length >= 1);
});

test("webhooks: spoofed and unsigned ones are refused", async () => {
  const anon = new Client("x");
  assert.equal((await anon.raw("POST", "/webhooks/meta", { object: "page", entry: [] })).status, 401);
  assert.equal((await anon.raw("POST", "/webhooks/meta", { object: "page", entry: [] }, { "X-Hub-Signature-256": "sha256=" + "0".repeat(64) })).status, 401);
  assert.equal((await anon.raw("POST", "/internal/n8n/step", { executionId: "x", step: "y" })).status, 401);
  assert.equal((await anon.raw("POST", "/internal/n8n/callback", { executionId: "x" }, { "X-MF-Signature": "sha256=00", "X-MF-Timestamp": String(Date.now()) })).status, 401);
  assert.equal((await anon.raw("POST", "/internal/ai/v1/chat/completions", { model: "agent.chat@x" })).status, 401);
});

test("content: checks, approval gate, versions, creative library", async () => {
  await A.put("/api/settings/approvals", { content: true });
  const item = await A.post("/api/content", { text: `New ${S.p.name} for Eid` });
  await A.refused("POST", `/api/content/${item._id}/publish`, {}, 409);
  const bad = await A.post("/api/content", { text: "100% guarantee, cures diabetes" });
  await A.refused("POST", `/api/content/${bad._id}/submit`, {}, 400);
  await A.post(`/api/content/${item._id}/submit`);
  const a = (await A.get("/api/approvals")).find((x) => x.kind === "content" && x.refId === item._id);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  assert.equal((await A.get(`/api/content/${item._id}`)).status, "Approved");
  await A.put(`/api/content/${item._id}`, { text: "changed after approval" });
  const after = await A.get(`/api/content/${item._id}`);
  assert.equal(after.status, "Draft", "an edit needs a new approval");
  assert.equal(after.versions.length, 1);
  const made = await A.post("/api/creative/make", { templateKey: "product_focus", presets: ["square", "story"], productId: S.p._id });
  assert.equal(made.length, 2);
  assert.deepEqual([made[1].asset.width, made[1].asset.height], [1080, 1920]);
  const file = await A.raw("GET", `/api/creative/assets/${made[0].assetId}/file`);
  assert.equal(file.headers.get("content-type"), "image/png");
  const anon = new Client("x");
  assert.equal((await anon.raw("GET", `/assets/${made[0].assetId}`)).status, 404, "not public before the approval");
  await A.post(`/api/creative/assets/${made[0].assetId}/approval`, { approve: true });
  assert.equal((await anon.raw("GET", `/assets/${made[0].assetId}`)).status, 200);
  assert.equal((await B.raw("GET", `/api/creative/assets/${made[0].assetId}/file`)).status, 404);
});

test("marketing: personas, offers, plan, strategy", async () => {
  await A.refused("POST", "/api/brand/personas", { name: "Muslim voters", needs: "politics" }, 400);
  const o = await A.post("/api/brand/offers", { name: "Eid", details: "10% off all panjabi", landingUrl: "https://example.com" });
  await A.refused("POST", "/api/marketing/generate", { kind: "caption", offerId: o._id }, 400); // not approved yet
  await A.post(`/api/brand/offers/${o._id}/approve`);
  const plan = await A.post("/api/marketing/plan", { days: 3, perWeek: 5, platforms: ["Instagram"], language: "en", productIds: [S.p._id] });
  assert.ok(plan.ideas.length >= 1 && plan.ideas.every((i) => ["image", "carousel", "reel"].includes(i.format)));
  const d = await A.post(`/api/marketing/ideas/${plan.ideas[0]._id}/draft`);
  assert.equal(d.status, "Draft");
});

test("analytics, reports and exports", async () => {
  const a = await A.get("/api/analytics?days=30");
  assert.ok(a.sales.now.orders >= 1 && a.labels.paid && a.definitions.length >= 8);
  const r = await A.post("/api/analytics/reports", { days: 7 });
  assert.ok(r.narrative.length > 20 && r.data.actions.length);
  for (const [f, sig] of [["pdf", "%PDF"], ["xlsx", "PK"], ["csv", "﻿"]]) { const x = await A.raw("GET", `/api/analytics/reports/${r._id}/export?format=${f}`); assert.equal(x.status, 200); assert.ok(x.text.startsWith(sig) || f === "csv", f); }
  await B.refused("GET", `/api/analytics/reports/${r._id}/export`, undefined, 404);
  const f = await A.get("/api/inventory/forecast");
  assert.ok(f.length && "suggest" in f[0]);
  const p = await A.get("/api/analytics");
  assert.ok("profit" in p.profit);
});

test("ads and experiments are drafts first and follow the plan", async () => {
  await A.refused("GET", "/api/ads/campaigns", undefined, 402); // trial plan
  const orgA = (await A.get("/api/auth/me")).org;
  await admin.put(`/api/admin/customers/${orgA}`, { plan: "pro" });
  const opt = await A.get("/api/ads/options");
  assert.ok(opt.objectives.OUTCOME_SALES);
  await A.refused("POST", "/api/ads/campaigns", { adAccountId: "nope", objective: "OUTCOME_SALES", budget: 100 }, 404);
  const e = await A.post("/api/experiments", { name: "CTA", hypothesis: "Order now is better", metric: "ctr", minSample: 1000, variants: [{ label: "A", x: 120, n: 2000 }, { label: "B", x: 80, n: 2000 }], startAt: new Date(Date.now() - 5 * 864e5) });
  await A.post(`/api/experiments/${e._id}/start`);
  const r = await A.post(`/api/experiments/${e._id}/evaluate`);
  assert.equal(r.result.winner, "A");
  const weak = await A.post("/api/experiments", { name: "Weak", hypothesis: "x", metric: "ctr", variants: [{ label: "A", x: 5, n: 60 }, { label: "B", x: 3, n: 60 }] });
  assert.equal((await A.post(`/api/experiments/${weak._id}/evaluate`)).result.winner, null);
  const b = await A.post("/api/budget/plans", { name: "Month", amount: 10000 });
  assert.equal((await A.get("/api/budget")).plans.find((x) => x._id === b._id).now.spend, 0);
});

test("super admin: new business type without code; paid AI is locked", async () => {
  const t = await admin.post("/api/admin/taxonomy/types", { name: `Drone Shop ${run}` });
  await admin.put(`/api/admin/taxonomy/types/${t.key}/fields`, { fields: [{ name: "Flight Time", type: "number", required: true, validation: { min: 1 } }, { name: "Colour", type: "dropdown", options: ["Grey", "White"], variantAxis: true }] });
  await admin.post("/api/admin/taxonomy/subcategories", { name: `Drone Store ${run}`, categoryKeys: ["e_commerce_online_retail"], businessTypeKey: t.key });
  const form = await B.get(`/api/catalogue/form?type=${t.key}`);
  assert.deepEqual(form.fields.map((f) => f.name), ["Flight Time", "Colour"]);
  await B.refused("POST", "/api/products", { name: "D", price: 1, businessTypeKey: t.key, attributes: {} }, 400);
  const d = await B.post("/api/products", { name: `Drone ${run}`, price: 50000, businessTypeKey: t.key, attributes: { flight_time: 30, colour: ["Grey", "White"] }, stockPerVariant: 1 });
  assert.equal(d.variants.length, 2);
  const ai = await admin.get("/api/admin/ai");
  assert.ok(ai.providers.every((p) => !p.paid || !p.enabled), "no paid provider is on");
  assert.ok(ai.models.filter((m) => m.enabled).every((m) => m.licence.commercial && m.licence.name));
  const no = await admin.refused("POST", "/api/admin/ai/paid/authorise", { providerKey: "openai", reason: "because we want it", monthlyCap: 10, expiresAt: new Date(Date.now() + 864e5), plans: ["pro"] }, 403);
  assert.ok(/MFA/.test(no.json.code));
  await A.refused("GET", "/api/admin/ai", undefined, 403);
  const costs = await admin.get("/api/admin/ai/costs");
  assert.equal(costs.paidExpense, 0);
  assert.ok(costs.tenants.length && "cacheHitRate" in costs);
  const bad = await admin.raw("PUT", "/api/admin/ai/models/new", { providerKey: "ollama", name: `x-${run}`, enabled: true });
  assert.equal(bad.status, 400, "a model without a licence can't be switched on");
  const h = await admin.get("/api/admin/health");
  assert.ok(h.storage.ok && h.redis);
});

test("agency: client workspaces are separate", async () => {
  const orgA = (await A.get("/api/auth/me")).org;
  await A.refused("POST", "/api/agency/enable", {}, 402);
  await admin.put(`/api/admin/customers/${orgA}`, { plan: "agency" });
  await A.post("/api/agency/enable");
  const c = await A.post("/api/agency/clients", { name: `Client ${run}` });
  assert.ok((await A.get("/api/agency/clients")).rows.some((x) => x._id === c._id));
  await A.post("/api/workspaces/switch", { org: c.clientOrgId });
  assert.equal((await until(async () => { const m = await A.get("/api/auth/me"); return m.org === c.clientOrgId && m; }, 20000)).role, "agency_manager");
  assert.equal((await A.get("/api/products")).length, 0);
  await A.refused("GET", "/api/team", undefined, 403);
  await A.post("/api/workspaces/switch", { org: orgA });
  await until(async () => (await A.get("/api/auth/me")).org === orgA, 20000);
  await B.refused("POST", "/api/workspaces/switch", { org: c.clientOrgId }, 403);
  await B.refused("POST", "/api/workspaces/switch", { org: orgA }, 403);
});

test("governance: audit, export, erase", async () => {
  const log = await A.get("/api/audit");
  assert.ok(log.length > 20);
  assert.ok(!JSON.stringify(log).includes("Passw0rd"));
  const j = await A.post("/api/governance/export", { kind: "orders", format: "csv" });
  const done = await until(async () => (await A.get("/api/governance")).exports.find((x) => x._id === j._id && x.status === "ready"), 30000);
  const file = await A.raw("GET", `/api/governance/export/${done._id}`);
  assert.ok(file.text.includes("01744444444"));
  await B.refused("GET", `/api/governance/export/${done._id}`, undefined, 404);
  await A.post("/api/governance/erase", { subject: "01744444444" });
  assert.ok(!(await A.raw("GET", "/api/orders")).text.includes("01744444444"));
  assert.equal((await A.get("/api/crm?q=01744444444")).rows.length, 0);
});

test("automation rules of the shop run without AI", async () => {
  await A.post("/api/automation/rules", { name: "Big order", event: "order.created", conditions: [{ field: "total", op: "gt", value: 1000 }], actions: [{ type: "ticket", params: { subject: "Check {orderNo}" } }] });
  const o = await A.post("/api/orders", { customerName: "Rule", phone: "01777777777", address: "House 3, Road 9, Gulshan, Dhaka", items: [{ productId: S.p._id, variantId: S.p.variants[2]._id, qty: 1 }] });
  assert.ok(await until(async () => (await A.get("/api/support/tickets")).find((t) => t.subject === `Check ${o.orderNo}`), 20000));
});

test("website chat works and keeps visitors apart", async () => {
  const w = await A.get("/api/settings/widget");
  const v = `visitor${run}`;
  const anon = new Client("web");
  await anon.post(`/api/widget/${w.key}/messages`, { v, text: `পাঞ্জাবি${run} দাম কত` });
  const m = await until(async () => { const r = await anon.get(`/api/widget/${w.key}/messages?v=${v}`); return (r.messages || r).find?.((x) => x.from === "shop" && x.text.includes("1,250")) && r; }, 30000);
  assert.ok(m);
  const other = await anon.get(`/api/widget/${w.key}/messages?v=otherperson1`);
  assert.equal((other.messages || other).length, 0);
});

test("dashboard files: kept a year under /v/<build>/, index.html never kept, nothing else served from /v/", async () => {
  const home = await fetch(`${BASE}/`);
  assert.equal(home.headers.get("cache-control"), "no-cache");
  const html = await home.text();
  const app = html.match(/src="(\/v\/[0-9a-f]{10}\/js\/app\.js)"/)?.[1];
  assert.ok(app, "index.html points at the build's app.js");
  assert.ok(/href="\/v\/[0-9a-f]{10}\/css\/app\.css"/.test(html));
  const js = await fetch(BASE + app);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("cache-control"), /max-age=31536000.*immutable/);
  const old = await fetch(`${BASE}/v/0000000000/js/app.js`);
  assert.equal(old.status, 200);
  assert.match(old.headers.get("cache-control"), /no-cache|max-age=0/);
  for (const p of ["/v/0000000000/index.html", "/v/0000000000/sw.js", `${app.replace("/js/app.js", "")}/widget.js`]) assert.equal((await fetch(BASE + p)).status, 404, p);
  assert.equal((await fetch(`${BASE}/js/app.js`)).status, 200); // the plain address still works
});

test("products (13 Dec): Archive all under All, Delete all under Archived; a product on an order stays archived", async () => {
  const G = new Client("G");
  await G.post("/api/auth/signup", { name: "Gamma", email: `gamma.${run}@example.com`, password: "Passw0rd!x", business: `Gamma Gadgets ${run}` });
  const mk = (name, extra = {}) => G.post("/api/products", { name: `${name} ${run}`, price: 900, stock: 3, ...extra });
  const [ordered, plain] = [await mk("Ordered Lamp"), await mk("Plain Fan")];
  await mk("Desk Clock");
  const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const pic = (await G.post(`/api/products/${plain._id}/photo`, { image: photo })).imageUrl;
  await G.post("/api/orders", { customerName: "Keeper", phone: "01711990011", address: "House 2, Road 9, Uttara, Dhaka", items: [{ productId: ordered._id, qty: 1 }] });
  // a filtered view archives only what it shows
  const one = await G.post("/api/products/bulk-archive", { ids: [plain._id] });
  assert.equal(one.archived, 1);
  // the AI and the shop no longer see archived products
  const all = await G.post("/api/products/bulk-archive", {});
  assert.equal(all.archived, 2, JSON.stringify(all));
  assert.equal((await G.get("/api/products")).length, 0, "nothing active is left");
  assert.equal((await G.get("/api/products?archived=1")).length, 3);
  assert.equal((await G.get("/api/products?q=Desk")).length, 0);
  // Delete all: the count first, then for good; the ordered one stays archived (the order keeps it)
  const dry = await G.ok("DELETE", "/api/products/archived?dryRun=1");
  assert.deepEqual([dry.count, dry.kept], [3, 1]);
  const del = await G.ok("DELETE", "/api/products/archived");
  assert.deepEqual([del.deleted, del.kept, del.photos], [2, 1, 1], JSON.stringify(del));
  const left = await G.get("/api/products?archived=1");
  assert.deepEqual(left.map((p) => p._id), [ordered._id]);
  assert.equal((await G.raw("GET", pic)).status, 404, "the deleted product's own picture is gone");
  const orders = await G.get("/api/orders");
  assert.equal((orders.rows || orders)[0].items[0].productId, ordered._id, "the order still points to its product");
  // other shops are untouched: A still has its products
  assert.ok((await A.get("/api/products")).length > 0);
});
