// A/B tests (SRS 7.11). Significance is calculated here; no winner without enough data (FR-MKT-EXP-03).
const { Experiment, Ad, AdSet, Campaign } = require("../models");
const { fail } = require("../lib/errors");
const metrics = require("./metrics2");
const { emit } = require("../platform/events");
const { runSystem, runTenant } = require("../lib/tenant");
const { notify } = require("../lib/notify");

// metric -> [successes, trials]: all are proportions, so a two-proportion z-test fits
const METRIC = { ctr: ["clicks", "impressions"], lead_rate: ["leads", "clicks"], purchase_rate: ["purchases", "clicks"], landing_rate: ["landingViews", "linkClicks"] };

const normalCdf = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989422804 * Math.exp((-z * z) / 2); const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return z > 0 ? 1 - p : p; };
function zTest(a, b) {
  if (!a.n || !b.n) return { z: 0, p: 1 };
  const p1 = a.x / a.n, p2 = b.x / b.n, pool = (a.x + b.x) / (a.n + b.n), se = Math.sqrt(pool * (1 - pool) * (1 / a.n + 1 / b.n));
  if (!se) return { z: 0, p: 1, p1, p2 };
  const z = (p1 - p2) / se;
  return { z: Math.round(z * 1000) / 1000, p: Math.round(2 * (1 - normalCdf(Math.abs(z))) * 10000) / 10000, p1, p2, lift: p2 ? Math.round(((p1 - p2) / p2) * 1000) / 10 : null };
}

async function measure(org, e) {
  const from = e.startAt || e.createdAt, to = e.endAt && e.endAt < new Date() ? e.endAt : new Date();
  const [sx, sn] = METRIC[e.metric] || METRIC.ctr;
  const out = [];
  for (const v of e.variants) {
    let m = { [sx]: Number(v.x) || 0, [sn]: Number(v.n) || 0, spend: Number(v.spend) || 0 };
    if (v.adId) {
      const ad = await Ad.findOne({ organizationId: org, _id: v.adId }).lean();
      const rows = ad?.metaId ? (await metrics.paid(org, { from, to, groupBy: "adId" })).filter((r) => r.key === ad.metaId) : [];
      m = rows[0] || { [sx]: 0, [sn]: 0, spend: 0 };
    }
    out.push({ ...v, x: m[sx] || 0, n: m[sn] || 0, spend: m.spend || 0, rate: metrics.ratio((m[sx] || 0) * 100, m[sn]) });
  }
  return out;
}

async function evaluate(org, id) {
  const e = await Experiment.findOne({ _id: id, organizationId: org });
  if (!e) throw fail(404, "Experiment not found");
  if ((e.variants || []).length < 2) throw fail(400, "Add at least two variants");
  const v = await measure(org, e);
  const sorted = [...v].sort((a, b) => (b.rate || 0) - (a.rate || 0));
  const [best, second] = sorted;
  const test = zTest({ x: best.x, n: best.n }, { x: second.x, n: second.n });
  const alpha = 0.05 / Math.max(1, v.length - 1); // more variants = stricter (Bonferroni)
  const enough = v.every((x) => x.n >= (e.minSample || 1000)) && best.x + second.x >= 20;
  const daysRun = e.startAt ? (Date.now() - e.startAt) / 86400e3 : 0;
  const limitations = [];
  if (!e.native) limitations.push("Internal comparison: people may have seen more than one variant");
  if (!enough) limitations.push(`Sample too small: every variant needs ${e.minSample} and at least 20 results`);
  if (daysRun < 3) limitations.push("Less than 3 days: weekdays are not covered");
  e.warnings = await warnings(org, e);
  limitations.push(...e.warnings);
  const others = e.warnings.some((w) => w.startsWith("Contamination"));
  const winner = enough && daysRun >= 3 && !others && test.p < alpha ? best.label : null;
  e.result = { variants: v, test: { ...test, alpha, method: "two-proportion z-test, two-sided, Bonferroni for more than two variants" }, winner, conclusion: winner ? `"${winner}" is better (p = ${test.p})` : "No winner: the difference is not reliable yet", at: new Date() };
  e.limitations = limitations;
  if (e.endAt && e.endAt < new Date() && e.status === "running") e.status = "finished";
  e.markModified("result");
  await e.save();
  return e.toObject();
}

