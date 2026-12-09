// Super Admin: dashboard, customers, subscriptions, payments, invoices & receipts.
// Plans, AI, alerts, audit log and settings are in adminPlatform.js; the customers' Pages in admin-pages.js.
import { head, card, btn, ask, table, state, when, money, get, post, put, del, esc, num, toast, onAction, confirmBox, pill, t, openModal, empty, kv, withFace } from "../kit.js";
import { dateOnly, ymd, liveSearch, moreMenu, options, icon } from "../ui.js";
import { row, leadIcon } from "../mobile/kit.js";
import { session } from "../app.js";

/* ---------- shared ---------- */
export const ahead = (crumb, title, buttons = "", sub = "") => `<div class="eyebrow">${esc(t("Super admin"))} / ${esc(t(crumb))}</div>${head(title, sub, buttons)}`;
const STATE = { trial: ["Trial", "blue"], active: ["Active", "green"], grace: ["Grace period", "yellow"], expired: ["Expired", "red"], suspended: ["Suspended", "grey"] };
export const statePill = (s) => pill(t(STATE[s]?.[0] || s), STATE[s]?.[1] || "grey");
const payPill = (s) => pill(t({ pending: "waiting", paid: "paid", failed: "rejected", refunded: "refunded" }[s] || s), { pending: "yellow", paid: "green", failed: "red", refunded: "grey" }[s] || "grey");
export const cur = (v, c = "BDT") => money(v, c === "BDT" ? "৳" : c);
export const customerLink = (id, name, gone = !id || id === "platform" || name === "(deleted workspace)") => (gone ? `<b>${esc(name)}</b>` : `<a class="link" href="#admin-customer?id=${esc(id)}"><b>${esc(name)}</b></a>`); // a deleted workspace has no page
export const filterTabs = (list, on, counts = {}) => `<div class="tabs">${list.map(([k, l]) => `<button type="button" class="tab ${k === on ? "on" : ""}" data-action="filter" data-value="${k}">${esc(t(l))}${counts[k || "all"] != null ? ` <span class="n">${num(counts[k || "all"])}</span>` : ""}</button>`).join("")}</div>`;
export const pager = (d) => (d.total > d.pageSize ? `<div class="row between mt"><span class="small muted">${num((d.page - 1) * d.pageSize + 1)}–${num(Math.min(d.total, d.page * d.pageSize))} / ${num(d.total)}</span><span class="row">${d.page > 1 ? btn("page", "Newer", "sm light", { page: d.page - 1 }) : ""}${d.page * d.pageSize < d.total ? btn("page", "Older", "sm light", { page: d.page + 1 }) : ""}</span></div>` : "");
const left = (c) => (c.state === "expired" || c.state === "grace" ? `−${c.daysOverdue} d` : c.daysLeft == null ? "–" : `${c.daysLeft} d`);
const key = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); // the same form sent twice is one payment

