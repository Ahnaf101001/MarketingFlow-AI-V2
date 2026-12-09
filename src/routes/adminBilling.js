// Super Admin: dashboard, customers' subscriptions, plans and prices, credits, payments and their verification,
// invoices and receipts, alerts, the audit log and the platform's settings. Mounted at /api/admin after requireAdmin.
//
//   GET  /dashboard                                  GET/POST /payments       POST /payments/:id/verify|reject|reopen|refund
//   GET  /customers/:org  (detail)                   GET  /payments/:id/receipt
//   POST /customers/:org/suspend|activate|expire     GET/POST /invoices       GET /invoices/:id/print   POST /invoices/:id/paid|void
//   POST /customers/:org/notify                      GET  /receipts
//   GET  /customers/:org/quote                       GET  /alerts   POST /alerts/run|read|announce   POST /alerts/:id/ack|resolve
//   GET  /subscriptions  PUT /subscriptions/:org     GET  /audit    GET /audit/export
//   POST /subscriptions/:org/extend                  GET/PUT /settings
//   GET/POST /plans  PUT/DELETE /plans/:key  POST /plans/:key/move      GET/POST /credits
const router = require("express").Router();
const M = require("../models");
const { handle, fail } = require("../lib/errors");
const { pick, escapeRegex, DAY } = require("../lib/utils");
const { requireFreshMfa, forgetSessions } = require("../middleware/auth");
const { audit } = require("../platform/audit");
const { notify } = require("../lib/notify");
const credits = require("../ai/credits");
const S = require("../services/subscriptions");
const alerts = require("../services/platformAlerts");
const settings = require("../services/platformSettings");
const config = require("../config");

const PAGE = 50;
// rows of several workspaces with the workspace's name
async function named(rows) {
  const orgs = await M.Organization.find({ _id: { $in: [...new Set(rows.map((r) => r.organizationId))] } }).select("name").lean();
  return rows.map((r) => ({ ...r, gone: !orgs.some((o) => o._id === r.organizationId) || undefined, workspace: orgs.find((o) => o._id === r.organizationId)?.name || (r.organizationId === "platform" ? "Platform" : r.customerName || "(deleted workspace)") }));
}
// About one customer: the customer's own audit log shows it too
const log = (req, action, o = {}) => audit(o.org || "platform", action, { actor: req.user, ip: req.ip, requestId: req.requestId, ...o });
const paging = (req) => { const page = Math.max(1, Math.floor(Number(req.query.page)) || 1); return { page, skip: (page - 1) * PAGE }; };
// the last moment of a day in Dhaka
function endOfDay(v) {
  const d = new Date(`${String(v).slice(0, 10)}T23:59:59+06:00`);
  if (isNaN(d)) throw fail(400, "Write the date like 2026-12-31");
  return d;
}
// Money going out: a fresh code, when this Super Admin has two-step login (always, when the settings ask for it)
const stepUp = async (req) => { if (req.user.mfaOn || settings.current().requireAdminMfa) await requireFreshMfa(req); };
async function customerOrg(id, { platform = false } = {}) {
  const c = await S.customer(id);
  if (!platform && c.kind === "platform") throw fail(400, "This is the platform's own workspace");
  return c;
}

/* ---------- dashboard ---------- */
router.get("/dashboard", handle(async (req, res) => res.json(await S.dashboard())));

// the counters in the menu
router.get("/counts", handle(async (req, res) => { const [alerts, pending] = await Promise.all([M.PlatformAlert.countDocuments({ status: "open", read: false }), M.SubscriptionPayment.countDocuments({ status: "pending" })]); res.json({ alerts, pending }); }));

