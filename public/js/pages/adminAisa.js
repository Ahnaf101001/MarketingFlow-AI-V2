// Super Admin → AI Sales SaaS (DIT-AISA-SRS-001 M01/M23): break-glass support grants (dual approval), model allowlist and the
// paid-AI lock, versioned price books, wallet adjustments with a second approver, tenants with wallets, the platform audit.
import { tabs, head, card, btn, table, state, when, esc, toast, onAction, confirmBox, pill, t, ask } from "../kit.js";

const BASE = "/api/v1/admin/aisa";
async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, credentials: "same-origin", headers: body !== undefined ? { "Content-Type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.error?.message || j.error || `Request failed (${res.status})`);
  return j.data;
}
const get = (u) => call("GET", u), post = (u, b = {}) => call("POST", u, b);
const tk = (p) => (p == null ? "–" : `৳${(Number(p) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
const items = (d) => (Array.isArray(d) ? d : d?.items || []);
const guard = async (fn) => { try { await fn(); } catch (e) { toast(e.message, true); } };

export async function dashboard(root, params = {}) {
  root.innerHTML = head("AI Sales SaaS", "Break-glass access, models, price books and wallet adjustments. Every action is in the platform audit.");
  const box = document.createElement("div");
  root.append(box);
  await tabs(box, [["tenants", "Tenants & wallets", tenants], ["grants", "Break-glass access", grantsTab], ["models", "Model allowlist", modelsTab], ["prices", "Price books", pricesTab], ["adjust", "Wallet adjustments", adjustTab], ["audit", "Platform audit", auditTab]], params.tab);
}

async function tenants(box) {
  const rows = await get("/tenants");
  box.innerHTML = card("", table([["Tenant", (r) => `<b>${esc(r.name)}</b><div class="small muted">${esc(r.id)}</div>`], ["Status", (r) => state(r.status)], ["Posted", (r) => tk(r.wallet?.postedPoisha)], ["Held", (r) => tk(r.wallet?.heldPoisha)], ["Since", (r) => when(r.createdAt)], ["", (r) => btn("rec", "Reconcile", "sm light", { id: r.id }) + btn("chats", "Open chats (grant)", "sm light", { id: r.id })]], rows), t("No private content is shown here. Reading chats needs an approved grant."));
  onAction(box, {
    rec: (el) => guard(async () => { const r = await get(`/tenants/${el.dataset.id}/reconcile`); toast(r.ok ? t("Ledger and holds match") : `${t("Variance")}: ${r.postedVariance} / ${r.heldVariance}`, !r.ok); }),
    chats: (el) => guard(async () => { const r = await get(`/tenants/${el.dataset.id}/conversations`); toast(`${r.length} ${t("chats (access logged)")}`); }),
  });
}

async function grantsTab(box) {
  const rows = await get("/support-grants");
  box.innerHTML = head("Break-glass access", "Case reference, reason, scope and expiry. A second Platform Admin approves.", btn("add", "Request access")) +
    card("", table([["Tenant", (g) => esc(g.tenantId)], ["Case", (g) => esc(g.caseRef)], ["Reason", (g) => esc(g.reason)], ["Scope", (g) => esc((g.scope || []).join(", "))], ["State", (g) => state(g.state)], ["Expires", (g) => when(g.expiresAt)], ["", (g) => (g.state === "requested" ? btn("approve", "Approve", "sm", { id: g._id }) + btn("reject", "Reject", "sm light", { id: g._id }) : "") + (["requested", "approved"].includes(g.state) ? btn("revoke", "Revoke", "sm light", { id: g._id }) : "")]], rows, { emptyText: t("No grants") }));
  onAction(box, {
    add: () => ask("Request access", [{ name: "tenantId", label: "Tenant id", required: true }, { name: "caseRef", label: "Case reference", required: true }, { name: "reason", label: "Reason", required: true }, { name: "scope", label: "Scope", type: "multi", options: ["conversations.read", "orders.read", "customers.read", "wallet.read", "agents.read", "knowledge.read"], required: true }, { name: "hours", label: "Hours (max 72)", type: "number", value: 4 }], { save: async (d) => { await post("/support-grants", { ...d, hours: Number(d.hours) }); toast(t("Requested: another admin must approve")); await grantsTab(box); } }),
    approve: (el) => guard(async () => { await post(`/support-grants/${el.dataset.id}/approve`); await grantsTab(box); }),
    reject: (el) => guard(async () => { await post(`/support-grants/${el.dataset.id}/reject`); await grantsTab(box); }),
    revoke: (el) => guard(async () => { if (await confirmBox(t("Revoke this access now?"), t("Revoke"))) { await post(`/support-grants/${el.dataset.id}/revoke`); await grantsTab(box); } }),
  });
}

async function modelsTab(box) {
  const rows = await get("/models");
  box.innerHTML = card("", table([["Provider", (m) => esc(m.provider)], ["Model", (m) => `<b>${esc(m.modelKey)}</b>`], ["Can", (m) => esc(Object.entries(m.capability || {}).filter(([, v]) => v).map(([k]) => k).join(", "))], ["Paid", (m) => (m.paid ? pill(t("paid"), "red") : pill(t("self-hosted"), "green"))], ["Enabled", (m) => btn("toggle", m.enabled ? "Disable" : "Enable", "sm light", { id: m._id, on: m.enabled ? "" : "1" })]], rows), t("Paid models can only be enabled while the paid-AI lock has an approved authorisation (AI-00)."));
  onAction(box, { toggle: (el) => guard(async () => { await post(`/models/${el.dataset.id}/enable`, { enabled: !!el.dataset.on }); await modelsTab(box); }) });
}

async function pricesTab(box) {
  const rows = await get("/price-books");
  box.innerHTML = head("Price books", "A published price book never changes and never reprices settled usage. A change is a new version.", btn("add", "New version")) +
    card("", table([["Version", (p) => `v${p.version}`], ["FX BDT/USD", (p) => esc(p.fxRate)], ["Markup", (p) => esc(p.markup)], ["Effective from (UTC)", (p) => when(p.effectiveAt)], ["State", (p) => state(p.state)], ["", (p) => (p.state === "draft" ? btn("publish", "Publish", "sm", { id: p._id }) : "")]], rows, { emptyText: t("No price book: metered usage can't be charged yet") }));
  onAction(box, {
    add: () => ask("New price book", [{ name: "fxRate", label: "FX BDT per USD", value: "125", required: true }, { name: "markup", label: "Markup (0.30 = 30%)", value: "0.30", required: true }, { name: "effectiveAt", label: "Effective from", type: "datetime", required: true }], { save: async (d) => { await post("/price-books", d); toast(t("Saved as draft")); await pricesTab(box); } }),
    publish: (el) => guard(async () => { if (await confirmBox(t("Publish? It can't be changed afterwards."), t("Publish"), false)) { await post(`/price-books/${el.dataset.id}/publish`); await pricesTab(box); } }),
  });
}

async function adjustTab(box) {
  const rows = items(await get("/wallet-adjustments?limit=100"));
  box.innerHTML = head("Wallet adjustments", "Reason required. Reversals and ৳1,000+ need a second approver. The ledger is never edited.", btn("add", "New adjustment")) +
    card("", table([["Tenant", (a) => esc(a.organizationId)], ["Amount", (a) => `${a.amountPoisha < 0 ? "−" : "+"}${tk(Math.abs(a.amountPoisha))}`], ["Reason", (a) => esc(a.reason)], ["Second approver", (a) => (a.needsSecondApprover ? "✓" : "–")], ["State", (a) => state(a.state)], ["When", (a) => when(a.createdAt)], ["", (a) => (a.state === "pending" ? btn("approve", "Approve", "sm", { id: a._id }) + btn("reject", "Reject", "sm light", { id: a._id }) : "")]], rows, { emptyText: t("No adjustments") }));
  onAction(box, {
    add: () => ask("New adjustment", [{ name: "tenantId", label: "Tenant id", required: true }, { name: "amount", label: "Amount (৳, negative = reversal)", type: "number", required: true }, { name: "reason", label: "Reason", required: true }], { save: async (d) => { await post("/wallet-adjustments", { tenantId: d.tenantId, amountPoisha: Math.round(Number(d.amount) * 100), reason: d.reason }); toast(t("Saved")); await adjustTab(box); } }),
    approve: (el) => guard(async () => { await post(`/wallet-adjustments/${el.dataset.id}/approve`); await adjustTab(box); }),
    reject: (el) => guard(async () => { await post(`/wallet-adjustments/${el.dataset.id}/reject`); await adjustTab(box); }),
  });
}

async function auditTab(box) {
  const rows = items(await get("/audit?limit=100"));
  box.innerHTML = card("", table([["When", (a) => when(a.createdAt)], ["Who", (a) => esc(a.actorUserId || "system")], ["Action", (a) => `<b>${esc(a.action)}</b>`], ["About", (a) => esc(a.entityRef)], ["Reason", (a) => esc(a.reason)]], rows, { emptyText: t("Nothing yet") }), t("Append-only: no one can change or delete these rows."));
}