/* ---------- dialogs ---------- */
const STATUSES = [["paid", "Paid (activates / renews now)"], ["pending", "Waiting for verification"], ["failed", "Rejected"]];
// Record a payment, for one customer or chosen from a list
export async function recordPayment({ org = "", planKey, done }) {
  const [c, pay] = await Promise.all([get("/api/admin/customers"), get("/api/admin/payments?status=pending")]);
  const list = c.rows.filter((x) => x.kind === "customer"), plans = c.plans.filter((p) => p.active);
  const me = list.find((x) => x._id === org);
  const F = [
    { name: "org", label: "Customer", type: "select", options: [["", t("Select a customer…")], ...list.map((x) => [x._id, `${x.name}${x.owner ? ` (${x.owner.email})` : ""}`])], required: true },
    { name: "planKey", label: "Plan", type: "select", options: [["", t("No plan: only record the money")], ...plans.filter((p) => p.price > 0).map((p) => [p.key, `${p.name} · ${cur(p.price, pay.currency)}`])], half: true },
    { name: "months", label: "Months", type: "number", value: 1, half: true },
    { name: "amount", label: `Amount received (${pay.currency})`, type: "number", required: true, half: true },
    { name: "method", label: "Payment method", type: "select", options: pay.methods, half: true },
    { name: "reference", label: "Transaction reference", placeholder: "bKash TrxID, bank slip no…", half: true },
    { name: "paidAt", label: "Paid on (empty = today)", type: "date", half: true },
    { name: "status", label: "Status", type: "select", options: STATUSES.map(([k, l]) => [k, t(l)]) },
    { name: "note", label: "Note" },
  ];
  const idem = key();
  const wanted = planKey ?? (me && plans.some((p) => p.key === me.plan && p.price > 0) ? me.plan : "");
  const body = ask("Record a payment", F, {
    values: { org, planKey: wanted, months: 1, status: "paid", method: "bKash" }, label: "Save payment", wide: true,
    extra: `<p class="quote note ok hidden"></p><p class="small muted mt">${esc(t("A payment marked Paid adds the plan's months to the subscription (to the old end date while it runs, otherwise from the payment date), gives the plan's AI credits and makes an invoice with a receipt. Waiting and rejected payments never activate anything."))}</p>`,
    save: async (x) => {
      if (!x.org) throw new Error(t("Choose a customer"));
      const p = await post("/api/admin/payments", { ...x, planKey: x.planKey || "", idemKey: idem });
      toast(p.status === "paid" ? `${t("Payment recorded")}${p.periodEnd ? ` · ${t("runs until")} ${dateOnly(p.periodEnd)}` : ""} · ${p.receiptNumber}` : t("Payment recorded"));
      await done?.();
    },
  });
  const el = (n) => body.querySelector(`[name="${n}"]`);
  const price = async () => {
    const note = body.querySelector(".quote");
    if (!el("org").value || !el("planKey").value) return note.classList.add("hidden");
    try {
      const q = await get(`/api/admin/customers/${el("org").value}/quote?plan=${encodeURIComponent(el("planKey").value)}&months=${Number(el("months").value) || 1}`);
      el("amount").value = q.total;
      note.textContent = `${q.planName} × ${q.months}: ${cur(q.base, pay.currency)}${q.discount ? ` − ${cur(q.discount, pay.currency)}` : ""} = ${cur(q.total, pay.currency)} · ${dateOnly(q.start)} → ${dateOnly(q.end)} · ${num(q.credits)} ${t("credits")}`;
    } catch (e) { note.textContent = e.message; }
    note.classList.remove("hidden");
  };
  for (const n of ["org", "planKey", "months"]) el(n).addEventListener("change", price);
  if (org && wanted) await price();
}
async function verify(p, done) {
  const q = p.planKey ? await get(`/api/admin/customers/${p.organizationId}/quote?plan=${encodeURIComponent(p.planKey)}&months=${p.months || 1}`).catch(() => null) : null;
  const differs = Math.abs((p.expected || 0) - p.amount) > 0.004;
  ask("Verify this payment", [{ name: "paidAt", label: "Paid on (empty = today)", type: "date", half: true }, { name: "note", label: "Note", half: true }], {
    label: "Verify and activate",
    extra: `${kv({ Customer: p.workspace || p.customerName, Amount: cur(p.amount, p.currency), Expected: cur(p.expected, p.currency), Method: p.method, Reference: p.reference || "–", Plan: p.planKey ? `${p.planKey} × ${p.months}` : "–", "New period": q ? `${dateOnly(q.start)} → ${dateOnly(q.end)}` : "–", Credits: q ? num(q.credits) : "–", From: p.source })}${differs ? `<p class="note mt">⚠️ ${esc(t("The amount is not the expected price. Check it with the bank or bKash statement first."))}</p>` : `<p class="small muted mt">${esc(t("Check the reference with your bKash / bank statement. Verifying extends the subscription, gives the credits and makes the invoice and receipt."))}</p>`}`,
    save: async (x) => { const r = await post(`/api/admin/payments/${p._id}/verify`, x); toast(`${t("Verified")}: ${r.receiptNumber}${r.periodEnd ? ` · ${t("runs until")} ${dateOnly(r.periodEnd)}` : ""}`); await done(); },
  });
}
const reject = (p, done) => ask("Reject this payment", [{ name: "note", label: "Reason (the customer sees it)", required: true }], { label: "Reject", buttons: [["save", t("Reject"), "danger solid"]], save: async (x) => { await post(`/api/admin/payments/${p._id}/reject`, x); toast(t("Rejected")); await done(); } });
const refund = (p, done) => ask("Refund this payment", [{ name: "note", label: "Reason", required: true }, { name: "revoke", label: "Also take the paid months and unused credits back", type: "check" }], { extra: `<p class="small muted">${esc(t("The invoice becomes void. Send the money back yourself; this only records it."))}</p>`, buttons: [["save", t("Refund"), "danger solid"]], save: async (x) => { await post(`/api/admin/payments/${p._id}/refund`, x); toast(t("Refunded")); await done(); } });
const paymentActions = (find, done) => ({
  verify: (el) => verify(find(el), done), reject: (el) => reject(find(el), done), refund: (el) => refund(find(el), done),
  reopen: async (el) => { await post(`/api/admin/payments/${find(el)._id}/reopen`); await done(); },
});
export function suspend(c, done) {
  ask("Suspend this customer", [{ name: "reason", label: "Reason", required: true }], { buttons: [["save", t("Suspend"), "danger solid"]], extra: `<p class="small muted">${esc(t("They can't log in and their AI stops answering customers. Their data stays."))}</p>`, save: async (x) => { await post(`/api/admin/customers/${c._id}/suspend`, x); toast(t("Suspended")); await done(); } });
}
async function activate(c, done) { if (!(await confirmBox(`${t("Activate")} ${c.name}?`, t("Activate"), false))) return; await post(`/api/admin/customers/${c._id}/activate`); toast(t("Active again")); await done(); }
async function expire(c, done) { if (!(await confirmBox(`${c.name}: ${t("end the subscription now?")}`, t("End now")))) return; await post(`/api/admin/customers/${c._id}/expire`); toast(t("Expired")); await done(); }
function extend(c, done) {
  const body = ask("Extend the subscription", [{ name: "days", label: "Days to add (negative = shorter)", type: "number", value: 7, required: true, half: true }, { name: "reason", label: "Reason", half: true }], {
    label: "Apply", extra: `<div class="row">${[7, 14, 30, 90].map((n) => `<button type="button" class="btn sm light" data-days="${n}">+${n}</button>`).join("")}</div><p class="small muted mt">${esc(c.name)} · ${c.expiresAt ? dateOnly(c.expiresAt) : t("no end date")}. ${esc(t("Free days without a payment: goodwill, compensation or a longer trial."))}</p>`,
    save: async (x) => { const r = await post(`/api/admin/subscriptions/${c._id}/extend`, x); toast(`${t("runs until")} ${dateOnly(r.expiresAt)}`); await done(); },
  });
  body.addEventListener("click", (e) => { const b = e.target.closest("[data-days]"); if (b) body.querySelector('[name="days"]').value = b.dataset.days; });
}
function editSubscription(c, plans, done) {
  const s = c.subscription || {};
  ask("Edit subscription", [
    { name: "planKey", label: "Plan", type: "select", options: plans.map((p) => [p.key, p.name]), half: true },
    { name: "status", label: "Status", type: "select", options: [["trial", t("Trial")], ["active", t("Active")], ["cancelled", t("Cancelled (ends now)")]], half: true },
    { name: "startedAt", label: "Start date", type: "date", half: true }, { name: "expiresAt", label: "Paid until (empty = no end date)", type: "date", half: true },
    { name: "graceDays", label: "Grace days (empty = platform setting)", type: "number", half: true }, { name: "pageLimit", label: "Page limit (empty = the plan's)", type: "number", half: true },
    { name: "customPrice", label: "Own price per month (empty = the plan's)", type: "number", half: true }, { name: "discountPercent", label: "Standing discount (%)", type: "number", half: true },
    { name: "notes", label: "Notes" },
  ], {
    wide: true, values: { planKey: c.plan, status: s.status === "cancelled" || s.status === "trial" ? s.status : "active", startedAt: s.startedAt, expiresAt: c.expiresAt ? ymd(c.expiresAt) : "", graceDays: c.graceDays ?? "", pageLimit: c.limits?.pages ?? "", customPrice: s.customPrice ?? "", discountPercent: s.discountPercent || 0, notes: s.notes },
    extra: `<p class="small muted">${esc(t("Every change is in the audit log with the old and the new value."))}</p>`,
    save: async (x) => {
      const before = { planKey: c.plan, status: s.status, startedAt: s.startedAt ? String(s.startedAt).slice(0, 10) : null, expiresAt: c.expiresAt ? ymd(c.expiresAt) : null };
      const send = Object.fromEntries(Object.entries(x).filter(([k, v]) => !(k in before) || (v || null) !== (before[k] || null))); // an untouched date keeps its time
      await put(`/api/admin/subscriptions/${c._id}`, send); toast(t("Saved")); await done();
    },
  });
}
const notifyOne = (c) => ask("Send a notification", [{ name: "title", label: "Title", required: true }, { name: "message", label: "Message", type: "textarea", rows: 3 }], { label: "Send", extra: `<p class="small muted">${t("Shown in their bell; also emailed to people who turned on Email, and sent to phones / computers that turned on alerts.")}</p>`, save: async (x) => {
  const r = await post(`/api/admin/customers/${c._id}/notify`, x);
  const mail = r.emailMode === "off" ? t("email not set up on the server") : `${r.emails || 0} ${t("email(s)")}${r.emailMode === "preview" ? ` (${t("preview")})` : ""}`;
  toast(`${t("Sent")}: ${t("in app")} · ${mail} · ${r.pushes || 0} ${t("device(s)")}`, r.emailMode === "off" && !r.pushes);
} });
const giveCredits = (c, done) => ask("Give credits", [{ name: "amount", label: "Credits (negative = take away)", type: "number", required: true, half: true }, { name: "note", label: "Note", half: true }], { save: async (x) => { await post("/api/admin/credits", { ...x, org: c._id }); toast(t("Saved")); await done(); } });

