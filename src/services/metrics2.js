// Marketing and business numbers (SRS 7.13, FR-MKT-OPT-01): every metric is calculated here with a written formula.
// The AI only explains the results.
const { InsightSnapshot, Order, Customer, LeadSubmission, KpiTarget, Organization } = require("../models");
const M = require("../lib/money");
const { DAY } = require("../lib/utils");
const time = require("../lib/time");

const ratio = (a, b, d = 2) => (b ? Math.round((a / b) * 10 ** d) / 10 ** d : null);
// null = can't be calculated (no impressions, no spend…), never a made-up 0
const FORMULAS = {
  ctr: (m) => ratio(m.clicks * 100, m.impressions), cpc: (m) => ratio(m.spend, m.clicks), cpm: (m) => ratio(m.spend * 1000, m.impressions), cpl: (m) => ratio(m.spend, m.leads),
  cpa: (m) => ratio(m.spend, m.purchases), roas: (m) => ratio(m.conversionValue, m.spend), frequency: (m) => ratio(m.impressions, m.reach), cvr: (m) => ratio((m.purchases + m.leads) * 100, m.clicks),
};
const withMetrics = (m) => ({ ...m, ...Object.fromEntries(Object.entries(FORMULAS).map(([k, f]) => [k, f(m)])) });
const SUM = { spend: { $sum: "$spend" }, impressions: { $sum: "$impressions" }, reach: { $sum: "$reach" }, clicks: { $sum: "$clicks" }, linkClicks: { $sum: "$linkClicks" }, landingViews: { $sum: "$landingViews" }, leads: { $sum: "$leads" }, purchases: { $sum: "$purchases" }, conversionValue: { $sum: "$conversionValue" }, syncedAt: { $max: "$syncedAt" }, days: { $addToSet: "$day" } };
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

// groupBy: campaignId | adId | adSetId | day | adAccountId | null
async function paid(org, { from, to, groupBy = null, campaignId, campaignIds, adAccountId, adIds, level = "ad", breakdown = "" }) {
  const match = { organizationId: org, kind: "paid", level, day: { $gte: ymd(from), $lte: ymd(to) }, verified: true, breakdown: breakdown ? new RegExp(`^${breakdown}:`) : "" };
  if (campaignId) match.campaignId = campaignId; else if (campaignIds) match.campaignId = { $in: campaignIds };
  if (adAccountId) match.adAccountId = adAccountId;
  if (adIds) match.adId = { $in: adIds };
  const rows = await InsightSnapshot.aggregate([{ $match: match }, { $group: { _id: groupBy ? `$${groupBy}` : null, ...SUM, currency: { $first: "$currency" }, attribution: { $first: "$attribution" } } }, { $sort: groupBy === "day" ? { _id: 1 } : { spend: -1 } }]);
  return rows.map((r) => withMetrics({ key: r._id, ...r, days: r.days.length, spend: M.add(r.spend), conversionValue: M.add(r.conversionValue) }));
}

// Numbers per creative (FR-MKT-ANL-04): paid numbers of the ads that use a file of the Creative Library,
// organic numbers of the posts that use it. A file used nowhere has no row.
async function byCreative(org, p, { f = {}, o = {} } = {}) {
  const { Ad, ContentItem, CreativeAsset } = require("../models");
  const ads = await Ad.find({ organizationId: org, assetId: { $ne: null } }).select("assetId metaId").lean();
  const adToAsset = new Map(ads.flatMap((a) => [[a._id, a.assetId], ...(a.metaId ? [[a.metaId, a.assetId]] : [])]));
  const wanted = f.adIds ? [...adToAsset.keys()].filter((x) => f.adIds.includes(x)) : [...adToAsset.keys()];
  const paidRows = wanted.length ? await paid(org, { ...p, ...f, adIds: wanted, groupBy: "adId" }) : [];
  const posts = await ContentItem.find({ organizationId: org, "assetIds.0": { $exists: true }, "targets.postId": { $ne: null } }).select("assetIds targets.postId").lean();
  const postToAssets = new Map();
  for (const c of posts) for (const t of c.targets || []) if (t.postId) postToAssets.set(t.postId, c.assetIds);
  const ids = o.objectIds ? [...postToAssets.keys()].filter((x) => o.objectIds.includes(x)) : [...postToAssets.keys()];
  const orgRows = ids.length ? await organic(org, { ...p, ...o, objectIds: ids, groupBy: "metaId" }) : [];
  const out = new Map();
  const row = (id) => out.get(id) || out.set(id, { assetId: id, spend: 0, impressions: 0, clicks: 0, leads: 0, purchases: 0, conversionValue: 0, ads: 0, reach: 0, organicImpressions: 0, posts: 0 }).get(id);
  for (const r of paidRows) {
    const id = adToAsset.get(r.key); if (!id) continue;
    const x = row(id); x.ads++;
    for (const k of ["impressions", "clicks", "leads", "purchases"]) x[k] += r[k] || 0;
    x.spend = M.add(x.spend, r.spend || 0); x.conversionValue = M.add(x.conversionValue, r.conversionValue || 0);
  }
  for (const r of orgRows) for (const id of postToAssets.get(r.key) || []) { const x = row(id); x.posts++; x.reach += r.reach || 0; x.organicImpressions += r.impressions || 0; }
  const names = new Map((await CreativeAsset.find({ organizationId: org, _id: { $in: [...out.keys()] } }).select("name").lean()).map((a) => [a._id, a.name]));
  return [...out.values()].map((x) => withMetrics({ ...x, name: names.get(x.assetId) || "(deleted file)" })).sort((a, b) => b.spend - a.spend || b.reach - a.reach);
}

