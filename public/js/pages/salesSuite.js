// AI Sales Suite (DIT-AISA-SRS-001): agent builder (M04), wallet & AI credits (M23), booking (M18), couriers (M13),
// follow-ups (M16), comment rules (M11), visual workflow builder (M20), campaigns (M19), leads (M15), templates.
// Talks to /api/v1/aisa, which answers { ok, data, error, request_id }. Required fields carry *, unsaved edits warn
// before leaving, and every blocked action shows why it is blocked. Bangla and English through t().
import { tabs, head, card, btn, tiles, table, state, when, esc, num, toast, onAction, confirmBox, can, pill, t, ask, empty } from "../kit.js";

// label → value list; values are HTML built here (already escaped), labels are escaped
const kv = (o) => `<dl class="kit-kv">${Object.entries(o).map(([k, v]) => `<dt>${esc(t(k))}</dt><dd>${typeof v === "number" ? v : v ?? "–"}</dd>`).join("")}</dl>`;

const BASE = "/api/v1/aisa";
const key = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
async function call(method, url, body, headers = {}) {
  const res = await fetch(BASE + url, { method, credentials: "same-origin", headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined }).catch(() => { throw new Error(t("Can't reach the server. Check your internet and try again.")); });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) window.dispatchEvent(new Event("logged-out"));
  if (!j.ok) throw Object.assign(new Error(j.error?.message || j.error || `Request failed (${res.status})`), { code: j.error?.code, fieldErrors: j.error?.fieldErrors });
  return j.data;
}
const get = (u) => call("GET", u), post = (u, b = {}, h) => call("POST", u, b, h), put = (u, b = {}) => call("PUT", u, b);
const tk = (poisha) => (poisha == null ? "–" : `৳${(Number(poisha) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const toPoisha = (taka) => Math.round(Number(taka || 0) * 100);
const items = (d) => (Array.isArray(d) ? d : d?.items || []);
const why = (problems) => (problems?.length ? `<div class="card" role="alert" style="border-left:4px solid #d97706"><h3>${esc(t("Why it is blocked"))}</h3><ul>${problems.map((p) => `<li>${p.field ? `<b>${esc(p.field)}</b>: ` : ""}${esc(t(p.message || p))}</li>`).join("")}</ul></div>` : "");
const guard = async (fn) => { try { await fn(); } catch (e) { toast(e.message, true); } };

// unsaved changes: warn before leaving the page or switching tabs
let dirty = false;
window.addEventListener("beforeunload", (e) => { if (dirty) { e.preventDefault(); e.returnValue = ""; } });
const watchDirty = (form) => { dirty = false; form.addEventListener("input", () => { dirty = true; }); };
const leaveOk = async () => !dirty || (await confirmBox(t("You have unsaved changes. Leave without saving?"), t("Leave"))) && !(dirty = false);

export async function render(root, params = {}) {
  root.innerHTML = head("AI Sales Suite", "AI agent, credits, booking, automation and campaigns, with safety checks built in");
  const box = document.createElement("div");
  root.append(box);
  await tabs(box, [
    ["overview", "Overview", overview],
    ["agents", "AI agents", agentsTab, "settings.view"],
    ["wallet", "Wallet & AI credits", walletTab, "billing.view"],
    ["booking", "Booking", bookingTab, "orders.view"],
    ["couriers", "Couriers", couriersTab, "fulfilment.view"],
    ["followups", "Follow-ups", followupsTab, "automation.view"],
    ["comments", "Comment rules", commentRulesTab, "comments.view"],
    ["workflows", "Workflow builder", workflowsTab, "automation.view"],
    ["campaigns", "Campaigns", campaignsTab, "automation.view"],
    ["leads", "Leads", leadsTab, "leads.view"],
  ], params.tab);
  box.querySelector(".tabs")?.addEventListener("click", async (e) => { if (e.target.closest("[data-tab]") && dirty && !(await leaveOk())) e.stopImmediatePropagation(); }, true);
}

/* ---------- live updates (Socket.IO, tenant room, catch-up cursor) ---------- */
let socket = null;
function liveFeed(el) {
  const show = (text, ok = true) => { if (el.isConnected) el.innerHTML = `${pill(t(text), ok ? "green" : "grey")}`; };
  const start = () => {
    if (socket) { show(socket.connected ? "connected" : "connecting", socket.connected); return; }
    socket = window.io("/", { path: "/api/v1/socket", transports: ["websocket", "polling"], auth: { cursor: Number(localStorage.getItem("mf_rt_cursor")) || 0 } });
    socket.on("connect", () => show("connected"));
    socket.on("disconnect", () => show("disconnected", false));
    socket.on("revoked", () => { show("access changed", false); socket = null; });
    socket.on("event", (e) => { localStorage.setItem("mf_rt_cursor", String(e.cursor)); if (e.type === "conversation.updated") toast(`${t("Chat")} ${e.data?.mode || ""}`); });
  };
  if (window.io) return start();
  const s = document.createElement("script");
  s.src = "/api/v1/socket/socket.io.min.js";
  s.onload = start;
  s.onerror = () => show("off", false);
  document.head.append(s);
}

/* ---------- overview ---------- */
async function overview(box) {
  const o = await get("/overview");
  box.innerHTML = tiles([["AI credit available", tk(o.wallet.availablePoisha), `${t("held")} ${tk(o.wallet.heldPoisha)}`], ["Published agents", `${o.agents.published} / ${o.agents.total}`], ["Confirmed bookings", num(o.booking.confirmed)], ["Scheduled follow-ups", num(o.followups.scheduled)], ["Workflows", num(o.workflows)], ["Leads", num(o.leads)]]) +
    (o.readiness.length ? why(o.readiness.map((m) => ({ field: t("Workspace"), message: m }))) : card("Ready", `<p>${esc(t("The workspace can publish a live AI agent."))}</p>`)) +
    card("Safety", kv({ [t("Paid AI")]: esc(t(o.paidAi)), [t("Live updates")]: `<span data-live>${esc(t(o.realtime.attached ? "connecting" : "off"))}</span>`, [t("Low balance")]: o.wallet.low ? pill(t("low"), "red") : pill(t("ok"), "green") }));
  const live = box.querySelector("[data-live]");
  if (live && o.realtime.attached && can("inbox.view")) liveFeed(live);
}

/* ---------- M04 agent builder ---------- */
const LANGS = [["bn", "Bangla"], ["en", "English"], ["mixed", "Bangla + English"]];
const CHANNELS = ["messenger", "instagram", "whatsapp", "website", "comments"];
async function agentsTab(box) {
  const [list, tools, models] = await Promise.all([get("/agents"), get("/tools"), get("/models")]);
  box.innerHTML = head("AI agents", "Drafts are tested in the playground, published as fixed versions and can be rolled back", can("settings.edit") ? btn("add", "New agent") : "") +
    card("", table([["Name", (a) => `<b>${esc(a.name)}</b>`], ["Live version", (a) => (a.activeVersionId ? pill(t("published"), "green") : pill(t("draft"), "grey"))], ["Enabled", (a) => (a.enabled ? "✓" : "–")], ["Changed", (a) => when(a.updatedAt)], ["", (a) => btn("open", "Open", "sm light", { id: a._id })]], items(list), { emptyText: t("No agent yet: create one to start") }));
  onAction(box, {
    add: () => ask("New agent", [{ name: "name", label: "Name", required: true }], { save: async (d) => { const a = await post("/agents", { name: d.name }); toast(t("Saved")); await agentEditor(box, a._id, tools, models); } }),
    open: (el) => agentEditor(box, el.dataset.id, tools, models),
  });
}
async function agentEditor(box, id, tools, models) {
  const a = await get(`/agents/${id}`);
  const c = a.draft || {};
  const edit = can("settings.edit");
  const check = (name, list, chosen) => list.map((v) => `<label class="row" style="gap:6px"><input type="checkbox" name="${name}" value="${esc(v)}" ${chosen.includes(v) ? "checked" : ""} ${edit ? "" : "disabled"}> ${esc(v)}</label>`).join("");
  box.innerHTML = head(a.name, `${t("Revision")} ${a.revision}`, `${btn("back", "Back", "light")} ${edit ? btn("save", "Save draft") + btn("publish", "Publish", "primary") : ""}`) + why(a.problems) +
    `<form class="card" data-agent>
      <div class="grid2">
        <div><label>${esc(t("Persona"))} *</label><input name="persona" required value="${esc(c.persona)}"></div>
        <div><label>${esc(t("Language"))} *</label><select name="language">${LANGS.map(([v, l]) => `<option value="${v}" ${c.language === v ? "selected" : ""}>${esc(t(l))}</option>`).join("")}</select></div>
        <div><label>${esc(t("Tone"))}</label><select name="tone">${["friendly", "formal", "concise", "warm"].map((v) => `<option ${c.tone === v ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        <div><label>${esc(t("Model"))} *</label><select name="modelKey">${models.map((m) => `<option value="${esc(m.modelKey)}" ${c.modelKey === m.modelKey ? "selected" : ""} ${m.enabled ? "" : "disabled"}>${esc(m.provider)} · ${esc(m.modelKey)}${m.paid ? ` (${t("paid, locked")})` : ""}${m.enabled ? "" : ` – ${t("off")}`}</option>`).join("")}</select></div>
      </div>
      <label>${esc(t("Greeting"))}</label><textarea name="greeting" rows="2">${esc(c.greeting)}</textarea>
      <label>${esc(t("Allowed channels"))} *</label><div class="row" style="flex-wrap:wrap;gap:12px">${check("allowedChannels", CHANNELS, c.allowedChannels || [])}</div>
      <label>${esc(t("Allowed tools"))}</label><div class="row" style="flex-wrap:wrap;gap:12px">${check("allowedTools", tools.allowlist, c.allowedTools || [])}</div>
      <div class="grid2">
        <div><label>${esc(t("Max tool rounds"))} *</label><input name="maxToolRounds" type="number" min="0" max="5" value="${c.limits?.maxToolRounds ?? 3}"></div>
        <div><label>${esc(t("Max answer length (characters)"))} *</label><input name="maxResponseChars" type="number" min="80" max="4000" value="${c.limits?.maxResponseChars ?? 900}"></div>
        <div><label>${esc(t("Max spend per answer (৳)"))} *</label><input name="maxSpend" type="number" min="0" step="0.01" value="${(c.limits?.maxSpendPoishaPerRun ?? 500) / 100}"></div>
        <div><label>${esc(t("Hand to a person below confidence"))}</label><input name="lowConfidence" type="number" min="0" max="1" step="0.05" value="${c.escalation?.lowConfidence ?? 0.45}"></div>
      </div>
      <p class="small muted">${esc(t("No secrets, keys, phone or card numbers in instructions. Platform policy always comes first."))}</p>
    </form>` +
    `<div class="grid2">${card("Channels", CHANNELS.map((ch) => { const on = (a.channels || []).find((x) => x.channel === ch && x.enabled); return `<div class="row" style="justify-content:space-between"><span>${esc(ch)}</span>${edit ? btn("channel", on ? "Turn off" : "Turn on", "sm light", { ch, on: on ? "1" : "" }) : on ? "✓" : "–"}</div>`; }).join(""), a.activeVersionId ? "" : t("Publish first to turn a channel on"))}
      ${card("Versions", table([["#", (v) => `v${v.versionNo}`], ["Published", (v) => when(v.publishedAt)], ["", (v) => (v._id === a.activeVersionId ? pill(t("live"), "green") : edit ? btn("rollback", "Roll back to this", "sm light", { id: v._id }) : "")]], a.versions, { emptyText: t("Not published yet") }))}</div>` +
    card("Playground", `<p class="small muted">${esc(t("Test only: reads are real, nothing is sent and no order or booking is created."))}</p><div class="row"><input data-sku placeholder="${esc(t("SKU to look up"))}"> ${btn("play", "Try get_variant", "light")}</div><pre data-out class="small" style="white-space:pre-wrap"></pre>`);
  const formEl = box.querySelector("[data-agent]");
  watchDirty(formEl);
  const read = () => {
    const f = new FormData(formEl);
    return { persona: f.get("persona"), language: f.get("language"), tone: f.get("tone"), modelKey: f.get("modelKey"), greeting: f.get("greeting"), allowedChannels: f.getAll("allowedChannels"), allowedTools: f.getAll("allowedTools"),
      limits: { maxToolRounds: parseInt(f.get("maxToolRounds"), 10), maxResponseChars: parseInt(f.get("maxResponseChars"), 10), maxSpendPoishaPerRun: toPoisha(f.get("maxSpend")) }, escalation: { ...(c.escalation || {}), lowConfidence: Number(f.get("lowConfidence")) } };
  };
  onAction(box, {
    back: async () => { if (await leaveOk()) agentsTab(box); },
    save: () => guard(async () => { if (!formEl.reportValidity()) return; await put(`/agents/${id}/draft`, { config: read(), expectedRevision: a.revision }); dirty = false; toast(t("Saved")); await agentEditor(box, id, tools, models); }),
    publish: () => guard(async () => {
      if (dirty) { await put(`/agents/${id}/draft`, { config: read(), expectedRevision: a.revision }); dirty = false; }
      const fresh = await get(`/agents/${id}`);
      try { await post(`/agents/${id}/publish`, { expectedRevision: fresh.revision }); toast(t("Published")); } catch (e) { toast(e.message, true); }
      await agentEditor(box, id, tools, models);
    }),
    rollback: (el) => guard(async () => { if (!(await confirmBox(t("Make this version live again? Its exact settings become the draft."), t("Roll back"), false))) return; const fresh = await get(`/agents/${id}`); await post(`/agents/${id}/rollback`, { versionId: el.dataset.id, expectedRevision: fresh.revision }); toast(t("Rolled back")); await agentEditor(box, id, tools, models); }),
    channel: (el) => guard(async () => { await post(`/agents/${id}/channels`, { channel: el.dataset.ch, enabled: !el.dataset.on }); await agentEditor(box, id, tools, models); }),
    play: () => guard(async () => { const r = await post(`/agents/${id}/playground`, { message: "test", toolCalls: [{ name: "get_variant", args: { sku: box.querySelector("[data-sku]").value.trim() } }] }); box.querySelector("[data-out]").textContent = `${r.label}\n${JSON.stringify(r.results, null, 2)}`; }),
  });
}

/* ---------- M23 wallet ---------- */
async function walletTab(box) {
  const [w, tx, usage, rec] = await Promise.all([get("/wallet"), get("/wallet/transactions?limit=25"), get("/usage-events?limit=25"), get("/wallet/reconcile")]);
  const edit = can("billing.edit");
  box.innerHTML = head("Wallet & AI credits", "Prepaid BDT. Available = posted − held. Pending payments never add credit.", edit ? btn("topup", "Top up") + btn("budget", "Budget", "light") : "") +
    tiles([["Available", tk(w.availablePoisha), w.low ? `<span class="pill p-red">${esc(t("low balance"))}</span>` : ""], ["Posted", tk(w.postedPoisha)], ["Held for running AI calls", tk(w.heldPoisha)], ["Low-balance alert at", tk(w.lowBalancePoisha)], ["Daily budget", w.dailyBudgetPoisha ? tk(w.dailyBudgetPoisha) : t("none")]]) +
    (w.paidCallsSuspended ? why([{ field: t("Wallet"), message: "Paid calls are suspended pending review" }]) : "") +
    card("Price book", w.priceBook ? kv({ [t("Version")]: w.priceBook.version, [t("FX BDT/USD")]: esc(w.priceBook.fxRate), [t("Markup")]: esc(w.priceBook.markup), [t("Effective")]: esc(when(w.priceBook.effectiveAt)) }) : `<p class="muted">${esc(t("No price book is effective yet: the platform sets it. Self-hosted AI is not charged."))}</p>`) +
    card("Transactions", table([["When", (e) => when(e.createdAt)], ["Type", (e) => state(e.entryType)], ["Amount", (e) => `${["debit", "adjustment_debit"].includes(e.entryType) ? "−" : "+"}${tk(e.amountPoisha)}`], ["Balance after", (e) => tk(e.balanceAfterPoisha)], ["Reference", (e) => `<span class="small">${esc(e.referenceKey)}</span>`], ["Reason", (e) => esc(e.reason)]], items(tx), { emptyText: t("No transactions yet") })) +
    card("Usage", table([["When", (u) => when(u.createdAt)], ["Kind", (u) => esc(u.kind)], ["Model", (u) => esc(u.modelKey)], ["Tokens in / out", (u) => `${num(u.inputTokens)} / ${num(u.outputTokens)}`], ["Held", (u) => tk(u.reservedPoisha)], ["Charged", (u) => tk(u.chargePoisha)], ["Status", (u) => state(u.status)]], items(usage), { emptyText: t("No metered usage yet") })) +
    card("Reconciliation", kv({ [t("Ledger matches posted")]: rec.postedVariance === 0 ? "✓" : `✗ ${tk(rec.postedVariance)}`, [t("Open holds match held")]: rec.heldVariance === 0 ? "✓" : `✗ ${tk(rec.heldVariance)}`, [t("Waiting for reconciliation")]: rec.pendingReconciliation }));
  onAction(box, {
    topup: () => ask("Top up", [{ name: "amount", label: "Amount (৳)", type: "number", required: true, hint: t("At least ৳100") }], { save: async (d) => { const r = await post("/wallet/topups", { amountPoisha: toPoisha(d.amount), currency: "BDT" }, { "Idempotency-Key": key() }); toast(r.note || t("Saved")); await walletTab(box); } }),
    budget: () => ask("Budget", [{ name: "low", label: "Low-balance alert at (৳)", type: "number" }, { name: "daily", label: "Daily budget (৳, 0 = none)", type: "number" }], { values: { low: w.lowBalancePoisha / 100, daily: w.dailyBudgetPoisha / 100 }, save: async (d) => { await put("/wallet/budget", { lowBalancePoisha: toPoisha(d.low), dailyBudgetPoisha: toPoisha(d.daily) }); toast(t("Saved")); await walletTab(box); } }),
  });
}

/* ---------- M18 booking ---------- */
async function bookingTab(box) {
  const [services, bookings] = await Promise.all([get("/services"), get("/bookings?limit=50")]);
  const edit = can("orders.edit");
  box.innerHTML = head("Booking", "Times are held for 10 minutes, then confirmed. A slot can never be booked twice.", edit ? btn("service", "New service") : "") +
    card("Services", table([["Service", (s) => `<b>${esc(s.name)}</b>`], ["Duration", (s) => `${s.durationMin} ${t("min")}`], ["Price", (s) => tk(s.pricePoisha)], ["Capacity", (s) => (s.resources || []).map((r) => `${esc(r.name)} ×${r.capacity}`).join(", ")], ["Hours", (s) => `${esc(s.schedule?.open)}–${esc(s.schedule?.close)}`], ["", (s) => btn("slots", "Find times", "sm light", { id: s._id })]], services, { emptyText: t("No service yet") })) +
    `<div data-slots></div>` +
    card("Bookings", table([["When", (b) => when(b.startsAt)], ["Customer", (b) => esc(b.contact?.name || "–")], ["Status", (b) => state(b.status)], ["", (b) => (edit && b.status === "hold" ? btn("confirm", "Confirm", "sm", { id: b._id }) : edit && b.status === "confirmed" ? btn("status", "Check in", "sm light", { id: b._id, s: "checked_in" }) + btn("status", "Cancel", "sm light", { id: b._id, s: "canceled" }) : edit && b.status === "checked_in" ? btn("status", "Complete", "sm light", { id: b._id, s: "completed" }) : "")]], items(bookings), { emptyText: t("No booking yet") }));
  onAction(box, {
    service: () => ask("New service", [{ name: "name", label: "Name", required: true }, { name: "durationMin", label: "Minutes", type: "number", value: 30, required: true, half: true }, { name: "price", label: "Price (৳)", type: "number", value: 0, half: true }, { name: "capacity", label: "People at once", type: "number", value: 1, half: true }, { name: "leadTimeMin", label: "Book at least (minutes ahead)", type: "number", value: 60, half: true }, { name: "open", label: "Opens (HH:MM)", value: "10:00", half: true }, { name: "close", label: "Closes (HH:MM)", value: "20:00", half: true }], { save: async (d) => { await post("/services", { name: d.name, durationMin: Number(d.durationMin), pricePoisha: toPoisha(d.price), capacity: Number(d.capacity), leadTimeMin: Number(d.leadTimeMin), schedule: { timezone: "Asia/Dhaka", days: [0, 1, 2, 3, 4, 5, 6], open: d.open, close: d.close, closures: [] } }); toast(t("Saved")); await bookingTab(box); } }),
    slots: (el) => guard(async () => { const r = await get(`/services/${el.dataset.id}/slots?limit=12`); box.querySelector("[data-slots]").innerHTML = card(`${t("Free times")}: ${r.service.name}`, r.slots.length ? `<div class="row" style="flex-wrap:wrap;gap:8px">${r.slots.map((s) => (edit ? btn("hold", s.local, "sm light", { svc: r.service.id, ref: s.slotRef }) : `<span class="pill">${esc(s.local)}</span>`)).join("")}</div>` : empty(t("No free time in the next days"))); }),
    hold: (el) => ask("Hold this time", [{ name: "name", label: "Customer name", required: true }, { name: "phone", label: "Phone" }], { save: async (d) => { await post("/bookings/hold", { serviceId: el.dataset.svc, slotRef: el.dataset.ref, contact: d }); toast(t("Held for 10 minutes")); await bookingTab(box); } }),
    confirm: (el) => guard(async () => { await post(`/bookings/${el.dataset.id}/confirm`, {}, { "Idempotency-Key": key() }); toast(t("Confirmed")); await bookingTab(box); }),
    status: (el) => guard(async () => { await post(`/bookings/${el.dataset.id}/status`, { status: el.dataset.s }); await bookingTab(box); }),
  });
}

/* ---------- M13 couriers ---------- */
async function couriersTab(box) {
  const rows = await get("/couriers");
  box.innerHTML = head("Couriers", "Pathao, Steadfast and RedX. Keys stay on the server: here you only name the secret.", can("fulfilment.edit") ? btn("add", "Connect courier") : "") +
    card("", table([["Courier", (c) => `<b>${esc(c.provider)}</b>`], ["Account", (c) => esc(c.accountRef)], ["Status", (c) => state(c.status)], ["Why", (c) => esc(t(c.lastError || ""))], ["Tested", (c) => when(c.lastTestAt)], ["", (c) => (can("fulfilment.edit") ? btn("test", "Test", "sm light", { id: c._id }) : "")]], rows, { emptyText: t("No courier connected") }));
  onAction(box, {
    add: () => ask("Connect courier", [{ name: "provider", label: "Courier", type: "select", options: [["pathao", "Pathao"], ["steadfast", "Steadfast"], ["redx", "RedX"]], required: true }, { name: "accountRef", label: "Account / store id", required: true }, { name: "secretRef", label: "Server secret name (e.g. PATHAO_SHOP1_KEY)", hint: t("Never paste the key itself") }], { save: async (d) => { await post("/couriers", { provider: d.provider, accountRef: d.accountRef, ...(d.secretRef ? { secretRef: d.secretRef } : {}) }); toast(t("Saved")); await couriersTab(box); } }),
    test: (el) => guard(async () => { const r = await post(`/couriers/${el.dataset.id}/test`); toast(`${r.status}${r.lastError ? `: ${r.lastError}` : ""}`); await couriersTab(box); }),
  });
}

/* ---------- M16 follow-ups ---------- */
async function followupsTab(box) {
  const [rules, jobs] = await Promise.all([get("/followup-rules"), get("/followups?limit=50")]);
  const edit = can("automation.edit");
  box.innerHTML = head("Follow-ups", "One reminder by default, only inside the messaging window, never after an opt-out or a human takeover", edit ? btn("add", "New rule") : "") +
    card("Rules", table([["Name", (r) => `<b>${esc(r.name)}</b>`], ["Trigger", (r) => esc(t(r.triggerType))], ["Delay", (r) => `${r.config?.delayMinutes} ${t("min")}`], ["Attempts", (r) => r.config?.maxAttempts], ["On", (r) => (edit ? btn("toggle", r.enabled ? "Pause" : "Turn on", "sm light", { id: r._id, on: r.enabled ? "" : "1" }) : r.enabled ? "✓" : "–")]], rules, { emptyText: t("No rule yet") })) +
    card("Jobs", table([["Due", (f) => when(f.runAt)], ["State", (f) => state(f.state)], ["Why", (f) => esc(t(f.reason || ""))], ["Attempts", (f) => f.attempts], ["", (f) => (edit && f.state === "scheduled" ? btn("cancel", "Cancel", "sm light", { id: f._id }) : "")]], items(jobs), { emptyText: t("Nothing scheduled") }));
  onAction(box, {
    add: () => ask("New rule", [{ name: "name", label: "Name", required: true }, { name: "triggerType", label: "When", type: "select", options: [["no_reply_after_quote", "No reply after a quote"], ["booking_reminder", "Booking reminder"], ["post_delivery_review", "After delivery: ask for a review"]], required: true }, { name: "delayMinutes", label: "Wait (minutes)", type: "number", value: 120, required: true }, { name: "maxAttempts", label: "Attempts (1–3)", type: "number", value: 1 }, { name: "message", label: "Message", required: true }], { save: async (d) => { await post("/followup-rules", { name: d.name, triggerType: d.triggerType, config: { delayMinutes: Number(d.delayMinutes), maxAttempts: Math.min(3, Math.max(1, Number(d.maxAttempts) || 1)), quietHours: { start: 22, end: 8 }, windowHours: 24, message: d.message } }); toast(t("Saved")); await followupsTab(box); } }),
    toggle: (el) => guard(async () => { const r = await post(`/followup-rules/${el.dataset.id}/enable`, { enabled: !!el.dataset.on }); if (r.canceled) toast(`${r.canceled} ${t("scheduled follow-ups cancelled")}`); await followupsTab(box); }),
    cancel: (el) => guard(async () => { await post(`/followups/${el.dataset.id}/cancel`); await followupsTab(box); }),
  });
}

/* ---------- M11 comment rules ---------- */
async function commentRulesTab(box) {
  const rules = await get("/comment-rules");
  const edit = can("comments.reply");
  box.innerHTML = head("Comment rules", "Public replies never contain order details, phone numbers or addresses. Complaints with personal details go to your team.", edit ? btn("add", "New rule") : "") +
    card("", table([["Name", (r) => `<b>${esc(r.name)}</b>`], ["Post", (r) => esc(r.postRef || t("all posts"))], ["Answers", (r) => esc((r.trigger?.classes || []).join(", "))], ["Keywords", (r) => esc((r.trigger?.keywords || []).join(", ") || "–")], ["Public reply", (r) => esc(r.response?.publicReply || "–")], ["On", (r) => (edit ? btn("toggle", r.enabled ? "Pause" : "Turn on", "sm light", { id: r._id, on: r.enabled ? "" : "1" }) : r.enabled ? "✓" : "–")]], rules, { emptyText: t("No rule yet: the standard comment automation keeps working") })) +
    card("Preview", `<div class="row"><input data-text placeholder="${esc(t("Type a comment to test"))}" style="flex:1"> ${btn("preview", "Classify", "light")}</div><p data-class class="mt"></p>`);
  onAction(box, {
    add: () => ask("New rule", [{ name: "name", label: "Name", required: true }, { name: "postRef", label: "Only this post id (empty = all)" }, { name: "classes", label: "Answers", type: "select", options: [["product_inquiry", "Product questions"], ["general", "General comments"], ["complaint", "Complaints (to staff)"]] }, { name: "keywords", label: "Keywords (comma separated)" }, { name: "publicReply", label: "Public reply" }, { name: "privateReply", label: "Private reply (Messenger)" }], { save: async (d) => { await post("/comment-rules", { name: d.name, ...(d.postRef ? { postRef: d.postRef } : {}), trigger: { classes: [d.classes], keywords: String(d.keywords || "").split(",").map((x) => x.trim()).filter(Boolean) }, response: { publicReply: d.publicReply || "", privateReply: d.privateReply || "", handoff: d.classes === "complaint" } }); toast(t("Saved")); await commentRulesTab(box); } }),
    toggle: (el) => guard(async () => { await post(`/comment-rules/${el.dataset.id}/enable`, { enabled: !!el.dataset.on }); await commentRulesTab(box); }),
    preview: () => guard(async () => { const r = await post("/comment-rules/preview", { text: box.querySelector("[data-text]").value }); box.querySelector("[data-class]").innerHTML = `${esc(t("Detected"))}: ${pill(t(r.class), r.class === "complaint" ? "red" : r.class === "spam" ? "grey" : "blue")}`; }),
  });
}

/* ---------- M20 visual workflow builder ---------- */
const NODE_LABEL = { trigger: "Trigger", filter: "Filter", condition: "If / else", delay: "Wait", tag: "Add tag", assign: "Assign", approved_reply: "Approved reply", followup: "Follow-up", handoff: "Hand to a person", draft_order: "Suggest order", draft_booking: "Suggest booking" };
function graphSvg(g) {
  const nodes = g.nodes || [], edges = g.edges || [];
  const depth = {}; const root = nodes.find((n) => n.type === "trigger");
  const walk = (id, d, seen = new Set()) => { if (seen.has(id)) return; seen.add(id); depth[id] = Math.max(depth[id] ?? 0, d); edges.filter((e) => e.from === id).forEach((e) => walk(e.to, d + 1, seen)); };
  if (root) walk(root.id, 0);
  const cols = {}; nodes.forEach((n) => { const d = depth[n.id] ?? 0; (cols[d] ||= []).push(n); });
  const pos = {}; Object.entries(cols).forEach(([d, list]) => list.forEach((n, i) => { pos[n.id] = { x: 20 + Number(d) * 190, y: 20 + i * 80 }; }));
  const W = Math.max(400, 20 + (Object.keys(cols).length) * 190), H = Math.max(120, 20 + Math.max(1, ...Object.values(cols).map((l) => l.length)) * 80);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-height:420px;background:var(--bg2,#f7f7fb);border-radius:12px" role="img" aria-label="${esc(t("Workflow graph"))}">
    ${edges.map((e) => { const a = pos[e.from], b = pos[e.to]; if (!a || !b) return ""; return `<line x1="${a.x + 160}" y1="${a.y + 25}" x2="${b.x}" y2="${b.y + 25}" stroke="#8884" stroke-width="2"/>${e.label !== undefined ? `<text x="${(a.x + 160 + b.x) / 2}" y="${(a.y + b.y) / 2 + 20}" font-size="11" fill="#666">${esc(String(e.label))}</text>` : ""}`; }).join("")}
    ${nodes.map((n) => { const p = pos[n.id] || { x: 0, y: 0 }; return `<g><rect x="${p.x}" y="${p.y}" width="160" height="50" rx="10" fill="${n.type === "trigger" ? "#dbeafe" : ["condition", "filter"].includes(n.type) ? "#fef3c7" : "#dcfce7"}" stroke="#0002"/><text x="${p.x + 10}" y="${p.y + 21}" font-size="12" font-weight="600">${esc(t(NODE_LABEL[n.type] || n.type))}</text><text x="${p.x + 10}" y="${p.y + 38}" font-size="10" fill="#555">${esc(n.id)} ${esc(n.config?.event || n.config?.field ? `${n.config.event || `${n.config.field} ${n.config.op} ${n.config.value ?? ""}`}` : "")}</text></g>`; }).join("")}
  </svg>`;
}
async function workflowsTab(box) {
  const list = await get("/workflows");
  box.innerHTML = head("Workflow builder", "Safe steps only: no code, SQL or web addresses. Every published version is fixed.", can("automation.edit") ? btn("add", "New workflow") : "") +
    card("", table([["Name", (w) => `<b>${esc(w.name)}</b>`], ["Status", (w) => (w.activeVersionId ? (w.enabled ? pill(t("running"), "green") : pill(t("paused"), "yellow")) : pill(t("draft"), "grey"))], ["Changed", (w) => when(w.updatedAt)], ["", (w) => btn("open", "Open", "sm light", { id: w._id })]], list, { emptyText: t("No workflow yet") }));
  onAction(box, {
    add: () => ask("New workflow", [{ name: "name", label: "Name", required: true }], { save: async (d) => { const w = await post("/workflows", { name: d.name }); await workflowEditor(box, w._id); } }),
    open: (el) => workflowEditor(box, el.dataset.id),
  });
}
async function workflowEditor(box, id) {
  const w = await get(`/workflows/${id}`);
  const g = JSON.parse(JSON.stringify(w.draft || { nodes: [], edges: [] }));
  const edit = can("automation.edit");
  const draw = (problems = w.problems) => {
    box.innerHTML = head(w.name, w.activeVersionId ? (w.enabled ? t("running") : t("paused")) : t("draft"), `${btn("back", "Back", "light")} ${edit ? btn("save", "Save draft") + btn("dry", "Test with a sample", "light") + btn("publish", "Publish", "primary") + (w.activeVersionId ? btn(w.enabled ? "pause" : "resume", w.enabled ? "Pause" : "Resume", "light") : "") : ""}`) +
      why((problems || []).map((p) => ({ message: p }))) + card("", graphSvg(g)) +
      (edit ? card("Add a step", `<div class="row" style="flex-wrap:wrap;gap:8px">${w.nodeTypes.filter((x) => x !== "trigger").map((type) => btn("node", NODE_LABEL[type] || type, "sm light", { type })).join("")}</div>`) : "") +
      card("Steps", table([["Id", (n) => `<b>${esc(n.id)}</b>`], ["Step", (n) => esc(t(NODE_LABEL[n.type] || n.type))], ["Settings", (n) => `<span class="small">${esc(JSON.stringify(n.config || {}))}</span>`], ["Goes to", (n) => esc(g.edges.filter((e) => e.from === n.id).map((e) => `${e.to}${e.label !== undefined ? ` (${e.label})` : ""}`).join(", ") || "–")], ["", (n) => (edit ? btn("link", "Connect", "sm light", { id: n.id }) + btn("cfg", "Settings", "sm light", { id: n.id }) + (n.type !== "trigger" ? btn("rm", "Remove", "sm light", { id: n.id }) : "") : "")]], g.nodes)) +
      `<div data-trace></div>`;
    if (edit) dirty = dirty || false;
  };
  draw();
  const changed = () => { dirty = true; draw([]); };
  onAction(box, {
    back: async () => { if (await leaveOk()) workflowsTab(box); },
    node: (el) => { const type = el.dataset.type; let i = 1; while (g.nodes.some((n) => n.id === `${type}${i}`)) i++; g.nodes.push({ id: `${type}${i}`, type, config: type === "delay" ? { minutes: 60 } : type === "condition" || type === "filter" ? { field: "text", op: "contains", value: "" } : {} }); changed(); },
    rm: (el) => { g.nodes = g.nodes.filter((n) => n.id !== el.dataset.id); g.edges = g.edges.filter((e) => e.from !== el.dataset.id && e.to !== el.dataset.id); changed(); },
    link: (el) => { const from = g.nodes.find((n) => n.id === el.dataset.id); ask("Connect", [{ name: "to", label: "Next step", type: "select", options: g.nodes.filter((n) => n.id !== from.id).map((n) => [n.id, `${n.id} · ${t(NODE_LABEL[n.type] || n.type)}`]), required: true }, ...(from.type === "condition" ? [{ name: "label", label: "When the condition is", type: "select", options: [["true", "true"], ["false", "false"]] }] : [])], { save: async (d) => { g.edges.push({ from: from.id, to: d.to, ...(d.label ? { label: d.label } : {}) }); changed(); } }); },
    cfg: (el) => {
      const n = g.nodes.find((x) => x.id === el.dataset.id);
      const fields = n.type === "trigger" ? [{ name: "event", label: "Event", type: "select", options: w.triggers, required: true }]
        : ["condition", "filter"].includes(n.type) ? [{ name: "field", label: "Field", type: "select", options: ["text", "channel", "total", "status", "language", "tag", "source"], required: true }, { name: "op", label: "Operator", type: "select", options: ["contains", "eq", "ne", "gt", "lt", "exists"], required: true }, { name: "value", label: "Value" }]
          : n.type === "delay" ? [{ name: "minutes", label: "Minutes", type: "number", required: true }]
            : n.type === "tag" ? [{ name: "tagId", label: "Tag id", required: true }] : n.type === "assign" ? [{ name: "userId", label: "Person (user id)" }] : n.type === "approved_reply" ? [{ name: "templateId", label: "Approved template id", required: true }] : n.type === "followup" ? [{ name: "ruleId", label: "Follow-up rule id", required: true }] : [{ name: "reason", label: "Reason" }];
      ask("Settings", fields, { values: n.config || {}, save: async (d) => { n.config = { ...d, ...(d.minutes !== undefined ? { minutes: parseInt(d.minutes, 10) } : {}) }; changed(); } });
    },
    save: () => guard(async () => { const fresh = await get(`/workflows/${id}`); await put(`/workflows/${id}/draft`, { graph: g, expectedRevision: fresh.revision }); dirty = false; toast(t("Saved")); await workflowEditor(box, id); }),
    dry: () => guard(async () => { const v = await post(`/workflows/${id}/validate`, { graph: g }); if (!v.ok) return draw(v.problems); const trig = g.nodes.find((n) => n.type === "trigger")?.config?.event; ask("Test with a sample", [{ name: "text", label: "Message text", value: "price?" }, { name: "channel", label: "Channel", value: "messenger" }], { save: async (d) => { if (dirty) { const fresh = await get(`/workflows/${id}`); await put(`/workflows/${id}/draft`, { graph: g, expectedRevision: fresh.revision }); dirty = false; } const r = await post(`/workflows/${id}/dry-run`, { type: trig, data: d }); box.querySelector("[data-trace]").innerHTML = card("Dry run (nothing happened)", table([["Step", (x) => esc(x.node)], ["Result", (x) => esc(String(x.result))]], r.trace)); } }); }),
    publish: () => guard(async () => { if (dirty) { const fresh = await get(`/workflows/${id}`); await put(`/workflows/${id}/draft`, { graph: g, expectedRevision: fresh.revision }); dirty = false; } try { await post(`/workflows/${id}/publish`); toast(t("Published")); } catch (e) { toast(e.message, true); } await workflowEditor(box, id); }),
    pause: () => guard(async () => { await post(`/workflows/${id}/pause`); await workflowEditor(box, id); }),
    resume: () => guard(async () => { await post(`/workflows/${id}/resume`); await workflowEditor(box, id); }),
  });
}

/* ---------- M19 campaigns ---------- */
async function campaignsTab(box) {
  const [list, templates] = await Promise.all([get("/campaigns?limit=50"), get("/templates")]);
  const edit = can("automation.edit");
  box.innerHTML = head("Campaigns", "Only customers who said yes. Another person approves. Consent is checked again at sending.", edit ? btn("add", "New campaign") + btn("tpl", "New template", "light") : "") +
    card("", table([["Name", (c) => `<b>${esc(c.name)}</b>`], ["Channel", (c) => esc(c.channel)], ["Audience", (c) => num(c.audienceSize)], ["State", (c) => state(c.state)], ["Approved", (c) => (c.approvedBy ? "✓" : "–")], ["", (c) => (edit ? (c.approvedBy ? "" : btn("approve", "Approve", "sm light", { id: c._id })) + (["draft", "scheduled", "paused"].includes(c.state) ? btn("launch", "Launch", "sm", { id: c._id }) : "") + (c.state === "running" ? btn("pause", "Pause", "sm light", { id: c._id }) : "") : "") + btn("report", "Report", "sm light", { id: c._id })]], items(list), { emptyText: t("No campaign yet") })) +
    card("Templates", table([["Channel", (x) => esc(x.channel)], ["Id", (x) => esc(x.externalId)], ["Category", (x) => esc(x.category)], ["Approval", (x) => state(x.approvalState)]], templates, { emptyText: t("No template yet") }));
  onAction(box, {
    add: () => ask("New campaign", [{ name: "name", label: "Name", required: true }, { name: "channel", label: "Channel", type: "select", options: ["whatsapp", "messenger", "instagram"] }, { name: "templateId", label: "Template", type: "select", options: [["", "–"], ...templates.map((x) => [x._id, `${x.externalId} (${x.approvalState})`])] }, { name: "recipients", label: "Recipients (one customer address per line)", type: "textarea" }], { save: async (d) => { const r = await post("/campaigns", { name: d.name, channel: d.channel, ...(d.templateId ? { templateId: d.templateId } : {}), recipients: String(d.recipients || "").split(/\s+/).filter(Boolean) }); toast(`${t("Audience")}: ${r.audienceSize} · ${t("left out without consent")}: ${r.excluded}`); await campaignsTab(box); } }),
    tpl: () => ask("New template", [{ name: "channel", label: "Channel", type: "select", options: ["whatsapp", "messenger"], required: true }, { name: "externalId", label: "Template name at the channel", required: true }, { name: "category", label: "Category", type: "select", options: ["utility", "marketing"] }, { name: "body", label: "Text", type: "textarea" }], { save: async (d) => { await post("/templates", { channel: d.channel, externalId: d.externalId, category: d.category, content: { body: d.body || "" } }); toast(t("Saved")); await campaignsTab(box); } }),
    approve: (el) => guard(async () => { await post(`/campaigns/${el.dataset.id}/approve`); await campaignsTab(box); }),
    launch: (el) => guard(async () => { await post(`/campaigns/${el.dataset.id}/launch`); await campaignsTab(box); }),
    pause: (el) => guard(async () => { await post(`/campaigns/${el.dataset.id}/pause`); await campaignsTab(box); }),
    report: (el) => guard(async () => { const r = await get(`/campaigns/${el.dataset.id}/report`); toast(Object.entries(r).map(([k, v]) => `${t(k)} ${v}`).join(" · ")); }),
  });
}

/* ---------- M15 leads ---------- */
const NEXT = { new: ["qualified", "interested", "lost"], qualified: ["interested", "won", "lost"], interested: ["won", "lost", "qualified"], won: [], lost: ["new"] };
async function leadsTab(box) {
  const list = await get("/leads?limit=100");
  const edit = can("leads.edit");
  box.innerHTML = head("Leads", "One lead per opportunity. Won needs a linked order or booking, or a manager's note.", edit ? btn("add", "New lead") : "") +
    card("", table([["Intent", (l) => `<b>${esc(l.intent)}</b>`], ["Stage", (l) => state(l.stage)], ["Score", (l) => esc(l.scoreBand || "–")], ["Created", (l) => when(l.createdAt)], ["", (l) => (edit ? NEXT[l.stage].map((s) => btn("stage", s, "sm light", { id: l._id, s })).join("") : "")]], items(list), { emptyText: t("No lead yet") }));
  onAction(box, {
    add: () => ask("New lead", [{ name: "intent", label: "What they want", required: true }], { save: async (d) => { await post("/leads", { intent: d.intent }); toast(t("Saved")); await leadsTab(box); } }),
    stage: (el) => el.dataset.s === "won"
      ? ask("Mark as won", [{ name: "outcomeRef", label: "Order no. or booking id" }, { name: "note", label: "Or a manager's note (10+ characters)" }], { save: async (d) => { await post(`/leads/${el.dataset.id}/stage`, { stage: "won", ...(d.outcomeRef ? { outcomeRef: d.outcomeRef } : {}), ...(d.note ? { note: d.note } : {}) }); await leadsTab(box); } })
      : guard(async () => { await post(`/leads/${el.dataset.id}/stage`, { stage: el.dataset.s }); await leadsTab(box); }),
  });
}