/* ---------- dashboard ---------- */
export async function dashboard(root) {
  const d = await get("/api/admin/dashboard"), T = d.totals, R = d.revenue, $ = (v) => cur(v, d.currency);
  const again = () => dashboard(root);
  const k = (label, value, note, tone = "", href = "") => `<${href ? `a href="${href}"` : "div"} class="kpi ${tone}"><div class="label">${esc(t(label))}</div><div class="value">${value}</div><p>${note}</p></${href ? "a" : "div"}>`;
  const max = Math.max(1, ...R.monthly.map((m) => m.total));
  const month = (m) => new Date(`${m}-15`).toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
  root.innerHTML = ahead("Overview", "Platform dashboard", btn("pay", "Record a payment")) +
    `<div class="kpis admin-kpis">${[
      k("Total customers", num(T.customers), `${num(T.newCustomers7d)} ${t("new in the last 7 days")}`, "", "#admin-customers"),
      k("Active subscriptions", num(T.activeSubscriptions), `${num(T.paidActive)} ${t("paid")} · ${num(T.trials)} ${t("trial")}`, "k-good", "#admin-subscriptions?state=active"),
      k("Expired subscriptions", num(T.expiredSubscriptions), `${num(T.grace)} ${t("in grace period")} · ${num(T.suspended)} ${t("suspended")}`, T.expiredSubscriptions ? "k-bad" : "", "#admin-subscriptions?state=expired"),
      k("Connected Pages", num(T.connectedPages), t("across all customers"), "", "#admin-pages"),
      k("Revenue this month", $(R.thisMonth), `${$(R.last30Days)} ${t("in the last 30 days")}`),
      k("Revenue, all time", $(R.total), R.refunded ? `${$(R.refunded)} ${t("refunded")}` : t("no refunds")),
      k("Waiting for verification", num(R.pendingCount), $(R.pendingAmount), R.pendingCount ? "k-warn" : "", "#admin-payments?status=pending"),
    ].join("")}</div>
    <div class="admin-two">${card("Expiring in the next 7 days", d.expiringSoon.length ? `<div class="admin-rows">${d.expiringSoon.map((c) => `<div class="admin-row"><div>${customerLink(c._id, c.name)}<div class="small muted">${esc(c.planName)} · ${t("ends")} ${dateOnly(c.expiresAt)}</div></div><span class="row">${pill(`${c.daysLeft} ${t(c.daysLeft === 1 ? "day" : "days")}`, c.daysLeft <= 1 ? "red" : "yellow")}${btn("renew", "Renew", "sm light", { id: c._id })}</span></div>`).join("")}</div>` : empty(t("Nobody expires this week.")), "Customers to remind or renew")}
    ${card("Revenue, last 6 months", R.monthly.some((m) => m.total) ? `<div class="admin-bars" role="img" aria-label="${esc(R.monthly.map((m) => `${month(m.month)}: ${$(m.total)}`).join(", "))}">${R.monthly.map((m) => `<div title="${esc(`${month(m.month)}: ${$(m.total)}`)}"><span>${m.total ? $(m.total) : ""}</span><i style="height:${Math.max(1.5, (m.total / max) * 100)}%"></i><span>${month(m.month)}</span></div>`).join("")}</div>` : empty(t("No paid payments yet.")), "Paid payments only")}</div>
    <div class="card"><h3>${t("Latest payments")}</h3><p class="sub">${t("Newest first")} — <a class="link" href="#admin-payments">${t("see all")}</a></p>${table([["Customer", (p) => customerLink(p.organizationId, p.customerName, p.gone)], ["Amount", (p) => cur(p.amount, p.currency)], ["Method", (p) => `${esc(p.method)}<div class="small muted">${esc(p.reference)}</div>`], ["Status", (p) => payPill(p.status)], ["Date", (p) => when(p.paidAt || p.createdAt)]], d.recentPayments, { emptyText: t("No payments recorded yet.") })}</div>`;
  onAction(root, { pay: () => recordPayment({ done: again }), renew: (el) => recordPayment({ org: el.dataset.id, done: again }) });
}