/* ---------- customers ---------- */
router.get("/customers/:org", handle(async (req, res) => {
  const c = await S.customer(req.params.org), id = c._id, month = new Date().toISOString().slice(0, 7);
  const [users, members, pages, payments, invoices, ledger, log_, usage, counts] = await Promise.all([
    M.User.find({ organizationId: id }).select("name email lastLoginAt mfaOn createdAt").sort({ createdAt: 1 }).lean(),
    M.Membership.find({ organizationId: id }).lean(),
    M.SocialAccount.find({ organizationId: id }).sort({ platform: 1 }).lean(),
    M.SubscriptionPayment.find({ organizationId: id }).sort({ createdAt: -1 }).limit(50).lean(),
    M.SubscriptionInvoice.find({ organizationId: id }).sort({ createdAt: -1 }).limit(50).lean(),
    M.CreditLedger.find({ organizationId: id }).sort({ createdAt: -1 }).limit(30).lean(),
    M.AuditLog.find({ organizationId: id }).sort({ createdAt: -1 }).limit(40).lean(),
    M.AiUsageRecord.aggregate([{ $match: { organizationId: id, month } }, { $group: { _id: "$costType", n: { $sum: 1 }, credits: { $sum: "$credits" } } }]),
    Promise.all([M.Product, M.Order, M.Conversation, M.Customer].map((m) => m.countDocuments({ organizationId: id }))),
  ]);
  res.json({ customer: c, users: users.map((u) => ({ ...u, role: members.find((m) => m.userId === u._id)?.role || "owner" })), pages, payments, invoices, ledger, log: log_, usage, counts: { products: counts[0], orders: counts[1], chats: counts[2], customers: counts[3] } });
}));
async function setState(req, set, action, summary, message) {
  const c = await customerOrg(req.params.org);
  await M.Organization.updateOne({ _id: c._id }, { $set: set });
  forgetSessions();
  await log(req, action, { org: c._id, entity: "customer", entityId: c._id, summary: `${c.name}${summary ? `: ${summary}` : ""}`, before: { state: c.state, expiresAt: c.expiresAt }, after: set });
  if (message) await notify(c._id, message[0], message[1], "billing");
  return S.customer(c._id);
}
router.post("/customers/:org/suspend", handle(async (req, res) => {
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (reason.length < 3) throw fail(400, "Write the reason");
  res.json(await setState(req, { suspended: true, suspendReason: reason }, "customer.suspended", reason));
}));
router.post("/customers/:org/activate", handle(async (req, res) => res.json(await setState(req, { suspended: false, suspendReason: "" }, "customer.activated", "", ["Your account is active again", ""]))));
// the subscription ends now (no grace period)
router.post("/customers/:org/expire", handle(async (req, res) => res.json(await setState(req, { expiresAt: new Date(), graceDays: 0 }, "customer.expired", String(req.body.reason || "").slice(0, 300), ["Your plan has ended", "Renew the plan to continue."]))));
router.post("/customers/:org/notify", handle(async (req, res) => {
  const c = await customerOrg(req.params.org, { platform: true }), title = String(req.body.title || "").trim().slice(0, 120);
  if (title.length < 2) throw fail(400, "Write a title");
  const r = await notify(c._id, title, String(req.body.message || "").trim().slice(0, 300), "billing", { wait: true });
  const email = require("../platform/notifications").emailStatus();
  await log(req, "customer.notified", { org: c._id, entity: "customer", entityId: c._id, summary: `${title} · in app${r.emails ? ` · ${r.emails} email(s)` : ""}${r.pushes ? ` · ${r.pushes} device(s)` : ""}` });
  res.json({ ok: true, inApp: r.inApp, emails: r.emails, pushes: r.pushes, emailMode: email.mode, emailNote: email.note });
}));
router.get("/customers/:org/quote", handle(async (req, res) => {
  const months = Number(req.query.months || 1);
  if (!Number.isInteger(months) || months < 1 || months > 36) throw fail(400, "Months: 1 to 36");
  const c = await S.customer(req.params.org), q = await S.quote(c._id, req.query.plan, months);
  res.json({ ...q, ...S.period(c.expiresAt, new Date(), months) });
}));

