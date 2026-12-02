// Demo data of the Super Admin portal (part of npm run seed:demo): a Super Admin login, eleven customers in every
// state, their Pages, payments (paid, waiting, rejected, refunded), invoices, AI usage, credits, alerts and audit rows.
// - Running it again is safe: fixed ids; what you changed stays (a customer with your own payment keeps its dates).
// - npm run seed:demo -- --clear-admin   takes these customers out again (the audit log stays).
// - The login is a Super Admin only when its email is in SUPER_ADMIN_EMAILS and SANDBOX_MODE=on (services/account.js).
const crypto = require("crypto");
const M = require("../src/models");
const { SUPER_ADMIN_EMAILS } = require("../src/config");
const { runSystem } = require("../src/lib/tenant");
const { hashPassword, encrypt } = require("../src/lib/crypto");
const credits = require("../src/ai/credits");
const settings = require("../src/services/platformSettings");
const alerts = require("../src/services/platformAlerts");
const { addMonths, createInvoice } = require("../src/services/subscriptions");
const taxonomy = require("../src/services/taxonomy");
const { runTenant } = require("../src/lib/tenant");

const ADMIN = "superadmin@demo.marketingflow.local";
const DAY = 86400e3;
const ago = (d) => new Date(Date.now() - d * DAY);
const hash = (k) => crypto.createHash("sha1").update(`mf-demo:admin:${k}`).digest("hex").slice(0, 24);
const BY = "Platform Admin";

// key, business, owner, plan, joined (days ago), ends in (days; null = no end), paid months [days ago, months], more
const SHOPS = [
  ["gadget", "Dhaka Gadget Hub", "Arif Rahman", "pro", 160, 30, [[158, 1], [128, 1], [98, 1], [68, 1], [38, 1], [0.1, 1]], { pages: ["Dhaka Gadget Hub", "Gadget Hub Outlet"], ig: 1 }],
  ["organic", "Sylhet Organic Foods", "Sadia Chowdhury", "basic", 95, 5, [[85, 1], [55, 1], [25, 1]], { pages: ["Sylhet Organic Foods"] }],
  ["fish", "Khulna Fish Market", "Kamal Uddin", "basic", 64, 1, [[59, 1], [29, 1]], { pages: ["Khulna Fish Market"] }],
  ["auto", "Chattogram Auto Parts", "Imran Hossain", "pro", 130, 48, [[128, 3], [42, 3]], { pages: ["Chattogram Auto Parts"], broken: "Token Expired" }],
  ["beauty", "Uttara Beauty Bar", "Tania Sultana", "agency", 150, 16, [[134, 1], [104, 1], [74, 1], [44, 1], [14, 1]], { pages: ["Uttara Beauty Bar", "Beauty Bar Academy", "Beauty Bar Dhanmondi"], ig: 2, sub: { customPrice: 10000, discountPercent: 5, notes: "Founding customer: own price agreed" } }],
  ["handloom", "Barishal Handloom", "Rokeya Begum", "trial", 5, 9, [], { pages: ["Barishal Handloom"] }],
  ["mango", "Rajshahi Mango House", "Delwar Hossain", "trial", 11, 3, [], { pages: ["Rajshahi Mango House"] }],
  ["furniture", "Rangpur Furniture", "Habibur Rahman", "trial", 2, 12, [], {}],
  ["khadi", "Comilla Khadi Store", "Moushumi Saha", "basic", 93, -1, [[91, 1], [61, 1], [31, 1]], { pages: ["Comilla Khadi Store"] }],
  ["books", "Mymensingh Book Corner", "Anik Roy", "basic", 110, -24, [[84, 1], [54, 1]], { pages: ["Mymensingh Book Corner"], broken: "Permission Missing" }],
  ["doi", "Bogura Doi Ghar", "Selim Reza", "pro", 120, 14, [[76, 1], [46, 1], [16, 1]], { pages: ["Bogura Doi Ghar"], suspended: "Chargeback on the last card payment" }],
];
const METHOD = ["bKash", "Nagad", "Bank transfer", "SSLCommerz", "Rocket"];

let made = 0;
async function put(model, key, doc, at = null) {
  const _id = hash(`${model.modelName}:${key}`);
  if (await model.exists({ _id })) return _id;
  await model.create({ _id, ...doc });
  made++;
  if (at) await model.collection.updateOne({ _id }, { $set: { createdAt: at, updatedAt: at } }); // behind Mongoose: the audit log can't be changed
  return _id;
}
const audit = (key, org, action, summary, at, more = {}) => put(M.AuditLog, key, { organizationId: org, action, entity: action.split(".")[0], summary, actorName: BY, actorType: "user", ...more }, at);

