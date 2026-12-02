// What the Super Admin has to look at: subscriptions that end, payments to verify, broken Pages, AI cost, failed jobs.
// run() makes each alert once (key) and closes it when the reason is gone. It also reminds the customers themselves.
const M = require("../models");
const { runSystem } = require("../lib/tenant");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const S = require("./subscriptions");
const settings = require("./platformSettings");
const registry = require("../ai/registry");
const { withLock } = require("../platform/queue");

const day = (d) => new Date(d).toISOString().slice(0, 10);

// Money of the AI in a month: used by the cost page too (AI-COST-03)
async function aiAlerts(month = new Date().toISOString().slice(0, 7)) {
  return runSystem(async () => {
    const [byOrg, types, orgs, plans] = await Promise.all([
      M.AiUsageRecord.aggregate([{ $match: { month } }, { $group: { _id: "$organizationId", credits: { $sum: "$credits" }, paid: { $sum: "$actualCost" } } }]),
      M.AiUsageRecord.aggregate([{ $match: { month, costType: "self_hosted" } }, { $group: { _id: null, n: { $sum: 1 }, cost: { $sum: "$estimatedCost" } } }]),
      M.Organization.find().select("name plan limits").lean(), M.Plan.find().lean(),
    ]);
    const out = [], paid = byOrg.reduce((n, x) => n + x.paid, 0);
    if (paid > 0) out.push({ key: `ai-paid:${month}`, kind: "ai_paid", severity: "critical", title: `Paid AI expense is ${Math.round(paid * 100) / 100}`, message: `Month ${month}. Paid AI is off by default: check the authorisations.`, view: "admin-usage?tab=paid" });
    const target = settings.current().aiTargetCost || Number(process.env.AI_TARGET_COST_PER_REQUEST) || 0.5, s = types[0];
    if (s?.n > 0 && s.cost / s.n > target) out.push({ key: `ai-cost:${month}`, kind: "ai_cost", severity: "warning", title: `Self-hosted cost per request ${Math.round((s.cost / s.n) * 1000) / 1000} is above ${target}`, message: `Month ${month}`, view: "admin-usage" });
    for (const t of byOrg) {
      const o = orgs.find((x) => x._id === t._id), limit = o?.limits?.credits ?? plans.find((p) => p.key === (o?.plan || "trial"))?.limits?.credits ?? 0;
      if (o && t.credits > limit) out.push({ key: `fair:${t._id}:${month}`, kind: "fair_use", severity: "warning", orgId: t._id, title: `${o.name} is over its fair use (${t.credits} of ${limit})`, message: `Month ${month}`, view: `admin-customer?id=${t._id}`, credits: t.credits, limit });
    }
    return out;
  });
}

