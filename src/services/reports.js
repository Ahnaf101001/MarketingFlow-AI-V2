// Reports and exports (SRS 7.13): numbers by queries, a narrative by the model about exactly these numbers, PDF / XLSX / CSV.
const { Report, ReportSchedule, Campaign, Competitor, CompetitorCapture, ClientWorkspace } = require("../models");
const metrics = require("./metrics2");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const { fail } = require("../lib/errors");
const { fetchPage, textOf, metaOf } = require("../lib/web");
const { runSystem, runTenant } = require("../lib/tenant");
const { DAY } = require("../lib/utils");

async function build(org, { kind = "marketing", days = 7, from, to } = {}) {
  const p = from && to ? { from: new Date(from), to: new Date(to) } : metrics.period(Math.min(366, Math.max(1, Math.floor(Number(days)) || 7)));
  if (isNaN(p.from) || isNaN(p.to) || p.from > p.to) throw fail(400, "Check the dates");
  const [camps, organic, sales, customers, profit, info, attributed] = await Promise.all([metrics.paid(org, { ...p, groupBy: "campaignId" }), metrics.organic(org, p), metrics.compare(metrics.sales, org, p), metrics.customers(org, p), metrics.profitability(org, p), metrics.orgInfo(org), metrics.attributed(org, p)]);
  const [all] = await metrics.paid(org, p);
  const names = new Map((await Campaign.find({ organizationId: org, _id: { $in: camps.map((c) => c.key) } }).select("name").lean()).map((c) => [c._id, c.name]));
  const named = camps.map((c) => ({ campaign: names.get(c.key) || c.key, spend: c.spend, leads: c.leads, purchases: c.purchases, ctr: c.ctr, cpc: c.cpc, cpl: c.cpl, roas: c.roas }));
  const ranked = named.filter((c) => c.spend > 0).sort((a, b) => (b.roas ?? -1) - (a.roas ?? -1) || (a.cpl ?? 1e9) - (b.cpl ?? 1e9));
  const data = {
    business: info?.name, currency: info?.currency || "BDT",
    totals: { adSpend: all?.spend || 0, leads: customers.leads, metaLeads: all?.leads || 0, sales: sales.now.revenue, orders: sales.now.orders, cpl: all?.cpl ?? null, roas: all?.roas ?? null, ctr: all?.ctr ?? null, cpc: all?.cpc ?? null, cpm: all?.cpm ?? null, frequency: all?.frequency ?? null },
    before: { sales: sales.before.revenue, orders: sales.before.orders },
    bestCampaign: ranked[0] || null, worstCampaign: ranked.length > 1 ? ranked[ranked.length - 1] : null, campaigns: named,
    organic: organic[0] || null, topProducts: sales.now.top, orderStates: sales.now.states, customers, profit, crmAttributed: attributed,
    sources: { paid: "Meta, its attribution window", sales: "Your orders", crmAttributed: "Your CRM (first known ad of the customer)" },
    freshness: { meta: all?.syncedAt || null, orders: new Date() },
    caveats: ["Meta results and your own orders use different rules, so they don't add up to each other", ...(all?.syncedAt && Date.now() - all.syncedAt > 2 * DAY ? ["Meta numbers are more than 2 days old"] : []), ...(!all ? ["No ad data in this period"] : []), ...(profit.note ? [profit.note] : [])],
    actions: nextActions(all, ranked, sales),
  };
  return { kind, title: `${info?.name || ""} ${kind} report`, from: p.from, to: p.to, data };
}
function nextActions(all, ranked, sales) {
  const a = [];
  if (ranked[0]?.roas >= 3) a.push(`Look at more budget for "${ranked[0].campaign}" (ROAS ${ranked[0].roas})`);
  const bad = ranked[ranked.length - 1];
  if (ranked.length > 1 && bad && bad.spend > 0 && !bad.leads && !bad.purchases) a.push(`Check or pause "${bad.campaign}": ${bad.spend} spent, no result`);
  if (all?.frequency > 3) a.push(`Refresh the creatives: frequency is ${all.frequency}`);
  if (sales.before.revenue && sales.now.revenue < sales.before.revenue * 0.8) a.push("Sales are more than 20% lower than the period before: check stock, replies and offers");
  if (!a.length) a.push("Keep going; nothing unusual was found");
  return a;
}

