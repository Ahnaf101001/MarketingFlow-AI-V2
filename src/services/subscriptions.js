// Plans sold to shops: what state a shop's subscription is in, prices, payments, invoices and receipts.
// Rules: a payment gives time and credits only when it is "paid", exactly once. Paying early adds to the old end date;
// paying after the end starts from the payment date. Money is exact (lib/money.js).
const M = require("../models");
const { fail } = require("../lib/errors");
const { tx, nextNumber } = require("../lib/tx");
const { runSystem } = require("../lib/tenant");
const money = require("../lib/money");
const { notify } = require("../lib/notify");
const credits = require("../ai/credits");
const settings = require("./platformSettings");
const time = require("../lib/time");
const { graceEnd, isAdminEmail } = require("./account");
const { SUPER_ADMIN_EMAILS } = require("../config");

const DAY = 86400e3;
const METHODS = ["bKash", "Nagad", "Rocket", "SSLCommerz", "Bank transfer", "Cash", "Other"];
const STATES = ["trial", "active", "grace", "expired", "suspended"];

/* ---------- rules (no database) ---------- */
// 31 Jan + 1 month = 28 or 29 Feb
function addMonths(date, n) {
  const d = new Date(date), day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}
function period(expiresAt, paidAt, months) {
  const start = expiresAt && new Date(expiresAt) > new Date(paidAt) ? new Date(expiresAt) : new Date(paidAt);
  return { start, end: addMonths(start, months) };
}
// Price of a plan for one customer: their own monthly price or the plan's, × months, minus their standing discount
function price(plan, sub, months = 1) {
  const base = money.mul(sub?.customPrice ?? plan.price ?? 0, months);
  const discount = money.percent(base, Math.max(0, Math.min(100, sub?.discountPercent || 0)));
  return { base, discount, total: money.sub(base, discount) };
}
// trial | active | grace | expired | suspended, and the days left or overdue
function access(org, sub, plan, now = new Date()) {
  const end = org.expiresAt ? new Date(org.expiresAt) : null, grace = graceEnd(org);
  const free = !(plan?.price > 0) || sub?.status === "trial";
  const state = org.suspended ? "suspended" : end && end < now ? (grace >= now ? "grace" : "expired") : free ? "trial" : "active";
  return { state, daysLeft: end ? Math.max(0, Math.ceil((end - now) / DAY)) : null, daysOverdue: end && end < now ? Math.floor((now - end) / DAY) : 0, graceEndsAt: grace };
}
// The reminder to send now: the smallest threshold that is still >= the days left, so nobody gets all of them at once
const reminderFor = (daysLeft, list) => (daysLeft < 0 ? null : list.filter((x) => x >= daysLeft).sort((a, b) => a - b)[0] ?? null);