async function people(password) {
  const passwordHash = await hashPassword(password);
  const org = hash("platform-org");
  if (!(await M.Organization.exists({ _id: org }))) { await M.Organization.create({ _id: org, name: "MarketingFlow Platform", plan: "agency", onboarded: true, phone: "01711000999" }); made++; }
  const taken = await M.User.findOne({ email: ADMIN }).lean();
  if (taken && taken.organizationId !== org) throw new Error(`${ADMIN} belongs to another workspace`);
  if (taken) await M.User.updateOne({ _id: taken._id }, { $set: { passwordHash, failedLogins: 0, lockedUntil: null } });
  else { await M.User.create({ _id: hash("User:superadmin"), organizationId: org, name: BY, email: ADMIN, passwordHash }); made++; }
  await credits.subscription(org);
  if (!(await M.Brand.exists({ organizationId: org }))) await runTenant(org, () => taxonomy.startingData(org, "MarketingFlow Platform", ""));
  return passwordHash;
}

async function shop([key, name, owner, plan, joined, ends, paid, more], n, passwordHash) {
  const org = hash(`org:${key}`), email = `${key}@demo.marketingflow.local`, P = await M.Plan.findOne({ key: plan }).lean();
  const end = new Date(Date.now() + ends * DAY);
  const fresh = !(await M.Organization.exists({ _id: org }));
  if (fresh) {
    await M.Organization.create({ _id: org, name, phone: `0171${String(2000100 + n * 37).slice(0, 7)}`, plan, onboarded: true });
    await M.Organization.collection.updateOne({ _id: org }, { $set: { createdAt: ago(joined) } });
    made++;
  }
  // the dates stay useful on every run, until you worked with this customer yourself
  const own = await M.SubscriptionPayment.exists({ organizationId: org, status: { $in: ["paid", "refunded"] }, verifiedBy: { $nin: [BY, ""] } });
  const touched = await M.AuditLog.exists({ organizationId: org, action: /^(customer|subscription|payment|credits)\./, requestId: { $ne: "" } });
  if (fresh || (!own && !touched)) {
    await M.Organization.updateOne({ _id: org }, { $set: { expiresAt: end, suspended: !!more.suspended, suspendReason: more.suspended || "", graceDays: null, plan } });
    await credits.subscription(org);
    await M.Subscription.updateOne({ organizationId: org }, { $set: { planKey: plan, status: plan === "trial" ? "trial" : "active", startedAt: ago(joined), renewsAt: end, ...(more.sub || {}) } });
  }
  if (!(await M.User.exists({ email }))) { await M.User.create({ _id: hash(`User:${key}`), organizationId: org, name: owner, email, passwordHash, lastLoginAt: ago(n % 4) }); made++; }

  for (const [i, pname] of (more.pages || []).entries()) {
    const accountId = `demo-${key}-${i + 1}`, broken = i === 0 && more.broken;
    await put(M.SocialAccount, accountId, { organizationId: org, platform: "Facebook", accountId, accountName: pname, accessToken: encrypt("demo"), status: broken === "Token Expired" ? "needs_reconnect" : "active", statusNote: broken ? "The owner has to connect Facebook again" : null, health: broken || "Connected", lastError: broken ? broken : "", webhooksOn: !broken, lastWebhookAt: broken ? ago(9) : ago(0.1 + i / 10), lastSyncAt: ago(0.2), connectedBy: owner, category: "Shopping & retail", scopes: ["pages_messaging", "pages_manage_posts"] }, ago(joined - 1));
    if (i < (more.ig || 0)) await put(M.SocialAccount, `${accountId}-ig`, { organizationId: org, platform: "Instagram", accountId: `${accountId}-ig`, pageId: accountId, accountName: `@${pname.toLowerCase().replace(/\W+/g, "")}`, accessToken: encrypt("demo"), status: "active", health: "Connected", webhooksOn: true, lastWebhookAt: ago(0.3), lastSyncAt: ago(0.2), connectedBy: owner }, ago(joined - 1));
  }

  const price = (more.sub?.customPrice ?? P.price) || 0;
  for (const [i, [days, months]] of paid.entries()) {
    const at = ago(days), gross = price * months, discount = Math.round(gross * (more.sub?.discountPercent || 0)) / 100, amount = gross - discount;
    const pid = hash(`SubscriptionPayment:${key}:${i}`), span = { periodStart: at, periodEnd: addMonths(at, months) };
    const num = String((n + 1) * 100 + i).padStart(6, "0"), method = METHOD[(n + i) % METHOD.length];
    const invoiceId = await put(M.SubscriptionInvoice, `${key}:${i}`, { organizationId: org, number: `INV-DEMO-${num}`, customerName: name, planKey: plan, months, amount, discount, status: "paid", dueAt: at, paidAt: at, method, paymentId: pid, ...span }, at);
    await put(M.SubscriptionPayment, `${key}:${i}`, { organizationId: org, customerName: name, planKey: plan, months, amount, expected: amount, discount, method, reference: `${method === "Bank transfer" ? "BNK" : "TRX"}${hash(`${key}${i}`).slice(0, 8).toUpperCase()}`, status: "paid", source: i % 3 ? "admin" : "customer", invoiceId, receiptNumber: `RCT-DEMO-${num}`, paidAt: at, creditsGiven: (P.limits?.credits || 0) * months, recordedBy: BY, verifiedBy: BY, verifiedAt: at, ...span }, at);
    await put(M.CreditLedger, `${key}:${i}`, { organizationId: org, kind: "grant", amount: (P.limits?.credits || 0) * months, balance: P.limits?.credits || 0, note: `Plan ${P.name} × ${months}` }, at);
    await audit(`pay:${key}:${i}`, org, "payment.verified", `${name}: BDT ${amount}, RCT-DEMO-${num}`, at, { entityId: pid });
  }

  // this month's AI: free rules and self-hosted only (no paid AI by default, AI-00)
  const month = new Date().toISOString().slice(0, 7);
  for (let i = 0; i < 8 + ((n * 5) % 17); i++) {
    const rules = i % 3 === 0, hit = !rules && i % 5 === 0;
    await put(M.AiUsageRecord, `${key}:${month}:${i}`, { organizationId: org, task: ["support.reply", "content.caption", "lead.score", "campaign.analysis"][(i + n) % 4], providerKey: rules ? "" : "ollama", model: rules ? "" : "qwen2.5:3b", costType: rules ? "rules" : "self_hosted", inputTokens: rules ? 0 : 380 + n * 31 + i * 17, outputTokens: rules ? 0 : 90 + i * 9, ms: rules ? 4 : 2100 + i * 130, cache: rules ? "none" : hit ? "hit" : "miss", success: i !== 11, credits: rules || i === 11 ? 0 : 1 + (i % 3), estimatedCost: rules ? 0 : 0.04 + i / 200, month }, ago(i / 14));
  }
  await audit(`new:${key}`, org, "customer.created", `${name} (${plan})`, ago(joined), { entityId: org });
  if (more.suspended) await audit(`suspend:${key}`, org, "customer.suspended", `${name}: ${more.suspended}`, ago(4), { entityId: org, after: { suspended: true } });
  return org;
}