// What can make a test worthless: people who see two variants, other tests on the same people, variants that differ in
// more than one thing (FR-MKT-EXP-02)
async function warnings(org, e) {
  const out = [];
  const adIds = e.variants.map((v) => v.adId).filter(Boolean);
  const ads = await Ad.find({ organizationId: org, _id: { $in: adIds } }).lean();
  const sets = await AdSet.find({ organizationId: org, _id: { $in: ads.map((a) => a.adSetId) } }).lean();
  const setOf = (v) => { const a = ads.find((x) => x._id === v.adId); return a && sets.find((s) => s._id === a.adSetId); };
  const used = e.variants.map(setOf).filter(Boolean);
  if (used.length > 1 && new Set(used.map((s) => s._id)).size < used.length && !e.native) out.push("Two variants run in the same ad set: Meta shows one of them more often, so the groups are not equal");
  const key = (s) => JSON.stringify([s.audience?.countries, s.audience?.cities, s.audience?.ageMin, s.audience?.ageMax, s.audience?.interests, s.audience?.customAudiences]);
  if (!e.native && used.length > 1 && new Set(used.map((s) => s._id)).size === used.length && new Set(used.map(key)).size < used.length) out.push("Audience overlap: the ad sets aim at the same people, who may see more than one variant (use Meta's own split test to keep them apart)");
  if (used.length > 1 && e.kind !== "audience" && new Set(used.map(key)).size > 1) out.push("The variants also differ in their audience: a difference may come from there");
  if (used.length > 1 && new Set(used.map((s) => JSON.stringify(s.placements?.list || []))).size > 1 && e.kind !== "placement") out.push("The variants also differ in their placements");
  if (used.length > 1) { const b = used.map((s) => Number(s.budget) || 0); if (Math.max(...b) > Math.min(...b) * 1.2) out.push("The budgets are not equal"); }
  // other running tests: the same ads, the same ad sets, or the same campaign at the same time
  const others = await Experiment.find({ organizationId: org, status: "running", _id: { $ne: e._id } }).lean();
  const end = (x) => (x.endAt ? +new Date(x.endAt) : Infinity), from = (x) => +new Date(x.startAt || x.createdAt || Date.now());
  for (const o of others) {
    if (from(o) > end(e) || from(e) > end(o)) continue;
    const theirs = await Ad.find({ organizationId: org, _id: { $in: (o.variants || []).map((v) => v.adId).filter(Boolean) } }).select("adSetId campaignId").lean();
    if (theirs.some((a) => adIds.includes(a._id))) out.push(`Contamination: "${o.name}" tests the same ads`);
    else if (theirs.some((a) => ads.some((m) => m.adSetId === a.adSetId))) out.push(`Contamination: "${o.name}" tests ads of the same ad set`);
    else if (theirs.some((a) => ads.some((m) => m.campaignId === a.campaignId))) out.push(`Overlap: "${o.name}" runs in the same campaign at the same time`);
  }
  if (e.startAt && e.endAt && (new Date(e.endAt) - new Date(e.startAt)) / 86400e3 < 7) out.push("Shorter than 7 days: not every weekday is covered");
  return out;
}

// Meta keeps the groups apart: every variant is an ad set of its own
async function startNative(org, e) {
  const meta = require("./adsMeta"), adsService = require("./ads");
  const cells = [];
  let campaign = null;
  for (const v of e.variants) {
    const a = v.adId && (await Ad.findOne({ organizationId: org, _id: v.adId }).lean());
    const s = a && (await AdSet.findOne({ organizationId: org, _id: a.adSetId }).lean());
    if (!s?.metaId) throw fail(400, `"${v.label}": choose an ad whose ad set is at Meta`);
    const c = await Campaign.findOne({ organizationId: org, _id: s.campaignId }).lean();
    if (campaign && c.adAccountId !== campaign.adAccountId) throw fail(400, "All variants must be in the same ad account");
    campaign = c;
    cells.push({ label: v.label, adSetMetaId: s.metaId });
  }
  if (new Set(cells.map((c) => c.adSetMetaId)).size !== cells.length) throw fail(400, "A Meta split test needs one ad set per variant");
  const account = await adsService.accountOf(org, campaign.adAccountId);
  adsService.usable(account);
  const r = await meta.createSplit(org, account, await adsService.tokenFor(org, account), { name: e.name, hypothesis: e.hypothesis, startAt: e.startAt, endAt: e.endAt, cells });
  e.metaStudyId = r.id;
}

async function start(org, id) {
  const e = await Experiment.findOne({ _id: id, organizationId: org });
  if (!e) throw fail(404, "Experiment not found");
  if (!String(e.hypothesis).trim()) throw fail(400, "Write the hypothesis first");
  if ((e.variants || []).length < 2) throw fail(400, "Add at least two variants");
  if (e.status === "running") throw fail(409, "It is already running");
  if (e.native && !e.metaStudyId) await startNative(org, e);
  e.warnings = await warnings(org, e);
  Object.assign(e, { status: "running", startAt: e.startAt || new Date() });
  await e.save();
  return e.toObject();
}

async function checkDue() {
  for (const e of await runSystem(() => Experiment.find({ status: "running" }).lean())) await runTenant(e.organizationId, async () => {
    const r = await evaluate(e.organizationId, e._id);
    if (r.status === "finished" || r.result?.winner) { await emit(e.organizationId, "experiment.ready", { experimentId: e._id, name: e.name, winner: r.result.winner }, { id: `exp:${e._id}:${r.result.winner || "end"}` }); await notify(e.organizationId, `A/B test: ${e.name}`, r.result.conclusion, "experiments"); }
  }).catch((err) => console.warn("experiment:", err.message));
}

module.exports = { METRIC, zTest, normalCdf, measure, evaluate, warnings, start, checkDue };