/* ---------- customers ---------- */
// The platform's own workspaces are not customers; an agency's client workspaces belong to the agency's subscription
async function platformOrgs() {
  const users = await runSystem(() => M.User.find({ email: { $in: SUPER_ADMIN_EMAILS } }).select("organizationId email").lean());
  return users.filter((u) => isAdminEmail(u.email)).map((u) => u.organizationId);
}
async function customers() {
  return runSystem(async () => {
    const [orgs, users, subs, plans, accounts, own, members] = await Promise.all([
      M.Organization.find().select("name phone logoUrl plan expiresAt graceDays limits suspended suspendReason createdAt agencyOrgId kind").sort({ createdAt: -1 }).lean(),
      M.User.find().select("organizationId name email lastLoginAt createdAt").sort({ createdAt: 1 }).lean(),
      M.Subscription.find().lean(), M.Plan.find().lean(),
      M.SocialAccount.find({ platform: { $in: ["Facebook", "Instagram"] } }).select("organizationId platform status").lean(),
      platformOrgs(),
      M.Membership.find({ role: { $ne: "owner" } }).select("userId organizationId").lean(),
    ]);
    const team = new Set(members.map((m) => `${m.organizationId}:${m.userId}`));
    const group = (list) => list.reduce((m, x) => { if (!m.has(x.organizationId)) m.set(x.organizationId, []); m.get(x.organizationId).push(x); return m; }, new Map());
    const usersOf = group(users), accountsOf = group(accounts), subOf = new Map(subs.map((s) => [s.organizationId, s])), planOf = new Map(plans.map((p) => [p.key, p])), nameOf = new Map(orgs.map((o) => [o._id, o.name]));
    const now = new Date();
    return orgs.map((o) => {
      const sub = subOf.get(o._id) || null, plan = planOf.get(o.plan || "trial") || null;
      const people = usersOf.get(o._id) || [], owner = people.find((u) => !team.has(`${o._id}:${u._id}`));
      const mine = accountsOf.get(o._id) || [], pages = mine.filter((a) => a.platform === "Facebook").length;
      return {
        _id: o._id, name: o.name, phone: o.phone, logoUrl: o.logoUrl, createdAt: o.createdAt, plan: o.plan || "trial", planName: plan?.name || o.plan || "Trial", planPrice: plan?.price || 0,
        expiresAt: o.expiresAt || null, graceDays: o.graceDays ?? null, limits: o.limits || null, suspended: !!o.suspended, suspendReason: o.suspendReason || "", ...access(o, sub, plan, now),
        kind: own.includes(o._id) ? "platform" : o.agencyOrgId ? "client" : "customer", agency: o.agencyOrgId ? nameOf.get(o.agencyOrgId) || "" : "",
        owner: owner ? { id: owner._id, name: owner.name, email: owner.email, lastLoginAt: owner.lastLoginAt, invitePending: !owner.lastLoginAt } : null,
        users: people.length, pages, instagram: mine.length - pages, brokenPages: mine.filter((a) => a.status !== "active").length,
        pageLimit: o.limits?.pages ?? plan?.limits?.pages ?? null,
        subscription: sub && { status: sub.status, startedAt: sub.startedAt, renewsAt: sub.renewsAt, cancelAtEnd: sub.cancelAtEnd, credits: sub.credits, reserved: sub.reserved, customPrice: sub.customPrice ?? null, discountPercent: sub.discountPercent || 0, notes: sub.notes || "" },
      };
    });
  });
}
async function customer(org) {
  const c = (await customers()).find((x) => x._id === org);
  if (!c) throw fail(404, "Customer not found");
  return c;
}

async function quote(org, planKey, months = 1) {
  const plan = await M.Plan.findOne({ key: String(planKey || "") }).lean();
  if (!plan) throw fail(404, "Unknown plan");
  const sub = await runSystem(() => M.Subscription.findOne({ organizationId: org }).lean());
  // the customer's own price belongs to the plan they have; another plan has its own price
  const terms = { customPrice: sub?.planKey === plan.key ? sub.customPrice : null, discountPercent: sub?.discountPercent };
  return { plan: plan.key, planName: plan.name, months, ...price(plan, terms, months), credits: (plan.limits?.credits || 0) * months };
}

/* ---------- payments ---------- */
const monthsOf = (v) => { const n = Number(v === "" || v == null ? 1 : v); if (!Number.isInteger(n) || n < 1 || n > 36) throw fail(400, "Months: 1 to 36"); return n; };
function amountOf(v) {
  const n = Number(v);
  if (v === "" || v == null || !Number.isFinite(n) || n < 0 || n > 1e9) throw fail(400, "Write the amount received");
  return money.add(n);
}
const year = () => Number(time.today(time.DEFAULT).slice(0, 4)); // the platform's own invoices: Dhaka
const invoiceNumber = () => runSystem(() => nextNumber("platform-invoice", `INV-${year()}-`, 6, "platform"));
const receiptNumber = () => runSystem(() => nextNumber("platform-receipt", `RCT-${year()}-`, 6, "platform"));