/* ---------- subscriptions ---------- */
router.get("/subscriptions", handle(async (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase(), state = String(req.query.state || ""), plan = String(req.query.plan || "");
  const all = (await S.customers()).filter((c) => c.kind === "customer");
  const rows = all.filter((c) => (!state || c.state === state) && (!plan || c.plan === plan) && (!q || `${c.name} ${c.owner?.email || ""} ${c.owner?.name || ""}`.toLowerCase().includes(q)));
  res.json({ rows, counts: Object.fromEntries([["all", all.length], ...S.STATES.map((s) => [s, all.filter((c) => c.state === s).length])]), plans: await M.Plan.find().sort({ price: 1 }).lean() });
}));
router.put("/subscriptions/:org", handle(async (req, res) => {
  const b = req.body, c = await customerOrg(req.params.org), org = {}, sub = {};
  const number = (v, name, lo, hi) => { if (v === "" || v == null) return null; const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) throw fail(400, `${name}: ${lo} to ${hi}`); return n; };
  if (b.planKey !== undefined) { if (!(await M.Plan.exists({ key: String(b.planKey) }))) throw fail(400, "Unknown plan"); org.plan = sub.planKey = String(b.planKey); }
  if (b.status !== undefined) { if (!["trial", "active", "cancelled"].includes(b.status)) throw fail(400, "Unknown status"); sub.status = b.status; if (b.status === "cancelled") { org.expiresAt = new Date(); org.graceDays = 0; sub.cancelAtEnd = true; } else sub.cancelAtEnd = false; }
  if (b.startedAt) { const d = new Date(b.startedAt); if (isNaN(d)) throw fail(400, "Check the start date"); sub.startedAt = d; }
  if (b.expiresAt !== undefined && sub.status !== "cancelled") { org.expiresAt = b.expiresAt ? endOfDay(b.expiresAt) : null; if (org.expiresAt) sub.renewsAt = org.expiresAt; }
  if (b.graceDays !== undefined && sub.status !== "cancelled") org.graceDays = number(b.graceDays, "Grace days", 0, 90);
  if (b.pageLimit !== undefined) { const n = number(b.pageLimit, "Pages", 1, 1000), limits = { ...(c.limits || {}) }; if (n === null) delete limits.pages; else limits.pages = n; org.limits = Object.keys(limits).length ? limits : null; }
  if (b.customPrice !== undefined) sub.customPrice = number(b.customPrice, "Own price", 0, 1e7);
  if (b.discountPercent !== undefined) sub.discountPercent = number(b.discountPercent, "Discount", 0, 100) || 0;
  if (b.notes !== undefined) sub.notes = String(b.notes).slice(0, 500);
  await credits.subscription(c._id);
  if (Object.keys(org).length) await M.Organization.updateOne({ _id: c._id }, { $set: org });
  if (Object.keys(sub).length) await M.Subscription.updateOne({ organizationId: c._id }, { $set: sub });
  forgetSessions();
  await log(req, "subscription.changed", { org: c._id, entity: "subscription", entityId: c._id, summary: c.name, before: { plan: c.plan, expiresAt: c.expiresAt, graceDays: c.graceDays, limits: c.limits, ...c.subscription }, after: { ...org, ...sub } });
  res.json(await S.customer(c._id));
}));
router.post("/subscriptions/:org/extend", handle(async (req, res) => {
  const days = Number(req.body.days), c = await customerOrg(req.params.org);
  if (!Number.isInteger(days) || !days || Math.abs(days) > 730) throw fail(400, "Write a whole number of days (negative = shorter)");
  if (!c.expiresAt) throw fail(400, "This subscription has no end date");
  // from now, when it already ended
  const from = days > 0 ? Math.max(Date.now(), +new Date(c.expiresAt)) : +new Date(c.expiresAt), end = new Date(from + days * DAY);
  await M.Organization.updateOne({ _id: c._id }, { expiresAt: end });
  await M.Subscription.updateOne({ organizationId: c._id }, { renewsAt: end });
  forgetSessions();
  await log(req, "subscription.extended", { org: c._id, entity: "subscription", entityId: c._id, summary: `${c.name}: ${days > 0 ? "+" : ""}${days} days${req.body.reason ? `, ${req.body.reason}` : ""}`, before: { expiresAt: c.expiresAt }, after: { expiresAt: end } });
  res.json(await S.customer(c._id));
}));

