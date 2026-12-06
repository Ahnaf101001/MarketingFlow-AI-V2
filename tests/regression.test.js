// Bugs that were found and fixed, checked against the running Docker stack:   npm run test:regression
// It makes its own workspaces. Needs SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before, after } = require("node:test");
const { cleanup } = require("./cleanup");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36);
const mongo = (js) => execFileSync("docker", ["exec", "mf2-mongo", "mongosh", "--quiet", "marketingflow_v2", "--eval", js]).toString();

function client() {
  const c = { cookie: "" };
  c.raw = async (method, url, body, headers = {}) => {
    const form = body instanceof FormData, text = typeof body === "string";
    const r = await fetch(BASE + url, { method, redirect: "manual", headers: { ...(body && !form ? { "Content-Type": text ? "application/x-www-form-urlencoded" : "application/json" } : {}), ...(c.cookie ? { Cookie: c.cookie } : {}), ...headers }, body: !body ? undefined : form || text ? body : JSON.stringify(body) });
    if (r.headers.get("set-cookie")) c.cookie = r.headers.get("set-cookie").split(";")[0];
    const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch { /* not JSON */ }
    return { status: r.status, json, text: t, headers: r.headers };
  };
  c.ok = async (...a) => { const r = await c.raw(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
  c.get = (u) => c.ok("GET", u); c.post = (u, b = {}) => c.ok("POST", u, b); c.put = (u, b = {}) => c.ok("PUT", u, b);
  c.no = async (status, ...a) => { const r = await c.raw(...a); assert.equal(r.status, status, `${a[0]} ${a[1]}: ${r.text.slice(0, 200)}`); return r.json; };
  return c;
}
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totp = (secret) => { const bits = [...secret].map((c) => B32.indexOf(c).toString(2).padStart(5, "0")).join(""); const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2)))).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0"); };

const A = client(), admin = client(), email = `reg.${run}@example.com`;
let org;
after(() => cleanup(run));
before(async () => {
  await A.post("/api/auth/signup", { name: "Reg", email, password: "Passw0rd!x", business: `Regression ${run}` });
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
  org = (await A.get("/api/auth/me")).org;
  await admin.put(`/api/admin/customers/${org}`, { plan: "pro" });
});

test("broken cookies, broken values and database operators are answered, not crashed on", async () => {
  await client().no(401, "GET", "/api/orders", undefined, { Cookie: "mf_session=%E0%A4%A" });
  await A.no(400, "POST", "/api/auth/login", { email: { $ne: null }, password: "x" });
  await A.no(400, "POST", "/api/billing/plan", { plan: { $ne: "x" } });
  await A.no(400, "POST", "/api/crm/follow-ups", { customerId: "x", dueAt: "not a date" });
  await A.get("/api/approvals?status[$ne]=x");
  for (const u of ["/api/orders?from=x", "/api/orders?to=2026-13-45", "/api/orders/export.csv?from=x&to=x"]) await A.no(400, "GET", u);
  assert.equal((await client().raw("POST", "/api/meta/data-deletion", "signed_request=abc.def")).status, 400);
  assert.equal((await client().raw("GET", "/api/health")).status, 200, "the server is still there");
});

test("private files can't be reached by writing the address differently", async () => {
  for (const u of ["/uploads/tenants/x/a.png", "/uploads//tenants/x/a.png", "/uploads/%74enants/x/a.png", "/uploads/x/../tenants/x/a.png", "/uploads/TENANTS/x/a.png"]) assert.equal((await client().raw("GET", u)).status, 404, u);
});

test("uploads: the name can't make a web page, SVG is refused", async () => {
  const form = (type, name) => { const f = new FormData(); f.append("files", new Blob(["<script>alert(1)</script>"], { type }), name); return f; };
  const [m] = await A.ok("POST", "/api/media", form("image/png", "evil.html"));
  assert.ok(m.url.endsWith(".png"), m.url);
  const file = await client().raw("GET", m.url);
  assert.ok(/sandbox/.test(file.headers.get("content-security-policy")) && !/html/.test(file.headers.get("content-type")));
  await A.no(400, "POST", "/api/media", form("image/svg+xml", "x.svg"));
  await A.post("/api/media/discard", { ids: [m._id] });
});

test("experiments and competitors can be changed and deleted", async () => {
  for (const [url, body, change] of [["/api/experiments", { name: "E", hypothesis: "h", metric: "ctr", variants: [] }, { hypothesis: "new" }], ["/api/competitors", { name: "C", urls: ["https://example.com"] }, { notes: "new" }]]) {
    const x = await A.post(url, body);
    const y = await A.put(`${url}/${x._id}`, { ...body, ...change });
    assert.equal(Object.values(change)[0], y[Object.keys(change)[0]]);
    await A.ok("DELETE", `${url}/${x._id}`);
    assert.ok(!(await A.get(url)).some((r) => r._id === x._id));
  }
});

test("a post that was changed after it was sent can't be approved; a published one can't go out again", async () => {
  await A.put("/api/settings/approvals", { content: true });
  const item = await A.post("/api/content", { text: "Hello from the shop" });
  await A.post(`/api/content/${item._id}/submit`);
  const approval = async () => (await A.get("/api/approvals")).find((x) => x.refId === item._id);
  await A.put(`/api/content/${item._id}`, { text: "Something else nobody looked at" });
  await A.no(409, "POST", `/api/approvals/${(await approval())._id}/decide`, { decision: "approve" });
  assert.equal((await A.get(`/api/content/${item._id}`)).status, "Draft");
  await A.post(`/api/content/${item._id}/submit`);
  await A.post(`/api/approvals/${(await approval())._id}/decide`, { decision: "approve" });
  await A.post(`/api/content/${item._id}/manual`, { permalink: "https://example.com/p" });
  const r = await A.post("/api/content/posts/bulk", { ids: [item._id], start: new Date(Date.now() + 864e5), copyReviewed: true });
  assert.equal(r[0].ok, false);
  await A.no(400, "POST", `/api/content/${item._id}/submit`);
  assert.equal((await A.get(`/api/content/${item._id}`)).status, "Published");
});