// { org, planKey?, months, amount, method, reference, status: paid|pending|failed, paidAt?, note, invoiceId?, idemKey? }
async function recordPayment(b, { by = "", source = "admin" } = {}) {
  return runSystem(async () => {
    const org = await M.Organization.findById(String(b.org || "")).select("name").lean();
    if (!org) throw fail(400, "Choose a customer");
    const idemKey = b.idemKey ? String(b.idemKey).slice(0, 80) : null;
    const status = ["paid", "pending", "failed"].includes(b.status) ? b.status : "pending";
    const same = idemKey ? await M.SubscriptionPayment.findOne({ organizationId: org._id, idemKey }).lean() : null; // pressed twice
    if (same) return status === "paid" && same.status === "pending" ? verifyPayment(same._id, { by }) : same;
    if (!METHODS.includes(b.method)) throw fail(400, "Choose the payment method");
    const invoice = b.invoiceId ? await M.SubscriptionInvoice.findOne({ _id: String(b.invoiceId), organizationId: org._id }).lean() : null;
    if (b.invoiceId && !invoice) throw fail(404, "Invoice not found");
    if (invoice && invoice.status !== "due") throw fail(409, `This invoice is ${invoice.status}`);
    const planKey = invoice ? invoice.planKey : String(b.planKey || "");
    const months = invoice ? invoice.months || 1 : monthsOf(b.months);
    if (planKey && !(await M.Plan.exists({ key: planKey }))) throw fail(400, "Unknown plan");
    const amount = amountOf(b.amount);
    if (!planKey && !(amount > 0)) throw fail(400, "Write the amount received");
    const reference = String(b.reference || "").trim().toUpperCase().slice(0, 80);
    // one transaction pays once, whoever sends it
    if (reference) { const used = await M.SubscriptionPayment.findOne({ method: b.method, reference, status: { $in: ["pending", "paid"] } }).lean(); if (used) throw fail(409, "This transaction reference was already used for another payment"); }
    const paidAt = b.paidAt ? new Date(b.paidAt) : new Date();
    if (isNaN(paidAt) || paidAt > new Date(Date.now() + DAY) || paidAt < new Date("2020-01-01")) throw fail(400, "Check the payment date");
    const q = planKey ? await quote(org._id, planKey, months) : null;
    const p = await M.SubscriptionPayment.create({
      organizationId: org._id, customerName: org.name, planKey, months, amount, expected: invoice ? invoice.amount : q?.total ?? amount, discount: invoice ? invoice.discount : q?.discount || 0, currency: settings.current().currency,
      method: b.method, reference, status: status === "failed" ? "failed" : "pending", source, invoiceId: invoice?._id || null, paidAt: status === "paid" ? paidAt : null, recordedBy: by, note: String(b.note || "").slice(0, 500), ...(idemKey ? { idemKey } : {}),
    }).catch((e) => { if (e.code === 11000) throw fail(409, "This payment was already saved"); throw e; });
    return status === "paid" ? verifyPayment(p._id, { by, paidAt }) : p.toObject();
  });
}

// pending / failed -> paid: the time, the credits, the invoice and the receipt, together or not at all, and only once
async function verifyPayment(id, { by = "", paidAt = null, note = "" } = {}) {
  return runSystem(async () => {
    const p = await M.SubscriptionPayment.findById(id).lean();
    if (!p) throw fail(404, "Payment not found");
    if (!["pending", "failed"].includes(p.status)) throw fail(409, `This payment is already ${p.status}`);
    const org = await M.Organization.findById(p.organizationId).select("name").lean();
    if (!org) throw fail(409, "This customer was deleted");
    const plan = p.planKey ? await M.Plan.findOne({ key: p.planKey }).lean() : null;
    if (p.planKey && !plan) throw fail(409, "This plan no longer exists");
    const when = paidAt || p.paidAt || new Date();
    if (plan) await credits.subscription(p.organizationId); // it exists before the transaction
    const receipt = await receiptNumber(), number = await invoiceNumber();
    const done = await tx(async (session) => {
      const o = { session, new: true };
      const claimed = await M.SubscriptionPayment.findOneAndUpdate({ _id: id, status: { $in: ["pending", "failed"] } }, { status: "paid", paidAt: when, verifiedBy: by, verifiedAt: new Date(), receiptNumber: receipt, ...(note ? { note } : {}) }, o).lean();
      if (!claimed) throw fail(409, "This payment was already verified");
      if (p.reference && (await M.SubscriptionPayment.exists({ _id: { $ne: id }, method: p.method, reference: p.reference, status: "paid" }).session(session))) throw fail(409, "This transaction reference was already used for another payment");
      let span = { start: null, end: null }, given = 0;
      if (plan) {
        const now = await M.Organization.findById(p.organizationId).select("expiresAt graceDays").session(session).lean();
        span = period(now.expiresAt, when, p.months);
        given = (plan.limits?.credits || 0) * p.months;
        await M.Organization.updateOne({ _id: p.organizationId }, { plan: plan.key, expiresAt: span.end, ...(now.graceDays === 0 ? { graceDays: null } : {}) }, { session }); // "End now" took the grace period away
        const s = await M.Subscription.findOneAndUpdate({ organizationId: p.organizationId }, { $set: { planKey: plan.key, status: "active", renewsAt: span.end, cancelAtEnd: false }, $inc: { credits: given } }, o).lean();
        if (given) await M.CreditLedger.create([{ organizationId: p.organizationId, kind: "grant", amount: given, balance: s?.credits ?? given, note: `Plan ${plan.name} × ${p.months}`, refId: p._id }], { session });
      }
      // the invoice it pays: the named one, else an open one for the same plan and amount, else a new one
      const set = { status: "paid", paidAt: when, method: p.method, paymentId: p._id, periodStart: span.start, periodEnd: span.end, customerName: org.name };
      const due = { organizationId: p.organizationId, status: "due" };
      let inv = p.invoiceId ? await M.SubscriptionInvoice.findOneAndUpdate({ ...due, _id: p.invoiceId }, set, o).lean() : null;
      if (!inv && p.planKey) inv = await M.SubscriptionInvoice.findOneAndUpdate({ ...due, planKey: p.planKey, amount: p.amount }, set, { ...o, sort: { createdAt: 1 } }).lean();
      if (!inv) [inv] = await M.SubscriptionInvoice.create([{ organizationId: p.organizationId, number, planKey: p.planKey, months: p.months, amount: p.amount, discount: p.discount, currency: p.currency, dueAt: when, note: p.planKey ? "" : p.note, ...set }], { session });
      return M.SubscriptionPayment.findOneAndUpdate({ _id: id }, { invoiceId: inv._id, periodStart: span.start, periodEnd: span.end, creditsGiven: given }, o).lean();
    });
    require("../middleware/auth").forgetSessions();
    await notify(p.organizationId, `Payment received: ${p.currency} ${p.amount}`, plan ? `Plan ${plan.name} works until ${done.periodEnd.toISOString().slice(0, 10)}. Receipt ${receipt}.` : `Receipt ${receipt}.`, "billing");
    return done;
  });
}

