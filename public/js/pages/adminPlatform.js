// Super Admin: plans & credits, AI usage (costs, models, prompts, paid lock, benchmark), alerts, audit log, and the system
// settings with the business types, categories, templates, health and workflows. Money and customers are in admin.js.
import { tabs, head, card, btn, ask, tiles, table, state, when, money, get, post, put, del, esc, num, toast, onAction, confirmBox, pill, t, kv, openModal } from "../kit.js";
import { options, dateOnly, liveSearch } from "../ui.js";
import { session } from "../app.js";
import { ahead, filterTabs, pager, customerLink, recordPayment, cur } from "./admin.js";
import { render as pagesList } from "./admin-pages.js";

// A page with a heading and tabs; #page?tab=… opens one of them
async function paged(root, crumb, title, sub, list, params = {}) {
  root.innerHTML = ahead(crumb, title, "", sub) + "<div></div>";
  await tabs(root.lastElementChild, list, params.tab);
}

/* ---------- business types, categories, models, templates (data, no deployment) ---------- */
const tax = () => get("/api/admin/taxonomy");
const onOff = (x) => (x.active === false ? pill(t("off"), "grey") : pill(t("on"), "green"));
async function cats(b) {
  const d = await tax(), again = () => cats(b), typeName = (k) => d.types.find((x) => x.key === k)?.name || k || "–";
  const q = (b.dataset.q || "").toLowerCase();
  const subs = d.subcategories.filter((x) => !q || x.name.toLowerCase().includes(q));
  const S = [{ name: "name", label: "Name", required: true }, { name: "categoryKeys", label: "In categories", type: "multi", options: d.categories.map((c) => [c.key, c.name]) }, { name: "businessTypeKey", label: "Product fields", type: "select", options: d.types.map((x) => [x.key, x.name]) }];
  b.innerHTML = head("Categories", `${d.categories.length} categories, ${d.subcategories.length} subcategories. Shops that already chose one keep it.`, btn("cat", "New category") + btn("sub", "New subcategory", "light")) +
    card("Categories", table([["No.", (c) => c.order], ["Category", (c) => `<b>${esc(c.name)}</b>`], ["Subcategories", (c) => num(d.subcategories.filter((x) => x.categoryKeys.includes(c.key)).length)], ["State", onOff], ["", (c) => btn("editCat", "Edit", "sm light", { id: c.key })]], d.categories)) +
    `<div class="card"><h3>${t("Subcategories")}</h3><div class="filters"><input id="sq" placeholder="${esc(t("Search"))}" value="${esc(b.dataset.q || "")}"></div>${table([["Subcategory", (x) => `<b>${esc(x.name)}</b>`], ["In categories", (x) => esc(x.categoryKeys.map((k) => d.categories.find((c) => c.key === k)?.name || k).join(", "))], ["Product fields", (x) => esc(typeName(x.businessTypeKey))], ["State", onOff], ["", (x) => btn("editSub", "Edit", "sm light", { id: x.key })]], subs.slice(0, 60))}${subs.length > 60 ? `<p class="small muted mt">${num(subs.length - 60)} ${t("more: search to find them")}</p>` : ""}</div>`;
  b.querySelector("#sq").onchange = (e) => { b.dataset.q = e.target.value; again(); };
  const A = { name: "active", label: "On", type: "check", value: true };
  onAction(b, {
    cat: () => ask("New category", [{ name: "name", label: "Name", required: true }], { save: async (x) => { await post("/api/admin/taxonomy/categories", x); await again(); } }),
    sub: () => ask("New subcategory", S, { save: async (x) => { await post("/api/admin/taxonomy/subcategories", x); await again(); } }),
    editCat: (el) => ask("Edit", [{ name: "name", label: "Name", required: true }, { name: "order", label: "No.", type: "number" }, A], { values: d.categories.find((c) => c.key === el.dataset.id), save: async (x) => { await put(`/api/admin/taxonomy/categories/${el.dataset.id}`, x); await again(); } }),
    editSub: (el) => ask("Edit", [...S, A], { values: d.subcategories.find((c) => c.key === el.dataset.id), save: async (x) => { await put(`/api/admin/taxonomy/subcategories/${el.dataset.id}`, x); await again(); } }),
  });
}
async function businessModels(b) {
  const d = await tax(), again = () => businessModels(b);
  b.innerHTML = head("Business models", "What shops choose when they start (B2C, B2B, …)", btn("new", "New business model")) + card("", table([["No.", (m) => m.order], ["Business model", (m) => `<b>${esc(m.name)}</b>`], ["State", onOff], ["", (m) => `<div class="row nowrap">${btn("toggle", m.active ? "Switch off" : "Switch on", "sm light", { id: m.key })}${m.active ? "" : btn("rm", "Delete", "sm light", { id: m.key })}</div>`]], d.models));
  onAction(b, { new: () => ask("New business model", [{ name: "name", label: "Name", required: true }], { save: async (x) => { await post("/api/admin/taxonomy/models", x); await again(); } }), toggle: async (el) => { await put(`/api/admin/taxonomy/models/${el.dataset.id}`, { active: !d.models.find((m) => m.key === el.dataset.id).active }); await again(); }, rm: async (el) => { if (!(await confirmBox(t("Delete this?"), t("Delete")))) return; await del(`/api/admin/taxonomy/models/${el.dataset.id}`); await again(); } });
}
async function templates(b) {
  const d = await tax(), again = () => templates(b), f = [{ name: "data", label: "Content", type: "json", rows: 14 }];
  b.innerHTML = head("Templates", "Shops get a copy when they start; changes don't touch existing shops", btn("new", "New template")) + card("", table([["Layer", (x) => esc(x.layer)], ["For", (x) => esc(x.scope)], ["Version", (x) => x.version], ["", (x) => btn("edit", "Edit", "sm light", { id: x._id })]], d.templates));
  onAction(b, { edit: (el) => { const x = d.templates.find((y) => y._id === el.dataset.id); ask(`${x.layer} · ${x.scope}`, f, { values: x, wide: true, save: async (v) => { await put("/api/admin/taxonomy/templates", { ...v, layer: x.layer, scope: x.scope }); await again(); } }); }, new: () => ask("New template", [{ name: "layer", label: "Layer", type: "select", options: ["ai_workflow", "marketing", "integration"] }, { name: "scope", label: "Category", type: "select", options: d.categories.map((c) => [c.key, c.name]) }, ...f], { wide: true, save: async (v) => { await put("/api/admin/taxonomy/templates", v); await again(); } }) });
}
async function types(box, d, key) {
  d ||= await tax();
  key ||= d.types[0]?.key;
  const fields = await get(`/api/admin/taxonomy/types/${key}/fields`);
  box.innerHTML = head("Product fields", "A new business type needs no code", btn("type", "New business type") + btn("add", "Add field", "light")) + card("", `<select id="k">${options(d.types.map((x) => [x.key, x.name]), key)}</select>`) + card("", table([["Field", (f) => `<b>${esc(f.name)}</b> ${f.required ? "*" : ""}`], ["Type", (f) => esc(f.type)], ["Options", (f) => esc(f.options.join(", "))], ["Variant", (f) => (f.variantAxis ? "✓" : "")], ["AI", (f) => (f.aiUsage ? "✓" : "")], ["Filter", (f) => (f.filterable ? "✓" : "")], ["Search", (f) => (f.searchable ? "✓" : "")], ["Blocks orders", (f) => esc(f.orderBlocking)], ["", (f) => btn("edit", "Edit", "sm light", { id: f.key }) + btn("rm", "Delete", "sm light", { id: f.key })]], fields));
  box.querySelector("#k").onchange = (e) => types(box, d, e.target.value);
  const F = [{ name: "name", label: "Field name", required: true }, { name: "type", label: "Type", type: "select", options: d.fieldTypes }, { name: "options", label: "Options", type: "list" }, { name: "defaultValue", label: "Default value", half: true }, { name: "orderBlocking", label: "Blocks orders", type: "select", options: [["", "–"], "prescription", "approval"], half: true }, { name: "validation", label: "Validation (min, max, regex, fileTypes)", type: "json", rows: 4 }, ...["required", "multiple", "variantAxis", "aiUsage", "filterable", "searchable"].map((n) => ({ name: n, label: { required: "Required", multiple: "Several values", variantAxis: "Makes variants (own SKU, price, stock)", aiUsage: "AI may use it", filterable: "Customers can filter by it", searchable: "Searchable" }[n], type: "check" }))];
  const save = async (list) => { await put(`/api/admin/taxonomy/types/${key}/fields`, { fields: list }); await types(box, d, key); };
  onAction(box, { type: () => ask("New business type", [{ name: "name", label: "Name", required: true }, { name: "kind", label: "Kind", type: "select", options: ["product", "service"] }], { save: async (x) => { const r = await post("/api/admin/taxonomy/types", x); d.types.push(r); await types(box, d, r.key); } }), add: () => ask("Add field", F, { values: { aiUsage: true, searchable: true }, save: (x) => save([...fields, { ...x, orderBlocking: x.orderBlocking || "" }]) }), edit: (el) => { const f = fields.find((x) => x.key === el.dataset.id); ask(f.name, F, { values: f, save: (x) => save(fields.map((y) => (y.key === f.key ? { ...y, ...x, orderBlocking: x.orderBlocking || "" } : y))) }); }, rm: async (el) => { if (await confirmBox("Delete this field?", "Delete")) await save(fields.filter((x) => x.key !== el.dataset.id)); } });
}