test("a cheap order that becomes expensive needs the approval too", async () => {
  const p = await A.post("/api/products", { name: `TV ${run}`, price: 15000, stock: 9 });
  const o = await A.post("/api/orders", { customerName: "Edit", phone: "01766666666", address: "House 5, Road 3, Banani, Dhaka", items: [{ productId: p._id, qty: 1 }] });
  assert.notEqual(o.status, "on_hold");
  const e = await A.put(`/api/orders/${o._id}`, { items: [{ productId: p._id, variantId: p.variants[0]._id, qty: 2 }] });
  assert.equal(e.status, "on_hold");
  await A.no(409, "POST", `/api/orders/${o._id}/status`, { status: "confirmed" });
  const a = (await A.get("/api/approvals")).find((x) => x.kind === "order_high_value" && x.refId === o._id);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  assert.equal((await A.get(`/api/orders/${o._id}`)).status, "pending");
});

test("editing a product while orders come in loses no reservation", async () => {
  const p = await A.post("/api/products", { name: `Busy ${run}`, price: 100, stock: 30 });
  const v = p.variants[0]._id;
  const orders = Array.from({ length: 10 }, (_, i) => A.raw("POST", "/api/orders", { customerName: `P${i}`, phone: `0181${String(3000000 + i)}`, address: `House ${i}, Road 5, Mirpur, Dhaka`, items: [{ productId: p._id, variantId: v, qty: 1 }] }));
  const edits = Array.from({ length: 10 }, (_, i) => A.raw("PUT", `/api/products/${p._id}`, { name: `Busy ${run}`, price: 100 + i, variants: [{ id: v, name: "Default" }] }));
  const r = await Promise.all([...orders, ...edits]);
  const sold = r.slice(0, 10).filter((x) => x.status === 200).length;
  assert.ok(sold >= 8, r.map((x) => x.status).join());
  const row = (await A.get("/api/inventory")).rows.find((x) => x.variantId === v);
  assert.deepEqual([row.onHand, row.reserved, row.available], [30, sold, 30 - sold]);
});

test("a refund that failed half way is finished, never paid twice", async () => {
  const p = await A.post("/api/products", { name: `Shoes ${run}`, price: 2420, stock: 5 });
  const o = await A.post("/api/orders", { customerName: "Refund", phone: "01777777777", address: "House 5, Road 3, Banani, Dhaka", district: "Dhaka", items: [{ productId: p._id, qty: 1 }] });
  assert.equal(o.total, 2500);
  const pay = await A.post("/api/payments/start", { orderId: o._id, gateway: "sandbox", amount: 1500 });
  await A.raw("POST", `/pay/sandbox/${pay.paymentId}`, "status=success");
  await A.post("/api/payments/confirm", { orderId: o._id, reference: `R-${run}`, amount: 1000 });
  mongo(`db.payments.updateOne({providerRef:"R-${run}"},{$set:{gateway:"bkash"}})`); // a gateway that can't be reached
  const f = await A.post("/api/payments/refunds", { orderId: o._id, amount: 2000, reason: "wrong size" });
  const a = (await A.get("/api/approvals")).find((x) => x.refId === f._id);
  for (let i = 0; i < 2; i++) await A.no(400, "POST", `/api/approvals/${a._id}/decide`, { decision: "approve" });
  mongo(`db.payments.updateOne({providerRef:"R-${run}"},{$set:{gateway:"bank"}})`);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  const pays = (await A.get("/api/payments")).payments.filter((x) => x.orderId === o._id);
  assert.deepEqual(pays.map((x) => x.refunded).sort((x, y) => x - y), [500, 1500]);
  assert.equal((await A.get(`/api/orders/${o._id}`)).refundedAmount, 2000);
});

test("rights: nobody gives more than they have, also not with \"orders.*\"", async () => {
  const role = await A.post("/api/team/roles", { name: `Lead ${run}`, permissions: ["users.view", "users.edit", "orders.view", "returns.view", "inventory.view", "fulfilment.view", "overview.view"] });
  const i = await A.post("/api/team/invite", { name: "Lead", email: `lead.${run}@example.com`, customRoleId: role._id, role: "custom" });
  const L = client();
  await L.post("/api/auth/set-password", { token: new URLSearchParams(i.link.split("?")[1]).get("token"), password: "Passw0rd!y" });
  await L.no(403, "POST", "/api/team/invite", { name: "Friend", email: `f.${run}@example.com`, role: "fulfilment_officer" }); // has orders.edit, returns.* …
  await L.no(403, "GET", "/api/PAYMENTS");
});

test("a plan that ended its month is renewed", async () => {
  await A.get("/api/billing");
  mongo(`db.subscriptions.updateOne({organizationId:"${org}"},{$set:{renewsAt:new Date(Date.now()-1000),credits:3,planKey:"trial"}})`);
  const out = execFileSync("docker", ["exec", "mf2-worker", "node", "-e", `require("./src/db").connectDB().then(async()=>{await require("./src/ai/credits").renewDue();process.exit()})`]).toString();
  const b = await A.get("/api/billing");
  assert.equal(b.subscription.credits, 8000, out);
  assert.ok(new Date(b.subscription.renewsAt) > new Date());
});

test("half-empty lists and text instead of a list are answered, not crashed on", async () => {
  const tries = [["products", { name: "P", price: 1, variants: [null] }], ["orders/quote", { items: "x" }], ["inventory/requisitions", { supplierId: "x", lines: [null] }], ["crm/segments", { name: "S", rules: [null] }], ["catalogue/sync/push", { rows: {} }]];
  for (const [u, body] of tries) { const r = await A.raw("POST", "/api/" + u, body); assert.ok(r.status < 500, u + " " + r.status + " " + r.text); }
});

