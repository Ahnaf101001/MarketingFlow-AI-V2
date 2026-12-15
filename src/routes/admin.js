// Super Admin: create and manage customer accounts, and watch every connected Facebook Page and Instagram account.
// Only emails in SUPER_ADMIN_EMAILS (.env) can use these routes (see server.js).
//
//   GET    /api/admin/customers               all shops with their numbers
//   POST   /api/admin/customers               create a shop + owner, returns an invite link
//   PUT    /api/admin/customers/:org          plan, end date, suspend / activate, name, phone (adminBilling.js has the rest)
//   POST   /api/admin/customers/:org/link     new "set your password" link (lost password)
//   DELETE /api/admin/customers/:org          delete the shop and ALL its data
//   GET    /api/admin/pages                   every connected Page
//   GET    /api/admin/assets                  ad accounts, WhatsApp numbers and Meta logins of every shop
//   POST   /api/admin/pages/check             ask Facebook about every Page token
//   POST   /api/admin/pages/:id/ai            switch the shop's AI on / off
//   DELETE /api/admin/pages/:id               disconnect a Page
const fs = require("fs");
const path = require("path");
const router = require("express").Router();
const models = require("../models");
const { User, Organization, SocialAccount, Order, Conversation, Session, MediaAsset, Counter } = models;
const { handle, fail } = require("../lib/errors");
const { pictureOf } = require("../lib/pagePicture");
const { DAY } = require("../lib/utils");
const { audit } = require("../platform/audit");
const S = require("../services/subscriptions");
const settings = require("../services/platformSettings");
const { blockedReason, passwordLink } = require("../services/account");
const { setShopAI } = require("../services/aiSwitch");
const { forgetSessions, requireFreshMfa } = require("../middleware/auth");
const { checkAllPages, disconnectPage } = require("./meta");
const storage = require("../platform/storage");

const planKeys = async () => (await models.Plan.find({ active: true }).sort({ price: 1 }).lean()).map((p) => p.key);
const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

// "2026-12-31" -> end of that day; "" -> no end date
function readDate(value) {
  if (!value) return null;
  const d = new Date(`${String(value).slice(0, 10)}T23:59:59+06:00`); // Dhaka time
  if (isNaN(d)) throw fail(400, "Write the end date like 2026-12-31");
  return d;
}

const trialEnd = () => { const d = settings.current().trialDays; return d ? new Date(Date.now() + d * DAY) : null; };