// What counts as engagement is the shop's decision
const ENGAGEMENT_PARTS = ["reactions", "comments", "shares", "saves", "videoViews", "websiteClicks", "profileVisits"];
const ENGAGEMENT_PER = ["reach", "impressions", "followers"];
async function engagementOf(org) {
  const e = (await Organization.findById(org).select("analytics").lean())?.analytics?.engagement || {};
  const parts = [].concat(e.parts || []).filter((x) => ENGAGEMENT_PARTS.includes(x));
  return { parts: parts.length ? parts : ENGAGEMENT_PARTS.slice(0, 4), per: ENGAGEMENT_PER.includes(e.per) ? e.per : "reach" };
}
async function organic(org, { from, to, groupBy = null, accountId, accountIds, objectIds }) {
  const match = { organizationId: org, kind: "organic", day: { $gte: ymd(from), $lte: ymd(to) } };
  if (accountId) match.accountId = accountId; else if (accountIds) match.accountId = { $in: accountIds };
  if (objectIds) match.metaId = { $in: objectIds };
  const formula = await engagementOf(org), text = `(${formula.parts.join(" + ")}) / ${formula.per} × 100`;
  const E = (k) => ({ $sum: { $ifNull: [`$engagement.${k}`, 0] } });
  const rows = await InsightSnapshot.aggregate([{ $match: match }, { $group: { _id: groupBy ? `$${groupBy}` : null, impressions: { $sum: "$impressions" }, reach: { $sum: "$reach" }, reactions: E("reactions"), comments: E("comments"), shares: E("shares"), saves: E("saves"), followers: E("followers"), videoViews: E("videoViews"), profileVisits: E("profileVisits"), websiteClicks: E("websiteClicks"), watchTime: E("watchTimeSec"), posts: { $sum: { $cond: [{ $eq: ["$level", "post"] }, 1, 0] } }, syncedAt: { $max: "$syncedAt" } } }, { $sort: { _id: 1 } }]);
  return rows.map((r) => ({ key: r._id, ...r, engagementRate: ratio(formula.parts.reduce((s, k) => s + (r[k] || 0), 0) * 100, r[formula.per]), avgWatchSec: ratio(r.watchTime, r.videoViews, 1), engagementFormula: text }));
}