async function rejectPayment(id, { by = "", note = "" } = {}) {
  return runSystem(async () => {
    const p = await M.SubscriptionPayment.findOneAndUpdate({ _id: id, status: "pending" }, { status: "failed", verifiedBy: by, verifiedAt: new Date(), ...(note ? { note } : {}) }, { new: true }).lean();
    if (!p) throw fail(409, "Only a waiting payment can be rejected");
    await notify(p.organizationId, "Your payment could not be verified", note || `${p.method} ${p.reference}`.trim(), "billing");
    return p;
  });
}
async function reopenPayment(id) {
  const p = await runSystem(() => M.SubscriptionPayment.findOneAndUpdate({ _id: id, status: "failed" }, { status: "pending", verifiedBy: "", verifiedAt: null }, { new: true }).lean());
  if (!p) throw fail(409, "Only a rejected payment can be opened again");
  return p;
}
// The invoice becomes void. revoke = also take the paid months and the unused credits back.
async function refundPayment(id, { by = "", note = "", revoke = false } = {}) {
  return runSystem(async () => {
    const r = await tx(async (session) => {
      const p = await M.SubscriptionPayment.findOneAndUpdate({ _id: id, status: "paid" }, { status: "refunded", refundedAt: new Date(), refundedBy: by, ...(note ? { note } : {}) }, { session, new: true }).lean();
      if (!p) throw fail(409, "Only a paid payment can be refunded");
      if (p.invoiceId) await M.SubscriptionInvoice.updateOne({ _id: p.invoiceId, organizationId: p.organizationId }, { status: "void" }, { session });
      if (revoke && p.planKey) {
        const org = await M.Organization.findById(p.organizationId).select("expiresAt").session(session).lean();
        if (org?.expiresAt) {
          const end = addMonths(org.expiresAt, -p.months);
          await M.Organization.updateOne({ _id: p.organizationId }, { expiresAt: end }, { session });
          await M.Subscription.updateOne({ organizationId: p.organizationId }, { renewsAt: end }, { session });
        }
        const s = await M.Subscription.findOne({ organizationId: p.organizationId }).session(session).lean();
        const back = Math.max(0, Math.min(p.creditsGiven || 0, (s?.credits || 0) - (s?.reserved || 0)));
        if (back) {
          await M.Subscription.updateOne({ organizationId: p.organizationId }, { $inc: { credits: -back } }, { session });
          await M.CreditLedger.create([{ organizationId: p.organizationId, kind: "refund", amount: -back, balance: s.credits - back, note: "Payment refunded", refId: p._id }], { session });
        }
      }
      return p;
    });
    require("../middleware/auth").forgetSessions();
    await notify(r.organizationId, `Refunded: ${r.currency} ${r.amount}`, note, "billing");
    return r;
  });
}