/* ---------- plans ---------- */
const LIMITS = ["credits", "users", "pages", "aiPerMinute", "aiPerDay", "branches", "clients"];
function planFields(b, old = {}) {
  const set = pick(b, ["name", "features", "active", "description", "order", "period"]);
  if (set.name !== undefined) { set.name = String(set.name).trim().slice(0, 60); if (set.name.length < 2) throw fail(400, "Write the plan's name"); }
  if (b.price !== undefined) { const n = Number(b.price); if (b.price === "" || !Number.isFinite(n) || n < 0 || n > 1e7) throw fail(400, "Write the price"); set.price = n; }
  if (b.limits !== undefined) {
    const limits = { ...(old.limits || {}) };
    for (const [k, v] of Object.entries(b.limits || {})) {
      if (!LIMITS.includes(k)) continue;
      if (v === "" || v == null) { delete limits[k]; continue; }
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 1e9) throw fail(400, `${k}: write a whole number`);
      limits[k] = n;
    }
    set.limits = limits;
  }
  if (set.features !== undefined) set.features = [].concat(set.features).map((x) => String(x).trim()).filter(Boolean).slice(0, 40);
  return set;
}
router.get("/plans", handle(async (req, res) => {
  const [plans, use] = await Promise.all([M.Plan.find().sort({ price: 1 }).lean(), S.customers()]);
  res.json(plans.map((p) => ({ ...p, customers: use.filter((c) => c.kind === "customer" && c.plan === p.key).length })));
}));
router.post("/plans", handle(async (req, res) => {
  const key = String(req.body.key || "").trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,30}$/.test(key)) throw fail(400, "Key: small letters and numbers, like growth");
  if (await M.Plan.exists({ key })) throw fail(409, "This key is already used");
  const set = planFields(req.body);
  if (!set.name) throw fail(400, "Write the plan's name");
  const p = await M.Plan.create({ ...set, key, currency: settings.current().currency });
  await log(req, "plan.created", { entity: "plan", entityId: key, summary: set.name, after: set });
  res.json(p);
}));
router.put("/plans/:key", handle(async (req, res) => {
  const old = await M.Plan.findOne({ key: req.params.key }).lean();
  if (!old) throw fail(404, "Plan not found");
  const set = planFields(req.body, old);
  if (set.active === false && old.key === "trial") throw fail(400, "The trial plan is needed for new shops");
  const p = await M.Plan.findOneAndUpdate({ key: old.key }, set, { new: true });
  await log(req, "plan.changed", { entity: "plan", entityId: old.key, summary: old.name, before: pick(old, Object.keys(set)), after: set });
  res.json(p);
}));
router.post("/plans/:key/move", handle(async (req, res) => {
  const to = String(req.body.to || ""), from = req.params.key;
  if (to === from || !(await M.Plan.exists({ key: to }))) throw fail(400, "Choose another plan");
  const orgs = [].concat(req.body.orgs || []).map(String);
  const list = (await S.customers()).filter((c) => c.kind === "customer" && c.plan === from && (!orgs.length || orgs.includes(c._id)));
  for (const c of list) {
    await M.Organization.updateOne({ _id: c._id }, { plan: to });
    await M.Subscription.updateOne({ organizationId: c._id }, { planKey: to, customPrice: null });
  }
  forgetSessions();
  await log(req, "plan.moved", { entity: "plan", entityId: from, summary: `${list.length} customers: ${from} → ${to}`, after: { orgs: list.map((c) => c._id) } });
  res.json({ moved: list.length });
}));
router.delete("/plans/:key", handle(async (req, res) => {
  const p = await M.Plan.findOne({ key: req.params.key }).lean();
  if (!p) throw fail(404, "Plan not found");
  if (credits.PLANS.some((x) => x.key === p.key)) throw fail(400, "A built-in plan can be switched off, not deleted");
  if (await M.Organization.exists({ plan: p.key })) throw fail(409, "Customers use this plan: move them first");
  if (await M.SubscriptionPayment.exists({ planKey: p.key, status: "pending" })) throw fail(409, "A payment for this plan is waiting");
  await M.Plan.deleteOne({ key: p.key });
  await log(req, "plan.deleted", { entity: "plan", entityId: p.key, summary: p.name, before: p });
  res.json({ ok: true });
}));