/* ---------- AI ---------- */
export async function usage(root, params) {
  const [d, plans, shops] = await Promise.all([get("/api/admin/ai"), get("/api/admin/plans"), get("/api/admin/customers")]);
  const at = (tab) => () => usage(root, { tab }); // draws the page again on the same tab
  await paged(root, "AI usage", "AI usage", "Self-hosted AI, paid AI (locked) and free rule-based answers: what they cost, and which models do the work", [
    ["costs", "Usage & costs", costs],
    ["models", "Models", async (b) => {
      const again = at("models"), live = (m) => d.health.models.some((x) => x._id === m._id);
      b.innerHTML = head("AI models", "Self-hosted. Changing a model is a setting, not code.", btn("new", "Add model")) + card("Servers", table([["Server", (p) => `<b>${esc(p.key)}</b> ${p.paid ? pill("paid", "red") : ""}`], ["Address", (p) => esc(p.baseUrl || "from .env")], ["On", (p) => (p.enabled ? "✓" : "–")], ["Health", (p) => (d.health.providers[p.key]?.ok ? pill("answers", "green") : p.enabled ? pill("down", "red") : "–")], ["", (p) => (p.paid ? "" : btn("prov", "Change", "sm light", { id: p.key }))]], d.providers)) + card("Models", table([["Model", (m) => `<b>${esc(m.name)}</b><div class="small muted">${esc(m.providerKey)} · ${esc(m.version)}</div>`], ["Licence", (m) => `${esc(m.licence?.name || "–")} ${m.licence?.commercial ? "✓" : "✗"}`], ["Can", (m) => esc(m.capabilities.join(", "))], ["Order", (m) => m.priority], ["On", (m) => (m.enabled ? (live(m) ? pill("running", "green") : pill("not installed", "yellow")) : "–")], ["", (m) => btn("model", "Change", "sm light", { id: m._id })]], d.models)) + card("Order per task", table([["Task", (r) => esc(r.task)], ["Models (empty = by order)", (r) => r.modelIds.map((id) => esc(d.models.find((m) => m._id === id)?.name || id)).join(" → ")], ["Benchmark", (r) => `${r.passed ? pill("live", "green") : pill(d.gate ? "not live: rules / templates / people" : "not passed (gate is off)", "yellow")} <span class="small muted">${esc(r.note)}</span>`], ["", (r) => btn("route", "Change", "sm light", { id: r.task })]], d.routes));
      const F = [{ name: "providerKey", label: "Server", type: "select", options: d.providers.filter((p) => !p.paid).map((p) => p.key) }, { name: "name", label: "Model name", required: true }, { name: "version", label: "Exact version" }, { name: "licence.name", label: "Licence (exact)", half: true }, { name: "licence.url", label: "Licence link", half: true }, { name: "licence.commercial", label: "The licence allows commercial SaaS use", type: "check" }, { name: "capabilities", label: "Can", type: "multi", options: ["chat", "generate", "classify", "embed", "vision", "speech"] }, { name: "languages", label: "Languages", type: "list" }, { name: "contextLength", label: "Context", type: "number", value: 6144, half: true }, { name: "priority", label: "Order (1 = first)", type: "number", value: 50, half: true }, { name: "maxConcurrency", label: "At the same time", type: "number", value: 1, half: true }, { name: "timeoutMs", label: "Timeout (ms)", type: "number", value: 120000, half: true }, { name: "enabled", label: "On", type: "check" }];
      onAction(b, { new: () => ask("Add model", F, { wide: true, save: async (x) => { await put("/api/admin/ai/models/new", x); await again(); } }), model: (el) => ask("Model", F, { values: d.models.find((m) => m._id === el.dataset.id), wide: true, save: async (x) => { await put(`/api/admin/ai/models/${el.dataset.id}`, x); await again(); } }), prov: (el) => ask(el.dataset.id, [{ name: "baseUrl", label: "Address (empty = .env)" }, { name: "enabled", label: "On", type: "check" }], { values: d.providers.find((p) => p.key === el.dataset.id), save: async (x) => { await put(`/api/admin/ai/providers/${el.dataset.id}`, x); await again(); } }), route: (el) => ask(el.dataset.id, [{ name: "modelIds", label: "First models", type: "multi", options: d.models.map((m) => [m._id, m.name]) }], { values: d.routes.find((r) => r.task === el.dataset.id), save: async (x) => { await put(`/api/admin/ai/routes/${el.dataset.id}`, x); await again(); } }) });
    }],
    ["prompts", "Prompts", async (b) => { const again = at("prompts"); b.innerHTML = head("Prompts", "Versioned per task and language", btn("new", "New version")) + card("", table([["Task", (p) => `${esc(p.task)} · ${esc(p.language)} · v${p.version} ${p.active ? pill("in use", "green") : ""}`], ["Prompt", (p) => `<span class="small">${esc(p.system.slice(0, 200))}</span>`], ["", (p) => (p.active ? "" : btn("use", "Use", "sm light", { id: p._id }))]], d.prompts)); onAction(b, { new: () => ask("New version", [{ name: "task", label: "Task", type: "select", options: d.tasks.map((x) => x.key) }, { name: "language", label: "Language", type: "select", options: ["any", "bn", "en", "banglish"] }, { name: "system", label: "Prompt", type: "textarea", rows: 10, required: true }], { wide: true, save: async (x) => { await post("/api/admin/ai/prompts", x); await again(); } }), use: async (el) => { await post(`/api/admin/ai/prompts/${el.dataset.id}/use`); await again(); } }); }],
    ["paid", "Paid-AI lock", async (b) => {
      const again = at("paid"), on = d.authorisations.filter((a) => !a.revokedAt && new Date(a.expiresAt) > new Date()), shop = (id) => shops.rows.find((c) => c._id === id)?.name || id;
      b.innerHTML = head("Paid AI lock", on.length ? `${on.length} active authorisation(s)` : "🔒 All paid AI is off", btn("prov", "Provider key", "light") + btn("auth", "Authorise paid AI")) +
        (session.me?.user.mfaOn ? "" : `<p class="note mb">${t("You need two-step login before you can authorise paid AI.")} <a class="link" href="#security">${t("Turn it on")}</a></p>`) +
        card("", `<p>${t("Needs a code from your authenticator, a reason, a scope, a monthly cap and an end date. Every use is in the audit log.")}</p>`) +
        card("Authorisations", table([["Provider", (a) => `<b>${esc(a.providerKey)}</b>`], ["Reason", (a) => esc(a.reason)], ["Scope", (a) => esc([...a.tasks, ...a.orgs.map(shop), ...a.plans].join(", "))], ["Spent / cap", (a) => `${money(Math.round((Object.values(a.spent || {}).at(-1) || 0) * 100) / 100)} / ${money(a.monthlyCap)}`], ["Until", (a) => when(a.expiresAt)], ["State", (a) => (a.revokedAt ? pill(`${t("revoked")} · ${a.revokedBy || ""}`, "grey") : new Date(a.expiresAt) < new Date() ? pill(t("ended"), "grey") : pill(t("active"), "red"))], ["", (a) => (a.revokedAt || new Date(a.expiresAt) < new Date() ? "" : btn("rev", "Revoke", "sm danger", { id: a._id }))]], d.authorisations, { emptyText: t("No authorisation: no paid AI can run") })) +
        card("Paid providers", table([["Provider", (p) => esc(p.key)], ["Usable", (p) => (p.enabled ? pill(t("only with an authorisation"), "yellow") : pill(t("off"), "green"))]], d.providers.filter((p) => p.paid), { emptyText: t("No paid provider has a key") }));
      onAction(b, {
        prov: () => ask("Provider key", [{ name: "key", label: "Provider", type: "select", options: d.presets }, { name: "apiKey", label: "API key", type: "password" }, { name: "enabled", label: "Usable (still needs an authorisation)", type: "check" }], { save: async (x) => { await put("/api/admin/ai/paid/provider", x); await again(); } }),
        auth: () => ask("Authorise paid AI", [{ name: "providerKey", label: "Provider", type: "select", options: d.presets, half: true }, { name: "monthlyCap", label: "Monthly cap (৳)", type: "number", required: true, half: true }, { name: "reason", label: "Reason (at least 10 letters)", required: true, half: true }, { name: "expiresAt", label: "Ends", type: "date", required: true, half: true }, { name: "tasks", label: "Scope: tasks", type: "multi", options: d.tasks.map((x) => x.key) }, { name: "plans", label: "Scope: plans", type: "multi", options: plans.map((p) => [p.key, p.name]) }, { name: "orgs", label: "Scope: workspaces", type: "multi", options: shops.rows.map((c) => [c._id, c.name]) }], { label: "Authorise", wide: true, extra: `<p class="note">${t("Paid AI costs real money. You are asked for a fresh code; the reason, scope, cap and end date go into the audit log.")}</p>`, save: async (x) => { await post("/api/admin/ai/paid/authorise", x); await again(); } }),
        rev: async (el) => { if (!(await confirmBox(t("Revoke this authorisation? Paid AI stops at once."), t("Revoke")))) return; await post(`/api/admin/ai/paid/${el.dataset.id}/revoke`); await again(); },
      });
    }],
    ["bench", "Benchmark", (b) => bench(b, d, at("bench"))],
  ], params);
}
async function costs(box) {
  const c = await get(`/api/admin/ai/costs?month=${box.dataset.month || ""}`);
  box.innerHTML = head("AI costs", c.month, `<input type="month" id="m" value="${c.month}" aria-label="${esc(t("Month"))}">` + btn("alloc", "Server costs", "light")) + (c.alerts.length ? card("", c.alerts.map((a) => `<p>⚠️ ${esc(a)}</p>`).join("")) : "") + tiles([["Paid AI expense", money(c.paidExpense)], ["Self-hosted (estimate)", money(Math.round(c.selfHostedExpense.estimated * 100) / 100), `${t("servers this month")} ${money(c.selfHostedExpense.allocated)}`], ["Rule-based, free", num(c.ruleBased)], ["Cache hits", c.cacheHitRate == null ? "–" : `${c.cacheHitRate}%`], ["Errors", c.errorRate == null ? "–" : `${c.errorRate}%`]]) + tiles([["Cost per content", money(c.costPer.contentItem)], ["Per campaign analysis", money(c.costPer.campaignAnalysis)], ["Per support reply", money(c.costPer.supportReply)], ["Per lead", money(c.costPer.lead)]]) + card("Workspaces", table([["Workspace", (x) => (x._id && x._id !== "platform" ? customerLink(x._id, x.name) : esc(x.name))], ["Requests", (x) => num(x.requests)], ["By rules", (x) => num(x.rules)], ["Cache", (x) => num(x.hits)], ["Templates", (x) => num(x.templates)], ["Model", (x) => num(x.models)], ["Without a model", (x) => (x.withoutModel == null ? "–" : `${x.withoutModel}%`)], ["Credits", (x) => num(x.credits)], ["Tokens", (x) => num(x.input + x.output)], ["Self-hosted", (x) => money(Math.round(x.selfHosted * 100) / 100)], ["Paid", (x) => money(x.paid)]], c.tenants)) + `<div class="grid2">${card("Models", table([["Model", (x) => esc(x._id || "rules")], ["Requests", (x) => num(x.requests)], ["Average ms", (x) => num(Math.round(x.ms || 0))]], c.models))}${card("Tasks", table([["Task", (x) => esc(x._id)], ["Requests", (x) => num(x.requests)], ["Average ms", (x) => num(Math.round(x.ms || 0))]], c.tasks))}</div>`;
  box.querySelector("#m").onchange = (e) => { box.dataset.month = e.target.value; costs(box); };
  onAction(box, { alloc: () => ask("Server costs this month (৳)", ["servers", "storage", "bandwidth", "engineering"].map((n) => ({ name: n, label: n, type: "number", half: true })), { values: c.selfHostedExpense.detail || {}, save: async (x) => { await put(`/api/admin/ai/costs/${c.month}`, x); await costs(box); } }) });
}
async function bench(box, d, again) {
  box.innerHTML = head("Benchmark", "100-200 requests before a module goes live with self-hosted AI", btn("run", "Run")) + d.benchmarks.map((r) => card(`${r.model} · ${r.requests} requests`, `${state(r.status)} ${Object.entries(r.passed || {}).map(([k, v]) => pill(`${k}: ${v ? "passed" : "not passed"}`, v ? "green" : "red")).join(" ")}<p class="small muted mt">${esc([r.runtime, r.licence, r.summary?.note, r.summary?.contentNote].filter(Boolean).join(" · "))}</p>${r.summary?.content ? table([["Family", (f) => esc(f)], ["n", (f) => r.summary[f].n], ["p50 / p95 ms", (f) => `${num(r.summary[f].p50)} / ${num(r.summary[f].p95)}`], ["First token p95", (f) => num(r.summary[f].firstTokenP95)], ["Tokens/s", (f) => r.summary[f].tokensPerSec], ["Valid %", (f) => r.summary[f].validity], ["Accuracy %", (f) => r.summary[f].accuracy ?? "–"], ["Grounded %", (f) => r.summary[f].grounded ?? "–"], ["Fabricated", (f) => r.summary[f].fabricated], ["Rating", (f) => r.summary[f].humanRating ?? "–"]], ["content", "lead", "analysis", "support"]) : ""}<div class="mt">${btn("rate", "Rate the content", "sm light", { id: r._id })}</div>`)).join("") + `<div id="rate"></div>`;
  onAction(box, {
    run: () => ask("Run the benchmark", [{ name: "modelId", label: "Model", type: "select", options: d.models.filter((m) => m.enabled && m.capabilities.includes("chat")).map((m) => [m._id, m.name]) }, { name: "limit", label: "Requests", type: "number", value: 132 }, { name: "concurrency", label: "At the same time", type: "number", value: 1 }], { label: "Start", save: async (x) => { await post("/api/admin/ai/benchmark", x); toast("Started"); await again(); } }),
    rate: async (el) => { const r = await get(`/api/admin/ai/benchmark/${el.dataset.id}`); const x = box.querySelector("#rate"); x.innerHTML = card("Rate 1 (bad) to 5 (very good)", r.results.filter((y) => y.family === "content" && y.ok).map((y) => `<div class="box mt"><div class="row between"><span>${esc(y.caseId)} · ${esc(y.language)}</span><span>${[1, 2, 3, 4, 5].map((n) => `<button class="btn sm ${y.humanRating === n ? "" : "light"}" data-action="star" data-id="${r._id}" data-r="${y._id}" data-n="${n}">${n}</button>`).join(" ")}</span></div><p class="kit-pre">${esc(y.output)}</p></div>`).join("")); x.scrollIntoView({ behavior: "smooth" }); },
    star: async (el) => { await post(`/api/admin/ai/benchmark/${el.dataset.id}/rate/${el.dataset.r}`, { rating: Number(el.dataset.n) }); el.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("light", b !== el)); },
  });
}