/* ---------- invoices and receipts ---------- */
async function createInvoice(org, planKey, months = 1, { dueAt = null, note = "" } = {}) {
  return runSystem(async () => {
    const o = await M.Organization.findById(String(org || "")).select("name").lean();
    if (!o) throw fail(404, "Customer not found");
    const q = await quote(o._id, planKey, monthsOf(months)), s = settings.current();
    const i = await M.SubscriptionInvoice.create({ organizationId: o._id, customerName: o.name, number: await invoiceNumber(), planKey, months: q.months, amount: q.total, discount: q.discount, currency: s.currency, dueAt: dueAt || new Date(Date.now() + s.invoiceDueDays * DAY), note });
    return i.toObject();
  });
}

const E = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dayOf = (d) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Dhaka" }) : "–");
const CSS = `body{font:14px/1.5 system-ui,"Noto Sans Bengali",sans-serif;max-width:760px;margin:32px auto;padding:0 20px;color:#131a25}header,.two{display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap}h1{margin:0;font-size:26px}.muted{color:#5b677d}.right{text-align:right}table{width:100%;border-collapse:collapse;margin:24px 0}th,td{padding:10px 8px;border-bottom:1px solid #e6eaf1;text-align:left}th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5b677d}td:last-child,th:last-child{text-align:right}.total td{font-weight:700;font-size:18px;border:0}.stamp{display:inline-block;border:2px solid;border-radius:8px;padding:2px 12px;font-weight:800;letter-spacing:.1em;text-transform:uppercase}.paid{color:#15803d}.due{color:#b45309}.void,.refunded,.failed{color:#b91c1c}button{padding:9px 16px;border:0;border-radius:10px;background:#b9f34b;font-weight:700;cursor:pointer}@media print{button{display:none}}`;
// A page to print or save as PDF. kind: invoice | receipt
function html({ kind, invoice, payment, customer: c, plan }) {
  const s = settings.current(), receipt = kind === "receipt", doc = receipt ? payment : invoice;
  const cur = doc.currency || s.currency;
  const m = (v) => `${cur === "BDT" ? "৳" : `${cur} `}${Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const number = receipt ? payment.receiptNumber : invoice.number;
  const line = (label, v) => (v ? `<div><span class="muted">${label}</span> ${E(v)}</div>` : "");
  const facts = receipt
    ? line("Paid on", dayOf(payment.paidAt)) + line("Method", payment.method) + line("Reference", payment.reference) + line("Invoice", invoice?.number) + line("Verified by", payment.verifiedBy)
    : line("Date", dayOf(invoice.createdAt)) + line("Due", dayOf(invoice.dueAt)) + (invoice.paidAt ? line("Paid", `${dayOf(invoice.paidAt)} · ${invoice.method}`) : "");
  const what = doc.planKey ? `${E(plan?.name || doc.planKey)} plan, ${doc.months || 1} month${(doc.months || 1) === 1 ? "" : "s"}` : E(doc.note || "Payment");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${E(number)}</title><style>${CSS}</style></head><body>
<p class="right"><button onclick="print()">Print / Save PDF</button></p>
<header><div><h1>${E(s.sellerName)}</h1><div class="muted">${[s.sellerAddress, s.sellerEmail, s.sellerTaxId && `BIN / VAT: ${s.sellerTaxId}`].filter(Boolean).map(E).join("<br>")}</div></div>
<div class="right"><h1>${receipt ? "Receipt" : "Invoice"}</h1><b>${E(number)}</b><br><span class="stamp ${E(doc.status)}">${E(doc.status)}</span></div></header>
<div class="two" style="margin-top:24px"><div><span class="muted">${receipt ? "Received from" : "Bill to"}</span><br><b>${E(c.name)}</b><br>${[c.owner?.name, c.owner?.email, c.phone].filter(Boolean).map(E).join("<br>")}</div><div>${facts}</div></div>
<table><tr><th>Description</th><th>Amount</th></tr><tr><td>${what}${doc.periodStart && doc.periodEnd ? `<br><span class="muted">${dayOf(doc.periodStart)} – ${dayOf(doc.periodEnd)}</span>` : ""}</td><td>${m(money.add(doc.amount, doc.discount || 0))}</td></tr>
${doc.discount ? `<tr><td>Discount</td><td>−${m(doc.discount)}</td></tr>` : ""}<tr class="total"><td>${receipt || doc.status === "paid" ? "Paid" : "Total"}</td><td>${m(doc.amount)}</td></tr></table>
${!receipt && doc.status === "due" && s.payTo ? `<p><b>How to pay</b><br>${E(s.payTo).replace(/\n/g, "<br>")}</p>` : ""}<p class="muted">Thank you for using ${E(s.sellerName)}.</p></body></html>`;
}
// org = only this customer's own papers
async function printable(kind, { invoiceId, paymentId, org = null }) {
  return runSystem(async () => {
    const own = org ? { organizationId: org } : {};
    const payment = paymentId ? await M.SubscriptionPayment.findOne({ _id: paymentId, ...own }).lean() : null;
    const id = invoiceId || payment?.invoiceId;
    const invoice = id ? await M.SubscriptionInvoice.findOne({ _id: id, ...own }).lean() : null;
    if (kind === "invoice" ? !invoice : !payment?.receiptNumber) throw fail(404, kind === "invoice" ? "Invoice not found" : "There is no receipt for this payment");
    const doc = kind === "invoice" ? invoice : payment;
    const c = (await customers()).find((x) => x._id === doc.organizationId) || { name: doc.customerName || "(deleted workspace)" };
    return html({ kind, invoice, payment, customer: c, plan: await M.Plan.findOne({ key: doc.planKey }).lean() });
  });
}