/* ---------- credits ---------- */
router.get("/credits", handle(async (req, res) => {
  const list = (await S.customers()).filter((c) => c.subscription), month = new Date().toISOString().slice(0, 7);
  const [used, ledger, plans] = await Promise.all([M.CreditLedger.aggregate([{ $match: { kind: "use", createdAt: { $gte: new Date(`${month}-01T00:00:00Z`) } } }, { $group: { _id: "$organizationId", n: { $sum: "$amount" } } }]), M.CreditLedger.find({ kind: { $ne: "use" } }).sort({ createdAt: -1 }).limit(100).lean(), M.Plan.find().lean()]);
  res.json({ rows: list.map((c) => ({ _id: c._id, name: c.name, kind: c.kind, planName: c.planName, state: c.state, credits: c.subscription.credits, reserved: c.subscription.reserved, available: c.subscription.credits - c.subscription.reserved, perMonth: c.limits?.credits ?? plans.find((p) => p.key === c.plan)?.limits?.credits ?? 0, usedThisMonth: -(used.find((u) => u._id === c._id)?.n || 0), renewsAt: c.subscription.renewsAt })), ledger: await named(ledger) });
}));
router.post("/credits", handle(async (req, res) => {
  const amount = Number(req.body.amount), c = await S.customer(String(req.body.org || ""));
  if (!Number.isInteger(amount) || !amount || Math.abs(amount) > 1e7) throw fail(400, "Write a whole number of credits (negative = take away)");
  const s = await credits.subscription(c._id);
  if (amount < 0 && s.credits - s.reserved + amount < 0) throw fail(409, "The customer doesn't have that many free credits");
  await log(req, "credits.granted", { org: c._id, entity: "credits", entityId: c._id, summary: `${c.name}: ${amount > 0 ? "+" : ""}${amount}`, after: { note: req.body.note } });
  res.json(await credits.grant(c._id, amount, String(req.body.note || "").trim().slice(0, 200) || `by ${req.user.name}`));
}));

/* ---------- payments ---------- */
router.get("/payments", handle(async (req, res) => {
  const { page, skip } = paging(req), q = {};
  if (["pending", "paid", "failed", "refunded"].includes(req.query.status)) q.status = req.query.status;
  if (req.query.org) q.organizationId = String(req.query.org);
  const text = String(req.query.q || "").trim();
  if (text) {
    const re = { $regex: escapeRegex(text.slice(0, 80)), $options: "i" };
    const inv = await M.SubscriptionInvoice.find({ number: re }).select("_id").limit(200).lean();
    q.$or = [{ customerName: re }, { reference: re }, { receiptNumber: re }, { invoiceId: { $in: inv.map((x) => x._id) } }];
  }
  const [rows, total, counts] = await Promise.all([M.SubscriptionPayment.find(q).sort({ createdAt: -1 }).skip(skip).limit(PAGE).lean(), M.SubscriptionPayment.countDocuments(q), M.SubscriptionPayment.aggregate([{ $group: { _id: "$status", n: { $sum: 1 }, total: { $sum: "$amount" } } }])]);
  const inv = await M.SubscriptionInvoice.find({ _id: { $in: rows.map((r) => r.invoiceId).filter(Boolean) } }).select("number").lean();
  res.json({ rows: (await named(rows)).map((r) => ({ ...r, invoiceNumber: inv.find((i) => i._id === r.invoiceId)?.number || "" })), total, page, pageSize: PAGE, counts: Object.fromEntries(counts.map((c) => [c._id, { n: c.n, total: c.total }])), methods: S.METHODS, currency: settings.current().currency });
}));
router.post("/payments", handle(async (req, res) => {
  const p = await S.recordPayment(req.body, { by: req.user.name, source: req.body.source === "gateway" ? "gateway" : "admin" });
  await log(req, "payment.recorded", { org: p.organizationId, entity: "payment", entityId: p._id, summary: `${p.customerName}: ${p.currency} ${p.amount} ${p.method} ${p.status}`, after: pick(p, ["planKey", "months", "reference", "periodEnd"]) });
  res.json(p);
}));
router.post("/payments/:id/verify", handle(async (req, res) => {
  const paidAt = req.body.paidAt ? new Date(req.body.paidAt) : null;
  if (paidAt && (isNaN(paidAt) || paidAt > new Date(Date.now() + DAY))) throw fail(400, "Check the payment date");
  const p = await S.verifyPayment(req.params.id, { by: req.user.name, paidAt, note: String(req.body.note || "").slice(0, 500) });
  await log(req, "payment.verified", { org: p.organizationId, entity: "payment", entityId: p._id, summary: `${p.customerName}: ${p.currency} ${p.amount}, ${p.receiptNumber}`, after: pick(p, ["planKey", "months", "periodStart", "periodEnd", "creditsGiven"]) });
  res.json(p);
}));
router.post("/payments/:id/reject", handle(async (req, res) => {
  const note = String(req.body.note || "").trim().slice(0, 500);
  if (note.length < 3) throw fail(400, "Write the reason");
  const p = await S.rejectPayment(req.params.id, { by: req.user.name, note });
  await log(req, "payment.rejected", { org: p.organizationId, entity: "payment", entityId: p._id, summary: `${p.customerName}: ${note}` });
  res.json(p);
}));
router.post("/payments/:id/reopen", handle(async (req, res) => { const p = await S.reopenPayment(req.params.id); await log(req, "payment.reopened", { org: p.organizationId, entity: "payment", entityId: p._id, summary: p.customerName }); res.json(p); }));
router.post("/payments/:id/refund", handle(async (req, res) => {
  await stepUp(req);
  const note = String(req.body.note || "").trim().slice(0, 500);
  if (note.length < 3) throw fail(400, "Write the reason");
  const p = await S.refundPayment(req.params.id, { by: req.user.name, note, revoke: req.body.revoke === true });
  await log(req, "payment.refunded", { org: p.organizationId, entity: "payment", entityId: p._id, summary: `${p.customerName}: ${p.currency} ${p.amount}, ${note}`, after: { revoke: req.body.revoke === true } });
  res.json(p);
}));
router.get("/payments/:id/receipt", handle(async (req, res) => res.type("html").send(await S.printable("receipt", { paymentId: req.params.id }))));