/* ---------- plans + credits ---------- */
const LIMITS = [["credits", "AI credits per month"], ["users", "People"], ["pages", "Pages"], ["aiPerMinute", "AI per minute"], ["aiPerDay", "AI per day"], ["branches", "Branches"], ["clients", "Agency clients"]];
export async function plans(root, params) {
  await paged(root, "Plans & pricing", "Plans & pricing", "What customers can buy, with limits and AI credits", [["plans", "Plans", planList], ["credits", "Credit balances", creditList]], params);
}
async function planList(b) {
  const rows = await get("/api/admin/plans"), again = () => planList(b);
  b.innerHTML = head("Plans", "", btn("new", "New plan")) + `<div class="plan-grid">${rows.map((p) => `<div class="card plan ${p.active ? "" : "off"}"><div class="row between"><h3>${esc(p.name)}</h3>${p.active ? pill(t("on sale"), "green") : pill(t("off"), "grey")}</div><div class="plan-price">${p.price ? `${cur(p.price, p.currency)} <small>/ ${t("month")}</small>` : t("Free")}</div><p class="small muted">${esc(p.description || p.key)} · ${num(p.customers)} ${t(p.customers === 1 ? "customer" : "customers")}</p><ul>${LIMITS.filter(([k]) => p.limits?.[k] != null).map(([k, l]) => `<li><b>${num(p.limits[k])}</b> ${esc(t(l))}</li>`).join("")}</ul><p class="small">${p.features.map((x) => pill(x, "grey")).join(" ")}</p><div class="row mt">${btn("edit", "Edit", "sm light", { id: p.key })}${p.customers ? btn("move", "Move customers", "sm light", { id: p.key }) : ""}${p.customers ? "" : btn("rm", "Delete", "sm light", { id: p.key })}</div></div>`).join("")}</div>`;
  const F = [{ name: "name", label: "Name", required: true, half: true }, { name: "price", label: "Price per month", type: "number", required: true, half: true }, { name: "description", label: "Description" }, ...LIMITS.map(([k, l]) => ({ name: `limits.${k}`, label: l, type: "number", half: true })), { name: "features", label: "Features", type: "list" }, { name: "active", label: "On sale", type: "check", value: true }];
  onAction(b, {
    new: () => ask("New plan", [{ name: "key", label: "Key (small letters)", required: true }, ...F], { wide: true, values: { active: true }, save: async (x) => { await post("/api/admin/plans", x); toast(t("Saved")); await again(); } }),
    edit: (el) => ask("Edit plan", F, { wide: true, values: rows.find((p) => p.key === el.dataset.id), save: async (x) => { await put(`/api/admin/plans/${el.dataset.id}`, x); toast(t("Saved")); await again(); } }),
    move: (el) => ask("Move customers to another plan", [{ name: "to", label: "New plan", type: "select", options: rows.filter((p) => p.key !== el.dataset.id && p.active).map((p) => [p.key, p.name]) }], { label: "Move", extra: `<p class="small muted">${esc(t("Their end dates stay. Prices agreed for the old plan are removed."))}</p>`, save: async (x) => { const r = await post(`/api/admin/plans/${el.dataset.id}/move`, x); toast(`${r.moved} ${t("moved")}`); await again(); } }),
    rm: async (el) => { if (!(await confirmBox(t("Delete this plan?"), t("Delete")))) return; await del(`/api/admin/plans/${el.dataset.id}`); await again(); },
  });
}
async function creditList(b) {
  const d = await get("/api/admin/credits"), again = () => creditList(b);
  const F = [{ name: "amount", label: "Credits (negative = take away)", type: "number", required: true, half: true }, { name: "note", label: "Note", half: true }];
  b.innerHTML = head("Credit balances", "Credits are held when an AI job starts and taken only when it worked") + card("", table([["Workspace", (c) => `${customerLink(c._id, c.name)}${c.kind === "platform" ? ` ${pill(t("Platform"), "blue")}` : ""}`], ["Plan", (c) => esc(c.planName)], ["Available", (c) => `<b>${num(c.available)}</b>${c.available <= 0 ? ` ${pill(t("empty"), "red")}` : c.available < c.perMonth * 0.1 ? ` ${pill(t("low"), "yellow")}` : ""}`], ["Held", (c) => num(c.reserved)], ["Used this month", (c) => num(c.usedThisMonth)], ["Per month", (c) => num(c.perMonth)], ["Renews", (c) => (c.renewsAt ? dateOnly(c.renewsAt) : "–")], ["", (c) => btn("give", "Give credits", "sm light", { id: c._id })]], d.rows)) + card("Given, renewed and taken back", table([["When", (x) => when(x.createdAt)], ["Workspace", (x) => esc(x.workspace)], ["What", (x) => esc(x.note || x.kind)], ["Change", (x) => (x.amount > 0 ? `+${num(x.amount)}` : num(x.amount))], ["Left", (x) => num(x.balance)]], d.ledger));
  onAction(b, { give: (el) => ask("Give credits", F, { save: async (x) => { await post("/api/admin/credits", { ...x, org: el.dataset.id }); toast(t("Saved")); await again(); } }) });
}