// Everything that is true right now
async function wanted(now = new Date()) {
  const list = (await S.customers()).filter((c) => c.kind === "customer"), s = settings.current(), out = [];
  for (const c of list) {
    const who = { orgId: c._id, view: `admin-customer?id=${c._id}` };
    if (["trial", "active"].includes(c.state) && c.daysLeft != null) {
      const step = S.reminderFor(c.daysLeft, s.reminderDays);
      if (step != null) out.push({ ...who, key: `expiring:${c._id}:${day(c.expiresAt)}:${step}`, kind: "expiring", severity: step <= 1 ? "critical" : "warning", title: `${c.name}: the ${c.planName} plan ends in ${c.daysLeft} day${c.daysLeft === 1 ? "" : "s"}`, message: `Ends on ${day(c.expiresAt)}`, tell: ["Your plan ends soon", `${c.planName} ends on ${day(c.expiresAt)}. Renew it on the Billing page.`] });
    }
    if (c.state === "grace") out.push({ ...who, key: `grace:${c._id}:${day(c.expiresAt)}`, kind: "payment_due", severity: "critical", title: `${c.name}: payment due`, message: `The plan ended on ${day(c.expiresAt)}; the grace period ends on ${day(c.graceEndsAt)}`, tell: ["Payment due", `Your plan ended on ${day(c.expiresAt)}. Everything still works until ${day(c.graceEndsAt)}.`] });
    if (c.state === "expired") out.push({ ...who, key: `expired:${c._id}:${day(c.expiresAt)}`, kind: "expired", severity: "warning", title: `${c.name}: the subscription has expired`, message: `Ended on ${day(c.expiresAt)}`, tell: ["Your plan has ended", "The AI no longer answers your customers. Renew the plan to continue."] });
    if (c.subscription && c.state !== "expired" && c.state !== "suspended") {
      const left = c.subscription.credits - c.subscription.reserved;
      if (left <= 0) out.push({ ...who, key: `credits:${c._id}:${day(c.subscription.renewsAt || now)}`, kind: "credits", severity: "warning", title: `${c.name}: no AI credits left`, message: "Their AI stops until the renewal or until you give credits" });
    }
  }
  // the daily backup: failed, or none for more than a day and a half
  const b = (await M.Setting.findById("backup").lean())?.value;
  if (b && (!b.ok || now - new Date(b.at) > 36 * 3600e3)) out.push({ key: `backup:${day(b.at)}:${b.ok}`, kind: "backup", severity: "critical", title: b.ok ? `The last backup is from ${day(b.at)}` : "The backup failed", message: "Look at docker logs mf2-backup", view: "admin-health" });
  for (const p of await M.SubscriptionPayment.find({ status: "pending" }).lean()) out.push({ key: `payment:${p._id}`, kind: "payment", severity: "warning", orgId: p.organizationId, title: `${p.customerName}: ${p.currency} ${p.amount} is waiting for verification`, message: `${p.method} ${p.reference}`.trim(), view: "admin-payments?status=pending" });
  for (const a of await M.SocialAccount.find({ platform: { $in: ["Facebook", "Instagram"] }, $or: [{ status: { $ne: "active" } }, { health: { $nin: ["Connected", "Rate Limited", ""] } }] }).lean()) out.push({ key: `page:${a._id}:${a.health}`, kind: "page", severity: "warning", orgId: a.organizationId, title: `${a.accountName} (${a.platform}): ${a.health === "Connected" ? "needs a reconnect" : a.health}`, message: a.lastError || a.statusNote || "", view: "admin-pages" });
  out.push(...(await aiAlerts()));
  for (const a of await M.PaidApiAuthorisation.find({ revokedAt: null, expiresAt: { $gt: now } }).lean()) out.push({ key: `paid-auth:${a._id}`, kind: "paid_auth", severity: "critical", title: `Paid AI is authorised: ${a.providerKey}`, message: `${a.reason} (cap ${a.monthlyCap}, until ${day(a.expiresAt)})`, view: "admin-usage?tab=paid" });
  const dead = await M.DeadLetter.countDocuments({ status: "open" });
  if (dead) out.push({ key: "dead-letters", kind: "jobs", severity: "warning", title: `${dead} failed job${dead === 1 ? "" : "s"} need a look`, message: "Dead letters that nobody handled yet", view: "admin-settings?tab=health" });
  const health = registry.snapshot();
  for (const p of await M.AiProvider.find({ enabled: true, paid: false }).lean()) if (health.providers[p.key] && !health.providers[p.key].ok) out.push({ key: `provider:${p.key}`, kind: "provider", severity: "critical", title: `AI server ${p.key} does not answer`, message: "Rule-based and template answers are used meanwhile", view: "admin-usage?tab=models" });
  return out;
}

async function run() {
  return (await withLock("platform-alerts", 60000, () => runSystem(async () => {
    const now = new Date(), list = await wanted(now), keys = list.map((x) => x.key);
    let created = 0;
    const critical = [];
    for (const { tell, credits: _c, limit: _l, ...a } of list) {
      const old = await M.PlatformAlert.findOne({ key: a.key }).lean();
      if (old) { // came back after it was gone; an alert a person closed stays closed
        await M.PlatformAlert.updateOne({ key: a.key }, { title: a.title, message: a.message, ...(old.status === "resolved" && old.resolvedBy === "system" ? { status: "open", read: false, resolvedAt: null, resolvedBy: "" } : {}) });
        continue;
      }
      const made = await M.PlatformAlert.create(a).then(() => true, (e) => { if (e.code === 11000) return false; throw e; });
      if (!made) continue;
      created++;
      if (a.severity === "critical") critical.push(a.title);
      if (tell && a.orgId) await notify(a.orgId, tell[0], tell[1], "billing");
    }
    const closed = (await M.PlatformAlert.updateMany({ auto: true, status: { $ne: "resolved" }, key: { $nin: keys } }, { status: "resolved", resolvedAt: now, resolvedBy: "system" })).modifiedCount;
    // the Super Admins hear about the critical ones in their own workspace (bell, email, phone)
    if (critical.length) for (const org of new Set(await S.platformOrgs())) await notify(org, `Platform: ${critical.length} critical alert${critical.length === 1 ? "" : "s"}`, critical.slice(0, 3).join(" · "), "admin-alerts");
    return { created, closed, open: await M.PlatformAlert.countDocuments({ status: "open" }) };
  }))) || { created: 0, closed: 0, busy: true };
}

// A message to many customers: audience = all | trial | paying | expired
async function announce({ title, message, audience = "all" }) {
  const head = String(title || "").trim().slice(0, 120), text = String(message || "").trim().slice(0, 300);
  if (head.length < 2) throw fail(400, "Write a title");
  const want = { all: () => true, trial: (c) => c.state === "trial", paying: (c) => c.state === "active", expired: (c) => ["grace", "expired"].includes(c.state) }[audience];
  if (!want) throw fail(400, "Choose who gets it");
  const to = (await S.customers()).filter((c) => c.kind === "customer" && want(c));
  for (const c of to) await runSystem(() => notify(c._id, head, text, "billing"));
  return { sent: to.length };
}

module.exports = { aiAlerts, wanted, run, announce };
