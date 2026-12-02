// AI credits (SRS FR-SHR-01): held when a job starts, taken only when it worked, given back when it failed.
const { Subscription, CreditLedger, CreditReservation, Plan, Organization } = require("../models");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");

const PLANS = [
  { key: "trial", name: "Trial", price: 0, limits: { credits: 300, users: 2, pages: 1, aiPerMinute: 20, aiPerDay: 400, branches: 1 }, features: ["marketing", "commerce"] },
  { key: "basic", name: "Basic", price: 1500, limits: { credits: 2000, users: 5, pages: 3, aiPerMinute: 40, aiPerDay: 2000, branches: 2 }, features: ["marketing", "commerce", "ads"] },
  { key: "pro", name: "Pro", price: 4500, limits: { credits: 8000, users: 20, pages: 10, aiPerMinute: 90, aiPerDay: 8000, branches: 10 }, features: ["marketing", "commerce", "ads", "experiments", "competitors", "api"] },
  { key: "agency", name: "Agency", price: 12000, limits: { credits: 25000, users: 60, pages: 50, aiPerMinute: 180, aiPerDay: 25000, branches: 50, clients: 30 }, features: ["marketing", "commerce", "ads", "experiments", "competitors", "agency", "white_label", "api"] },
];
async function seedPlans() { for (const p of PLANS) await runSystem(() => Plan.updateOne({ key: p.key }, { $setOnInsert: p }, { upsert: true })); }

async function planOf(org) {
  return runSystem(async () => {
    const o = await Organization.findById(org).select("plan limits").lean();
    const plan = (await Plan.findOne({ key: o?.plan || "trial" }).lean()) || PLANS[0];
    return o?.limits ? { ...plan, limits: { ...plan.limits, ...o.limits } } : plan; // agreed with this customer
  });
}

async function subscription(org) {
  return runSystem(async () => {
    const found = await Subscription.findOne({ organizationId: org }).lean();
    if (found) return found;
    const plan = await planOf(org);
    return Subscription.findOneAndUpdate({ organizationId: org, single: "one" }, { $setOnInsert: { planKey: plan.key, startedAt: new Date(), renewsAt: new Date(Date.now() + 30 * 86400e3), credits: plan.limits.credits } }, { upsert: true, new: true }).lean();
  });
}

async function reserve(org, amount, task) {
  if (!amount) return null;
  await subscription(org);
  return runSystem(async () => {
    const ok = await Subscription.findOneAndUpdate({ organizationId: org, $expr: { $gte: [{ $subtract: ["$credits", "$reserved"] }, amount] } }, { $inc: { reserved: amount } }, { new: true }).lean();
    if (!ok) throw fail(402, "Your AI credits are used up. Upgrade your plan or wait for the renewal.", "NO_CREDITS");
    const r = await CreditReservation.create({ organizationId: org, amount, task, expiresAt: new Date(Date.now() + 10 * 60e3) });
    return r._id;
  });
}

async function finish(org, reservationId, success, refId = null) {
  if (!reservationId) return 0;
  return runSystem(async () => {
    // only the first call can close a reservation
    const r = await CreditReservation.findOneAndUpdate({ _id: reservationId, organizationId: org, status: "held" }, { status: success ? "committed" : "released" }).lean();
    if (!r) return 0;
    const s = await Subscription.findOneAndUpdate({ organizationId: org }, { $inc: { reserved: -r.amount, ...(success ? { credits: -r.amount } : {}) } }, { new: true }).lean();
    if (success) await CreditLedger.create({ organizationId: org, kind: "use", amount: -r.amount, balance: s?.credits ?? 0, task: r.task, refId });
    return success ? r.amount : 0;
  });
}
const commit = (org, id, refId) => finish(org, id, true, refId);
const release = (org, id) => finish(org, id, false);

// A process that died mid-request leaves a held reservation: give it back after 10 minutes
async function sweep() {
  const old = await runSystem(() => CreditReservation.find({ status: "held", expiresAt: { $lt: new Date() } }).limit(500).lean());
  for (const r of old) await release(r.organizationId, r._id);
  return old.length;
}

async function grant(org, amount, note) {
  await subscription(org);
  const s = await runSystem(() => Subscription.findOneAndUpdate({ organizationId: org }, { $inc: { credits: amount } }, { new: true }).lean());
  await runSystem(() => CreditLedger.create({ organizationId: org, kind: "grant", amount, balance: s.credits, note }));
  return s;
}

// The renewal date: free plans get their credits again, paid plans get the next invoice (3 days before), cancelled ones end
async function renewDue(now = new Date()) {
  const { SubscriptionInvoice } = require("../models");
  const { notify } = require("../lib/notify");
  const subs = await runSystem(() => Subscription.find({ renewsAt: { $ne: null, $lt: new Date(+now + 3 * 86400e3) } }).limit(500).lean());
  let n = 0;
  for (const s of subs) n += await runSystem(async () => {
    const org = s.organizationId, plan = await planOf(org);
    const invoiced = plan.price > 0 && plan.key === s.planKey; // a plan the Super Admin gave by hand is renewed without an invoice
    if (s.renewsAt > now && (!invoiced || s.cancelAtEnd)) return 0;
    if (invoiced && !s.cancelAtEnd) {
      if (await SubscriptionInvoice.exists({ organizationId: org, $or: [{ status: "due" }, { createdAt: { $gte: new Date(+s.renewsAt - 10 * 86400e3) } }] })) return 0;
      const i = await require("../services/subscriptions").createInvoice(org, plan.key, 1, { dueAt: s.renewsAt });
      await notify(org, `Invoice ${i.number}: plan ${plan.name}`, `${i.amount} is due on ${new Date(s.renewsAt).toISOString().slice(0, 10)}`, "billing");
      return 1;
    }
    const next = s.cancelAtEnd ? (await Plan.findOne({ key: "trial" }).lean()) || PLANS[0] : plan;
    const credits = Math.max(s.credits, next.limits?.credits || 0); // granted extras are not taken away
    const done = await Subscription.updateOne({ _id: s._id, organizationId: org, renewsAt: s.renewsAt }, { ...(s.cancelAtEnd ? { planKey: next.key } : {}), credits, cancelAtEnd: false, renewsAt: new Date(+now + 30 * 86400e3) });
    if (!done.modifiedCount) return 0; // another worker did it
    if (s.cancelAtEnd) await Organization.updateOne({ _id: org }, { plan: next.key });
    if (credits !== s.credits) await CreditLedger.create({ organizationId: org, kind: "renewal", amount: credits - s.credits, balance: credits, note: `Plan ${next.name}` });
    return 1;
  }).catch((e) => { console.warn("renewal:", e.message); return 0; });
  return n;
}

module.exports = { renewDue, PLANS, seedPlans, planOf, subscription, reserve, commit, release, sweep, grant };