/* ---------- Pages ---------- */
export async function pages(root, params) {
  await paged(root, "Pages", "Connected Pages", "Every Facebook Page, Instagram account and other asset of every customer. Checked by itself every 6 hours.", [["pages", "Pages", (b) => pagesList(b)], ["assets", "Ad accounts, WhatsApp, logins", async (b) => {
    const rows = await get("/api/admin/assets");
    b.innerHTML = head("Other assets", "Health of everything else that customers connected") + card("", table([["Kind", (x) => esc(x.kind)], ["Name", (x) => `<b>${esc(x.name)}</b><div class="small muted">${esc(x.ref)}${x.detail ? ` · ${esc(x.detail)}` : ""}</div>${x.portfolio ? `<div class="small">${t("Business Portfolio")}: ${esc(x.portfolio)}</div>` : ""}`], ["Customer", (x) => customerLink(x.organizationId, x.business)], ["Health", (x) => `${state(x.state)}${x.paymentIssue ? ` ${pill(t("Payment problem"), "red")}` : ""}${x.statusLabel ? `<div class="small muted">${esc(x.statusLabel)}</div>` : ""}${x.expiresSoon ? ` ${pill(`${t("token ends")} ${dateOnly(x.expiresAt)}`, "yellow")}` : ""}`], ["Checked", (x) => when(x.checkedAt)], ["Note", (x) => esc(x.note)]], rows, { emptyText: t("Nothing connected yet") }));
  }]], params);
}

