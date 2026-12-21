// Analytics: marketing (Meta), sales, customers, profit, reports; competitors
import { tabs, resource, head, card, btn, ask, tiles, table, when, money, bars, get, post, esc, num, toast, onAction, can, pill, t, kv } from "../kit.js";
import { options } from "../ui.js";

let days = 30, from = "", to = "", filters = {}, meta = null;
const change = (a, b) => { if (!b) return ""; const p = Math.round(((a - b) / b) * 100); return `<span class="${p >= 0 ? "up" : "down"}">${p >= 0 ? "▲" : "▼"} ${Math.abs(p)}%</span> ${t("vs before")}`; };
const picker = () => `<select data-days aria-label="${esc(t("Period"))}">${options([[7, "7 days"], [30, "30 days"], [90, "90 days"], [365, "1 year"]], days)}</select>`;

export const render = (root, p) => tabs(root, [["marketing", "Marketing", marketing], ["sales", "Sales", sales], ["profit", "Customers & profit", profit], ["recovery", "Cart recovery", recovery], ["reports", "Reports", reports], ["targets", "Targets", targets], ["competitors", "Competitors", competitors, "competitors.view"]], p.tab);

// Brand, Page, Instagram, ad account, campaign, pillar, post and own dates (FR-MKT-ANL-04)
function filterBar() {
  const sel = (k, label, list) => (list.length ? `<select data-f="${k}" aria-label="${esc(t(label))}">${options([["", t(label)], ...list.map((x) => [x._id, x.name || x.accountName])], filters[k] || "")}</select>` : "");
  const n = Object.keys(filters).length + (from && to ? 1 : 0);
  return `<div class="filters">${sel("brandId", "All brands", meta.brands)}${sel("accountId", "All Pages", meta.pages)}${sel("accountId", "All Instagram", meta.instagram)}${sel("adAccountId", "All ad accounts", meta.adAccounts)}${sel("campaignId", "All campaigns", meta.campaigns)}${sel("pillarId", "All pillars", meta.pillars)}${sel("contentId", "All posts", meta.posts)}${sel("creativeId", "All creatives", meta.creatives || [])}<label class="small">${t("From")} <input type="date" data-date="from" value="${from}"></label><label class="small">${t("to")} <input type="date" data-date="to" value="${to}"></label>${n ? `<button type="button" class="btn sm light" data-clear>${t("Clear")} (${n})</button>` : ""}</div>${filters.contentId || filters.pillarId ? `<p class="small muted">${t("Paid numbers are those of the campaigns of these posts. Sales can't be split by post.")}</p>` : ""}`;
}
async function page(box, draw, { bar = false } = {}) {
  if (bar) meta ||= await get("/api/analytics/filters");
  const q = new URLSearchParams({ ...(from && to ? { from, to } : { days }), ...(bar ? filters : {}) });
  draw(await get(`/api/analytics?${q}`));
  if (bar) box.querySelector(".page-head").insertAdjacentHTML("afterend", filterBar());
  const again = () => page(box, draw, { bar });
  box.querySelector("[data-days]")?.addEventListener("change", (e) => { days = Number(e.target.value); from = to = ""; again(); });
  box.querySelectorAll("[data-f]").forEach((s) => s.addEventListener("change", () => { if (s.value) filters[s.dataset.f] = s.value; else delete filters[s.dataset.f]; again(); }));
  box.querySelectorAll("[data-date]").forEach((i) => i.addEventListener("change", () => { if (i.dataset.date === "from") from = i.value; else to = i.value; if (from && to && from <= to) again(); }));
  box.querySelector("[data-clear]")?.addEventListener("click", () => { filters = {}; from = to = ""; again(); });
}
const fresh = (d) => (d ? `${t("Meta numbers from")} ${when(d)}` : t("No Meta numbers yet: connect an ad account"));