/* ---------- customers ---------- */
const cf = { q: "", state: "", plan: "" };
export async function customers(root, params = {}) {
  if (params.state !== undefined) cf.state = params.state;
  let data;
  const find = (el) => data.rows.find((c) => c._id === el.dataset.id);
  const draw = async () => {
    data = await get("/api/admin/customers");
    const q = cf.q.trim().toLowerCase(), T = data.totals;
    const rank = { customer: 0, client: 1, platform: 2 };
    const rows = data.rows.filter((c) => (!cf.state || c.state === cf.state) && (!cf.plan || c.plan === cf.plan) && (!q || `${c.name} ${c.owner?.email || ""} ${c.owner?.name || ""} ${c.phone || ""}`.toLowerCase().includes(q))).sort((a, b) => rank[a.kind] - rank[b.kind]);
    root.innerHTML = ahead("Customers", "Customers", btn("create", "+ New customer"), "Every business that uses the platform. Create accounts and send the owner the password link.") +
      filterTabs([["", "All"], ...Object.entries(STATE).map(([k, [l]]) => [k, l])], cf.state, T) +
      `<div class="card"><div class="filters"><input data-filter="q" placeholder="${esc(t("Search business, owner, email, phone…"))}" value="${esc(cf.q)}"><select id="planFilter" aria-label="${esc(t("Plan"))}">${options([["", t("All plans")], ...data.plans.map((p) => [p.key, p.name])], cf.plan)}</select></div>${table([
        ["Customer", (c) => withFace(c.logoUrl, c.name, `${customerLink(c._id, c.name)} ${c.kind === "platform" ? pill(t("Platform"), "blue") : c.kind === "client" ? pill(`${t("client of")} ${c.agency}`, "purple") : ""}<div class="small muted">${c.phone ? `${esc(c.phone)} · ` : ""}${t("since")} ${dateOnly(c.createdAt)}</div>`)],
        ["Owner", (c) => (c.owner ? `${esc(c.owner.name)}<div class="small muted">${esc(c.owner.email)}</div>${c.owner.invitePending ? pill(t("Hasn't set password"), "yellow") : ""}` : `<span class="muted">–</span>`)],
        ["Plan", (c) => `${esc(c.planName)}<div class="small muted">${c.expiresAt ? `${t("until")} ${dateOnly(c.expiresAt)}` : t("no end date")}</div>`],
        ["State", (c) => `${statePill(c.state)}${c.suspendReason ? `<div class="small muted">${esc(c.suspendReason)}</div>` : ""}`],
        ["Pages", (c) => `${c.pages}${c.pageLimit != null ? ` / ${c.pageLimit}` : ""}${c.instagram ? `<div class="small muted">+ ${c.instagram} Instagram</div>` : ""}${c.brokenPages ? ` ${pill(`${c.brokenPages} ${t("need reconnect")}`, "red")}` : ""}`],
        ["Last 30 days", (c) => `${num(c.chats30)} ${t("chats")} · ${num(c.orders30)} ${t("orders")}<div class="small muted">${cur(c.revenue30)}</div>`],
        ["", (c) => `<div class="row nowrap"><a class="btn sm light" href="#admin-customer?id=${esc(c._id)}">${t("Open")}</a>${moreMenu([
          ["edit", "Edit"], ...(c.kind === "customer" ? [["pay", "Record a payment"], ["extend", "Extend"], ["sub", "Edit subscription"]] : []), ["credits", "Give credits"], ["notify", "Send a notification"], ...(c.owner ? [["link", "Password link"]] : []),
          ...(c.kind === "platform" ? [] : [c.suspended ? ["activate", "Activate"] : ["suspend", "Suspend"], ...(c.kind === "customer" && !["expired", "suspended"].includes(c.state) ? [["expire", "End now"]] : []), ["remove", "Delete"]]),
        ].map(([a, l]) => `<button type="button" class="menu-item" data-action="${a}" data-id="${esc(c._id)}">${esc(t(l))}</button>`).join(""))}</div>`],
      ], rows, { emptyText: t(q || cf.state || cf.plan ? "No customers match" : "No customers yet") })}</div>`;
    root.querySelector("#planFilter").onchange = (e) => { cf.plan = e.target.value; draw(); };
  };
  onAction(root, { filter: (el) => { cf.state = el.dataset.value; return draw(); }, create: () => customerForm(null, data.plans, draw), ...customerActions(find, () => data.plans, draw) });
  liveSearch(root, cf, draw);
  await draw();
}
const customerActions = (find, plans, done) => ({
  edit: (el) => customerForm(find(el), plans(), done), pay: (el) => recordPayment({ org: find(el)._id, done }), extend: (el) => extend(find(el), done), sub: (el) => editSubscription(find(el), plans(), done), credits: (el) => giveCredits(find(el), done), notify: (el) => notifyOne(find(el)),
  suspend: (el) => suspend(find(el), done), activate: (el) => activate(find(el), done), expire: (el) => expire(find(el), done), remove: (el) => deleteForm(find(el), done),
  link: async (el) => { const c = find(el); if (!(await confirmBox(`${t("Make a new password link for")} ${c.owner.email}?`, t("Make link"), false))) return; showLink(await post(`/api/admin/customers/${c._id}/link`), c.owner.email, "new"); },
});
// New customer (c = null), or the name, phone, plan and end date of one
function customerForm(c, plans, done) {
  const list = plans.filter((p) => p.active || p.key === c?.plan).map((p) => [p.key, p.name]);
  ask(c ? "Edit" : "New customer", [
    { name: "business", label: "Business name", required: true, half: true }, { name: "phone", label: "Phone", placeholder: "01XXXXXXXXX", half: true },
    ...(c ? [] : [{ name: "ownerName", label: "Owner's name", required: true, half: true }, { name: "email", label: "Owner's email (they log in with it)", type: "email", required: true, half: true }]),
    { name: "plan", label: "Plan", type: "select", options: list, half: true }, { name: "expiresAt", label: "Works until (empty = no end date)", type: "date", half: true },
  ], {
    wide: true, label: c ? "Save" : "Create account", values: c ? { business: c.name, phone: c.phone, plan: c.plan, expiresAt: c.expiresAt ? ymd(c.expiresAt) : "" } : { plan: "trial", expiresAt: ymd(Date.now() + 14 * 86400e3) },
    extra: c ? "" : `<p class="small muted">${esc(t("After saving you get a link. Send it to the owner: they set their own password and log in. You never see their password."))}</p>`,
    save: async (x) => {
      if (c) { const same = (x.expiresAt || "") === (c.expiresAt ? ymd(c.expiresAt) : ""); await put(`/api/admin/customers/${c._id}`, { name: x.business, phone: x.phone, plan: x.plan, ...(same ? {} : { expiresAt: x.expiresAt }) }); toast(t("Saved")); }
      else { const r = await post("/api/admin/customers", x); setTimeout(() => showLink(r, x.email, "invite"), 0); } // after this pop-up closes
      await done();
    },
  });
}
function showLink(r, email, kind) {
  const body = openModal({
    title: t(kind === "invite" ? "Account created: send this link" : "New password link"), buttons: [],
    body: `<p>${t("Send this link to")} <b>${esc(email)}</b>. ${t("It works once and for")} ${r.days} ${t("days")}.</p><div class="with-btn mt"><input readonly value="${esc(r.link)}"><button type="button">${t("Copy")}</button></div>`,
  });
  body.querySelector("button").onclick = async (e) => { const input = body.querySelector("input"); try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); } e.target.textContent = t("Copied"); };
}
function deleteForm(c, done) {
  ask(`${t("Delete")}: ${c.name}`, [{ name: "confirmName", label: `${t("Type the business name to confirm")}: ${c.name}`, required: true }], {
    buttons: [["save", t("Delete for good"), "danger solid"]], extra: `<p class="note">${esc(t("Deletes the business and all its data: products, orders, chats, posts, Pages and logins. Only the audit log, payments and invoices stay. It can't be undone; to stop a customer, use Suspend."))}</p>`,
    save: async (x) => { await del(`/api/admin/customers/${c._id}`, x); toast(`${c.name}: ${t("deleted")}`); if (location.hash.startsWith("#admin-customer?")) location.hash = "admin-customers"; else await done(); },
  });
}

