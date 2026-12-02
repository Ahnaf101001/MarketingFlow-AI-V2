// Live test of the Super Admin portal against the running stack.   npm run test:admin   (BASE_URL, default http://localhost:3100)
// It makes its own customers and deletes them at the end. Needs SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { cleanup } = require("./cleanup");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const env = Object.fromEntries((fs.existsSync(path.join(__dirname, "..", ".env")) ? fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8") : "").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36), DAY = 86400e3;

class Client {
  cookie = "";
  async raw(method, url, body) {
    const res = await fetch(BASE + url, { method, redirect: "manual", headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  }
  async ok(method, url, body) { const r = await this.raw(method, url, body); assert.ok(r.status < 300, `${method} ${url} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; }
  get(u) { return this.ok("GET", u); }
  post(u, b = {}) { return this.ok("POST", u, b); }
  put(u, b = {}) { return this.ok("PUT", u, b); }
  async refused(method, url, body, status) { const r = await this.raw(method, url, body); assert.equal(r.status, status, `${method} ${url} -> ${r.status} ${r.text.slice(0, 200)}`); return r; }
}
const A = new Client(), B = new Client(), admin = new Client(), anon = new Client();
const S = { made: [] };
const near = (a, b, ms = 120000) => Math.abs(new Date(a) - new Date(b)) < ms;

before(async () => {
  const signup = async (c, n) => { await c.post("/api/auth/signup", { name: n, email: `${n.toLowerCase()}.adm.${run}@example.com`, password: "Passw0rd!x", business: `${n} Portal ${run}` }); const org = (await c.get("/api/auth/me")).org; S.made.push([org, `${n} Portal ${run}`]); return org; };
  S.a = await signup(A, "Alpha");
  S.b = await signup(B, "Beta");
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
});
after(async () => { for (const [org, name] of S.made) await admin.raw("DELETE", `/api/admin/customers/${org}`, { confirmName: name }); if (S.plan) await admin.raw("DELETE", `/api/admin/plans/${S.plan}`); });

const one = async (id) => (await admin.get(`/api/admin/customers/${id}`)).customer;

after(() => cleanup(run));

test("only Super Admins: every admin address refuses shops and strangers, and answers the admin", async () => {
  const spec = await admin.get("/api/openapi.json");
  let n = 0, read = 0;
  for (const [p, ms] of Object.entries(spec.paths)) {
    if (!p.startsWith("/api/v1/admin/")) continue;
    for (const m of Object.keys(ms)) {
      const url = p.replace(/\{\w+\}/g, "x"), M_ = m.toUpperCase();
      await A.refused(M_, url, M_ === "GET" ? undefined : {}, 403);
      await anon.refused(M_, url, M_ === "GET" ? undefined : {}, 401);
      n++;
      if (m === "get") { const r = await admin.raw("GET", p.replace("/customers/{org}", `/customers/${S.a}`).replace(/\{\w+\}/g, "x")); assert.ok(r.status === 200 || r.status === 404, `${p} -> ${r.status} ${r.text.slice(0, 200)}`); read++; }
    }
  }
  assert.ok(n >= 80 && read >= 26, `${n} addresses, ${read} read`);
  const r = await anon.raw("GET", "/admin");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/#admin");
});

test("a new shop is on trial; the dashboard counts it", async () => {
  const s = (await admin.get("/api/admin/settings")).settings, c = await one(S.a);
  assert.equal(c.state, "trial");
  assert.equal(c.plan, "trial");
  if (s.trialDays) assert.ok(near(c.expiresAt, Date.now() + s.trialDays * DAY, 3600e3));
  const d = await admin.get("/api/admin/dashboard");
  for (const k of ["customers", "newCustomers7d", "activeSubscriptions", "paidActive", "trials", "expiredSubscriptions", "grace", "suspended", "connectedPages"]) assert.equal(typeof d.totals[k], "number", k);
  assert.equal(d.revenue.monthly.length, 6);
  assert.equal(d.totals.activeSubscriptions, d.totals.paidActive + d.totals.trials);
  const list = await admin.get(`/api/admin/customers?q=${run}`);
  assert.ok(list.rows.length >= 2);
  assert.ok((await admin.get(`/api/admin/customers?q=${run}&state=suspended`)).rows.length === 0);
});

test("a customer pays: waiting, then verified exactly once, with time, credits, invoice and receipt", async () => {
  const before_ = await one(S.a), dash = await admin.get("/api/admin/dashboard");
  await A.refused("POST", "/api/billing/payments", { planKey: "basic", amount: 1500, method: "bKash" }, 400); // no number
  await A.refused("POST", "/api/billing/payments", { planKey: "basic", amount: 1500, method: "Gold", reference: `T${run}1` }, 400);
  const p = await A.post("/api/billing/payments", { planKey: "basic", months: 2, amount: 3000, method: "bKash", reference: `T${run}1` });
  assert.equal(p.status, "pending");
  assert.equal((await one(S.a)).plan, "trial", "waiting gives nothing");
  await B.refused("POST", "/api/billing/payments", { planKey: "basic", amount: 1500, method: "bKash", reference: ` t${run}1` }, 409); // one transaction, one payment
  const d1 = await admin.get("/api/admin/dashboard");
  assert.equal(d1.revenue.pendingCount, dash.revenue.pendingCount + 1);
  assert.equal(d1.revenue.pendingAmount, dash.revenue.pendingAmount + 3000);
  assert.equal(d1.revenue.total, dash.revenue.total);

  const many = await Promise.all(Array.from({ length: 5 }, () => admin.raw("POST", `/api/admin/payments/${p._id}/verify`, {})));
  assert.equal(many.filter((r) => r.status === 200).length, 1, "verified once");
  assert.ok(many.filter((r) => r.status !== 200).every((r) => r.status === 409));
  const paid = many.find((r) => r.status === 200).json, c = await one(S.a);
  assert.equal(c.plan, "basic");
  assert.equal(c.state, "active");
  const want = new Date(before_.expiresAt); want.setUTCMonth(want.getUTCMonth() + 2);
  assert.ok(near(c.expiresAt, want, 4 * DAY), "added to the end of the trial");
  assert.ok(near(paid.periodStart, before_.expiresAt, 1000));
  const perMonth = (await admin.get("/api/admin/plans")).find((x) => x.key === "basic").limits.credits;
  assert.equal(c.subscription.credits, before_.subscription ? before_.subscription.credits + 2 * perMonth : c.subscription.credits);
  assert.equal(paid.creditsGiven, 2 * perMonth);
  assert.match(paid.receiptNumber, /^RCT-\d{4}-\d{6}$/);
  const inv = (await admin.get(`/api/admin/invoices?org=${S.a}`)).rows[0];
  assert.match(inv.number, /^INV-\d{4}-\d{6}$/);
  assert.equal(inv.status, "paid");
  assert.equal(inv.amount, 3000);
  assert.equal((await admin.get("/api/admin/dashboard")).revenue.total, dash.revenue.total + 3000);
  S.pay = paid; S.inv = inv;
});

test("invoice and receipt pages: for the admin and the customer, never for another shop", async () => {
  const r = await A.raw("GET", `/api/billing/payments/${S.pay._id}/receipt`);
  assert.ok(r.status === 200 && r.text.includes(S.pay.receiptNumber) && r.text.includes(`Alpha Portal ${run}`));
  assert.ok((await A.raw("GET", `/api/billing/invoices/${S.inv._id}/print`)).text.includes(S.inv.number));
  await B.refused("GET", `/api/billing/payments/${S.pay._id}/receipt`, undefined, 404);
  await B.refused("GET", `/api/billing/invoices/${S.inv._id}/print`, undefined, 404);
  assert.ok((await admin.raw("GET", `/api/admin/payments/${S.pay._id}/receipt`)).text.includes(S.pay.receiptNumber));
  assert.ok(!JSON.stringify(await B.get("/api/billing")).includes(S.pay._id));
  assert.ok((await admin.get(`/api/admin/receipts?q=${S.pay.receiptNumber}`)).rows.length === 1);
});

test("the admin records payments: paid, twice pressed, rejected, wrong input", async () => {
  const body = { org: S.b, planKey: "pro", months: 1, amount: 4500, method: "Cash", status: "paid", reference: `C${run}`, idemKey: `k-${run}` };
  const [x, y] = await Promise.all([admin.raw("POST", "/api/admin/payments", body), admin.raw("POST", "/api/admin/payments", body)]);
  assert.ok([x, y].some((r) => r.status === 200));
  const again = await admin.raw("POST", "/api/admin/payments", body);
  assert.equal(again.status, 200);
  assert.equal((await admin.get(`/api/admin/payments?org=${S.b}`)).total, 1, "pressed three times, one payment");
  assert.equal((await one(S.b)).plan, "pro");
  for (const [bad, why] of [[{ ...body, idemKey: "z1", reference: "", org: "nobody" }, "org"], [{ ...body, idemKey: "z2", reference: "", amount: -5 }, "amount"], [{ ...body, idemKey: "z3", reference: "", months: 1.5 }, "months"], [{ ...body, idemKey: "z4", reference: "", planKey: "gold" }, "plan"], [{ ...body, idemKey: "z5", reference: "", amount: "x" }, "text"], [{ ...body, idemKey: "z6", reference: "", planKey: { $ne: "" } }, "operator"]]) await admin.refused("POST", "/api/admin/payments", bad, 400, why);
  const w = await admin.post("/api/admin/payments", { org: S.b, planKey: "pro", amount: 100, method: "Nagad", reference: `N${run}`, status: "pending" });
  await admin.refused("POST", `/api/admin/payments/${w._id}/reject`, {}, 400);
  assert.equal((await admin.post(`/api/admin/payments/${w._id}/reject`, { note: "Not on the statement" })).status, "failed");
  await admin.refused("POST", `/api/admin/payments/${w._id}/refund`, { note: "test" }, 409);
  assert.equal((await admin.post(`/api/admin/payments/${w._id}/reopen`)).status, "pending");
  await admin.post(`/api/admin/payments/${w._id}/reject`, { note: "Still not there" });
  assert.equal((await B.get("/api/billing")).payments.find((p) => p._id === w._id).note, "Still not there");
});

test("refund: the invoice is void, time and unused credits go back when asked", async () => {
  const p = (await admin.get(`/api/admin/payments?org=${S.b}&status=paid`)).rows[0], before_ = await one(S.b);
  const r = await admin.post(`/api/admin/payments/${p._id}/refund`, { note: "Wrong plan", revoke: true });
  assert.equal(r.status, "refunded");
  await admin.refused("POST", `/api/admin/payments/${p._id}/refund`, { note: "again" }, 409);
  const c = await one(S.b);
  assert.ok(new Date(c.expiresAt) < new Date(before_.expiresAt));
  assert.equal(c.subscription.credits, before_.subscription.credits - p.creditsGiven);
  assert.equal((await admin.get(`/api/admin/invoices?org=${S.b}`)).rows.find((i) => i._id === p.invoiceId).status, "void");
});

test("invoices: made, paid through a payment, cancelled", async () => {
  const i = await admin.post("/api/admin/invoices", { org: S.b, planKey: "basic", months: 1 });
  assert.equal(i.status, "due");
  assert.equal((await B.get("/api/billing")).invoices.find((x) => x._id === i._id).amount, 1500);
  const before_ = await one(S.b);
  const done = await admin.post(`/api/admin/invoices/${i._id}/paid`, { method: "Bank transfer", reference: `B${run}` });
  assert.equal(done.status, "paid");
  assert.ok(done.paymentId);
  assert.ok(new Date((await one(S.b)).expiresAt) > new Date(before_.expiresAt));
  await admin.refused("POST", `/api/admin/invoices/${i._id}/paid`, { method: "Cash" }, 409);
  const j = await admin.post("/api/admin/invoices", { org: S.b, planKey: "pro" });
  assert.equal((await admin.post(`/api/admin/invoices/${j._id}/void`)).status, "void");
  const [k, l] = [await A.post("/api/billing/plan", { plan: "pro" }), await A.post("/api/billing/plan", { plan: "pro" })];
  assert.equal(k._id, l._id, "asked twice, one invoice");
});

test("subscriptions: extend, own price, discount, page limit, grace, expire, suspend, activate", async () => {
  const c = await one(S.a);
  const x = await admin.post(`/api/admin/subscriptions/${S.a}/extend`, { days: 10, reason: "goodwill" });
  assert.ok(near(x.expiresAt, +new Date(c.expiresAt) + 10 * DAY, 2000));
  await admin.refused("POST", `/api/admin/subscriptions/${S.a}/extend`, { days: 0 }, 400);
  const e = await admin.put(`/api/admin/subscriptions/${S.a}`, { customPrice: 1000, discountPercent: 10, pageLimit: 7, notes: "agreed" });
  assert.equal(e.pageLimit, 7);
  assert.equal((await admin.get(`/api/admin/customers/${S.a}/quote?plan=basic&months=3`)).total, 2700);
  assert.equal((await admin.get(`/api/admin/customers/${S.a}/quote?plan=pro&months=1`)).total, 4050, "the own price belongs to its plan");
  assert.equal((await A.get("/api/billing")).plan.limits.pages, 7);
  await admin.refused("PUT", `/api/admin/subscriptions/${S.a}`, { discountPercent: 120 }, 400);

  // ended, but in the grace period: still works
  await admin.put(`/api/admin/subscriptions/${S.a}`, { expiresAt: new Date(Date.now() - DAY).toISOString(), graceDays: 5 });
  assert.equal((await one(S.a)).state, "grace");
  assert.equal((await A.get("/api/auth/me")).blocked, null);
  // ended now: blocked, except paying
  const ended = await admin.post(`/api/admin/customers/${S.a}/expire`, { reason: "test" });
  assert.equal(ended.state, "expired");
  assert.equal((await A.get("/api/auth/me")).blocked, "expired");
  await A.refused("GET", "/api/orders", undefined, 403);
  await A.refused("POST", "/api/billing/plan", { plan: "trial" }, 403);
  assert.equal((await A.get("/api/billing")).state, "expired");
  const w = await A.post("/api/billing/payments", { planKey: "basic", amount: 900, method: "bKash", reference: `T${run}2` });
  const v = await admin.post(`/api/admin/payments/${w._id}/verify`);
  assert.ok(near(v.periodStart, Date.now(), 60000), "after the end it starts from the payment");
  assert.equal((await A.get("/api/auth/me")).blocked, null, "works again at once");
  assert.equal((await one(S.a)).graceDays, null, "and has its grace period again");

  await admin.refused("POST", `/api/admin/customers/${S.a}/suspend`, {}, 400);
  assert.equal((await admin.post(`/api/admin/customers/${S.a}/suspend`, { reason: "chargeback" })).state, "suspended");
  await A.refused("GET", "/api/orders", undefined, 403);
  await A.refused("GET", "/api/billing", undefined, 403);
  assert.equal((await admin.post(`/api/admin/customers/${S.a}/activate`)).state, "active");
  await A.get("/api/orders");
  const me = (await admin.get("/api/auth/me")).org;
  await admin.refused("POST", `/api/admin/customers/${me}/suspend`, { reason: "oops" }, 400);
  await admin.refused("PUT", `/api/admin/customers/${me}`, { suspended: true }, 400);
});

test("plans: new, changed, moved, deleted; credits given and taken", async () => {
  const key = `t${run}`.slice(0, 20);
  S.plan = key;
  await admin.refused("POST", "/api/admin/plans", { key: "Bad Key", name: "x" }, 400);
  await admin.post("/api/admin/plans", { key, name: "Test plan", price: 2000, limits: { credits: 500, pages: 2, hack: 5 } });
  await admin.refused("POST", "/api/admin/plans", { key, name: "Again", price: 1 }, 409);
  const p = await admin.put(`/api/admin/plans/${key}`, { price: 2500, limits: { users: 9 } });
  assert.deepEqual(p.limits, { credits: 500, pages: 2, users: 9 }, "unknown limits are not taken, others stay");
  await admin.refused("PUT", `/api/admin/plans/${key}`, { price: -1 }, 400);
  await admin.put(`/api/admin/customers/${S.b}`, { plan: key });
  await admin.refused("DELETE", `/api/admin/plans/${key}`, undefined, 409);
  assert.equal((await admin.post(`/api/admin/plans/${key}/move`, { to: "basic" })).moved, 1);
  await admin.ok("DELETE", `/api/admin/plans/${key}`);
  await admin.refused("DELETE", "/api/admin/plans/pro", undefined, 400);

  const before_ = (await one(S.b)).subscription.credits;
  assert.equal((await admin.post("/api/admin/credits", { org: S.b, amount: 250, note: "bonus" })).credits, before_ + 250);
  await admin.refused("POST", "/api/admin/credits", { org: S.b, amount: -9999999 }, 409);
  const row = (await admin.get("/api/admin/credits")).rows.find((c) => c._id === S.b);
  assert.equal(row.credits, before_ + 250);
});

test("taxonomy is data: business model, category, subcategory", async () => {
  const name = `Dropship ${run}`;
  const m = await admin.post("/api/admin/taxonomy/models", { name });
  assert.ok((await A.get("/api/onboarding/taxonomy")).models.includes(name));
  await admin.refused("POST", "/api/admin/taxonomy/models", { name }, 409);
  await admin.put(`/api/admin/taxonomy/models/${m.key}`, { active: false });
  assert.ok(!(await A.get("/api/onboarding/taxonomy")).models.includes(name));
  await admin.ok("DELETE", `/api/admin/taxonomy/models/${m.key}`);
  await admin.refused("DELETE", "/api/admin/taxonomy/models/b2c", undefined, 409); // in use
  await admin.refused("PUT", "/api/admin/taxonomy/categories/nothing", { name: "x" }, 404);
  await admin.refused("PUT", "/api/admin/taxonomy/categories/e_commerce_online_retail", { name: " " }, 400);
});

test("alerts: made once, closed when the reason is gone; announcement", async () => {
  await admin.put(`/api/admin/subscriptions/${S.a}`, { expiresAt: new Date(Date.now() + DAY / 2).toISOString() });
  const go = async () => { for (let i = 0; i < 10; i++) { const r = await admin.post("/api/admin/alerts/run"); if (!r.busy) return r; await new Promise((x) => setTimeout(x, 1000)); } };
  await go(); await go();
  const mine = (await admin.get("/api/admin/alerts?status=open")).rows.filter((a) => a.orgId === S.a && a.kind === "expiring");
  assert.equal(mine.length, 1);
  assert.ok((await A.get("/api/notifications")).rows.some((n) => n.title === "Your plan ends soon"));
  assert.equal((await admin.post(`/api/admin/alerts/${mine[0]._id}/ack`)).status, "acknowledged");
  await admin.post(`/api/admin/subscriptions/${S.a}/extend`, { days: 60 });
  await go();
  assert.equal((await admin.get("/api/admin/alerts?status=resolved")).rows.find((a) => a._id === mine[0]._id).resolvedBy, "system");
  assert.equal((await admin.raw("POST", "/api/admin/alerts/announce", { title: "x" })).status, 400);
  await admin.post(`/api/admin/customers/${S.a}/notify`, { title: `Hello ${run}`, message: "Test" });
  assert.ok((await A.get("/api/notifications")).rows.some((n) => n.title === `Hello ${run}`));
});

test("settings are checked, logged and used", async () => {
  const { settings: s } = await admin.get("/api/admin/settings");
  for (const bad of [{ graceDays: -1 }, { trialDays: "x" }, { currency: "taka" }, { reminderDays: [] }, { sellerName: "" }]) await admin.refused("PUT", "/api/admin/settings", bad, 400);
  await admin.refused("PUT", "/api/admin/settings", { requireAdminMfa: true }, 403); // not without your own two-step login
  const r = await admin.put("/api/admin/settings", { reminderDays: "1, 7,3", sellerTaxId: `BIN-${run}`, unknown: 1 });
  assert.deepEqual(r.settings.reminderDays, [7, 3, 1]);
  assert.ok(!("unknown" in r.settings));
  assert.ok((await admin.raw("GET", `/api/admin/invoices/${S.inv._id}/print`)).text.includes(`BIN-${run}`));
  await admin.put("/api/admin/settings", { reminderDays: s.reminderDays, sellerTaxId: s.sellerTaxId });
  assert.ok((await admin.get("/api/admin/audit?action=settings")).rows.some((x) => x.action === "settings.changed" && x.summary.includes("sellerTaxId")));
});

test("audit log: searched, paged, exported; nothing can change it", async () => {
  const a = await admin.get(`/api/admin/audit?org=${S.a}&action=payment`);
  assert.ok(a.rows.some((r) => r.action === "payment.verified") && a.rows.every((r) => r.organizationId === S.a));
  assert.ok(a.total >= 2 && a.pageSize === 50);
  assert.ok((await admin.get("/api/admin/audit?page=2")).page === 2);
  assert.equal((await admin.get("/api/admin/audit?from=2001-01-01&to=2001-01-02")).total, 0);
  const csv = await admin.raw("GET", `/api/admin/audit/export?org=${S.a}`);
  assert.ok(csv.status === 200 && /text\/csv/.test(csv.headers.get("content-type")) && csv.text.includes("payment.verified"));
  for (const m of ["PUT", "DELETE", "POST"]) await admin.refused(m, `/api/admin/audit/${a.rows[0]._id}`, {}, 404);
});

test("paid AI stays locked: no key, no authorisation, not without two-step login", async () => {
  const ai = await admin.get("/api/admin/ai");
  assert.ok(ai.providers.every((p) => !p.paid || !p.enabled));
  const no = await admin.raw("POST", "/api/admin/ai/paid/authorise", { providerKey: "openai", reason: "we want to try it", monthlyCap: 10, expiresAt: new Date(Date.now() + DAY), plans: ["pro"] });
  assert.equal(no.status, 403);
  assert.match(no.json.code, /^MFA_/);
  assert.equal((await admin.raw("PUT", "/api/admin/ai/paid/provider", { key: "openai", apiKey: "x" })).status, 403);
  assert.equal((await admin.get("/api/admin/ai/costs")).paidExpense, 0);
});

test("a deleted customer: logins and data go, books and audit stay", async () => {
  const [org, name] = S.made[1];
  await admin.refused("DELETE", `/api/admin/customers/${org}`, { confirmName: "wrong" }, 400);
  await admin.ok("DELETE", `/api/admin/customers/${org}`, { confirmName: name });
  await B.refused("GET", "/api/auth/me", undefined, 401);
  await admin.refused("GET", `/api/admin/customers/${org}`, undefined, 404);
  assert.ok((await admin.get(`/api/admin/payments?org=${org}`)).rows.every((p) => p.customerName === name && p.gone), "no link to a page that is gone");
  assert.ok((await admin.get(`/api/admin/audit?org=${org}`)).total > 0);
});