/* ---------- invoices and receipts ---------- */
router.get("/invoices", handle(async (req, res) => {
  const { page, skip } = paging(req), q = {}, now = new Date();
  if (req.query.status === "overdue") Object.assign(q, { status: "due", dueAt: { $lt: now } });
  else if (["due", "paid", "void"].includes(req.query.status)) q.status = req.query.status;
  if (req.query.org) q.organizationId = String(req.query.org);
  const text = String(req.query.q || "").trim();
  if (text) {
    const re = { $regex: escapeRegex(text.slice(0, 80)), $options: "i" };
    const orgs = await M.Organization.find({ name: re }).select("_id").limit(500).lean();
    q.$or = [{ number: re }, { customerName: re }, { organizationId: { $in: orgs.map((o) => o._id) } }];
  }
  const [rows, total] = await Promise.all([M.SubscriptionInvoice.find(q).sort({ createdAt: -1 }).skip(skip).limit(PAGE).lean(), M.SubscriptionInvoice.countDocuments(q)]);
  res.json({ rows: (await named(rows)).map((r) => ({ ...r, state: r.status === "due" && r.dueAt && r.dueAt < now ? "overdue" : r.status })), total, page, pageSize: PAGE, methods: S.METHODS });
}));
router.get("/receipts", handle(async (req, res) => {
  const { page, skip } = paging(req), q = { receiptNumber: { $type: "string" } };
  const text = String(req.query.q || "").trim();
  if (text) { const re = { $regex: escapeRegex(text.slice(0, 80)), $options: "i" }; q.$or = [{ receiptNumber: re }, { customerName: re }, { reference: re }]; }
  const [rows, total] = await Promise.all([M.SubscriptionPayment.find(q).sort({ verifiedAt: -1 }).skip(skip).limit(PAGE).lean(), M.SubscriptionPayment.countDocuments(q)]);
  res.json({ rows: await named(rows), total, page, pageSize: PAGE });
}));
router.post("/invoices", handle(async (req, res) => {
  const c = await customerOrg(String(req.body.org || ""));
  const i = await S.createInvoice(c._id, req.body.planKey, req.body.months, { dueAt: req.body.dueAt ? endOfDay(req.body.dueAt) : null, note: String(req.body.note || "").slice(0, 300) });
  await notify(c._id, `Invoice ${i.number}`, `${i.currency} ${i.amount} is due on ${i.dueAt.toISOString().slice(0, 10)}`, "billing");
  await log(req, "invoice.created", { org: c._id, entity: "invoice", entityId: i._id, summary: `${c.name}: ${i.number} ${i.amount}` });
  res.json(i);
}));
router.get("/invoices/:id/print", handle(async (req, res) => res.type("html").send(await S.printable("invoice", { invoiceId: req.params.id }))));
// "This invoice was paid": recorded as a payment, so time, credits and the receipt come from one place
router.post("/invoices/:id/paid", handle(async (req, res) => {
  const i = await M.SubscriptionInvoice.findById(req.params.id).lean();
  if (!i) throw fail(404, "Invoice not found");
  const method = S.METHODS.includes(req.body.method) ? req.body.method : "Other";
  const p = await S.recordPayment({ org: i.organizationId, invoiceId: i._id, amount: req.body.amount ?? i.amount, method, reference: req.body.reference, status: "paid", note: method === "Other" ? String(req.body.method || "") : "" }, { by: req.user.name });
  await log(req, "invoice.paid", { org: i.organizationId, entity: "invoice", entityId: i._id, summary: `${i.number} ${p.amount}` });
  res.json(await M.SubscriptionInvoice.findById(i._id).lean());
}));
router.post("/invoices/:id/void", handle(async (req, res) => {
  const i = await M.SubscriptionInvoice.findOneAndUpdate({ _id: req.params.id, status: "due" }, { status: "void", note: String(req.body.note || "").slice(0, 300) }, { new: true }).lean();
  if (!i) throw fail(409, "Only an unpaid invoice can be cancelled");
  await log(req, "invoice.void", { org: i.organizationId, entity: "invoice", entityId: i._id, summary: i.number });
  res.json(i);
}));