/* ---------- alerts ---------- */
const SEV = { critical: ["critical", "red"], warning: ["warning", "yellow"], info: ["info", "blue"] };
export async function alerts(root, params = {}) {
  let status = params.status ?? "open";
  const draw = async () => {
    const d = await get(`/api/admin/alerts?status=${status}`);
    const who = (rows, last, emptyText) => table([["Customer", (c) => `${customerLink(c._id, c.name)}<div class="small muted">${esc(c.owner)}</div>`], ["Plan", (c) => esc(c.planName)], ["Ends", (c) => dateOnly(c.expiresAt)], last, ["", (c) => `<div class="row nowrap">${btn("renew", "Renew", "sm", { id: c._id })}${btn("tell", "Remind", "sm light", { id: c._id })}</div>`]], rows, { emptyText: t(emptyText) });
    root.innerHTML = ahead("Alerts", "Alerts", btn("announce", "Send announcement", "light") + (d.unread ? btn("read", "Mark all read", "light") : "") + btn("run", "Check now"), `Customers are reminded ${d.reminderDays.join(", ")} days before the end, when payment is due and when the plan ended. Checked every hour.`) +
      filterTabs([["open", "Open"], ["acknowledged", "Seen"], ["resolved", "Closed"], ["", "All"]], status, { ...d.counts }) +
      card("", table([["When", (a) => when(a.createdAt)], ["Alert", (a) => `${pill(t(SEV[a.severity]?.[0] || a.severity), SEV[a.severity]?.[1])} <b>${esc(a.title)}</b><div class="small muted">${esc(a.message)}</div>`], ["Status", (a) => `${state(a.status)}${a.resolvedBy ? `<div class="small muted">${esc(a.resolvedBy)}</div>` : ""}`], ["", (a) => `<div class="row nowrap">${a.view ? `<a class="btn sm light" href="#${esc(a.view)}">${t("Open")}</a>` : ""}${a.status === "open" ? btn("ack", "Seen", "sm light", { id: a._id }) : ""}${a.status !== "resolved" ? btn("resolve", "Close", "sm light", { id: a._id }) : ""}</div>`]], d.rows, { emptyText: t("No alerts here") })) +
      card(`${t("Expiring soon")} (${d.expiring.length})`, who(d.expiring, ["Left", (c) => pill(`${c.daysLeft} ${t("days")}`, c.daysLeft <= 1 ? "red" : "yellow")], "Nobody expires soon")) +
      card(`${t("Payment due: grace period")} (${d.grace.length})`, who(d.grace, ["Grace ends", (c) => dateOnly(c.graceEndsAt)], "Nobody is in the grace period")) +
      card(`${t("Expired")} (${d.expired.length})`, who(d.expired, ["Overdue", (c) => `${c.daysOverdue} ${t("days")}`], "Nobody has expired"));
    const find = (el) => [...d.expiring, ...d.grace, ...d.expired].find((c) => c._id === el.dataset.id);
    onAction(root, {
      filter: (el) => { status = el.dataset.value; return draw(); },
      run: async () => { const r = await post("/api/admin/alerts/run"); toast(r.busy ? t("Already checking") : `${r.created} ${t("new")}, ${r.closed} ${t("closed")}`); await draw(); },
      read: async () => { await post("/api/admin/alerts/read"); await draw(); },
      ack: async (el) => { await post(`/api/admin/alerts/${el.dataset.id}/ack`); await draw(); },
      resolve: async (el) => { await post(`/api/admin/alerts/${el.dataset.id}/resolve`); await draw(); },
      renew: (el) => recordPayment({ org: el.dataset.id, done: draw }),
      tell: (el) => { const c = find(el); ask("Remind the customer", [{ name: "title", label: "Title", required: true }, { name: "message", label: "Message", type: "textarea", rows: 3 }], { values: { title: "Your plan ends soon", message: `${c.planName}: ${dateOnly(c.expiresAt)}` }, label: "Send", save: async (x) => { await post(`/api/admin/customers/${c._id}/notify`, x); toast(t("Sent")); } }); },
      announce: () => ask("Send announcement", [{ name: "audience", label: "Who gets it", type: "select", options: [["all", t("All customers")], ["trial", t("Customers on trial")], ["paying", t("Paying customers")], ["expired", t("Grace period and expired")]] }, { name: "title", label: "Title", required: true }, { name: "message", label: "Message", type: "textarea", rows: 3 }], { label: "Send", extra: `<p class="small muted">${esc(t("It appears in their notifications and can't be called back."))}</p>`, save: async (x) => { const r = await post("/api/admin/alerts/announce", x); toast(`${t("Sent")}: ${r.sent}`); } }),
    });
  };
  await draw();
}