const marketing = (box) => page(box, (d) => {
  const n = d.paid.now || {}, b = d.paid.before || {};
  box.innerHTML = head("Marketing", `${d.labels.paid}. ${fresh(d.labels.freshness)}`, picker()) +
    tiles([["Ad spend", money(n.spend), change(n.spend, b.spend)], ["Impressions", num(n.impressions)], ["CTR %", n.ctr], ["CPC", n.cpc], ["Leads", num(n.leads), change(n.leads, b.leads)], ["CPL", n.cpl], ["ROAS", n.roas, change(n.roas, b.roas)], ["Frequency", n.frequency]]) +
    (d.anomalies.length ? card("Unusual", d.anomalies.map((a) => `<p>⚠️ ${esc(a.metric)} ${esc(a.day)}: <b>${num(a.value)}</b> (${t("usual")} ${num(a.usual)})</p>`).join("")) : "") +
    card("Spend per day", bars(d.paid.days, { label: "key", value: "spend" })) +
    card("Campaigns", table([["Campaign", (r) => esc(r.name)], ["Spend", (r) => money(r.spend)], ["Clicks", (r) => num(r.clicks)], ["CTR", (r) => r.ctr ?? "–"], ["Leads", (r) => num(r.leads)], ["CPL", (r) => r.cpl ?? "–"], ["Purchases", (r) => num(r.purchases)], ["ROAS", (r) => r.roas ?? "–"]], d.paid.campaigns)) +
    card("By creative", (d.paid.byCreative || []).length ? table([["Creative", (r) => `<a class="link" href="#library">${esc(r.name)}</a>`], ["Ads", (r) => num(r.ads)], ["Spend", (r) => money(r.spend)], ["Clicks", (r) => num(r.clicks)], ["CTR", (r) => r.ctr ?? "–"], ["Leads", (r) => num(r.leads)], ["CPL", (r) => r.cpl ?? "–"], ["ROAS", (r) => r.roas ?? "–"], ["Posts", (r) => num(r.posts)], ["Organic reach", (r) => num(r.reach)]], d.paid.byCreative) : `<p class="small muted">${t("No numbers yet for files of the Creative Library: they appear when an ad or a published post uses one.")}</p>`) +
    card("Organic (Page + Instagram)", d.organic.now ? tiles([["Reach", num(d.organic.now.reach)], ["Impressions", num(d.organic.now.impressions)], ["Engagement", d.organic.now.engagementRate == null ? "–" : `${d.organic.now.engagementRate}%`], ["Video views", num(d.organic.now.videoViews)], ["Watched", d.organic.now.watchTime ? `${num(Math.round(d.organic.now.watchTime / 60))} ${t("min")}` : "–", d.organic.now.avgWatchSec ? `${d.organic.now.avgWatchSec} s ${t("per view")}` : ""], ["Reactions", num(d.organic.now.reactions)], ["Comments", num(d.organic.now.comments)], ["Shares", num(d.organic.now.shares)], ["Engagement %", d.organic.now.engagementRate, esc(d.organic.now.engagementFormula)], ["New followers", num(d.organic.now.followers)], ["Video views", num(d.organic.now.videoViews)]]) : `<p class="muted">${t("No organic numbers yet")}</p>`) +
    card("How the numbers are made", table([["Metric", (m) => esc(m.name)], ["Formula", (m) => `<code>${esc(m.formula)}</code>`], ["Note", (m) => esc(m.note)]], [...d.definitions, ...(d.organic.now ? [{ name: t("Engagement rate"), formula: d.organic.now.engagementFormula, note: t("Your own formula: Setup → Policies") }] : [])]));
}, { bar: true });