/* ---------- one customer ---------- */
export async function customer(root, params) {
  const draw = async () => {
    const [d, list] = await Promise.all([get(`/api/admin/customers/${encodeURIComponent(params.id || "")}`), get("/api/admin/plans")]);
    const c = d.customer, s = c.subscription, b = (a, l, style = "sm light") => btn(a, l, style, { id: c._id });
    const isCustomer = c.kind === "customer";
    root.innerHTML = ahead("Customers", c.name, `<a class="btn light" href="#admin-customers">${t("All customers")}</a>${isCustomer ? b("pay", "Record a payment", "") : ""}`) +
      `<div class="grid2">${card("Subscription", kv({ State: t(STATE[c.state]?.[0] || c.state), Plan: c.planName, Started: s ? dateOnly(s.startedAt) : "–", "Paid until": c.expiresAt ? `${dateOnly(c.expiresAt)} (${left(c)})` : t("no end date"), "Grace ends": c.graceEndsAt ? dateOnly(c.graceEndsAt) : null, "AI credits": s ? `${num(s.credits - s.reserved)} (${num(s.reserved)} ${t("held")})` : "–", Pages: `${c.pages} / ${c.pageLimit ?? "∞"}`, "Own price": s?.customPrice ?? null, Discount: s?.discountPercent ? `${s.discountPercent}%` : null, Notes: s?.notes || null }) + `<div class="row mt">${isCustomer ? b("extend", "Extend") + b("sub", "Edit subscription") : ""}${b("credits", "Give credits")}${isCustomer ? b("invoice", "New invoice") : ""}</div>`)}
      ${card("Account", kv({ Owner: c.owner ? `${c.owner.name} · ${c.owner.email}` : "–", Phone: c.phone || "–", Customer: t("since") + " " + dateOnly(c.createdAt), "Last login": c.owner?.lastLoginAt ? when(c.owner.lastLoginAt) : t("never"), Suspended: c.suspendReason || null, Products: num(d.counts.products), Orders: num(d.counts.orders), Chats: num(d.counts.chats), "AI requests this month": d.usage.map((u) => `${u._id}: ${num(u.n)}`).join(", ") || "0" }) + `<div class="row mt">${b("edit", "Edit")}${b("notify", "Send a notification")}${c.owner ? b("link", "Password link") : ""}${c.kind === "platform" ? "" : (c.suspended ? b("activate", "Activate", "sm") : b("suspend", "Suspend", "sm danger")) + b("remove", "Delete", "sm danger")}</div>`)}</div>` +
      `<div class="grid2">${card("People", table([["Name", (u) => `<b>${esc(u.name)}</b><div class="small muted">${esc(u.email)}</div>`], ["Role", (u) => esc(u.role)], ["Two-step", (u) => (u.mfaOn ? pill(t("on"), "green") : pill(t("off"), "grey"))], ["Last login", (u) => when(u.lastLoginAt)]], d.users))}
      ${card("Connected Pages", table([["Account", (p) => `<b>${esc(p.accountName)}</b><div class="small muted">${esc(p.platform)}</div>`], ["Health", (p) => state(p.health)], ["Last message", (p) => when(p.lastWebhookAt)]], d.pages, { emptyText: t("No Page connected") }))}</div>` +
      card("Payments", paymentTable(d.payments, false)) + card("Invoices", invoiceTable(d.invoices.map((i) => ({ ...i, state: i.status === "due" && new Date(i.dueAt) < new Date() ? "overdue" : i.status })), false)) +
      `<div class="grid2">${card("Credits", table([["When", (x) => when(x.createdAt)], ["What", (x) => esc(x.task || x.note || x.kind)], ["Change", (x) => (x.amount > 0 ? `+${num(x.amount)}` : num(x.amount))], ["Left", (x) => num(x.balance)]], d.ledger))}${card("Activity", table([["When", (x) => when(x.createdAt)], ["Who", (x) => esc(x.actorName)], ["What", (x) => esc(`${x.action} ${x.summary}`)]], d.log.slice(0, 20)))}</div>`;
    const findPay = (el) => d.payments.find((p) => p._id === el.dataset.id), find = () => c;
    onAction(root, { ...customerActions(find, () => list, draw), ...paymentActions(findPay, draw), ...invoiceActions((el) => d.invoices.find((i) => i._id === el.dataset.id), draw), invoice: () => newInvoice(c, list, draw) });
  };
  await draw();
}