const promptFor = (r) => ({ task: "report.narrative", user: `CURRENCY OF ALL MONEY: ${r.data.currency || "BDT"}\nREPORT ${r.from.toISOString().slice(0, 10)} to ${r.to.toISOString().slice(0, 10)}\n${JSON.stringify({ totals: r.data.totals, before: r.data.before, best: r.data.bestCampaign, worst: r.data.worstCampaign, customers: r.data.customers?.new, topProducts: r.data.topProducts?.slice(0, 3).map((p) => p.name), caveats: r.data.caveats, actions: r.data.actions })}` });
const numbersOf = (v) => (typeof v === "number" ? [v, Math.round(v)] : Array.isArray(v) ? v.flatMap(numbersOf) : v && typeof v === "object" && !(v instanceof Date) ? Object.values(v).flatMap(numbersOf) : typeof v === "string" ? [...v.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0])) : []);
const plain = (r) => { const t = r.data.totals; return `Sales ${t.sales} from ${t.orders} orders${r.data.before.sales ? ` (before: ${r.data.before.sales})` : ""}. Ad spend ${t.adSpend}, leads ${t.leads}${t.roas != null ? `, ROAS ${t.roas}` : ""}. ${r.data.actions[0]}.`; };
// The text may only use numbers of the report (FR-MKT-ANL-06)
async function narrate(org, r, aiText = null) {
  const allowed = numbersOf(r.data);
  const ok = (text) => !V.ungrounded(text, allowed).length && !V.wrongCurrency(text, r.data.currency).length;
  if (aiText) { const d = V.parseJSON(aiText); const text = d?.summary || (d ? "" : aiText); if (text && ok(text)) return text.slice(0, 2000); }
  const out = await gateway.run({ org, ...promptFor(r), grounding: allowed, validate: (d) => (V.wrongCurrency(V.textsOf(d).join(" "), r.data.currency).length ? [`all money is in ${r.data.currency || "BDT"}, use no other currency sign`] : []), degraded: () => ({ summary: plain(r), highlights: [], caveats: [] }) }).catch(() => ({ data: { summary: plain(r) } }));
  return String(out.data.summary || plain(r)).slice(0, 2000);
}
async function create(org, input, user) {
  const r = await build(org, input);
  return (await Report.create({ organizationId: org, ...r, narrative: await narrate(org, r), createdBy: user?.id || null })).toObject();
}

/* ---------- exports ---------- */
const csvCell = (v) => { let s = String(v ?? ""); if (/^[=+\-@\t]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; }; // no formulas in Excel
const csv = (rows) => { const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))]; return "﻿" + [keys.map(csvCell).join(","), ...rows.map((r) => keys.map((k) => csvCell(r[k] && typeof r[k] === "object" ? JSON.stringify(r[k]) : r[k])).join(","))].join("\n"); };
const flat = (r) => [...Object.entries(r.data.totals).map(([k, v]) => ({ section: "Total", name: k, value: v })), ...r.data.campaigns.map((c) => ({ section: "Campaign", name: c.campaign, value: c.spend, leads: c.leads, purchases: c.purchases, ctr: c.ctr, cpl: c.cpl, roas: c.roas })), ...(r.data.topProducts || []).map((p) => ({ section: "Product", name: p.name, value: p.revenue, qty: p.qty })), ...r.data.caveats.map((c) => ({ section: "Note", name: c }))];
async function xlsx(sheets) {
  const ExcelJS = require("exceljs"), wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name.slice(0, 30));
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    ws.columns = keys.map((k) => ({ header: k, key: k, width: 18 }));
    for (const r of rows) ws.addRow(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v])));
    ws.getRow(1).font = { bold: true };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