/* ---------- audit log ---------- */
const af = { q: "", org: "", action: "", from: "", to: "", page: 1 };
export async function audit(root, params = {}) {
  if (params.org !== undefined) af.org = params.org;
  const shops = (await get("/api/admin/customers")).rows;
  let d;
  const query = () => new URLSearchParams(Object.entries(af).filter(([, v]) => v)).toString();
  const draw = async () => {
    d = await get(`/api/admin/audit?${query()}`);
    root.innerHTML = ahead("Audit logs", "Audit logs", `<a class="btn light" href="/api/admin/audit/export?${query()}" download>${t("Export CSV")}</a>`, "Who did what, when, in which workspace. Nobody can change or delete a row.") +
      `<div class="card"><div class="filters"><input data-filter="q" placeholder="${esc(t("Search action, person, text…"))}" value="${esc(af.q)}"><select data-f="org" aria-label="${esc(t("Workspace"))}">${options([["", t("All workspaces")], ["platform", t("Platform")], ...shops.map((c) => [c._id, c.name])], af.org)}</select><select data-f="action" aria-label="${esc(t("Action"))}">${options([["", t("All actions")], ...["payment", "invoice", "subscription", "customer", "plan", "credits", "ai", "taxonomy", "settings", "alert", "login", "mfa", "POST", "PUT", "DELETE"]], af.action)}</select><input type="date" data-f="from" value="${esc(af.from)}" aria-label="${esc(t("From"))}"><input type="date" data-f="to" value="${esc(af.to)}" aria-label="${esc(t("To"))}"></div>${table([["When", (r) => when(r.createdAt)], ["Workspace", (r) => esc(r.workspace)], ["Who", (r) => `${esc(r.actorName)}<div class="small muted">${esc(r.actorType)}${r.ip ? ` · ${esc(r.ip)}` : ""}</div>`], ["Action", (r) => `<code>${esc(r.action)}</code>`], ["What", (r) => esc(r.summary || r.entityId)], ["", (r) => btn("open", "Details", "sm light", { id: r._id })]], d.rows, { emptyText: t("Nothing matches") })}${pager(d)}</div>`;
    root.querySelectorAll("[data-f]").forEach((el) => (el.onchange = () => { af[el.dataset.f] = el.value; af.page = 1; draw(); }));
  };
  onAction(root, { page: (el) => { af.page = Number(el.dataset.page); return draw(); }, open: (el) => { const r = d.rows.find((x) => x._id === el.dataset.id); openModal({ title: r.action, wide: true, buttons: [], body: kv({ When: new Date(r.createdAt).toLocaleString("en-GB"), Workspace: r.workspace, Who: `${r.actorName} (${r.actorType})`, IP: r.ip, Request: r.requestId, Record: [r.entity, r.entityId].filter(Boolean).join(" · "), Summary: r.summary }) + ["before", "after"].filter((k) => r[k] && Object.keys(r[k]).length).map((k) => `<h4 class="mt">${t(k === "before" ? "Before" : "After")}</h4><pre class="kit-pre small">${esc(JSON.stringify(r[k], null, 2))}</pre>`).join("") }); } });
  liveSearch(root, af, draw);
  await draw();
}