/* ---------- subscriptions ---------- */
const sf = { q: "", state: "" };
export async function subscriptions(root, params = {}) {
  if (params.state !== undefined) sf.state = params.state;
  let data;
  const find = (el) => data.rows.find((c) => c._id === el.dataset.id);
  const draw = async () => {
    data = await get(`/api/admin/subscriptions?state=${sf.state}&q=${encodeURIComponent(sf.q)}`);
    root.innerHTML = ahead("Subscriptions", "Subscriptions", "", "Trials, renewals, grace periods and end dates of all customers") + filterTabs([["", "All"], ...Object.entries(STATE).map(([k, [l]]) => [k, l])], sf.state, data.counts) +
      `<div class="card"><div class="filters"><input data-filter="q" placeholder="${esc(t("Search business or owner…"))}" value="${esc(sf.q)}"></div>${table([
        ["Customer", (c) => `${customerLink(c._id, c.name)}<div class="small muted">${esc(c.owner?.email || "")}</div>`],
        ["Plan", (c) => `${esc(c.planName)}<div class="small muted">${c.subscription?.customPrice != null ? `${cur(c.subscription.customPrice)} ${t("own price")}` : c.planPrice ? cur(c.planPrice) : t("free")}${c.subscription?.discountPercent ? ` −${c.subscription.discountPercent}%` : ""}</div>`],
        ["State", (c) => `${statePill(c.state)}${c.subscription?.cancelAtEnd ? `<div class="small muted">${t("cancels at the end")}</div>` : ""}`],
        ["Start", (c) => (c.subscription?.startedAt ? dateOnly(c.subscription.startedAt) : "–")], ["Ends", (c) => (c.expiresAt ? `${dateOnly(c.expiresAt)}${c.state === "grace" ? `<div class="small muted">${t("grace ends")} ${dateOnly(c.graceEndsAt)}</div>` : ""}` : "–")], ["Left", left],
        ["Pages", (c) => `${c.pages} / ${c.pageLimit ?? "∞"}`], ["AI credits", (c) => (c.subscription ? num(c.subscription.credits - c.subscription.reserved) : "–")],
        ["", (c) => `<div class="row nowrap">${btn("pay", "Renew", "sm", { id: c._id })}${btn("extend", "Extend", "sm light", { id: c._id })}${btn("sub", "Edit", "sm light", { id: c._id })}</div>`],
      ], data.rows, { emptyText: t("No subscriptions match") })}</div><p class="small muted mt">${esc(t("A paid payment adds the plan's months to the end date while the subscription runs, and starts from the payment date after it ended. Extending adds free days without a payment."))}</p>`;
  };
  onAction(root, { filter: (el) => { sf.state = el.dataset.value; return draw(); }, pay: (el) => recordPayment({ org: el.dataset.id, done: draw }), extend: (el) => extend(find(el), draw), sub: (el) => editSubscription(find(el), data.plans, draw) });
  liveSearch(root, sf, draw);
  await draw();
}