const GOOD = ["confirmed", "processing", "packed", "shipped", "partially_fulfilled", "delivered", "completed"];
async function sales(org, { from, to }) {
  const timezone = await time.tzOf(org);
  const at = { $gte: new Date(from), $lt: new Date(to) };
  const [totals, bySource, days, top, states] = await Promise.all([
    Order.aggregate([{ $match: { organizationId: org, createdAt: at, status: { $in: GOOD } } }, { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: "$total" }, discount: { $sum: "$discount" }, delivery: { $sum: "$deliveryFee" }, tax: { $sum: { $ifNull: ["$tax", 0] } } } }]),
    Order.aggregate([{ $match: { organizationId: org, createdAt: at, status: { $in: GOOD } } }, { $group: { _id: "$source", orders: { $sum: 1 }, revenue: { $sum: "$total" } } }]),
    Order.aggregate([{ $match: { organizationId: org, createdAt: at, status: { $in: GOOD } } }, { $group: { _id: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone } }, orders: { $sum: 1 }, revenue: { $sum: "$total" } } }, { $sort: { _id: 1 } }]),
    Order.aggregate([{ $match: { organizationId: org, createdAt: at, status: { $in: GOOD } } }, { $unwind: "$items" }, { $group: { _id: "$items.productId", name: { $first: "$items.name" }, qty: { $sum: "$items.qty" }, revenue: { $sum: { $multiply: ["$items.qty", "$items.price"] } } } }, { $sort: { revenue: -1 } }, { $limit: 10 }]),
    Order.aggregate([{ $match: { organizationId: org, createdAt: at } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const t = totals[0] || { orders: 0, revenue: 0, discount: 0, delivery: 0, tax: 0 };
  return { ...t, revenue: M.add(t.revenue), aov: ratio(t.revenue, t.orders), bySource, days, top, states };
}

// Orders that came from an ad, by our own records (not by Meta)
// first = the first touch (saved with the order), last = the newest touch before the order, linear = shared between all touches
async function attributed(org, { from, to }) {
  const { AttributionConfig } = require("../models");
  const cfg = { crmModel: "first", crmDays: 30, ...((await AttributionConfig.findOne({ organizationId: org }).lean()) || {}) };
  if (cfg.crmModel !== "first") return byTouches(org, { from, to }, cfg);
  return Order.aggregate([{ $match: { organizationId: org, createdAt: { $gte: new Date(from), $lt: new Date(to) }, status: { $in: GOOD }, "attribution.campaignId": { $nin: [null, ""] } } }, { $group: { _id: "$attribution.campaignId", campaign: { $first: "$attribution.campaign" }, orders: { $sum: 1 }, revenue: { $sum: "$total" } } }, { $sort: { revenue: -1 } }]);
}

async function byTouches(org, { from, to }, cfg) {
  const orders = await Order.find({ organizationId: org, createdAt: { $gte: new Date(from), $lt: new Date(to) }, status: { $in: GOOD }, customerId: { $ne: null } }).select("customerId total createdAt").limit(20000).lean();
  const people = new Map((await Customer.find({ organizationId: org, _id: { $in: [...new Set(orders.map((o) => o.customerId))] }, "touches.0": { $exists: true } }).select("touches").lean()).map((c) => [c._id, c.touches]));
  const sum = new Map();
  for (const o of orders) {
    const at = new Date(o.createdAt);
    const t = (people.get(o.customerId) || []).filter((x) => x.campaignId && new Date(x.at) <= at && at - new Date(x.at) <= cfg.crmDays * DAY);
    const picked = cfg.crmModel === "last" ? t.slice(-1) : t;
    const parts = M.split(o.total, picked.map(() => 1));
    picked.forEach((x, i) => { const r = sum.get(x.campaignId) || { _id: x.campaignId, campaign: x.campaign || "", orders: 0, revenue: 0 }; r.orders = Math.round((r.orders + 1 / picked.length) * 100) / 100; r.revenue = M.add(r.revenue, parts[i]); sum.set(x.campaignId, r); });
  }
  return [...sum.values()].sort((a, b) => b.revenue - a.revenue);
}

async function profitability(org, { from, to }) {
  const { Product, Refund, Shipment, OutboundMessage } = require("../models");
  const at = { $gte: new Date(from), $lt: new Date(to) };
  const orders = await Order.find({ organizationId: org, createdAt: at, status: { $in: ["delivered", "completed"] } }).select("items total deliveryFee").lean();
  const cost = new Map((await Product.find({ organizationId: org }).select("costPrice").lean()).map((p) => [p._id, p.costPrice]));
  let goods = 0, unknown = 0;
  for (const o of orders) for (const i of o.items) { const c = cost.get(i.productId); if (c == null) unknown += i.qty; else goods = M.add(goods, M.mul(c, i.qty)); }
  const revenue = orders.reduce((s, o) => M.add(s, o.total), 0);
  const [ads] = await paid(org, { from, to });
  const [ship] = await Shipment.aggregate([{ $match: { organizationId: org, createdAt: at, status: { $ne: "cancelled" } } }, { $group: { _id: null, n: { $sum: "$cost" } } }]);
  const [refunds] = await Refund.aggregate([{ $match: { organizationId: org, status: "processed", processedAt: at } }, { $group: { _id: null, n: { $sum: "$amount" } } }]);
  const [channel] = await OutboundMessage.aggregate([{ $match: { organizationId: org, createdAt: at, status: "sent" } }, { $group: { _id: null, n: { $sum: "$cost" } } }]);
  const out = { revenue, goods, delivery: ship?.n || 0, ads: ads?.spend || 0, refunds: refunds?.n || 0, channel: channel?.n || 0 };
  return { ...out, profit: M.sub(revenue, goods, out.delivery, out.ads, out.refunds, out.channel), unitsWithoutCost: unknown, note: unknown ? `${unknown} sold units have no cost price, so the profit looks higher than it is` : "" };
}

async function customers(org, { from, to }) {
  const at = { $gte: new Date(from), $lt: new Date(to) };
  const [fresh, stages, churn, ltv, leads] = await Promise.all([Customer.countDocuments({ organizationId: org, createdAt: at, mergedInto: null }), Customer.aggregate([{ $match: { organizationId: org, mergedInto: null } }, { $group: { _id: "$stage", n: { $sum: 1 } } }]), Customer.aggregate([{ $match: { organizationId: org, mergedInto: null, orderCount: { $gt: 0 } } }, { $group: { _id: "$churnRisk", n: { $sum: 1 } } }]), Customer.aggregate([{ $match: { organizationId: org, mergedInto: null, orderCount: { $gt: 0 } } }, { $group: { _id: null, ltv: { $avg: "$totalSpent" }, repeat: { $sum: { $cond: [{ $gt: ["$orderCount", 1] }, 1, 0] } }, n: { $sum: 1 } } }]), LeadSubmission.countDocuments({ organizationId: org, createdAt: at })]);
  return { new: fresh, leads, stages, churn, avgLtv: ltv[0] ? Math.round(ltv[0].ltv) : null, repeatRate: ltv[0] ? ratio(ltv[0].repeat * 100, ltv[0].n) : null };
}

const period = (days) => { const to = new Date(Date.now() + 1000); return { from: new Date(to - days * DAY), to }; };
async function compare(fn, org, { from, to, ...rest }) {
  const len = new Date(to) - new Date(from);
  const [now, before] = await Promise.all([fn(org, { from, to, ...rest }), fn(org, { from: new Date(new Date(from) - len), to: new Date(from), ...rest })]);
  return { now, before };
}

// Days that are far from the last 14 days' usual (mean ± 2.5 standard deviations): code, not AI
function anomalies(days, keys, { z = 2.5, min = 7 } = {}) {
  const out = [];
  if (days.length < min + 1) return out;
  const last = days[days.length - 1], hist = days.slice(-15, -1);
  for (const k of keys) {
    const v = hist.map((d) => Number(d[k]) || 0);
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
    const x = Number(last[k]) || 0;
    if (mean > 0 && sd > 0 && Math.abs(x - mean) > z * sd) out.push({ metric: k, day: last.key || last._id, value: x, usual: Math.round(mean * 100) / 100, change: Math.round(((x - mean) / mean) * 100) });
    else if (mean > 0 && x === 0 && v.every((n) => n > 0)) out.push({ metric: k, day: last.key || last._id, value: 0, usual: Math.round(mean * 100) / 100, change: -100 });
  }
  return out;
}

async function targets(org, values) {
  const rows = await KpiTarget.find({ organizationId: org }).lean();
  return rows.map((t) => { const v = values[t.metric]; return { ...t, value: v ?? null, reached: v == null ? null : t.direction === "down" ? v <= t.target : v >= t.target }; });
}

// Moving average with a weekday pattern; days of stock left; what to order (FR-COM-INV-03)
async function demand(org, productId, days = 60) {
  const timezone = await time.tzOf(org);
  const since = new Date(Date.now() - days * DAY);
  const rows = await Order.aggregate([{ $match: { organizationId: org, createdAt: { $gte: since }, status: { $in: GOOD }, ...(productId ? { "items.productId": productId } : {}) } }, { $unwind: "$items" }, ...(productId ? [{ $match: { "items.productId": productId } }] : []), { $group: { _id: { v: "$items.variantId", d: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone } } }, qty: { $sum: "$items.qty" }, productId: { $first: "$items.productId" }, name: { $first: "$items.name" }, variantName: { $first: "$items.variantName" } } }]);
  const by = new Map();
  for (const r of rows) { const x = by.get(r._id.v) || { variantId: r._id.v, productId: r.productId, name: r.name, variantName: r.variantName, days: {} }; x.days[r._id.d] = r.qty; by.set(r._id.v, x); }
  return [...by.values()].map((x) => ({ ...x, ...forecast(x.days, days) }));
}
function forecast(byDay, days = 60) {
  const series = Array.from({ length: days }, (_, i) => { const d = new Date(Date.now() - (days - 1 - i) * DAY); return { dow: d.getUTCDay(), q: byDay[ymd(d)] || 0 }; });
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x.q, 0) / a.length : 0);
  const recent = avg(series.slice(-14)), long = avg(series);
  const level = recent * 0.65 + long * 0.35;
  const season = [0, 1, 2, 3, 4, 5, 6].map((d) => (long ? avg(series.filter((s) => s.dow === d)) / long || 0 : 1));
  const next = Array.from({ length: 14 }, (_, i) => Math.max(0, level * (long ? 0.5 + 0.5 * season[(new Date().getUTCDay() + 1 + i) % 7] : 1)));
  return { perDay: Math.round(level * 100) / 100, next14: Math.round(next.reduce((a, b) => a + b, 0) * 10) / 10, method: "65% last 14 days + 35% last 60 days, half weekday pattern" };
}

const orgInfo = (org) => Organization.findById(org).select("name currency timezone").lean();
module.exports = { ENGAGEMENT_PARTS, ENGAGEMENT_PER, engagementOf, FORMULAS, withMetrics, ratio, paid, organic, byCreative, sales, attributed, profitability, customers, period, compare, anomalies, targets, demand, forecast, orgInfo, ymd };