const sales = (box) => page(box, (d) => {
  const s = d.sales.now, b = d.sales.before;
  box.innerHTML = head("Sales", d.labels.crm, picker()) + tiles([["Revenue", money(s.revenue), change(s.revenue, b.revenue)], ["Orders", num(s.orders), change(s.orders, b.orders)], ["Average order", money(s.aov)], ["Discounts", money(s.discount)], ["Tax", money(s.tax)]]) + card("Revenue per day", bars(s.days, { label: "_id", value: "revenue" })) +
    `<div class="grid2">${card("By source", table([["Source", (r) => esc(r._id)], ["Orders", (r) => r.orders], ["Revenue", (r) => money(r.revenue)]], s.bySource))}${card("Best products", table([["Product", (r) => esc(r.name)], ["Sold", (r) => r.qty], ["Revenue", (r) => money(r.revenue)]], s.top))}</div>` +
    card("From ads (your own records)", table([["Campaign", (r) => esc(r.campaign || r._id)], ["Orders", (r) => r.orders], ["Revenue", (r) => money(r.revenue)]], d.crmAttributed));
});

// Recovered Revenue & Abandoned Carts (services/cartRecovery.js): all counted in code from Atlas
async function recovery(box) {
  const r = await get(`/api/overview/recovery?days=${days}`);
  const bs = await get("/api/inventory/bundle-stats").catch(() => []);
  box.innerHTML = head("Cart recovery", `${t("One reminder")} ${r.idleMinutes} ${t("min after a customer stopped in the middle of an order, inside Meta's 24-hour window, never after stop")}`, picker()) +
    tiles([["Recovered revenue", money(r.recoveredRevenue)], ["Recovered orders", num(r.recovered)], ["Recovery rate", `${r.rate}%`], ["Reminders sent", num(r.reminded)], ["Abandoned now", num(r.abandoned)], ["Value waiting", money(r.atRisk)]]) +
    card("Abandoned carts now", table([["Customer", (c) => `<a class="link" href="#inbox?open=${esc(c.id)}">${esc(c.customer || "Customer")}</a>`], ["Channel", (c) => esc(c.channel)], ["Items", (c) => num(c.items)], ["Total", (c) => money(c.total)], ["Since", (c) => when(c.idleSince)], ["Reminded", (c) => (c.reminded ? "✉️" : "")]], r.open)) +
    (bs.length ? card("Bundles", table([["Bundle", (b) => esc(b.name)], ["Price", (b) => money(b.price)], ["Separately", (b) => money(b.separate)], ["Saving", (b) => `${money(b.savings)} (${b.savingsPct}%)`], ["Can sell", (b) => num(b.available)], ["Ends", (b) => (b.endsAt ? when(b.endsAt) : "–")]], bs)) : "");
  box.querySelector("[data-days]")?.addEventListener("change", (e) => { days = Number(e.target.value); recovery(box); });
}

const profit = (box) => page(box, (d) => {
  const p = d.profit, c = d.customers;
  box.innerHTML = head("Customers & profit", "", picker()) + tiles([["Profit", money(p.profit), esc(p.note)], ["Revenue", money(p.revenue)], ["Goods", money(p.goods)], ["Delivery", money(p.delivery)], ["Ads", money(p.ads)], ["Refunds", money(p.refunds)], ["Messages", money(p.channel)]]) + tiles([["New customers", num(c.new)], ["Leads", num(c.leads)], ["Average lifetime value", money(c.avgLtv)], ["Repeat rate", c.repeatRate == null ? "–" : `${c.repeatRate}%`]]) + `<div class="grid2">${card("Stages", table([["Stage", (r) => esc(r._id)], ["People", (r) => r.n]], c.stages))}${card("Churn risk", table([["Risk", (r) => esc(r._id || "–")], ["People", (r) => r.n]], c.churn))}</div>`;
});