/* ---------- system settings ---------- */
export async function settings(root, params) {
  await paged(root, "System settings", "System settings", "", [["general", "General", general], ["types", "Business types & fields", (b) => types(b)], ["cats", "Categories", cats], ["models", "Business models", businessModels], ["templates", "Templates", templates], ["health", "Health", health], ["workflows", "Workflows", workflows]], params);
}
async function general(b) {
  const d = await get("/api/admin/settings"), s = d.settings, again = () => general(b);
  const GROUPS = {
    "Subscriptions": [{ name: "trialDays", label: "Free trial of a new shop (days, 0 = no end)", type: "number" }, { name: "graceDays", label: "Grace period after the end (days)", type: "number" }, { name: "reminderDays", label: "Remind customers so many days before the end", type: "list" }, { name: "invoiceDueDays", label: "Days to pay an invoice", type: "number" }, { name: "currency", label: "Currency (three letters)" }],
    "Invoices and receipts": [{ name: "sellerName", label: "Seller name" }, { name: "sellerAddress", label: "Address", type: "textarea", rows: 2 }, { name: "sellerEmail", label: "Email" }, { name: "sellerTaxId", label: "BIN / VAT number" }, { name: "payTo", label: "How customers pay (shown on invoices and their Billing page)", type: "textarea", rows: 3 }],
    "Security and AI": [{ name: "requireAdminMfa", label: "Every Super Admin must use two-step login", type: "check" }, { name: "aiTargetCost", label: "Alert above this self-hosted cost per request (0 = from .env)", type: "number" }],
  };
  const val = (f, v = s[f.name]) => (f.type === "check" ? pill(t(v ? "on" : "off"), v ? "green" : "grey") : esc([].concat(v).join(", ")) || "–");
  b.innerHTML = head("General", "", "") + `<div class="grid2">${Object.entries(GROUPS).map(([g, fs]) => card(g, `<dl class="kit-kv">${fs.map((f) => `<dt>${esc(t(f.label))}</dt><dd>${val(f)}</dd>`).join("")}</dl><div class="mt">${btn("edit", "Change", "sm light", { id: g })}</div>`)).join("")}${card("This installation", kv({ "Workflow engine": d.facts.engine, Sandbox: t(d.facts.sandbox ? "on" : "off"), "Sign-up": t(d.facts.signup ? "open" : "closed"), "AI benchmark gate": t(d.facts.benchmarkGate ? "on" : "off"), "Super Admins": d.facts.superAdmins, "Support contact": d.facts.support }) + `<p class="small muted mt">${esc(t("Set in .env on the server."))}</p>`)}${card("Email and phone alerts", kv({
    Email: d.facts.email.mode === "smtp" ? pill(t("ready"), "green") : d.facts.email.mode === "preview" ? pill(t("preview only"), "yellow") : pill(t("not set up"), "red"),
    "Mail server": esc(d.facts.email.host || "–"), "Sender": esc(d.facts.email.from || "–"), "Phone / computer alerts": d.facts.push ? pill(t("ready"), "green") : pill(t("off"), "red") }) +
    (d.facts.email.note ? `<p class="small muted mt">${esc(t(d.facts.email.note))}</p>` : "") + `<div class="mt">${btn("testEmail", "Send test email", "sm light")}</div>`)}</div>`;
  onAction(b, { testEmail: () => ask("Send test email", [{ name: "to", label: "To", value: session.me?.user?.email || "" }], { label: "Send", save: async (x) => { const r = await post("/api/admin/settings/test-email", x); toast(r.ok ? `${t(r.mode === "smtp" ? "Test email sent to" : "Previewed only (no mail server):")} ${r.to}` : r.error, !r.ok); } }),
    edit: (el) => ask(el.dataset.id, GROUPS[el.dataset.id], { values: s, save: async (x) => { await put("/api/admin/settings", x); toast(t("Saved")); await again(); } }) });
}
async function health(b) {
  const h = await get("/api/admin/health");
  const ok = (v) => (v === null ? pill(t("not used"), "grey") : v ? pill("ok", "green") : pill(t("down"), "red"));
  b.innerHTML = head("Platform health", `Workflow engine: ${h.engine}`, btn("again", "Check again", "light")) + `<div class="row mb">${[["Database", h.database], ["Redis", h.redis], ["Storage", h.storage.ok], ["n8n", h.n8n], ["AI", h.ai.models.length > 0]].map(([n, v]) => `<span>${n} ${ok(v)}</span>`).join(" ")} ${pill(`${h.dead} ${t("dead letters")}`, h.dead ? "red" : "green")}</div>` +
    card("Backup", h.backup ? `<p>${ok(h.backup.ok)} ${when(h.backup.at)} · ${esc(h.backup.file)} · ${num(Math.round(h.backup.bytes / 1048576))} MB</p>` : `<p class="muted">${t("No backup yet (container mf2-backup)")}</p>`) +
    card("AI servers", table([["Server", ([k]) => esc(k)], ["Health", ([, v]) => ok(!!v?.ok)]], Object.entries(h.ai.providers))) +
    card("Queues", table([["Queue", ([k]) => esc(k)], ["Waiting", ([, v]) => v?.waiting ?? "–"], ["Active", ([, v]) => v?.active ?? "–"], ["Later", ([, v]) => v?.delayed ?? "–"], ["Failed", ([, v]) => v?.failed ?? "–"]], Object.entries(h.queues))) +
    `<div class="grid2">${card("Workflow runs (24 h)", table([["Status", (r) => `${esc(r._id.s)} (${esc(r._id.e)})`], ["", (r) => r.n]], h.runs))}${card("Webhooks (24 h)", table([["Status", (r) => esc(r._id)], ["", (r) => r.n]], h.webhooks))}</div><div class="grid2">${card("Accounts", table([["State", (r) => esc(r._id)], ["", (r) => r.n]], h.accounts))}${card("Messages (24 h)", table([["Channel", (r) => `${esc(r._id.c)} ${esc(r._id.s)}`], ["", (r) => r.n]], h.outbound))}</div>`;
  onAction(b, { again: () => health(b) });
}
async function workflows(b) {
  const rows = await get("/api/admin/workflows"), again = () => workflows(b);
  b.innerHTML = head("Workflows", "Switching one off stops it for every shop") + card("", table([["Workflow", (w) => `<b>${esc(w.name)}</b><div class="small muted">${esc(w.key)}</div>`], ["Starts with", (w) => esc(w.event || w.schedule || "–")], ["Engine", (w) => esc(w.engine)], ["Version", (w) => w.version], ["State", (w) => (w.enabled ? pill(t("on"), "green") : pill(t("off"), "grey"))], ["", (w) => btn("toggle", w.enabled ? "Switch off" : "Switch on", "sm light", { id: w.key })]], rows));
  onAction(b, { toggle: async (el) => { const w = rows.find((x) => x.key === el.dataset.id); if (w.enabled && !(await confirmBox(`${t("Switch off for every shop?")} ${w.name}`, t("Switch off")))) return; await put(`/api/admin/workflows/${w.key}`, { enabled: !w.enabled }); await again(); } });
}
