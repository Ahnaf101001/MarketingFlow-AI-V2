// Load tests against the running stack (SRS NFR-PERF, NFR-SCALE):   npm run test:load
// Many posts at once, a burst of webhooks, many orders for the last units, many AI requests. They make their own workspaces and
// delete them again. The limits are for one computer; LOAD_FACTOR=2 doubles the amounts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { cleanup } = require("./cleanup");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const X = Number(process.env.LOAD_FACTOR) || 1;
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mongo = (js) => execFileSync("docker", ["exec", "mf2-mongo", "mongosh", "--quiet", "marketingflow_v2", "--eval", js]).toString().trim();

function client() {
  const c = { cookie: "" };
  c.raw = async (method, url, body, headers = {}) => {
    const started = Date.now();
    const r = await fetch(BASE + url, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(c.cookie ? { Cookie: c.cookie } : {}), ...headers }, body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined });
    if (r.headers.get("set-cookie")) c.cookie = r.headers.get("set-cookie").split(";")[0];
    const json = await r.json().catch(() => null);
    return { status: r.status, json, ms: Date.now() - started };
  };
  c.ok = async (...a) => { const r = await c.raw(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`); return r.json; };
  c.get = (u) => c.ok("GET", u); c.post = (u, b = {}) => c.ok("POST", u, b); c.put = (u, b = {}) => c.ok("PUT", u, b);
  return c;
}
// n jobs, at most `at` at the same time
async function many(n, at, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: at }, async () => { while (i < n) { const k = i++; out[k] = await fn(k); } })); return out; }
const p = (list, q) => { const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((q / 100) * s.length) - 1)]; };
const report = (name, ms, took) => console.log(`    ${name}: ${ms.length} requests in ${(took / 1000).toFixed(1)} s (${Math.round(ms.length / (took / 1000))}/s), p50 ${p(ms, 50)} ms, p95 ${p(ms, 95)} ms, max ${Math.max(...ms)} ms`);

const A = client(), B = client(), admin = client();
const S = {};
before(async () => {
  for (const [c, n] of [[A, "Alpha"], [B, "Beta"]]) { await c.post("/api/auth/signup", { name: n, email: `${n.toLowerCase()}.load.${run}@example.com`, password: "Passw0rd!x", business: `${n} Load ${run}` }); }
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
  S.a = (await A.get("/api/auth/me")).org; S.b = (await B.get("/api/auth/me")).org;
  for (const o of [S.a, S.b]) await admin.put(`/api/admin/customers/${o}`, { plan: "agency" });
});
after(() => cleanup(run));

test("reads: 600 requests, 40 at the same time", async () => {
  await A.post("/api/products", { name: "Cup", price: 100, stock: 10 });
  const urls = ["/api/overview?period=7d", "/api/orders", "/api/products", "/api/inbox", "/api/content", "/api/fulfilment/operations", "/api/analytics?days=30"];
  const started = Date.now(), r = await many(600 * X, 40, (i) => A.raw("GET", urls[i % urls.length]));
  report("reads", r.map((x) => x.ms), Date.now() - started);
  assert.ok(r.every((x) => x.status === 200), JSON.stringify(r.find((x) => x.status !== 200)));
  assert.ok(p(r.map((x) => x.ms), 95) < 3000, "p95 under 3 s");
});

test("bulk scheduling: 150 posts at once, every one exactly once at its own time", async () => {
  const account = `acc-${run}`;
  mongo(`db.socialaccounts.insertOne({_id:"${account}",organizationId:"${S.a}",platform:"Facebook",accountId:"demo-${run}",accountName:"Demo",accessToken:"demo",status:"active",health:"Connected"})`);
  const n = 150 * X, made = await many(n, 25, (i) => A.raw("POST", "/api/content", { text: `Load post ${i}`, accountIds: [account] }));
  assert.ok(made.every((x) => x.status === 200), JSON.stringify(made.find((x) => x.status !== 200)?.json));
  const ids = made.map((x) => x.json._id), start = new Date(Date.now() + 86400e3);
  const t0 = Date.now();
  const [one, two] = await Promise.all([A.raw("POST", "/api/content/posts/bulk", { ids, start: start.toISOString(), everyHours: 1, copyReviewed: true }), A.raw("GET", "/api/content")]);
  report("bulk schedule", [one.ms], Date.now() - t0);
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  assert.ok(one.json.every((x) => x.ok), JSON.stringify(one.json.find((x) => !x.ok)));
  const rows = JSON.parse(mongo(`print(JSON.stringify(db.contentitems.find({organizationId:"${S.a}",status:"Scheduled"},{scheduledAt:1}).toArray().map((x)=>+x.scheduledAt)))`));
  assert.equal(rows.length, n); assert.equal(new Set(rows).size, n, "no two at the same time");
  const again = await A.raw("POST", "/api/content/posts/bulk", { ids, start: start.toISOString(), everyHours: 1, copyReviewed: true });
  assert.ok(again.status === 200);
  const t = JSON.parse(mongo(`print(db.contentitems.countDocuments({organizationId:"${S.a}",status:"Scheduled"}))`));
  assert.equal(t, n, "asked twice: still one each");
  mongo(`db.contentitems.updateMany({organizationId:"${S.a}"},{$set:{status:"Cancelled"}})`); // nothing of this is ever sent
});

test("webhook burst: 400 signed events, each twice: accepted fast, worked on once", async () => {
  const secret = env.FB_APP_SECRET || crypto.randomBytes(16).toString("hex");
  const number = `99${Date.now()}`;
  mongo(`db.whatsappnumbers.insertOne({_id:"wa-${run}",organizationId:"${S.b}",phoneNumberId:"${number}",status:"Connected",token:"x"}); db.organizations.updateOne({_id:"${S.b}"},{$set:{"ai.enabled":false${env.FB_APP_SECRET ? "" : `,metaApp:{appId:"1",appSecret:"${secret}"}`}}})`); // without a shared Meta app: the shop's own app signs
  const n = 400 * X;
  const entry = (i) => ({ id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: number }, contacts: [{ wa_id: `88017${String(10000000 + (i % 50))}`, profile: { name: `C${i % 50}` } }], messages: [{ id: `wamid.${run}.${i}`, from: `88017${String(10000000 + (i % 50))}`, type: "text", text: { body: `Message ${i}` } }] } }] });
  const send = (i) => { const body = JSON.stringify({ object: "whatsapp_business_account", entry: [entry(i)] }); return client().raw("POST", "/webhooks/meta", body, { "X-Hub-Signature-256": "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex") }); };
  for (let i = 0; i < 40 && (await send(0)).status === 401; i++) await sleep(2000); // known app secrets are remembered for a minute
  const t0 = Date.now(), r = await many(n * 2, 50, (i) => send(i % n)), took = Date.now() - t0, ms = r.map((x) => x.ms);
  assert.ok(r.every((x) => x.status === 200), JSON.stringify(r.find((x) => x.status !== 200)));
  report("webhooks", ms, took);
  assert.ok(p(ms, 95) < 2000, "accepted within 2 s");
  const count = (js) => Number(mongo(`print(${js})`));
  let done = 0;
  for (let i = 0; i < 90 && done < n; i++) { await sleep(2000); done = count(`db.webhookevents.countDocuments({organizationId:"${S.b}",status:"done"})`); }
  assert.equal(count(`db.webhookevents.countDocuments({organizationId:"${S.b}"})`), n, "an event that comes twice is saved once");
  assert.equal(done, n, "all are worked on");
  assert.equal(count(`db.messages.countDocuments({organizationId:"${S.b}",from:"customer"})`), n, "every message once, none lost");
  assert.equal(count(`db.conversations.countDocuments({organizationId:"${S.b}"})`), 50);
});

test("60 orders at the same moment for the last 20 units: exactly 20 are taken", async () => {
  const prod = await A.post("/api/products", { name: `Last units ${run}`, price: 500, stock: 20 }), v = prod.variants[0]._id;
  const order = (i) => ({ customerName: `Buyer ${i}`, phone: `017${String(20000000 + i)}`, address: "House 4, Road 2, Dhanmondi, Dhaka", district: "Dhaka", items: [{ productId: prod._id, variantId: v, qty: 1 }] });
  const t0 = Date.now(), r = await many(60, 60, (i) => A.raw("POST", "/api/orders", order(i)));
  report("orders", r.map((x) => x.ms), Date.now() - t0);
  const ok = r.filter((x) => x.status === 200), no = r.filter((x) => x.status !== 200);
  assert.equal(ok.length, 20, JSON.stringify(no.find((x) => x.status !== 409)?.json));
  assert.ok(no.every((x) => x.status === 409 && x.json.code === "NO_STOCK"), JSON.stringify(no[0]?.json));
  const now = (await A.get("/api/inventory")).rows.find((x) => x.variantId === v);
  assert.deepEqual([now.onHand, now.reserved, now.available], [20, 20, 0]);
  assert.equal(new Set(ok.map((x) => x.json.orderNo)).size, 20, "every order has its own number");
  // all give up at the same moment: every unit is free again
  await many(20, 20, (i) => A.raw("POST", `/api/orders/${ok[i].json._id}/status`, { status: "cancelled", note: "load test" }));
  const after_ = (await A.get("/api/inventory")).rows.find((x) => x.variantId === v);
  assert.deepEqual([after_.onHand, after_.reserved, after_.available], [20, 0, 20]);
});

test("AI: 24 requests of two shops at the same time: limits hold, credits are exact, nobody waits for ever", async () => {
  const before_ = [(await A.get("/api/billing")).available, (await B.get("/api/billing")).available];
  const chat = async (c, i) => c.raw("POST", "/api/inbox/simulate", { text: `Do you have a red cup, model ${i}? Tell me about its material please` });
  const t0 = Date.now(), r = await many(24, 12, (i) => chat(i % 2 ? A : B, i));
  report("AI chats", r.map((x) => x.ms), Date.now() - t0);
  assert.ok(r.every((x) => x.status === 200 || x.status === 429 || x.status === 503), JSON.stringify(r.find((x) => ![200, 429, 503].includes(x.status))));
  assert.ok(Date.now() - t0 < 10 * 60e3);
  for (const [i, c] of [A, B].entries()) {
    const left = (await c.get("/api/billing")).available, used = before_[i] - left;
    const org = [S.a, S.b][i];
    const charged = Number(mongo(`print((db.aiusagerecords.aggregate([{$match:{organizationId:"${org}"}},{$group:{_id:null,n:{$sum:"$credits"}}}]).toArray()[0]||{n:0}).n)`));
    assert.equal(used, charged, "what was taken is what was recorded");
    assert.equal(Number(mongo(`print((db.subscriptions.findOne({organizationId:"${org}"})||{reserved:0}).reserved)`)), 0, "no credit stays held");
  }
  assert.equal((await client().raw("GET", "/api/ready")).status, 200, "the app is fine afterwards");
});