/* ---------- alerts ---------- */
router.get("/alerts", handle(async (req, res) => {
  const status = ["open", "acknowledged", "resolved"].includes(req.query.status) ? { status: req.query.status } : {};
  const kind = req.query.kind ? { kind: String(req.query.kind) } : {};
  const [rows, counts, unread, pending] = await Promise.all([M.PlatformAlert.find({ ...status, ...kind }).sort({ createdAt: -1 }).limit(200).lean(), M.PlatformAlert.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]), M.PlatformAlert.countDocuments({ status: "open", read: false }), M.SubscriptionPayment.find({ status: "pending" }).sort({ createdAt: 1 }).limit(100).lean()]);
  const list = (await S.customers()).filter((c) => c.kind === "customer"), max = Math.max(7, ...settings.current().reminderDays);
  const view = (c) => ({ _id: c._id, name: c.name, owner: c.owner?.email || "", planName: c.planName, expiresAt: c.expiresAt, daysLeft: c.daysLeft, daysOverdue: c.daysOverdue, graceEndsAt: c.graceEndsAt, state: c.state });
  res.json({ rows, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])), unread, pending, reminderDays: settings.current().reminderDays, expiring: list.filter((c) => ["trial", "active"].includes(c.state) && c.daysLeft != null && c.daysLeft <= max).sort((a, b) => a.daysLeft - b.daysLeft).map(view), grace: list.filter((c) => c.state === "grace").map(view), expired: list.filter((c) => c.state === "expired").map(view) });
}));
router.post("/alerts/run", handle(async (req, res) => res.json(await alerts.run())));
router.post("/alerts/read", handle(async (req, res) => { await M.PlatformAlert.updateMany({ read: false }, { read: true }); res.json({ ok: true }); }));
router.post("/alerts/announce", handle(async (req, res) => { const r = await alerts.announce(req.body); await log(req, "announcement.sent", { entity: "announcement", summary: `${r.sent} customers (${req.body.audience || "all"}): ${req.body.title}` }); res.json(r); }));
const change = (set) => handle(async (req, res) => { const a = await M.PlatformAlert.findByIdAndUpdate(req.params.id, set(req), { new: true }).lean(); if (!a) throw fail(404, "Alert not found"); await log(req, `alert.${a.status}`, { entity: "alert", entityId: a._id, summary: a.title }); res.json(a); });
router.post("/alerts/:id/ack", change(() => ({ status: "acknowledged", read: true })));
router.post("/alerts/:id/resolve", change((req) => ({ status: "resolved", read: true, resolvedAt: new Date(), resolvedBy: req.user.name })));