test("a shop name has a sensible length", async () => {
  await A.no(400, "POST", "/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: "A".repeat(500), businessModels: ["B2C"] });
});

test("completed orders count as bought; a won lead stays in the pipeline", async () => {
  const phone = "01766600011";
  const p = await A.post("/api/products", { name: "Done shirt " + run, price: 500, stock: 5 });
  const o = await A.post("/api/orders", { customerName: "Done Buyer", phone, address: "House 1, Road 2, Mirpur, Dhaka", district: "Dhaka", items: [{ productId: p._id, qty: 1 }] });
  for (const status of ["confirmed", "packed", "shipped", "delivered", "completed"]) await A.post("/api/orders/" + o._id + "/status", { status, note: "t" });
  const c = (await A.get("/api/customers")).find((x) => x.phone === phone);
  assert.deepEqual([c.delivered, c.spent], [1, o.total]);
  const crm = (await A.get("/api/crm?q=" + phone)).rows[0];
  await A.post("/api/crm/" + crm._id + "/stage", { stage: "won" });
  assert.ok((await A.get("/api/crm/pipeline")).rows.some((x) => x._id === crm._id && x.pipelineStage === "won"));
});

test("a post without an account is never shown as published", async () => {
  const p = await A.post("/api/content", { text: "Nobody to send this to " + run });
  mongo(`db.contentitems.updateOne({_id:"${p._id}"},{$set:{status:"Scheduled",scheduledAt:new Date(Date.now()-60000)}})`);
  let row;
  for (let i = 0; i < 60; i++) { row = JSON.parse(mongo(`print(JSON.stringify(db.contentitems.findOne({_id:"${p._id}"})))`)); if (!["Scheduled", "Publishing"].includes(row.status)) break; await new Promise((r) => setTimeout(r, 2000)); }
  assert.equal(row.status, "Failed");
  assert.match(row.lastError, /account/);
});

test("wrong input gets a clear 400, never a server error", async () => {
  for (const u of ["/api/products?q=%00", "/api/customers?q=a%00b", "/api/inventory/suppliers?q=%00", "/api/audit?q=%00"]) await A.no(400, "GET", u);
  for (const u of ["/api/admin/payments?q=%00", "/api/admin/invoices?q=%00", "/api/admin/receipts?q=%00"]) await admin.no(400, "GET", u);
  await A.no(400, "POST", "/api/orders", { customerName: "a\0b" });
  for (const ids of ["x", 5, { a: 1 }, [null]]) await A.no(400, "POST", "/api/content/posts/bulk", { ids, start: "x" });
  for (const rows of ["x", 5, { a: 1 }]) { const r = await A.raw("POST", "/api/catalogue/price-lists", { name: `L${run}`, rows }); assert.ok(r.status === 200 || r.status === 400, `price list ${r.status}`); }
  for (const b of [{}, { gateway: "bkash", from: "x", to: "y" }]) await A.no(400, "POST", "/api/payments/reconcile", b);
  for (const rows of ["x", 5, null, [null, { ref: "A", amount: 10 }]]) await A.post("/api/payments/reconcile", { gateway: "bkash", from: "2026-01-01", to: "2026-01-02", rows });
  for (const b of [{ from: "x", to: "y" }, { from: "2026-02-01", to: "2026-01-01" }]) await A.no(400, "POST", "/api/analytics/reports", b);
  await A.no(400, "POST", "/api/inventory/requisitions", { lines: [{ qty: "x", cost: "x" }] });
  for (const fields of [undefined, "x", [null]]) await admin.no(400, "PUT", "/api/admin/taxonomy/types/service/fields", { fields });
  await admin.no(400, "PUT", "/api/admin/taxonomy/templates", { layer: "marketing" });
});

test("a Super Admin's workspace can't be suspended, by no address", async () => {
  const demo = (await admin.get("/api/admin/customers")).rows.filter((c) => c.kind === "platform");
  assert.ok(demo.length >= 1);
  for (const c of demo) { await admin.no(400, "PUT", `/api/admin/customers/${c._id}`, { suspended: true }); await admin.no(400, "POST", `/api/admin/customers/${c._id}/suspend`, { reason: "a test" }); }
});

test("the stack stays on: restart policies, health checks, own n8n volumes, no leftover processes", () => {
  const docker = (...x) => execFileSync("docker", x).toString().trim();
  const names = ["mongo", "redis", "minio", "ollama", "web", "worker", ...(env.ORCHESTRATION_ENGINE === "n8n" ? ["n8n", "n8n-worker", "n8n-postgres"] : [])];
  for (const n of names) {
    const c = JSON.parse(docker("inspect", `mf2-${n}`))[0];
    // RESTART_POLICY in .env (docker-compose.yml): "always" by default; a development stack on a computer that also runs
    // the live stack uses "no", so it only runs when it is started (scripts/deploy-live.sh sets the same when it stops it).
    assert.equal(c.HostConfig.RestartPolicy.Name, env.RESTART_POLICY || "always", n);
    assert.equal(c.State.Health?.Status, "healthy", n);
  }
  for (const n of ["web", "worker"]) assert.equal(docker("inspect", `mf2-${n}`, "--format", "{{.HostConfig.Init}}"), "true", n);
  if (env.ORCHESTRATION_ENGINE === "n8n") { const vol = (n) => docker("inspect", n, "--format", "{{range .Mounts}}{{.Name}}{{end}}"); assert.notEqual(vol("mf2-n8n"), vol("mf2-n8n-worker"), "a shared crash journal"); }
});

/* ----- packages A, C, D, E, F ----- */
const sku = async (stock = 20, price = 500) => { const x = await A.post("/api/products", { name: `P${Math.random().toString(36).slice(2, 8)} ${run}`, price, stock }); return { id: x._id, v: x.variants[0]._id }; };
const order = (x, more = {}) => A.post("/api/orders", { customerName: "Buyer", phone: `017${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, address: "House 4, Road 2, Dhanmondi, Dhaka", district: "Dhaka", items: [{ productId: x.id, variantId: x.v, qty: 1 }], allowDouble: true, ...more });
const member = async (role, more = {}) => { const c = client(), mail = `${role}.${Math.random().toString(36).slice(2, 7)}.${run}@example.com`; const r = await A.post("/api/team/invite", { name: role, email: mail, role, ...more }); const token = new URL(r.link.replace("#", "")).searchParams.get("token"); await c.post("/api/auth/set-password", { token, password: "Passw0rd!x" }); return c; };

test("branch rights: stock, payments, parcels, returns and risk of another branch stay closed (ROLE-01)", async () => {
  const [north, south] = [await A.post("/api/team/branches", { name: "North" }), await A.post("/api/team/branches", { name: "South" })];
  const wh = await A.post("/api/inventory/warehouses", { name: `South store ${run}`, branchId: south._id }), whN = await A.post("/api/inventory/warehouses", { name: `North store ${run}`, branchId: north._id });
  const x = await sku(30), os = await order(x, { branchId: south._id }), on = await order(x, { branchId: north._id });
  const N = await member("fulfilment_officer", { branchIds: [north._id] }), F = await member("finance_officer", { branchIds: [north._id] }), I = await member("inventory_manager", { branchIds: [north._id] }), K = await member("risk_reviewer", { branchIds: [north._id] });
  await A.post(`/api/orders/${os._id}/status`, { status: "confirmed" }); await A.post(`/api/orders/${on._id}/status`, { status: "confirmed" });
  const ready = (await N.get("/api/fulfilment")).ready.map((o) => o._id);
  assert.ok(ready.includes(on._id) && !ready.includes(os._id));
  await N.no(403, "POST", "/api/fulfilment/shipments", { orderId: os._id }); await N.no(403, "GET", `/api/fulfilment/quote/${os._id}`);
  const parcel = await A.post("/api/fulfilment/shipments", { orderId: os._id });
  await N.no(403, "GET", `/api/fulfilment/shipments/${parcel._id}`);
  await F.no(403, "POST", "/api/payments/start", { orderId: os._id, gateway: "sandbox" });
  await A.post("/api/payments/confirm", { orderId: os._id, reference: `BANK${run}` });
  assert.ok(!(await F.get("/api/payments")).payments.some((p) => p.orderId === os._id));
  await F.no(403, "POST", "/api/payments/reconcile", { gateway: "bkash", from: "2026-01-01", to: "2026-01-02", rows: [] });
  assert.ok(!(await I.get("/api/inventory")).warehouses.some((w) => w._id === wh._id));
  await I.no(403, "POST", "/api/inventory/adjust", { productId: x.id, variantId: x.v, change: 1, reason: "restock", warehouseId: wh._id });
  await I.no(403, "POST", "/api/inventory/adjust", { productId: x.id, variantId: x.v, change: 1, reason: "restock" });
  await I.no(403, "POST", `/api/products/${x.id}/adjust`, { variantId: x.v, change: 1, reason: "restock" });
  await I.post("/api/inventory/adjust", { productId: x.id, variantId: x.v, change: 2, reason: "restock", warehouseId: whN._id });
  await I.no(404, "PUT", `/api/inventory/warehouses/${wh._id}`, { name: "Mine now" });
  const risks = JSON.parse(mongo(`print(JSON.stringify(db.riskassessments.find({orderId:{$in:["${os._id}","${on._id}"]}}).toArray()))`));
  assert.equal(risks.find((r) => r.orderId === os._id).branchId, south._id, "the record belongs to the branch of its order");
  await K.no(403, "POST", `/api/risk/${risks.find((r) => r.orderId === os._id)._id}/review`, { decision: "release" });
  await N.no(403, "POST", "/api/returns", { orderId: os._id, reason: "damaged" });
});

test("returns: the condition counts, disputes are opened and closed; COD is verified", async () => {
  const x = await sku(), o = await order(x);
  assert.ok((await A.post(`/api/orders/${o._id}/verify-cod`)).codVerified);
  for (const s of ["confirmed", "packed", "shipped", "delivered"]) await A.post(`/api/orders/${o._id}/status`, { status: s });
  const used = await A.post("/api/returns", { orderId: o._id, reason: "changed my mind", condition: "used" });
  assert.equal(used.eligible, false); assert.ok(used.eligibility.find((c) => /condition/i.test(c.name) && !c.ok));
  await A.post(`/api/returns/${used._id}/decide`, { approve: false, note: "used" });
  const good = await A.post("/api/returns", { orderId: o._id, reason: "wrong size", condition: "unopened" });
  assert.equal(good.eligible, true, JSON.stringify(good.eligibility));
  await A.no(400, "POST", "/api/returns", { orderId: o._id, reason: "x y z", condition: "eaten" });
  await A.no(400, "POST", `/api/returns/${good._id}/dispute`, { open: true });
  assert.ok((await A.post(`/api/returns/${good._id}/dispute`, { open: true, note: "They say it was new" })).disputed);
  await A.no(409, "POST", `/api/returns/${good._id}/dispute`, { open: true, note: "again" });
  assert.ok(!(await A.post(`/api/returns/${good._id}/dispute`, { open: false, note: "Photo showed it" })).disputed);
});

test("exports are in the audit log (§15)", async () => {
  await A.raw("GET", "/api/orders/export.csv");
  const c = await A.post("/api/crm", { name: "Exported", phone: "01755550001" });
  await A.raw("GET", `/api/crm/${c._id}/export`);
  const log = (await A.get("/api/audit")).map((r) => r.action);
  assert.ok(log.includes("orders.export") && log.includes("customer.export"), log.slice(0, 8).join());
});

test("calendar: filters, the shop's timezone is confirmed, versions come back, published by hand, saved filters", async () => {
  await A.put("/api/settings/approvals", { content: false });
  await A.put("/api/onboarding/workspace", { timezone: "Asia/Kolkata" });
  const acc = `acc-${run}`;
  mongo(`db.socialaccounts.insertOne({_id:"${acc}",organizationId:"${org}",platform:"Facebook",accountId:"demo-r${run}",accountName:"Demo",accessToken:"demo",status:"active",health:"Connected"})`);
  const pillar = await A.post("/api/brand/pillars", { name: "Tips" });
  const item = await A.post("/api/content", { text: "First text", accountIds: [acc], pillarId: pillar._id, occasion: "Eid" });
  await A.put(`/api/content/${item._id}`, { text: "Second text", accountIds: [acc] });
  const when = new Date(Date.now() + 3 * 86400e3).toISOString(), from = new Date().toISOString(), to = new Date(Date.now() + 9 * 86400e3).toISOString();
  await A.post(`/api/content/${item._id}/schedule`, { scheduledAt: when });
  const f = await A.get("/api/content/filters");
  assert.equal(f.timezone, "Asia/Kolkata"); assert.ok(f.occasions.includes("Eid") && f.pillars.some((x) => x._id === pillar._id));
  for (const [q, n] of [[`pillarId=${pillar._id}`, 1], ["pillarId=none", 0], ["occasion=Eid", 1], [`accountId=${acc}`, 1], ["platform=Instagram", 0], ["status=Scheduled", 1], ["q=second", 1]]) assert.equal((await A.get(`/api/content?${q}&from=${from}&to=${to}`)).length, n, q);
  const move = { scheduledAt: new Date(Date.now() + 4 * 86400e3).toISOString() };
  assert.equal((await A.no(409, "POST", `/api/content/${item._id}/move`, move)).code, "CONFIRM_TIMEZONE");
  await A.no(409, "POST", `/api/content/${item._id}/move`, { ...move, timezone: "Asia/Dhaka" });
  await A.post(`/api/content/${item._id}/move`, { ...move, timezone: "Asia/Kolkata" });
  await A.post(`/api/content/${item._id}/unschedule`);
  const v = (await A.get(`/api/content/${item._id}`)).versions;
  assert.equal(v.at(-1).text, "First text");
  assert.equal((await A.post(`/api/content/${item._id}/restore/${v.length - 1}`)).text, "First text");
  assert.equal((await A.post(`/api/content/${item._id}/manual`, { permalink: "https://facebook.com/x" })).status, "Published");
  const s = await A.post("/api/me/filters", { page: "calendar", name: "Eid", filter: { occasion: "Eid", bad: { x: 1 } } });
  assert.deepEqual(s.filter, { occasion: "Eid" });
  assert.equal((await A.get("/api/me/filters?page=calendar")).length, 1);
  await A.ok("DELETE", `/api/me/filters/${s._id}`);
  await A.put("/api/onboarding/workspace", { timezone: "Asia/Dhaka" });
});

test("days and months follow the shop's timezone, also with summer time", async () => {
  await A.put("/api/onboarding/workspace", { timezone: "America/New_York" });
  await new Promise((r) => setTimeout(r, 200));
  mongo(`db.orders.insertOne({_id:"tz-${run}",organizationId:"${org}",orderNo:"TZ-${run}",status:"confirmed",customerName:"Tz",phone:"01799990000",address:"x",items:[],total:77,source:"manual",history:[],createdAt:new Date("2026-07-02T03:30:00Z"),updatedAt:new Date()})`);
  let hit = false;
  for (let i = 0; i < 70 && !hit; i++) { hit = (await A.get("/api/orders?from=2026-07-01&to=2026-07-01")).rows.some((o) => o._id === `tz-${run}`); if (!hit) await new Promise((r) => setTimeout(r, 1000)); } // the zone is remembered for a minute
  assert.ok(hit, "23:30 in New York on 1 July is 1 July");
  assert.ok(!(await A.get("/api/orders?from=2026-07-02&to=2026-07-02")).rows.some((o) => o._id === `tz-${run}`));
  await A.put("/api/onboarding/workspace", { timezone: "Asia/Dhaka" });
  mongo(`db.orders.deleteOne({_id:"tz-${run}"})`);
});

test("approvals have a talk; the library has search, tags and versions; variants are decided one by one", async () => {
  const x = await sku(20, 30000), o = await order(x);
  const a = (await A.get("/api/approvals")).find((r) => r.refId === o._id);
  await A.post(`/api/approvals/${a._id}/comment`, { text: "Please call them first" });
  assert.equal((await A.get(`/api/approvals/${a._id}`)).comments[0].text, "Please call them first");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const up = (extra, n) => { const f = new FormData(); f.append("file", new Blob([Buffer.concat([png, Buffer.from([n])])], { type: "image/png" }), "a.png"); for (const [k, v] of Object.entries({ name: `Pic ${run}`, licence: "own", ...extra })) f.append(k, v); return A.ok("POST", "/api/creative/assets", f); };
  const one = await up({ tags: "eid,red", platform: "Facebook" }, 1), two = await up({ parentId: one._id }, 2);
  assert.equal(two.version, 2);
  assert.deepEqual((await A.get(`/api/creative/assets/${two._id}/versions`)).map((r) => r.version), [2, 1]);
  assert.equal((await A.get("/api/creative/assets?q=eid&platform=Facebook")).length, 1);
  assert.equal((await A.get("/api/creative/assets?platform=Instagram")).length, 0);
  const size = await A.post("/api/creative/sizes", { key: `banner_${run.slice(-4)}`, name: "Banner", width: 900, height: 300, format: "jpeg" });
  assert.ok((await A.get("/api/creative/presets")).presets[size.key]);
  await A.no(400, "POST", "/api/creative/sizes", { key: "square", name: "x" });
  const made = await A.post("/api/creative/make", { templateKey: "quote_card", presets: [size.key], copy: { headline: "Hi" } });
  assert.deepEqual([made[0].width, made[0].height, made[0].asset.mimeType], [900, 300, "image/jpeg"]);
  const jpg = await A.post(`/api/creative/assets/${made[0].assetId}/resize`, { preset: "keep", format: "webp" });
  assert.equal(jpg.mimeType, "image/webp"); assert.equal(jpg.width, 900);
  await A.no(400, "POST", `/api/creative/variants/${made[0]._id}/decide`, { approve: false });
  assert.equal((await A.post(`/api/creative/variants/${made[0]._id}/decide`, { approve: true })).approval, "approved");
});

test("settings of the shop: duplicates, engagement formula, own segments; home and operations show the numbers", async () => {
  await A.put("/api/settings/crm", { dedupThreshold: 0.95 }); await A.no(400, "PUT", "/api/settings/crm", { dedupThreshold: 2 });
  for (const n of ["Rahim Uddin", "Rahim Uddn"]) await A.post("/api/crm", { name: n, phone: n.endsWith("in") ? "01755550011" : "", email: n.endsWith("in") ? "" : `r.${run}@example.org`, district: "Dhaka" });
  mongo(`db.customers.updateMany({organizationId:"${org}",name:/Rahim/},{$set:{district:"Dhaka"}})`);
  assert.equal((await A.get("/api/crm/duplicates")).length, 0); assert.ok((await A.get("/api/crm/duplicates?threshold=0.7")).length >= 1);
  await A.put("/api/settings/analytics", { parts: ["comments"], per: "impressions" }); await A.no(400, "PUT", "/api/settings/analytics", { parts: ["password"], per: "reach" });
  mongo(`db.insightsnapshots.insertOne({_id:"i-${run}",organizationId:"${org}",level:"post",metaId:"m-${run}",accountId:"x",day:new Date().toISOString().slice(0,10),kind:"organic",impressions:200,reach:100,engagement:{comments:10,reactions:50,videoViews:4,watchTimeSec:40},breakdown:""})`);
  const an = await A.get("/api/analytics?days=7");
  assert.equal(an.organic.now.engagementRate, 5); assert.match(an.organic.now.engagementFormula, /comments\) \/ impressions/); assert.equal(an.organic.now.avgWatchSec, 10);
  assert.equal((await A.get("/api/analytics?days=7&contentId=none")).organic.now, null, "the post filter counts");
  assert.ok((await A.get("/api/analytics/filters")).brands);
  assert.equal((await A.post("/api/crm/segments/presets")).added, 4); assert.equal((await A.post("/api/crm/segments/presets")).added, 0);
  await A.no(400, "POST", "/api/crm/segments", { name: "x", rules: [{ field: "religion", op: "eq", value: 1 }] });
  const home = await A.get("/api/overview?period=7d");
  assert.ok(home.marketing.content && home.marketing.spend && home.marketing.leads);
  const ops = await A.get("/api/fulfilment/operations?days=30");
  for (const k of ["delivery", "returns", "sla"]) assert.ok(ops[k], k);
  assert.ok(ops.delivery.delivered >= 1 && ops.returns.requests >= 2);
});

test("products have several pictures, the first is the cover", async () => {
  const x = await sku(), pic = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await A.post(`/api/products/${x.id}/photo`, { image: pic });
  const { images } = await A.post(`/api/products/${x.id}/photos`, { image: pic });
  assert.equal(images.length, 2);
  const turned = await A.put(`/api/products/${x.id}/photos`, { images: [images[1], images[0], "/photos/of-somebody-else"] });
  assert.deepEqual(turned.images, [images[1], images[0]]);
  assert.equal((await A.get("/api/products")).find((p) => p._id === x.id).imageUrl, images[1]);
  await A.ok("DELETE", `/api/products/${x.id}/photo`);
  assert.deepEqual((await A.get(`/api/products/${x.id}/photos`)).images, [images[0]]);
});

test("a parcel is cancelled; where the courier has no address for it, a person confirms it", async () => {
  const x = await sku(), o = await order(x);
  await A.post(`/api/orders/${o._id}/status`, { status: "confirmed" });
  const s = await A.post("/api/fulfilment/shipments", { orderId: o._id, courierKey: "manual" });
  assert.equal((await A.post(`/api/fulfilment/shipments/${s._id}/cancel`)).status, "cancelled");
});

test("a chat order that is too big, or a question about what to buy: a person, or the rules", async () => {
  const x = await A.post("/api/products", { name: `Gold watch ${run}`, price: 25000, stock: 3 }), cheap = await A.post("/api/products", { name: `Toy car ${run}`, price: 300, stock: 3 });
  const s = await A.post("/api/inbox/simulate", { text: "৩১০ টাকার মধ্যে কী সাজেস্ট করবেন?" });
  const c = await A.get(`/api/inbox/${s.conversationId}`), said = c.messages.filter((m) => m.from === "ai").at(-1);
  assert.match(said.text, /Toy car/); assert.doesNotMatch(said.text, /Gold watch/); assert.equal(said.meta.via, "database");
  assert.ok((await A.get(`/api/support/recommend?budget=500`)).matches.every((p) => p.price <= 500));
  // the bot's order, confirmed by the customer
  await A.put(`/api/inbox/${s.conversationId}/draft`, { name: "Rich", phone: "01766660001", address: "House 1, Road 1, Gulshan, Dhaka", district: "Dhaka", items: [{ productId: x._id, variantId: x.variants[0]._id, qty: 1 }] });
  mongo(`db.conversations.updateOne({_id:"${s.conversationId}"},{$set:{"draft.status":"awaiting_confirm"}})`);
  await A.post("/api/inbox/simulate", { text: "Confirm", conversationId: s.conversationId });
  const after_ = await A.get(`/api/inbox/${s.conversationId}`);
  assert.equal(after_.status, "needs_human"); assert.match(after_.handoffReason, /High-value order/); assert.ok(after_.aiPaused);
  assert.ok(cheap._id);
  const all = await A.get(`/api/inbox/${s.conversationId}/messages`);
  assert.equal(all.rows.length, after_.messages.length, "every message is in its own collection");
  assert.ok((await A.get(`/api/inbox?tab=all&q=${encodeURIComponent("সাজেস্ট")}`)).rows.some((r) => r._id === s.conversationId), "found by a word in the history");
});

test("a plan for a month has more than 10 ideas; texts come from the shop's own library first", async () => {
  const x = await sku();
  const plan = await A.post("/api/marketing/plan", { days: 30, perWeek: 5, platforms: ["Facebook"], language: "en", productIds: [x.id] });
  assert.equal(plan.ideas.length, 21); assert.ok(new Set(plan.ideas.map((i) => i.date.slice(0, 10))).size >= 15, "spread over the month");
  await A.post("/api/brand/copy-templates", { kind: "caption", name: "Own", text: "Library says: {product} {price}", language: "en" });
  await A.post("/api/brand/hashtags", { name: "Own", tags: ["#ours"] });
  const credits = (await A.get("/api/billing")).available, ask = { kind: "caption", platform: "Facebook", language: "en", productIds: [x.id] };
  const g = await A.post("/api/marketing/generate", ask);
  assert.equal(g.source, "library"); assert.match(g.data.caption, /Library says:.*৳500/); assert.ok(g.data.hashtags.includes("#ours"));
  assert.equal((await A.get("/api/billing")).available, credits, "free");
});

test("numbers for Prometheus need the token; backups run and can be put back", async () => {
  const head = (t) => fetch(`${BASE}/metrics`, { headers: t ? { Authorization: `Bearer ${t}` } : {} });
  assert.equal((await head()).status, 401); assert.equal((await head("x".repeat(30))).status, 401);
  const r = await head(env.METRICS_TOKEN), text = await r.text();
  assert.equal(r.status, 200);
  for (const m of ["mf_http_requests_total", "mf_http_request_seconds_bucket", "mf_queue_jobs", "mf_ai_provider_up", "mf_database_up 1"]) assert.ok(text.includes(m), m);
  assert.match(execFileSync("docker", ["exec", "mf2-worker", "node", "-e", "fetch('http://127.0.0.1:3000/metrics',{headers:{Authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.text()).then(t=>console.log(t.includes('service=\"worker\"')))"]).toString(), /true/);
  // not execFileSync: a backup and its check take minutes on a big database, and a blocked test process didn't see the
  // server close its idle connection; the next request failed with "write ECONNABORTED"
  const run_ = (...x) => new Promise((ok, no) => require("child_process").execFile("docker", ["exec", "mf2-backup", "sh", ...x], { env: { ...process.env, MSYS_NO_PATHCONV: "1" }, maxBuffer: 1 << 24 }, (e, out) => (e ? no(e) : ok(String(out)))));
  assert.match(await run_("/scripts/backup.sh", "now"), /backup db-/);
  assert.match(await run_("/scripts/backup.sh", "verify"), /verified db-.* \d{3,} documents/);
  await assert.rejects(run_("/scripts/restore.sh", "db-x.archive.gz", "--yes"));
  assert.ok((await admin.get("/api/admin/health")).backup.ok);
});

test("log lines are JSON and say which shop and request they belong to", async () => {
  const id = `log-${run}`;
  await A.raw("POST", "/api/analytics/reports", { days: 1 }, { "X-Request-Id": id });
  const r = await A.raw("GET", "/api/orders", undefined, { "X-Request-Id": id });
  assert.equal(r.headers.get("x-request-id"), id);
  const lines = execFileSync("docker", ["logs", "--tail", "40", "mf2-web"]).toString().trim().split("\n").filter((l) => l.startsWith("{"));
  assert.ok(lines.length && lines.every((l) => { const x = JSON.parse(l); return x.time && x.level && x.service === "web" && "tenantId" in x; }));
});

test("the benchmark gate is on: families that did not pass use rules and templates, and nothing is charged (AI-BENCH-04)", async () => {
  const ai = await admin.get("/api/admin/ai");
  assert.equal(ai.gate, true);
  const passed = new Set(ai.routes.filter((r) => r.passed).map((r) => r.task));
  const credits = (await A.get("/api/billing")).available, x = await sku();
  const g = await A.post("/api/marketing/generate", { kind: "caption", platform: "Facebook", language: "en", productIds: [x.id], topic: `Gate ${run}`, mode: "ai" });
  if (!passed.has("content.caption")) { assert.equal(g.source, "template"); assert.equal((await A.get("/api/billing")).available, credits); }
  assert.ok(g.data.caption.length > 10);
});

test("the workspace can ask its admins for two-step login", async () => {
  await A.no(400, "PUT", "/api/settings/security", { requireMfa: "admins" }); // not before the person has it
  const b = client();
  await b.post("/api/auth/signup", { name: "Owner", email: `mfa.${run}@example.com`, password: "Passw0rd!x", business: `Mfa ${run}` });
  const id = (await b.get("/api/auth/me")).org;
  mongo(`db.organizations.updateOne({_id:"${id}"},{$set:{"security.requireMfa":"admins"}})`);
  const c = client();
  await c.post("/api/auth/login", { email: `mfa.${run}@example.com`, password: "Passw0rd!x" });
  assert.equal((await c.no(403, "GET", "/api/orders")).code, "MFA_SETUP");
  assert.ok((await c.get("/api/auth/me")).needsMfa);
  const { secret } = await c.post("/api/auth/mfa/setup");
  await c.post("/api/auth/mfa/confirm", { code: totp(secret) });
  await c.get("/api/orders");
  await c.put("/api/settings/security", { requireMfa: "everyone" });
});

test("a brand's logo is a picture of this shop's library, and a half edit keeps it", async () => {
  for (const logoUrl of ["https://example.com/logo.png", "a".repeat(24), "x"]) await A.no(400, "POST", "/api/brand/brands", { name: "Logo", logoUrl });
  const b = await A.post("/api/brand/brands", { name: "Logo", logoUrl: "/photos/abc" });
  assert.equal((await A.put(`/api/brand/brands/${b._id}`, { name: "Logo 2" })).logoUrl, "/photos/abc");
  assert.equal((await A.put(`/api/brand/brands/${b._id}`, { logoUrl: "" })).logoUrl, "");
});

test("branch collection, digital delivery and loyalty points (SRS 9.10, 9.13)", async () => {
  const br = await A.post("/api/team/branches", { name: `Gulshan ${run}`, address: "Road 90, Gulshan 2", district: "Dhaka" });
  const p = await A.post("/api/products", { name: `Pickup ${run}`, price: 1000, stock: 5 });
  // collected at the branch: no delivery fee, a code, delivered only with that code
  const o = await A.post("/api/orders", { customerName: "Collect", phone: "01755500001", fulfilment: "pickup", pickupBranchId: br._id, items: [{ productId: p._id, qty: 1 }] });
  assert.equal(o.fulfilment.mode, "pickup"); assert.equal(o.deliveryFee, 0); assert.equal(o.total, 1000);
  await A.no(400, "POST", `/api/orders/${o._id}/ready`); // not before it is confirmed
  await A.post(`/api/orders/${o._id}/status`, { status: "confirmed" });
  const ready = await A.post(`/api/orders/${o._id}/ready`);
  assert.match(ready.pickupCode, /^\d{6}$/);
  await A.no(400, "POST", `/api/orders/${o._id}/collect`, { code: "000000" });
  assert.equal((await A.post(`/api/orders/${o._id}/collect`, { code: ready.pickupCode })).status, "delivered");
  await A.no(400, "POST", "/api/orders", { customerName: "X", phone: "01755500009", fulfilment: "pickup", items: [{ productId: p._id, qty: 1 }] });
  // digital: only for digital products, the link after the payment, valid only with the token
  await A.no(400, "PUT", `/api/products/${p._id}`, { digital: { url: "http://insecure.example.com/f.pdf" } });
  const d = await A.post("/api/products", { name: `Ebook ${run}`, price: 300, stock: 100, digital: { url: "https://files.example.com/book.pdf" } });
  await A.no(400, "POST", "/api/orders", { customerName: "D", phone: "01755500002", fulfilment: "digital", items: [{ productId: p._id, qty: 1 }] });
  const od = await A.post("/api/orders", { customerName: "Digi", phone: "01755500002", fulfilment: "digital", items: [{ productId: d._id, qty: 1 }] });
  assert.equal(od.deliveryFee, 0);
  await A.no(400, "POST", `/api/orders/${od._id}/send-download`);
  mongo(`db.orders.updateOne({_id:"${od._id}"},{$set:{paid:true}})`);
  const { link } = await A.post(`/api/orders/${od._id}/send-download`);
  const page = await client().raw("GET", new URL(link, BASE).pathname);
  assert.equal(page.status, 302, "one file: straight to it"); assert.equal(page.headers.get("location"), "https://files.example.com/book.pdf");
  assert.equal((await client().raw("GET", "/d/not-a-real-token-123456")).status, 404);
  // loyalty: points come from what was spent; at most the shop's share of the order; given back on cancel
  mongo(`db.customers.updateOne({organizationId:"${org}",phone:"01755500001"},{$set:{loyaltyPoints:500}})`);
  const q = await A.get(`/api/orders/loyalty/quote?phone=01755500001&points=500&subtotal=1000`);
  assert.equal(q.points, 200, "20% of 1000 at 1 taka per point");
  const ol = await A.post("/api/orders", { customerName: "Collect", phone: "01755500001", fulfilment: "pickup", pickupBranchId: br._id, redeemPoints: 500, items: [{ productId: p._id, qty: 1 }] });
  assert.equal(ol.loyaltyPointsUsed, 200); assert.equal(ol.total, 800);
  assert.equal(JSON.parse(mongo(`JSON.stringify(db.customers.findOne({organizationId:"${org}",phone:"01755500001"}).loyaltyPoints)`)), 300);
  await A.post(`/api/orders/${ol._id}/status`, { status: "cancelled", note: "test" });
  const cu = JSON.parse(mongo(`JSON.stringify(db.customers.findOne({organizationId:"${org}",phone:"01755500001"},{loyaltyPoints:1,loyaltyRedeemed:1,totalSpent:1}))`));
  assert.equal(cu.loyaltyRedeemed, 0, "the points of a cancelled order come back");
  assert.equal(cu.loyaltyPoints, 10, "1 point per 100 taka of the delivered order, nothing redeemed");
  // money is a decimal in the database and a number in the API
  assert.equal(mongo(`db.orders.findOne({_id:"${ol._id}"}).total instanceof Decimal128`).trim(), "true");
});

test("calls are logged and book an appointment with the free-place check; trends and campaign ideas", async () => {
  const pkg = await A.post("/api/catalogue/services", { name: `Consult ${run}`, durationMin: 30, price: 500, capacity: 1 });
  const call = await A.post("/api/crm/calls", { phone: "01755500003", direction: "inbound", outcome: "answered", durationSec: 95, summary: "Wants a consultation", customerName: "Caller" });
  await A.no(400, "POST", "/api/crm/calls", { phone: "01755500003", outcome: "maybe" });
  const slot = new Date(Date.now() + 3 * 86400e3).toISOString();
  const r = await A.post(`/api/crm/calls/${call._id}/book`, { packageId: pkg._id, slot });
  assert.equal(r.call.outcome, "booked"); assert.equal(r.booking.status, "confirmed");
  const call2 = await A.post("/api/crm/calls", { phone: "01755500004", outcome: "answered" });
  assert.equal((await A.no(409, "POST", `/api/crm/calls/${call2._id}/book`, { packageId: pkg._id, slot })).code, "SLOT_FULL");
  const rep = await A.get("/api/crm/calls/report?days=7");
  assert.equal(rep.total, 2); assert.equal(rep.booked, 1);
  // trends: counted from the shop's own data; a trend becomes an idea
  const t = await A.get("/api/marketing/trends?public=0");
  assert.ok(Array.isArray(t.rising) && Array.isArray(t.occasions) && t.public === null);
  const idea = await A.post("/api/marketing/trends/idea", { topic: `Eid ${run}`, why: "rising" });
  // an idea belongs to a campaign of this shop only
  const cid = crypto.randomBytes(12).toString("hex");
  mongo(`db.campaigns.insertOne({_id:"${cid}",organizationId:"${org}",name:"Eid ${run}",status:"paused",createdAt:new Date(),updatedAt:new Date()})`);
  await A.no(400, "PUT", `/api/marketing/ideas/${idea._id}`, { campaignId: "000000000000000000000000" });
  await A.put(`/api/marketing/ideas/${idea._id}`, { campaignId: cid });
  assert.deepEqual((await A.get(`/api/marketing/ideas?campaignId=${cid}`)).map((x) => x._id), [idea._id]);
  assert.ok(Array.isArray((await A.get("/api/analytics/filters")).creatives));
});


test("a new password doesn't replace the second step (last: it locks this login)", async () => {
  const s = await A.post("/api/auth/mfa/setup");
  await A.post("/api/auth/mfa/confirm", { code: totp(s.secret) });
  const { link } = await admin.post(`/api/admin/customers/${org}/link`);
  const N = client();
  const r = await N.post("/api/auth/set-password", { token: new URLSearchParams(link.split("?")[1]).get("token"), password: "Passw0rd!z" });
  assert.equal(r.mfa, true);
  assert.equal((await N.no(401, "GET", "/api/orders")).code, "MFA_REQUIRED");
  let last;
  for (let i = 0; i < 14; i++) { const C = client(); await C.post("/api/auth/login", { email, password: "Passw0rd!z" }); last = (await C.raw("POST", "/api/auth/mfa", { code: "000000" })).status; if (last === 429) break; }
  assert.equal(last, 429, "a new login gives no new tries");
});