/* ---------- payments ---------- */
const paymentTable = (rows, withName = true) => table([
  ["Date", (p) => `${when(p.paidAt || p.createdAt)}${p.source !== "admin" ? `<div>${pill(t(p.source === "customer" ? "from customer" : "gateway"), "blue")}</div>` : ""}`],
  ...(withName ? [["Customer", (p) => customerLink(p.organizationId, p.workspace || p.customerName, p.gone)]] : []),
  ["Amount", (p) => `<b>${cur(p.amount, p.currency)}</b>${p.status === "pending" && Math.abs((p.expected || 0) - p.amount) > 0.004 ? `<div class="small warn-text">${t("expected")} ${cur(p.expected, p.currency)}</div>` : ""}`],
  ["Method", (p) => `${esc(p.method)}<div class="small muted">${esc(p.reference || t("no reference"))}</div>`],
  ["For", (p) => `${p.planKey ? `${esc(p.planKey)} × ${p.months}` : esc(p.note || "–")}${p.periodEnd ? `<div class="small muted">${t("until")} ${dateOnly(p.periodEnd)}</div>` : ""}`],
  ["Status", (p) => `${payPill(p.status)}${["failed", "refunded"].includes(p.status) && p.note ? `<div class="small muted">${esc(p.note)}</div>` : ""}`],
  ["Papers", (p) => [p.invoiceId ? `<a class="link" target="_blank" rel="noopener" href="/api/admin/invoices/${p.invoiceId}/print">${esc(p.invoiceNumber || t("Invoice"))}</a>` : "", p.receiptNumber ? `<a class="link" target="_blank" rel="noopener" href="/api/admin/payments/${p._id}/receipt">${esc(p.receiptNumber)}</a>` : ""].filter(Boolean).join("<br>") || "–"],
  ["", (p) => `<div class="row nowrap">${p.status === "pending" ? btn("verify", "Verify", "sm", { id: p._id }) + btn("reject", "Reject", "sm light", { id: p._id }) : p.status === "failed" ? btn("reopen", "Open again", "sm light", { id: p._id }) : p.status === "paid" ? btn("refund", "Refund", "sm light", { id: p._id }) : ""}</div>`],
], rows, { emptyText: t("No payments here") });
const pf = { q: "", status: "", page: 1 };
export async function payments(root, params = {}) {
  if (params.status !== undefined) { pf.status = params.status; pf.page = 1; }
  let data;
  const draw = async () => {
    data = await get(`/api/admin/payments?status=${pf.status}&q=${encodeURIComponent(pf.q)}&page=${pf.page}`);
    const n = Object.fromEntries(Object.entries(data.counts).map(([k, v]) => [k, v.n]));
    root.innerHTML = ahead("Payments", "Payments", btn("add", "Record a payment"), "Money from customers. A payment works only after it is verified.") +
      (data.counts.pending?.n && pf.status !== "pending" ? `<p class="note mb">${num(data.counts.pending.n)} ${t("payments are waiting for verification")} (${cur(data.counts.pending.total, data.currency)}). <a class="link" href="#admin-payments?status=pending">${t("Verify now")}</a></p>` : "") +
      filterTabs([["", "All"], ["pending", "Waiting for verification"], ["paid", "Paid"], ["failed", "Rejected"], ["refunded", "Refunded"]], pf.status, n) +
      `<div class="card"><div class="filters"><input data-filter="q" placeholder="${esc(t("Search customer, reference, invoice or receipt…"))}" value="${esc(pf.q)}"></div>${paymentTable(data.rows)}${pager(data)}</div>`;
  };
  onAction(root, { filter: (el) => { pf.status = el.dataset.value; pf.page = 1; return draw(); }, page: (el) => { pf.page = Number(el.dataset.page); return draw(); }, add: () => recordPayment({ done: draw }), ...paymentActions((el) => data.rows.find((p) => p._id === el.dataset.id), draw) });
  liveSearch(root, pf, draw);
  await draw();
}