async function reports(box) {
  const draw = async () => {
    const [rows, schedules] = await Promise.all([get("/api/analytics/reports"), get("/api/analytics/schedules")]);
    box.innerHTML = head("Reports", "", btn("make", "Make a report") + btn("plan", "Schedule", "light")) + card("", table([["When", (r) => when(r.createdAt)], ["Report", (r) => `<b>${esc(r.title)}</b><div class="small muted">${esc(r.narrative.slice(0, 180))}</div>`], ["", (r) => `<div class="row kit-actions">${btn("open", "Open", "sm light", { id: r._id })}${can("analytics.export") ? ["pdf", "xlsx", "csv"].map((f) => `<a class="btn sm light" href="/api/analytics/reports/${r._id}/export?format=${f}">${f.toUpperCase()}</a>`).join("") : ""}</div>`]], rows)) + card("Scheduled", table([["Name", (s) => esc(s.name)], ["Every", (s) => esc(s.cadence)], ["To", (s) => esc(s.recipients.join(", "))], ["Last", (s) => when(s.lastRunAt)]], schedules)) + `<div id="open"></div>`;
  };
  onAction(box, {
    make: () => ask("Make a report", [{ name: "days", label: "Days", type: "number", value: 7 }], { label: "Make", save: async (d) => { await post("/api/analytics/reports", d); await draw(); } }),
    plan: () => ask("Schedule", [{ name: "name", label: "Name", required: true }, { name: "cadence", label: "Every", type: "select", options: ["daily", "weekly", "monthly"] }, { name: "recipients", label: "Email to", type: "list" }, { name: "active", label: "Active", type: "check", value: true }], { save: async (d) => { await post("/api/analytics/schedules", { ...d, kind: "marketing" }); await draw(); } }),
    open: async (el) => { const r = await get(`/api/analytics/reports/${el.dataset.id}`); const x = box.querySelector("#open"); x.innerHTML = card(r.title, `<p>${esc(r.narrative)}</p>${kv(r.data.totals)}<h3 class="mt">${t("Next actions")}</h3>${r.data.actions.map((a) => `<p>• ${esc(a)}</p>`).join("")}<h3 class="mt">${t("Notes")}</h3>${r.data.caveats.map((a) => `<p class="small muted">• ${esc(a)}</p>`).join("")}`); x.scrollIntoView({ behavior: "smooth" }); },
  });
  await draw();
}

const targets = (box) => resource(box, { title: "KPI targets", api: "/api/analytics/targets", perm: "analytics.export", columns: [["Metric", (r) => esc(r.metric)], ["Target", (r) => `${r.direction === "down" ? "≤" : "≥"} ${num(r.target)}`], ["Period", (r) => esc(r.period)]], fields: [{ name: "metric", label: "Metric", type: "select", options: ["revenue", "orders", "leads", "ctr", "cpl", "cpc", "roas", "spend"] }, { name: "target", label: "Target", type: "number" }, { name: "direction", label: "Good is", type: "select", options: [["up", "higher"], ["down", "lower"]] }] });

const competitors = (box) => resource(box, {
  title: "Competitors", sub: "Public pages only. Platforms that forbid reading are skipped and listed.", api: "/api/competitors", perm: "competitors.edit",
  columns: [["Name", (r) => `<b>${esc(r.name)}</b>`], ["Pages", (r) => r.urls.map((u) => esc(u)).join("<br>")], ["Last read", (r) => when(r.lastCaptureAt)]], fields: [{ name: "name", label: "Name", required: true }, { name: "urls", label: "Public addresses", type: "list" }, { name: "notes", label: "Notes", type: "textarea" }],
  rowActions: (r) => btn("read", "Read now", "sm light", { id: r._id }) + btn("sum", "Summary", "sm", { id: r._id }),
  actions: { read: async (r, draw) => { const c = await post(`/api/competitors/${r._id}/capture`); toast(c.map((x) => x.availability).join(" · ")); await draw(); }, sum: async (r) => { const s = await post(`/api/competitors/${r._id}/summary`); ask(r.name, [], { label: "OK", extra: `<p>${esc(s.summary)}</p><h3 class="mt">${t("Chances")}</h3>${s.opportunities.map((o) => `<p>• ${esc(o)}</p>`).join("")}<p class="small muted mt">${s.sources.map((x) => esc(x.url)).join(", ")}</p>`, save: () => {} }); } },
});
export { pill };