/* ---------- audit log (SRS 15): only reading ---------- */
function auditQuery(q) {
  const f = {};
  if (q.org) f.organizationId = String(q.org);
  if (q.action) f.action = { $regex: `^${escapeRegex(String(q.action).slice(0, 80))}` };
  if (q.actor) f.actorName = { $regex: escapeRegex(String(q.actor).slice(0, 80)), $options: "i" };
  if (["user", "system", "ai"].includes(q.type)) f.actorType = q.type;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (day.test(q.from || "") || day.test(q.to || "")) f.createdAt = { ...(day.test(q.from || "") ? { $gte: new Date(`${q.from}T00:00:00+06:00`) } : {}), ...(day.test(q.to || "") ? { $lte: new Date(`${q.to}T23:59:59+06:00`) } : {}) };
  if (Object.values(f.createdAt || {}).some((d) => isNaN(d))) throw fail(400, "Check the dates");
  const text = String(q.q || "").trim();
  if (text) { const re = { $regex: escapeRegex(text.slice(0, 80)), $options: "i" }; f.$or = [{ summary: re }, { actorName: re }, { action: re }, { entityId: text }]; }
  return f;
}
router.get("/audit", handle(async (req, res) => {
  const { page, skip } = paging(req), f = auditQuery(req.query);
  const [rows, total] = await Promise.all([M.AuditLog.find(f).sort({ createdAt: -1 }).skip(skip).limit(PAGE).lean(), M.AuditLog.countDocuments(f)]);
  res.json({ rows: await named(rows), total, page, pageSize: PAGE });
}));
router.get("/audit/export", handle(async (req, res) => {
  const rows = await named(await M.AuditLog.find(auditQuery(req.query)).sort({ createdAt: -1 }).limit(20000).lean());
  // a text that starts like a formula stays a text in Excel
  const cell = (v) => { const s = String(v ?? ""); return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };
  await log(req, "audit.exported", { entity: "audit", summary: `${rows.length} rows` });
  res.setHeader("Content-Disposition", `attachment; filename="audit-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.type("text/csv").send("﻿" + [["When", "Workspace", "Who", "Kind", "Action", "Entity", "Id", "Summary", "IP", "Request"], ...rows.map((r) => [r.createdAt.toISOString(), r.workspace, r.actorName, r.actorType, r.action, r.entity, r.entityId, r.summary, r.ip, r.requestId])].map((r) => r.map(cell).join(",")).join("\r\n"));
}));

/* ---------- settings ---------- */
const facts = () => ({ engine: config.ORCHESTRATION_ENGINE, sandbox: config.SANDBOX, signup: config.ALLOW_SIGNUP, benchmarkGate: config.AI.BENCHMARK_GATE, superAdmins: config.SUPER_ADMIN_EMAILS.length, support: config.SUPPORT_CONTACT || "",
  email: require("../platform/notifications").emailStatus(), push: require("../services/push").pushReady() });
// "Send test email" (System settings): to the Super Admin's own address, or to the address typed
router.post("/settings/test-email", handle(async (req, res) => {
  const to = String(req.body.to || req.user.email).trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw fail(400, "Write an email address");
  const r = await require("../platform/notifications").sendEmailNow(to, "MarketingFlow test email", "This is a test from Super Admin → System settings. Email delivery works.", config.PUBLIC_BASE_URL ? `${config.PUBLIC_BASE_URL}/#admin-settings` : "");
  await log(req, "email.tested", { entity: "settings", summary: `${r.ok ? "sent" : "failed"} (${r.mode})` });
  res.json({ ...r, to });
}));
router.get("/settings", handle(async (req, res) => res.json({ settings: await settings.load(), facts: facts(), mfaOn: req.user.mfaOn })));
router.put("/settings", handle(async (req, res) => {
  if (req.body.requireAdminMfa === true && !req.user.mfaOn) throw fail(403, "Turn on two-step login for yourself first (Workspace → Security)", "MFA_SETUP");
  if (req.body.requireAdminMfa === false && settings.current().requireAdminMfa) await requireFreshMfa(req);
  const { before, after } = await settings.save(req.body);
  forgetSessions();
  const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  await log(req, "settings.changed", { entity: "settings", summary: changed.join(", "), before: pick(before, changed), after: pick(after, changed) });
  res.json({ settings: after, facts: facts(), mfaOn: req.user.mfaOn });
}));

module.exports = router;