/* ---------- invoices & receipts ---------- */
const invoiceTable = (rows, withName = true) => table([
  ["No.", (i) => `<b>${esc(i.number)}</b><div class="small muted">${dateOnly(i.createdAt)}</div>`],
  ...(withName ? [["Customer", (i) => customerLink(i.organizationId, i.workspace || i.customerName, i.gone)]] : []),
  ["Plan", (i) => `${esc(i.planKey || i.note || "–")}${i.planKey ? ` × ${i.months || 1}` : ""}`], ["Amount", (i) => cur(i.amount, i.currency)], ["Status", (i) => state(i.state || i.status)], ["Due", (i) => (i.dueAt ? dateOnly(i.dueAt) : "–")], ["Paid", (i) => (i.paidAt ? `${dateOnly(i.paidAt)}<div class="small muted">${esc(i.method)}</div>` : "–")],
  ["", (i) => `<div class="row nowrap"><a class="btn sm light" target="_blank" rel="noopener" href="/api/admin/invoices/${i._id}/print">${t("Print")}</a>${i.status === "due" ? btn("paidInvoice", "Paid", "sm", { id: i._id }) + btn("voidInvoice", "Cancel", "sm light", { id: i._id }) : ""}</div>`],
], rows, { emptyText: t("No invoices here") });
const METHODS = ["bKash", "Nagad", "Rocket", "SSLCommerz", "Bank transfer", "Cash", "Other"];
const invoiceActions = (find, done) => ({
  paidInvoice: (el) => { const i = find(el); ask(`${i.number}: ${t("paid")}`, [{ name: "amount", label: "Amount received", type: "number", required: true, half: true }, { name: "method", label: "Payment method", type: "select", options: METHODS, half: true }, { name: "reference", label: "Transaction reference" }], { values: { amount: i.amount }, save: async (x) => { await post(`/api/admin/invoices/${i._id}/paid`, x); toast(t("Paid")); await done(); } }); },
  voidInvoice: async (el) => { const i = find(el); if (!(await confirmBox(`${t("Cancel invoice")} ${i.number}?`, t("Cancel invoice")))) return; await post(`/api/admin/invoices/${i._id}/void`); await done(); },
});
async function newInvoice(c, plans, done) {
  const list = c ? null : (await get("/api/admin/customers")).rows.filter((x) => x.kind === "customer");
  ask("New invoice", [...(c ? [] : [{ name: "org", label: "Customer", type: "select", options: list.map((x) => [x._id, x.name]) }]), { name: "planKey", label: "Plan", type: "select", options: plans.filter((p) => p.price > 0).map((p) => [p.key, `${p.name} · ${cur(p.price)}`]), half: true }, { name: "months", label: "Months", type: "number", value: 1, half: true }, { name: "dueAt", label: "Due (empty = platform setting)", type: "date", half: true }, { name: "note", label: "Note", half: true }], {
    values: { planKey: plans.some((p) => p.key === c?.plan && p.price > 0) ? c.plan : undefined }, label: "Make invoice", save: async (x) => { const i = await post("/api/admin/invoices", { ...x, org: c?._id || x.org }); toast(`${i.number}: ${cur(i.amount, i.currency)}`); await done(); },
  });
}
const inf = { q: "", status: "", page: 1, tab: "invoices" };
export async function invoices(root, params = {}) {
  if (params.tab) inf.tab = params.tab;
  let data;
  const draw = async () => {
    const r = inf.tab === "receipts";
    data = await get(`/api/admin/${r ? "receipts" : "invoices"}?status=${inf.status}&q=${encodeURIComponent(inf.q)}&page=${inf.page}`);
    root.innerHTML = ahead("Invoices & receipts", "Invoices & receipts", btn("new", "New invoice")) +
      `<div class="row between mb">${`<div class="tabs">${[["invoices", "Invoices"], ["receipts", "Receipts"]].map(([k, l]) => `<button type="button" class="tab ${inf.tab === k ? "on" : ""}" data-action="kind" data-value="${k}">${t(l)}</button>`).join("")}</div>`}${r ? "" : filterTabs([["", "All"], ["due", "Due"], ["overdue", "Overdue"], ["paid", "Paid"], ["void", "Void"]], inf.status)}</div>` +
      `<div class="card"><div class="filters"><input data-filter="q" placeholder="${esc(t("Search number, customer or reference…"))}" value="${esc(inf.q)}"></div>${r ? table([["Receipt", (p) => `<b>${esc(p.receiptNumber)}</b><div class="small muted">${dateOnly(p.paidAt)}</div>`], ["Customer", (p) => customerLink(p.organizationId, p.workspace, p.gone)], ["Amount", (p) => cur(p.amount, p.currency)], ["Method", (p) => `${esc(p.method)}<div class="small muted">${esc(p.reference)}</div>`], ["Verified by", (p) => esc(p.verifiedBy)], ["Status", (p) => payPill(p.status)], ["", (p) => `<a class="btn sm light" target="_blank" rel="noopener" href="/api/admin/payments/${p._id}/receipt">${t("Print")}</a>`]], data.rows, { emptyText: t("No receipts here") }) : invoiceTable(data.rows)}${pager(data)}</div>`;
  };
  onAction(root, { kind: (el) => { inf.tab = el.dataset.value; inf.page = 1; return draw(); }, filter: (el) => { inf.status = el.dataset.value; inf.page = 1; return draw(); }, page: (el) => { inf.page = Number(el.dataset.page); return draw(); }, new: async () => newInvoice(null, await get("/api/admin/plans"), draw), ...invoiceActions((el) => data.rows.find((i) => i._id === el.dataset.id), draw) });
  liveSearch(root, inf, draw);
  await draw();
}

/* ---------- phone: everything that isn't in the bottom bar ---------- */
export async function more(root, _params, menu = session.adminMenu || []) {
  root.innerHTML = `<div class="m-screen"><div class="m-list">${menu.map(([id, label, ic]) => row({ href: `#${id}`, lead: leadIcon(ic, "grey"), title: esc(t(label)) })).join("")}</div><div class="m-list mt">${row({ href: "#overview", lead: leadIcon("overview", "accent"), title: esc(t("My workspace")) })}</div><p class="m-foot">${icon("fraud")} ${esc(t("Super admin"))}</p></div>`;
}