// counts per shop for the last 30 days: { orgId: { n, revenue } }
async function perShop(model, dateField, extraMatch = {}) {
  const since = new Date(Date.now() - 30 * DAY);
  const rows = await model.aggregate([
    { $match: { [dateField]: { $gte: since }, ...extraMatch } },
    { $group: { _id: "$organizationId", n: { $sum: 1 }, revenue: { $sum: "$total" } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, r]));
}

/* ---------- customers ---------- */
// ?state= ?plan= ?q=   state: active | trial | grace | expired | suspended
router.get("/customers", handle(async (req, res) => {
  const [list, orders, chats, plans] = await Promise.all([
    S.customers(),
    perShop(Order, "createdAt", { status: { $nin: ["cancelled", "returned"] } }),
    perShop(Conversation, "updatedAt", { channel: { $ne: "Simulator" } }),
    models.Plan.find().sort({ price: 1 }).lean(),
  ]);
  const all = list.map((c) => ({ ...c, isMe: c._id === req.org, orders30: orders[c._id]?.n || 0, revenue30: orders[c._id]?.revenue || 0, chats30: chats[c._id]?.n || 0 })); // isMe: can't be suspended or deleted here
  const q = String(req.query.q || "").trim().toLowerCase();
  const rows = all.filter((c) => (!req.query.state || c.state === req.query.state) && (!req.query.plan || c.plan === req.query.plan) && (!q || `${c.name} ${c.owner?.email || ""} ${c.owner?.name || ""} ${c.phone || ""}`.toLowerCase().includes(q)));
  res.json({ rows, plans: plans.map((p) => ({ key: p.key, name: p.name, price: p.price, active: p.active })), totals: Object.fromEntries([["all", all.length], ...S.STATES.map((s) => [s, all.filter((c) => c.state === s).length])]) });
}));

router.post("/customers", handle(async (req, res) => {
  const business = String(req.body.business || "").trim();
  const ownerName = String(req.body.ownerName || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const keys = await planKeys(), plan = keys.includes(req.body.plan) ? req.body.plan : "trial";
  if (business.length < 2) throw fail(400, "Write the business name");
  if (ownerName.length < 2) throw fail(400, "Write the owner's name");
  if (!validEmail(email)) throw fail(400, "Write a valid email");
  if (await User.exists({ email })) throw fail(409, "This email already has an account");

  const org = await Organization.create({ name: business, phone: String(req.body.phone || "").trim(), plan, expiresAt: req.body.expiresAt === undefined ? trialEnd() : readDate(req.body.expiresAt) });
  const user = await User.create({ organizationId: org._id, name: ownerName, email }); // no password yet: the invite link sets it
  await audit(org._id, "customer.created", { actor: req.user, ip: req.ip, requestId: req.requestId, entity: "customer", entityId: org._id, summary: `${business} (${plan})` });
  res.json({ ok: true, orgId: org._id, ...(await passwordLink(user._id, req)) });
}));

router.put("/customers/:org", handle(async (req, res) => {
  const set = {};
  if (req.body.name !== undefined) set.name = String(req.body.name).trim() || "My business";
  if (req.body.phone !== undefined) set.phone = String(req.body.phone).trim();
  if (req.body.plan !== undefined) { if (!(await models.Plan.exists({ key: String(req.body.plan) }))) throw fail(400, "Unknown plan"); set.plan = String(req.body.plan); }
  if (req.body.expiresAt !== undefined) set.expiresAt = readDate(req.body.expiresAt);
  if (req.body.suspended !== undefined) { if (req.body.suspended && (req.params.org === req.org || (await S.platformOrgs()).includes(req.params.org))) throw fail(400, "You can't suspend the platform's own workspace"); set.suspended = !!req.body.suspended; }
  const before = await Organization.findOneAndUpdate({ _id: req.params.org }, { $set: set }).select("name phone plan expiresAt suspended").lean();
  if (!before) throw fail(404, "Customer not found");
  if (set.plan && set.plan !== before.plan) await models.Subscription.updateOne({ organizationId: before._id }, { planKey: set.plan, customPrice: null });
  await audit(before._id, "customer.changed", { actor: req.user, ip: req.ip, requestId: req.requestId, entity: "customer", entityId: before._id, summary: before.name, before, after: set });
  forgetSessions(); // the change works at once, not after a minute
  res.json({ ok: true });
}));

router.post("/customers/:org/link", handle(async (req, res) => {
  // the owner is the user without a team role (or the one whose role is "owner"), never just any team member
  const team = await models.Membership.find({ organizationId: req.params.org, role: { $ne: "owner" } }).select("userId").lean();
  const owner = await User.findOne({ organizationId: req.params.org, _id: { $nin: team.map((m) => m.userId) } }).sort({ createdAt: 1 });
  if (!owner) throw fail(404, "This shop has no owner account");
  res.json({ ok: true, email: owner.email, ...(await passwordLink(owner._id, req)) });
}));

// Deletes the shop and everything that belongs to it. It can't be undone.
router.delete("/customers/:org", handle(async (req, res) => {
  const org = await Organization.findById(req.params.org).lean();
  if (!org) throw fail(404, "Customer not found");
  if (org._id === req.org || (await S.platformOrgs()).includes(org._id)) throw fail(400, "You can't delete the platform's own workspace");
  if (req.user.mfaOn || settings.current().requireAdminMfa) await requireFreshMfa(req);
  if (String(req.body.confirmName || "").trim() !== org.name) throw fail(400, "Type the business name exactly to delete it");

  for (const page of await SocialAccount.find({ organizationId: org._id }).select("+accessToken")) await disconnectPage(page);
  const users = await User.find({ organizationId: org._id }).select("_id").lean();
  await Session.deleteMany({ userId: { $in: users.map((u) => u._id) } });
  const uploads = require("../config").UPLOADS_DIR;
  for (const m of await MediaAsset.find({ organizationId: org._id }).select("file").lean()) if (m.file) fs.promises.unlink(path.join(uploads, m.file)).catch(() => {});
  // every collection that has organizationId (products, orders, chats, comments, posts, media, users...)
  // …but not the audit log and the platform's own books (payments and invoices keep the customer's name)
  // (append-only ledgers and audit trails — wallet entries, aisa audit, published versions — stay too)
  const keep = ["AuditLog", "SubscriptionPayment", "SubscriptionInvoice"];
  await models.SubscriptionInvoice.updateMany({ organizationId: org._id, customerName: "" }, { customerName: org.name });
  for (const [name, model] of Object.entries(models)) if (model.schema?.path("organizationId") && !keep.includes(name) && !model.schema.appendOnly) await model.deleteMany({ organizationId: org._id });
  await models.MfaFactor.deleteMany({ userId: { $in: users.map((u) => u._id) } });
  await models.Membership.deleteMany({ userId: { $in: users.map((u) => u._id) } });
  await models.ClientWorkspace.deleteMany({ clientOrgId: org._id });
  await Session.deleteMany({ organizationId: org._id });
  await Counter.deleteMany({ _id: { $regex: `:${org._id.replace(/[^\w-]/g, "")}$` } });
  await storage.removeAll(org._id).catch((e) => console.warn("files:", e.message));
  await models.ShopScan.deleteOne({ _id: org._id });
  await Organization.deleteOne({ _id: org._id });
  await audit("platform", "customer.deleted", { actor: req.user, ip: req.ip, requestId: req.requestId, entity: "customer", entityId: org._id, summary: org.name });
  forgetSessions();
  res.json({ ok: true });
}));

/* ---------- Facebook Pages ---------- */
router.get("/pages", handle(async (req, res) => {
  const since = new Date(Date.now() - 30 * DAY);
  const [pages, orgs, chats] = await Promise.all([
    SocialAccount.find({ platform: { $in: ["Facebook", "Instagram"] } }).sort({ createdAt: -1 }).lean(),
    Organization.find().select("name ai.enabled suspended expiresAt graceDays").lean(),
    Conversation.aggregate([{ $match: { updatedAt: { $gte: since }, channel: { $in: ["Messenger", "Instagram"] } } }, { $group: { _id: { channel: "$channel", pageId: "$pageId" }, n: { $sum: 1 } } }]),
  ]);
  // Instagram chats keep their Facebook Page's id, so they are counted by channel + Page
  const chatsOf = Object.fromEntries(chats.map((c) => [`${c._id.channel}:${c._id.pageId}`, c.n]));
  const rows = pages.map((p) => {
    const org = orgs.find((o) => o._id === p.organizationId);
    // "silent" = connected, but Facebook sent nothing for 7 days (webhooks may be broken)
    const silent = !p.accountId.startsWith("demo-") && p.status === "active" && (!p.lastWebhookAt || new Date(p.lastWebhookAt) < new Date(Date.now() - 7 * DAY));
    return {
      _id: p._id, platform: p.platform, pageId: p.pageId, accountId: p.accountId, accountName: p.accountName, pictureUrl: pictureOf(p), organizationId: p.organizationId,
      business: org?.name || "(deleted)", shopState: blockedReason(org) || "active", aiOn: org?.ai?.enabled !== false,
      status: p.status, statusNote: p.statusNote, health: p.health, lastError: p.lastError, lastSyncAt: p.lastSyncAt, missing: Object.entries(p.capabilities || {}).filter(([, c]) => c && c.supported && !c.ok).map(([k]) => k), webhooksOn: p.webhooksOn, lastWebhookAt: p.lastWebhookAt, connectedAt: p.createdAt,
      chats30: p.platform === "Instagram" ? chatsOf[`Instagram:${p.pageId}`] || 0 : chatsOf[`Messenger:${p.accountId}`] || 0, silent,
    };
  });
  res.json({
    rows,
    totals: { all: rows.length, instagram: rows.filter((r) => r.platform === "Instagram").length, working: rows.filter((r) => r.status === "active" && r.webhooksOn).length, reconnect: rows.filter((r) => r.status !== "active").length, webhooksOff: rows.filter((r) => r.status === "active" && !r.webhooksOn).length, silent: rows.filter((r) => r.silent).length },
  });
}));

// Everything else the shops connected: ad accounts, WhatsApp numbers, the people's Meta logins (F23)
router.get("/assets", handle(async (req, res) => {
  const [ads, wa, logins, orgs, portfolios] = await Promise.all([models.AdAccount.find().lean(), models.WhatsAppNumber.find().lean(), models.MetaConnection.find().lean(), Organization.find().select("name").lean(), models.BusinessPortfolio.find().lean()]);
  const adView = (a) => require("../services/ads").accountView(a, portfolios.filter((p) => p.organizationId === a.organizationId));
  const row = (kind, x, o) => ({ _id: x._id, kind, organizationId: x.organizationId, business: orgs.find((y) => y._id === x.organizationId)?.name || "(deleted)", ...o });
  const soon = (d) => d && new Date(d) < new Date(Date.now() + 7 * DAY);
  res.json([
    ...ads.map((x) => adView(x)).map((a) => row("Ad account", a, { name: a.name || a.accountId, ref: a.accountId, state: a.state, checkedAt: a.lastSyncAt, statusLabel: a.statusLabel, paymentIssue: a.paymentIssue, portfolio: a.portfolio?.name || (a.personal ? "Personal ad account" : ""), detail: [a.currency, a.timezone, a.tasks.join(" · ")].filter(Boolean).join(" · "), note: a.lastError || a.disableLabel || (a.selected ? "" : "not used by the shop") })),
    ...wa.map((w) => row("WhatsApp", w, { name: w.name || w.display, ref: w.display || w.phoneNumberId, state: w.status, checkedAt: w.lastWebhookAt, note: w.lastError || "" })),
    ...logins.map((c) => row("Meta login", c, { name: c.name, ref: c.metaUserId, state: c.status === "Connected" && c.expiresAt && new Date(c.expiresAt) < new Date() ? "Token Expired" : c.status, checkedAt: c.lastCheckAt, expiresAt: c.expiresAt, expiresSoon: !!soon(c.expiresAt), note: c.lastError || (c.declined?.length ? `declined: ${c.declined.join(", ")}` : "") })),
  ]);
}));

router.post("/pages/check", handle(async (req, res) => {
  res.json(await checkAllPages());
}));

router.post("/pages/:id/ai", handle(async (req, res) => {
  const page = await SocialAccount.findById(req.params.id).lean();
  if (!page) throw fail(404, "Page not found");
  await setShopAI(page.organizationId, !!req.body.on);
  await audit(page.organizationId, "page.ai", { actor: req.user, ip: req.ip, requestId: req.requestId, entity: "page", entityId: page._id, summary: `${page.accountName}: AI ${req.body.on ? "on" : "off"}` });
  res.json({ ok: true });
}));

router.delete("/pages/:id", handle(async (req, res) => {
  const page = await SocialAccount.findById(req.params.id).select("+accessToken");
  if (!page) throw fail(404, "Page not found");
  await disconnectPage(page);
  await audit(page.organizationId, "page.disconnected", { actor: req.user, ip: req.ip, requestId: req.requestId, entity: "page", entityId: page._id, summary: page.accountName });
  res.json({ ok: true });
}));

module.exports = router;