/* ---------- dashboard ---------- */
async function dashboard(now = new Date()) {
  return runSystem(async () => {
    const all = await customers(), list = all.filter((c) => c.kind === "customer");
    const n = (s) => list.filter((c) => c.state === s).length;
    const dhaka = new Date(+now + 6 * 3600e3);
    const monthStart = (back) => new Date(Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth() - back, 1) - 6 * 3600e3);
    const mine = { organizationId: { $nin: all.filter((c) => c.kind === "platform").map((c) => c._id) } };
    const total = async (match) => { const [r] = await M.SubscriptionPayment.aggregate([{ $match: { ...mine, ...match } }, { $group: { _id: null, total: { $sum: "$amount" }, n: { $sum: 1 } } }]); return { total: money.add(r?.total || 0), n: r?.n || 0 }; };
    const [paid, month, last30, refunded, pending, perMonth, recent, pages, alerts] = await Promise.all([
      total({ status: "paid" }), total({ status: "paid", paidAt: { $gte: monthStart(0) } }), total({ status: "paid", paidAt: { $gte: new Date(+now - 30 * DAY) } }), total({ status: "refunded" }), total({ status: "pending" }),
      M.SubscriptionPayment.aggregate([{ $match: { ...mine, status: "paid", paidAt: { $gte: monthStart(5) } } }, { $group: { _id: { $dateToString: { date: "$paidAt", format: "%Y-%m", timezone: "Asia/Dhaka" } }, total: { $sum: "$amount" } } }]),
      M.SubscriptionPayment.find(mine).sort({ createdAt: -1 }).limit(8).lean(),
      M.SocialAccount.countDocuments({ ...mine, platform: "Facebook", status: "active" }), M.PlatformAlert.countDocuments({ status: "open" }),
    ]);
    const months = Array.from({ length: 6 }, (_, i) => new Date(Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth() - 5 + i, 1)).toISOString().slice(0, 7));
    return {
      currency: settings.current().currency,
      totals: { customers: list.length, newCustomers7d: list.filter((c) => now - new Date(c.createdAt) < 7 * DAY).length, activeSubscriptions: n("active") + n("trial"), paidActive: n("active"), trials: n("trial"), expiredSubscriptions: n("expired"), grace: n("grace"), suspended: n("suspended"), connectedPages: pages },
      revenue: { thisMonth: month.total, last30Days: last30.total, total: paid.total, refunded: refunded.total, pendingCount: pending.n, pendingAmount: pending.total, monthly: months.map((m) => ({ month: m, total: money.add(perMonth.find((x) => x._id === m)?.total || 0) })) },
      expiringSoon: list.filter((c) => ["trial", "active"].includes(c.state) && c.daysLeft != null && c.daysLeft <= 7).sort((a, b) => a.daysLeft - b.daysLeft).map((c) => ({ _id: c._id, name: c.name, planName: c.planName, state: c.state, expiresAt: c.expiresAt, daysLeft: c.daysLeft })),
      recentPayments: recent.map((p) => ({ ...p, gone: !all.some((c) => c._id === p.organizationId) || undefined })), openAlerts: alerts,
    };
  });
}

module.exports = { METHODS, STATES, addMonths, period, price, access, reminderFor, platformOrgs, customers, customer, quote, recordPayment, verifyPayment, rejectPayment, reopenPayment, refundPayment, createInvoice, invoiceNumber, printable, dashboard };