async function pdf(org, r) {
  const browser = require("../lib/browser");
  if (!browser.ready()) throw fail(503, "PDF needs Chromium on this server. Use XLSX or CSV.");
  const client = await runSystem(() => ClientWorkspace.findOne({ clientOrgId: org, status: "active" }).lean());
  const e = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const t = r.data.totals, cur = r.data.currency;
  const row = (c) => `<tr>${c.map((x) => `<td>${e(x ?? "n/a")}</td>`).join("")}</tr>`;
  return browser.pdf(`<!doctype html><html lang="bn"><meta charset="utf-8"><style>body{font:13px/1.5 ${browser.FONTS};color:#111827}h1{font-size:24px;margin:4px 0}h2{font-size:16px;margin:22px 0 6px}small,.m{color:#667085}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #e7e9ee;padding:5px 6px;text-align:left}th{font-size:11px;color:#667085}</style>
<small>${e(client?.whiteLabel?.name || "MarketingFlow AI")}</small><h1>${e(r.title)}</h1><small>${new Date(r.from).toISOString().slice(0, 10)} – ${new Date(r.to).toISOString().slice(0, 10)}</small><p>${e(r.narrative)}</p>
<h2>Totals</h2><table>${[["Ad spend", t.adSpend, cur], ["Leads", t.leads, ""], ["Orders", t.orders, ""], ["Sales", t.sales, cur], ["Cost per lead", t.cpl, cur], ["ROAS", t.roas, ""], ["CTR %", t.ctr, ""]].map(([k, v, u]) => row([k, v == null ? "n/a" : `${v} ${u}`])).join("")}</table>
<h2>Campaigns</h2>${r.data.campaigns.length ? `<table><tr>${["Campaign", "Spend", "Leads", "Purchases", "CTR", "CPL", "ROAS"].map((h) => `<th>${h}</th>`).join("")}</tr>${r.data.campaigns.slice(0, 40).map((c) => row([c.campaign, c.spend, c.leads, c.purchases, c.ctr, c.cpl, c.roas])).join("")}</table>` : "<p>No ad data in this period</p>"}
<h2>Best products</h2><table>${(r.data.topProducts || []).map((p) => row([p.name, p.qty, `${p.revenue} ${cur}`])).join("")}</table>
<h2>Next actions</h2>${r.data.actions.map((x) => `<p>• ${e(x)}</p>`).join("")}<h2>Notes</h2>${[...r.data.caveats, ...Object.entries(r.data.sources).map(([k, v]) => `${k}: ${v}`)].map((x) => `<p class="m">• ${e(x)}</p>`).join("")}</html>`);
}
async function exportReport(org, id, format) {
  const r = await Report.findOne({ _id: id, organizationId: org }).lean();
  if (!r) throw fail(404, "Report not found");
  const name = `${r.kind}-${new Date(r.to).toISOString().slice(0, 10)}`;
  if (format === "pdf") return { body: await pdf(org, r), type: "application/pdf", name: `${name}.pdf` };
  if (format === "xlsx") return { body: await xlsx({ Report: flat(r), Campaigns: r.data.campaigns }), type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", name: `${name}.xlsx` };
  return { body: Buffer.from(csv(flat(r))), type: "text/csv; charset=utf-8", name: `${name}.csv` };
}

// Scheduled reports that are due
async function sendDue() {
  const LEN = { daily: 1, weekly: 7, monthly: 30 };
  for (const s of await runSystem(() => ReportSchedule.find({ active: true }).lean())) {
    const n = LEN[s.cadence] || 7;
    if (s.lastRunAt && Date.now() - s.lastRunAt < n * DAY - 3600e3) continue;
    await runTenant(s.organizationId, async () => {
      await ReportSchedule.updateOne({ _id: s._id, organizationId: s.organizationId }, { lastRunAt: new Date() });
      const r = await create(s.organizationId, { kind: s.kind, days: n });
      await Report.updateOne({ _id: r._id, organizationId: s.organizationId }, { schedule: s.cadence, sentTo: s.recipients });
      const { send } = require("../platform/notifications");
      for (const to of s.recipients) await send(s.organizationId, { channel: "email", to, subject: r.title, body: `${r.narrative}\n\nOpen the dashboard for the full report.`, audience: "staff", refId: r._id });
      await require("../lib/notify").notify(s.organizationId, `📊 ${r.title}`, r.narrative.slice(0, 160), "analytics");
    }).catch((e) => console.warn("report:", e.message));
  }
}

/* ---------- competitors: public pages only (7.14) ---------- */
async function capture(org, id) {
  const c = await Competitor.findOne({ _id: id, organizationId: org });
  if (!c) throw fail(404, "Competitor not found");
  const out = [];
  for (const url of c.urls.slice(0, 5)) {
    const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
    if (/(^|\.)(facebook|instagram|fb|tiktok|linkedin|x|twitter)\.com$/i.test(host)) { out.push(await CompetitorCapture.create({ organizationId: org, competitorId: id, url, capturedAt: new Date(), availability: "Not read: this platform doesn't allow automatic reading. Look at it by hand (e.g. Meta Ad Library)." })); continue; }
    try {
      const robots = await fetchPage(new URL("/robots.txt", url).href).catch(() => null);
      if (robots && /user-agent:\s*\*[\s\S]*?disallow:\s*\/\s*$/im.test(robots.html)) throw new Error("robots.txt doesn't allow reading");
      const p = await fetchPage(url);
      const text = textOf(p.html).slice(0, 8000);
      out.push(await CompetitorCapture.create({ organizationId: org, competitorId: id, url, title: metaOf(p.html).title, text, offers: [...new Set(text.split("\n").filter((l) => /(\d+ ?%|off\b|sale|offer|discount|অফার|ছাড়|ডিসকাউন্ট|free delivery)/i.test(l) && l.length < 160))].slice(0, 10), capturedAt: new Date(), availability: "public page" }));
    } catch (e) { out.push(await CompetitorCapture.create({ organizationId: org, competitorId: id, url, capturedAt: new Date(), availability: `Not available: ${e.message}` })); }
  }
  c.lastCaptureAt = new Date();
  await c.save();
  return out;
}
async function competitorSummary(org, id) {
  const rows = await CompetitorCapture.find({ organizationId: org, competitorId: id, text: { $ne: "" } }).sort({ capturedAt: -1 }).limit(6).lean();
  if (!rows.length) throw fail(400, "Read the competitor's public pages first");
  const r = await gateway.run({ org, task: "competitor.summary", user: rows.map((x) => `SOURCE ${x.url} (${x.capturedAt.toISOString().slice(0, 10)})\n${V.untrusted(x.text.slice(0, 1800), "web page")}`).join("\n\n"), degraded: () => ({ summary: `Offers seen: ${rows.flatMap((x) => x.offers).slice(0, 8).join("; ") || "none"}`, themes: [], opportunities: [] }) });
  await CompetitorCapture.updateOne({ _id: rows[0]._id, organizationId: org }, { summary: r.data.summary });
  return { ...r.data, sources: rows.map((x) => ({ url: x.url, at: x.capturedAt })) };
}

module.exports = { build, narrate, promptFor, create, exportReport, csv, xlsx, sendDue, capture, competitorSummary, numbersOf };