async function seed(password) {
  made = 0;
  await runSystem(async () => {
    const pw = await people(password), ids = {};
    for (const [n, s] of SHOPS.entries()) ids[s[0]] = await shop(s, n, pw);
    const pay = (k, key, doc, at) => put(M.SubscriptionPayment, k, { organizationId: ids[key], customerName: SHOPS.find((s) => s[0] === key)[1], months: 1, currency: "BDT", ...doc }, at);
    // waiting for verification: a renewal in grace, one with the wrong amount, a trial that wants Pro
    await pay("w1", "khadi", { planKey: "basic", amount: 1500, expected: 1500, method: "bKash", reference: "9K7DEMO31A", source: "customer", recordedBy: "Moushumi Saha" }, ago(0.2));
    await pay("w2", "fish", { planKey: "basic", months: 3, amount: 4000, expected: 4500, method: "Nagad", reference: "NGDEMO7712", source: "customer", recordedBy: "Kamal Uddin", note: "3 months please" }, ago(0.9));
    await pay("w3", "mango", { planKey: "pro", amount: 4500, expected: 4500, method: "Bank transfer", reference: "BNKDEMO2041", source: "customer", recordedBy: "Delwar Hossain" }, ago(1.4));
    await pay("f1", "books", { planKey: "basic", amount: 1500, expected: 1500, method: "Rocket", reference: "RKDEMO0090", status: "failed", source: "customer", recordedBy: "Anik Roy", verifiedBy: BY, verifiedAt: ago(19), note: "No such transaction on the statement" }, ago(20));
    const inv = await put(M.SubscriptionInvoice, "refund", { organizationId: ids.doi, number: "INV-DEMO-009001", customerName: "Bogura Doi Ghar", planKey: "pro", amount: 4500, status: "void", dueAt: ago(18), method: "SSLCommerz" }, ago(18));
    await pay("r1", "doi", { planKey: "pro", amount: 4500, expected: 4500, method: "SSLCommerz", reference: "SSLDEMO5512", status: "refunded", source: "gateway", invoiceId: inv, receiptNumber: "RCT-DEMO-009001", paidAt: ago(18), recordedBy: BY, verifiedBy: BY, verifiedAt: ago(18), refundedAt: ago(5), refundedBy: BY, note: "Charged twice" }, ago(18));
    await audit("refund", ids.doi, "payment.refunded", "Bogura Doi Ghar: BDT 4500, Charged twice", ago(5));
    for (const [key, plan] of [["organic", "basic"], ["fish", "basic"]]) if (!(await M.SubscriptionInvoice.exists({ organizationId: ids[key], status: "due" }))) { await createInvoice(ids[key], plan, 1); made++; }
    await put(M.SubscriptionInvoice, "overdue", { organizationId: ids.books, number: "INV-DEMO-009002", customerName: "Mymensingh Book Corner", planKey: "basic", amount: 1500, status: "due", dueAt: ago(22) }, ago(29));
    // platform log
    for (const [k, action, summary, d, after] of [["plan", "plan.changed", "Pro", 33, { price: 4500 }], ["set", "settings.changed", "graceDays", 30, { graceDays: 3 }], ["route", "ai.route", "support.reply", 12, null], ["type", "taxonomy.fields", "fashion_clothing: 9 fields", 9, null], ["ann", "announcement.sent", "11 customers (all): Victory Day offer", 1, null], ["bench", "ai.benchmark", "qwen2.5:3b, 132 requests", 15, null]]) await audit(`platform:${k}`, "platform", action, summary, ago(d), { after });
    // what is printed on invoices, unless you wrote your own
    const s = await settings.load(), set = {};
    if (!s.sellerAddress) set.sellerAddress = "House 12, Road 5, Mirpur 10, Dhaka 1216";
    if (!s.sellerEmail) set.sellerEmail = "billing@demo.marketingflow.local";
    if (!s.payTo) set.payTo = "bKash / Nagad (merchant): 01711-000999\nBank: Demo Bank, Mirpur Branch, A/C 0000-DEMO\nWrite your business name as the reference.";
    if (Object.keys(set).length) await settings.save(set);
    await put(M.PlatformAlert, "note", { key: "demo:maintenance", kind: "note", severity: "info", title: "Planned maintenance on Friday 02:00–03:00", message: "Queues pause for a few minutes; nothing is lost", status: "acknowledged", read: true, auto: false }, ago(2));
  });
  const r = await alerts.run();
  console.log(`\nSuper Admin portal: ${made} new records, ${SHOPS.length} demo customers, ${r.open ?? 0} open alerts`);
  return SUPER_ADMIN_EMAILS.includes(ADMIN);
}

async function clear() {
  let n = 0;
  await runSystem(async () => {
    const orgs = [...SHOPS.map((s) => hash(`org:${s[0]}`)), hash("platform-org")];
    const users = await M.User.find({ organizationId: { $in: orgs } }).select("_id").lean();
    await M.Session.deleteMany({ userId: { $in: users.map((u) => u._id) } });
    await M.MfaFactor.deleteMany({ userId: { $in: users.map((u) => u._id) } });
    for (const [name, m] of Object.entries(M)) if (name !== "AuditLog" && m.schema?.path("organizationId")) n += (await m.deleteMany({ organizationId: { $in: orgs } })).deletedCount;
    n += (await M.Organization.deleteMany({ _id: { $in: orgs } })).deletedCount + (await M.PlatformAlert.deleteMany({ $or: [{ orgId: { $in: orgs } }, { key: /^demo:/ }] })).deletedCount;
  });
  console.log(`Removed ${n} demo records of the Super Admin portal`);
}

module.exports = { seed, clear, ADMIN };
