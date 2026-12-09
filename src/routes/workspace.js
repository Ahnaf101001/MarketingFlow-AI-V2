// Onboarding, team and roles, agency workspaces, billing, approvals, automation, audit, data rights, AI usage of the shop
const express = require("express");
const { handle, fail } = require("../lib/errors");
const { pick } = require("../lib/utils");
const { crud } = require("../lib/crud");
const M = require("../models");
const { runSystem, runTenant } = require("../lib/tenant");
const { PERMISSIONS, MODULES, ROLES, expand, need, can } = require("../platform/permissions");
const { requireFreshMfa, forgetSessions, accessIn } = require("../middleware/auth");
const { passwordLink } = require("../services/account");
const { audit } = require("../platform/audit");
const approvals = require("../platform/approvals");
const events = require("../platform/events");
const taxonomy = require("../services/taxonomy");
const credits = require("../ai/credits");
const governance = require("../services/governance");
const storage = require("../platform/storage");
const social = require("../services/social");

const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

/* ---------- /api/onboarding ---------- */
const onboarding = express.Router();
onboarding.get("/taxonomy", handle(async (req, res) => {
  const [categories, subcategories] = await Promise.all([M.BusinessCategory.find({ active: true }).sort({ order: 1 }).lean(), M.BusinessSubcategory.find({ active: true }).sort({ name: 1 }).lean()]);
  res.json({ categories, subcategories, models: await taxonomy.models(), config: await M.TenantConfiguration.findOne({ organizationId: req.org }).lean(), organization: await M.Organization.findById(req.org).select("name timezone currency country uiLanguage onboarded").lean() });
}));
onboarding.post("/generate", handle(async (req, res) => res.json(await taxonomy.generateConfiguration(req.org, req.body))));
onboarding.put("/config", handle(async (req, res) => {
  const data = pick(req.body, ["fields", "aiWorkflow", "marketing", "integration"]);
  const c = await M.TenantConfiguration.findOne({ organizationId: req.org });
  if (!c) throw fail(400, "Choose your business type first");
  Object.assign(c, data);
  c.edited = [...new Set([...c.edited, ...Object.keys(data)])];
  for (const k of Object.keys(data)) c.markModified(k);
  await c.save();
  res.json(c);
}));
onboarding.put("/workspace", handle(async (req, res) => {
  const set = pick(req.body, ["timezone", "currency", "country", "uiLanguage"]);
  if (set.timezone) { try { new Intl.DateTimeFormat("en", { timeZone: set.timezone }); } catch { throw fail(400, "Unknown time zone"); } }
  await M.Organization.updateOne({ _id: req.org }, set);
  require("../lib/time").forget(req.org); // the other processes read it again within a minute
  forgetSessions();
  res.json({ ok: true });
}));

/* ---------- /api/workspaces: switch between shops / clients ---------- */
const workspaces = express.Router();
workspaces.get("/", handle(async (req, res) => {
  const list = await runSystem(async () => {
    const ms = await M.Membership.find({ userId: req.user.id, status: "active" }).lean();
    const orgs = await M.Organization.find({ _id: { $in: [...new Set([req.homeOrg, ...ms.map((m) => m.organizationId)])] } }).select("name kind agencyOrgId").lean();
    return orgs.map((o) => ({ ...o, role: ms.find((m) => m.organizationId === o._id)?.role || "owner", current: o._id === req.org }));
  });
  res.json(list);
}));
workspaces.post("/switch", handle(async (req, res) => {
  const to = String(req.body.org || "");
  const ok = await runSystem(async () => { const u = await M.User.findById(req.user.id).lean(); return u && accessIn(u, to); });
  if (!ok) throw fail(403, "You are not in this workspace");
  await runSystem(() => M.Session.updateOne({ _id: req.sessionId }, { organizationId: to }));
  forgetSessions();
  await audit(to, "workspace.switch", { actor: req.user, summary: `from ${req.org}` });
  res.json({ ok: true });
}));

/* ---------- /api/team ---------- */
const team = express.Router();
team.get("/", handle(async (req, res) => {
  const members = await M.Membership.find({ organizationId: req.org }).lean();
  const users = await runSystem(() => M.User.find({ $or: [{ _id: { $in: members.map((m) => m.userId) } }, { organizationId: req.org }] }).select("name email avatar organizationId lastLoginAt mfaOn").lean());
  const [roles, branches, brands, accounts] = await Promise.all([M.Role.find({ organizationId: req.org }).lean(), M.Branch.find({ organizationId: req.org }).lean(), M.Brand.find({ organizationId: req.org }).select("name").lean(), M.SocialAccount.find({ organizationId: req.org }).select("accountName platform").lean()]);
  res.json({ members: users.map((u) => ({ ...u, ...(members.find((m) => m.userId === u._id) || { role: "owner", status: "active" }), userId: u._id, owner: !members.some((m) => m.userId === u._id) })), builtin: Object.entries(ROLES).filter(([k]) => k !== "owner").map(([key, r]) => ({ key, name: r.name, permissions: r.permissions })), roles, catalogue: MODULES, branches, brands, accounts });
}));
const membership = (b) => ({ ...pick(b, ["role", "brandIds", "branchIds", "assetIds", "departments", "languages", "online"]), ...(b.capacity !== undefined ? { capacity: Math.max(1, Number(b.capacity) || 20) } : {}), ...(b.customRoleId !== undefined ? { customRoleId: b.customRoleId || null } : {}) });
// Nobody can give rights they don't have themselves
async function checkRole(req, m) {
  if (m.role && m.role !== "custom" && !ROLES[m.role]) throw fail(400, "Unknown role");
  if (m.role === "owner") throw fail(400, "A workspace has one owner");
  const custom = m.customRoleId ? await M.Role.findOne({ _id: m.customRoleId, organizationId: req.org }).lean() : null;
  if (m.customRoleId && !custom) throw fail(400, "Unknown role");
  const perms = custom ? custom.permissions : ROLES[m.role]?.permissions || [];
  if (!can(req, "*") && expand(perms).some((p) => !can(req, p))) throw fail(403, "You can't give rights you don't have");
}
team.post("/invite", handle(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase(), name = String(req.body.name || "").trim();
  if (!validEmail(email) || name.length < 2) throw fail(400, "Write a name and a valid email");
  const plan = await credits.planOf(req.org);
  if ((await M.Membership.countDocuments({ organizationId: req.org, status: "active" })) + 1 >= (plan.limits?.users || 2)) throw fail(402, `Your plan allows ${plan.limits?.users || 2} people`, "PLAN_LIMIT");
  const m = membership(req.body);
  await checkRole(req, m);
  let user = await runSystem(() => M.User.findOne({ email }).lean());
  if (user?.organizationId === req.org) throw fail(409, "This person is already in your team");
  const isNew = !user;
  if (!user) user = (await M.User.create({ organizationId: req.org, name, email })).toObject();
  // a user of this shop without a membership row is its owner: never leave a half-made invitation behind
  try { await M.Membership.findOneAndUpdate({ organizationId: req.org, userId: user._id }, { ...m, status: "active" }, { upsert: true, new: true }); } catch (e) { if (isNew) await M.User.deleteOne({ _id: user._id, organizationId: req.org }); throw e; }
  res.json({ ok: true, ...(isNew ? await passwordLink(user._id, req) : { note: "This person already has an account and sees your workspace now" }) });
}));
team.put("/:userId", handle(async (req, res) => {
  await requireFreshMfa(req); // every change of a person's role or rights needs a fresh two-step code (SRS 15)
  const m = membership(req.body);
  await checkRole(req, m);
  const r = await M.Membership.findOneAndUpdate({ organizationId: req.org, userId: req.params.userId }, { ...m, ...(req.body.status ? { status: req.body.status === "active" ? "active" : "disabled" } : {}) }, { new: true }).lean();
  if (!r) throw fail(404, "Not in your team");
  forgetSessions();
  await audit(req.org, "role.changed", { entity: "User", entityId: req.params.userId, after: m, actor: req.user });
  res.json(r);
}));
team.delete("/:userId", handle(async (req, res) => {
  const r = await M.Membership.findOneAndUpdate({ organizationId: req.org, userId: req.params.userId }, { status: "removed" }).lean();
  if (!r) throw fail(404, "Not in your team");
  await runSystem(() => M.Session.deleteMany({ userId: req.params.userId, organizationId: req.org }));
  forgetSessions();
  res.json({ ok: true });
}));
const goodPerms = (list) => { const l = [].concat(list || []).filter((p) => PERMISSIONS.includes(p)); if (!l.length) throw fail(400, "Choose at least one permission"); return l; };
// changing or deleting a role changes the rights of everybody who has it: a fresh two-step code (SRS 15)
team.use("/roles/:id", (req, res, next) => (req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE" ? requireFreshMfa(req).then(() => next(), next) : next()));
crud(team, "/roles", M.Role, { fields: ["name", "permissions"], required: ["name"], before: (d, req) => { if (d.permissions) { d.permissions = goodPerms(d.permissions); if (!can(req, "*")) for (const p of d.permissions) need(req, p); } }, after: () => forgetSessions() });
crud(team, "/branches", M.Branch, { fields: ["name", "address", "district", "phone", "hours", "active"], required: ["name"] });

/* ---------- /api/agency ---------- */
const agency = express.Router();
async function ownClient(req, id) {
  const c = await M.ClientWorkspace.findOne({ organizationId: req.org, clientOrgId: id }).lean();
  if (!c) throw fail(404, "Not one of your clients");
  if (!can(req, "*") && !c.managers.includes(req.user.id) && !c.reviewers.includes(req.user.id)) throw fail(403, "This client is not assigned to you");
  return c;
}
agency.get("/clients", handle(async (req, res) => {
  const rows = (await M.ClientWorkspace.find({ organizationId: req.org }).lean()).filter((c) => can(req, "*") || c.managers.includes(req.user.id) || c.reviewers.includes(req.user.id));
  const metrics = require("../services/metrics2");
  const out = [], logos = await runSystem(() => M.Organization.find({ _id: { $in: rows.map((c) => c.clientOrgId) } }).select("logoUrl").lean());
  for (const c of rows) {
    const p = metrics.period(30);
    const [ads, sales, health, waiting] = await runTenant(c.clientOrgId, () => Promise.all([metrics.paid(c.clientOrgId, p), metrics.sales(c.clientOrgId, p), social.health(c.clientOrgId), M.Approval.countDocuments({ organizationId: c.clientOrgId, status: "pending" })]));
    out.push({ ...c, logoUrl: logos.find((o) => o._id === c.clientOrgId)?.logoUrl || "", spend: ads[0]?.spend || 0, leads: ads[0]?.leads || 0, roas: ads[0]?.roas ?? null, orders: sales.orders, revenue: sales.revenue, waiting, problems: [...health.pages, ...health.adAccounts, ...health.whatsapp].filter((x) => x.state !== "Connected").length });
  }
  const o = await M.Organization.findById(req.org).select("kind").lean();
  res.json({ kind: o?.kind, rows: out });
}));
agency.post("/enable", handle(async (req, res) => { const plan = await credits.planOf(req.org); if (!plan.features?.includes("agency")) throw fail(402, "Your plan has no agency workspace. Choose the Agency plan.", "PLAN_LIMIT"); await M.Organization.updateOne({ _id: req.org }, { kind: "agency" }); res.json({ ok: true }); }));
agency.post("/clients", handle(async (req, res) => {
  const o = await M.Organization.findById(req.org).lean();
  if (o.kind !== "agency") throw fail(400, "Turn on agency mode first");
  const name = String(req.body.name || "").trim();
  if (name.length < 2) throw fail(400, "Write the client's name");
  const plan = await credits.planOf(req.org);
  if ((await M.ClientWorkspace.countDocuments({ organizationId: req.org, status: "active" })) >= (plan.limits?.clients || 0)) throw fail(402, "Your plan's client limit is reached", "PLAN_LIMIT");
  const client = await M.Organization.create({ name, agencyOrgId: req.org, plan: o.plan, approvals: { content: true, adActivation: true, adChange: true } });
  const row = await M.ClientWorkspace.create({ organizationId: req.org, clientOrgId: client._id, name, billingLabel: String(req.body.billingLabel || name), managers: [req.user.id] });
  await runTenant(client._id, async () => {
    await M.Membership.create({ organizationId: client._id, userId: req.user.id, role: "agency_manager", customRoleId: null });
    await taxonomy.startingData(client._id, name, "");
  });
  await audit(req.org, "client.created", { entity: "ClientWorkspace", entityId: row._id, summary: name, actor: req.user });
  res.json(row);
}));
agency.post("/clients/:id/members", handle(async (req, res) => {
  const c = await ownClient(req, req.params.id);
  const kind = req.body.kind === "reviewer" ? "reviewers" : "managers";
  let userId = req.body.userId, link = null;
  if (userId) { if (!(await M.Membership.exists({ organizationId: req.org, userId })) && userId !== req.user.id) throw fail(400, "Not in your team"); } else {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!validEmail(email)) throw fail(400, "Write a valid email");
    let u = await runSystem(() => M.User.findOne({ email }).lean());
    if (!u) { u = (await runTenant(c.clientOrgId, () => M.User.create({ organizationId: c.clientOrgId, name: String(req.body.name || email), email }))).toObject(); link = true; }
    userId = u._id;
  }
  await runTenant(c.clientOrgId, () => M.Membership.findOneAndUpdate({ organizationId: c.clientOrgId, userId }, { role: kind === "reviewers" ? "client_reviewer" : "agency_manager", status: "active" }, { upsert: true }));
  await M.ClientWorkspace.updateOne({ _id: c._id, organizationId: req.org }, { $addToSet: { [kind]: userId } });
  forgetSessions();
  res.json({ ok: true, ...(link ? await passwordLink(userId, req) : {}) });
}));
agency.put("/clients/:id", handle(async (req, res) => {
  const c = await ownClient(req, req.params.id);
  const plan = await credits.planOf(req.org);
  if (req.body.whiteLabel && !plan.features?.includes("white_label")) throw fail(402, "White-label reports are not in your plan", "PLAN_LIMIT");
  await M.ClientWorkspace.updateOne({ _id: c._id, organizationId: req.org }, pick(req.body, ["name", "billingLabel", "whiteLabel"]));
  res.json({ ok: true });
}));
// A template of the agency is copied into one client. It is never shared, so a change can't reach another client.
agency.post("/clients/:id/copy-template", handle(async (req, res) => {
  const c = await ownClient(req, req.params.id);
  const model = { copy: M.CopyTemplate, hashtags: M.HashtagSet, canned: M.CannedReply, creative: M.CreativeTemplate }[req.body.kind];
  const t = model && (await model.findOne({ _id: req.body.templateId, organizationId: req.org }).lean());
  if (!t) throw fail(404, "Template not found");
  const { _id, organizationId, createdAt, updatedAt, ...data } = t;
  res.json(await runTenant(c.clientOrgId, () => model.create({ ...data, organizationId: c.clientOrgId, createdBy: req.user.id })));
}));
agency.post("/clients/:id/offboard", handle(async (req, res) => {
  const c = await ownClient(req, req.params.id);
  if (req.body.confirm !== c.name) throw fail(400, "Type the client's name to confirm");
  await runTenant(c.clientOrgId, async () => {
    await governance.startExport(c.clientOrgId, { kind: "everything", format: "xlsx" }, req.user);
    for (const conn of await M.MetaConnection.find({ organizationId: c.clientOrgId }).lean()) await governance.disconnectMeta(c.clientOrgId, conn, "agency ended the work");
    await M.SocialAccount.updateMany({ organizationId: c.clientOrgId }, { status: "needs_reconnect", health: "Disconnected", statusNote: "agency ended the work" });
    await M.ContentItem.updateMany({ organizationId: c.clientOrgId, status: "Scheduled" }, { status: "Draft" });
    // ownership goes to the first client reviewer, if there is one
    const heir = c.reviewers[0];
    await M.Membership.updateMany({ organizationId: c.clientOrgId, userId: { $in: c.managers } }, { status: "removed" });
    if (heir) await M.Membership.updateOne({ organizationId: c.clientOrgId, userId: heir }, { role: "owner", customRoleId: null, status: "active" });
  });
  await M.Organization.updateOne({ _id: c.clientOrgId }, { agencyOrgId: null });
  await M.ClientWorkspace.updateOne({ _id: c._id, organizationId: req.org }, { status: "offboarded", offboardedAt: new Date() });
  forgetSessions();
  await audit(req.org, "client.offboarded", { entity: "ClientWorkspace", entityId: c._id, summary: c.name, actor: req.user });
  res.json({ ok: true });
}));
agency.get("/activity", handle(async (req, res) => {
  const clients = await M.ClientWorkspace.find({ organizationId: req.org }).lean();
  const mine = clients.filter((c) => can(req, "*") || c.managers.includes(req.user.id));
  const rows = await runSystem(() => M.AuditLog.find({ organizationId: { $in: mine.map((c) => c.clientOrgId) } }).sort({ createdAt: -1 }).limit(200).lean());
  res.json(rows.map((r) => ({ ...r, client: clients.find((c) => c.clientOrgId === r.organizationId)?.name })));
}));

/* ---------- /api/billing ---------- */
const subs = require("../services/subscriptions");
const billing = express.Router();
billing.get("/", handle(async (req, res) => {
  const [plan, plans, sub, invoices, ledger] = await Promise.all([credits.planOf(req.org), M.Plan.find({ active: true }).sort({ price: 1 }).lean(), credits.subscription(req.org), M.SubscriptionInvoice.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(24).lean(), M.CreditLedger.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(60).lean()]);
  const month = new Date().toISOString().slice(0, 7);
  const [usage, channel, users, pages] = await Promise.all([M.AiUsageRecord.aggregate([{ $match: { organizationId: req.org, month } }, { $group: { _id: "$costType", n: { $sum: 1 }, credits: { $sum: "$credits" }, cost: { $sum: { $add: ["$estimatedCost", "$actualCost"] } }, hits: { $sum: { $cond: [{ $eq: ["$cache", "hit"] }, 1, 0] } }, failed: { $sum: { $cond: ["$success", 0, 1] } } } }]), M.OutboundMessage.aggregate([{ $match: { organizationId: req.org, status: "sent", createdAt: { $gte: new Date(`${month}-01`) } } }, { $group: { _id: "$channel", n: { $sum: 1 }, cost: { $sum: "$cost" } } }]), M.Membership.countDocuments({ organizationId: req.org, status: "active" }), M.SocialAccount.countDocuments({ organizationId: req.org })]);
  const [org, payments] = await Promise.all([M.Organization.findById(req.org).select("expiresAt suspended graceDays").lean(), M.SubscriptionPayment.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(24).lean()]);
  const platform = await require("../services/platformSettings").load();
  res.json({ plan, plans, subscription: sub, available: sub.credits - sub.reserved, invoices, ledger, usage, channel, counts: { users: users + 1, pages }, payments, methods: subs.METHODS, payTo: platform.payTo, expiresAt: org?.expiresAt || null, ...subs.access(org || {}, sub, plan) });
}));
// "I have paid": waits until the Super Admin verifies it (Admin → Payments)
billing.post("/payments", handle(async (req, res) => {
  if ((await M.SubscriptionPayment.countDocuments({ organizationId: req.org, status: "pending" })) >= 5) throw fail(429, "Five of your payments are already waiting. Please wait for the answer.");
  const b = req.body;
  if (String(b.reference || "").trim().length < 4) throw fail(400, "Write the transaction number");
  if (!(Number(b.amount) > 0)) throw fail(400, "Write the amount you paid");
  if (!b.invoiceId && !(await M.Plan.exists({ key: String(b.planKey || ""), active: true, price: { $gt: 0 } }))) throw fail(400, "Choose a plan");
  const p = await subs.recordPayment({ org: req.org, planKey: b.planKey, months: b.months, invoiceId: b.invoiceId || null, amount: b.amount, method: b.method, reference: b.reference, note: b.note, idemKey: b.idemKey, status: "pending" }, { by: req.user.name, source: "customer" });
  require("../services/platformAlerts").run().catch((e) => console.warn("alerts:", e.message));
  res.json({ _id: p._id, status: p.status, amount: p.amount });
}));
billing.get("/invoices/:id/print", handle(async (req, res) => res.type("html").send(await subs.printable("invoice", { invoiceId: req.params.id, org: req.org }))));
billing.get("/payments/:id/receipt", handle(async (req, res) => res.type("html").send(await subs.printable("receipt", { paymentId: req.params.id, org: req.org }))));
// A plan change makes an invoice; the plan starts when the Super Admin (or a gateway) marks it paid
billing.post("/plan", handle(async (req, res) => {
  const plan = await M.Plan.findOne({ key: req.body.plan, active: true }).lean();
  if (!plan) throw fail(404, "Unknown plan");
  if (!plan.price) { await M.Organization.updateOne({ _id: req.org }, { plan: plan.key }); await M.Subscription.updateOne({ organizationId: req.org }, { planKey: plan.key }); return res.json({ ok: true }); }
  const open = await M.SubscriptionInvoice.findOne({ organizationId: req.org, status: "due", planKey: plan.key }).lean();
  res.json(open || (await subs.createInvoice(req.org, plan.key, 1))); // asked twice: still one invoice
}));
billing.post("/cancel", handle(async (req, res) => { await M.Subscription.updateOne({ organizationId: req.org }, { cancelAtEnd: true }); res.json({ ok: true }); }));

/* ---------- /api/approvals ---------- */
const approvalRoutes = express.Router();
approvalRoutes.get("/", handle(async (req, res) => {
  const rows = await M.Approval.find({ organizationId: req.org, ...(req.query.status === "all" ? {} : { status: req.query.status || "pending" }) }).sort({ createdAt: -1 }).limit(200).lean();
  // a person sees what they asked for, what they may decide, or everything (owner, approvers)
  res.json(rows.filter((a) => a.requestedBy === req.user.id || approvals.mayDecide(a, { userId: req.user.id, perms: req.perms }) || can(req, "audit.view")).map((a) => ({ ...a, mine: approvals.mayDecide(a, { userId: req.user.id, perms: req.perms }) })));
}));
approvalRoutes.get("/:id", handle(async (req, res) => {
  const a = await M.Approval.findOne({ _id: req.params.id, organizationId: req.org }).lean();
  if (!a) throw fail(404, "Approval not found");
  res.json({ ...a, comments: await M.ApprovalComment.find({ organizationId: req.org, approvalId: a._id }).sort({ createdAt: 1 }).lean(), mine: approvals.mayDecide(a, { userId: req.user.id, perms: req.perms }) });
}));
approvalRoutes.post("/:id/decide", handle(async (req, res) => res.json(await approvals.decide(req.org, req.params.id, { ...pick(req.body, ["decision", "note"]), note: String(req.body.note || ""), user: req.user, perms: req.perms, freshMfa: () => requireFreshMfa(req) }))));
approvalRoutes.post("/:id/comment", handle(async (req, res) => {
  if (!(await M.Approval.exists({ _id: req.params.id, organizationId: req.org }))) throw fail(404, "Approval not found");
  if (!String(req.body.text || "").trim()) throw fail(400, "Write a comment");
  res.json(await M.ApprovalComment.create({ organizationId: req.org, approvalId: req.params.id, by: req.user.name, text: String(req.body.text).slice(0, 1000) }));
}));

/* ---------- /api/automation ---------- */
const automation = express.Router();
const { ACTIONS } = require("../services/workflowSteps");
const { ORCHESTRATION_ENGINE } = require("../config");
const { WORKFLOWS } = require("../data/workflows");
const EVENTS = [...new Set([...WORKFLOWS.map((w) => w.event).filter(Boolean), "order.created", "order.completed", "product.created", "delivery.failed", "payment.failed", "refund.processed", "lead.stage"])].sort();
automation.get("/", handle(async (req, res) => {
  const [rules, runs, dead, defs, counts] = await Promise.all([M.AutomationRule.find({ organizationId: req.org }).sort({ order: 1 }).lean(), M.WorkflowRun.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(100).lean(), M.DeadLetter.find({ organizationId: req.org, status: "open" }).sort({ createdAt: -1 }).limit(100).lean(), M.WorkflowDefinition.find().sort({ key: 1 }).lean(), M.WorkflowRun.aggregate([{ $match: { organizationId: req.org, createdAt: { $gte: new Date(Date.now() - 7 * 86400e3) } } }, { $group: { _id: { k: "$workflowKey", s: "$status" }, n: { $sum: 1 } } }])]);
  res.json({ engine: ORCHESTRATION_ENGINE, rules, runs, dead, workflows: defs.map((d) => ({ ...d, counts: Object.fromEntries(counts.filter((c) => c._id.k === d.key).map((c) => [c._id.s, c.n])) })), events: EVENTS, actions: Object.keys(ACTIONS) });
}));
crud(automation, "/rules", M.AutomationRule, { fields: ["name", "event", "conditions", "actions", "enabled", "order"], required: ["name", "event"], before: (d) => { if (d.event && !EVENTS.includes(d.event)) throw fail(400, "Unknown event"); if ((d.actions || []).some((a) => !ACTIONS[a.type])) throw fail(400, "Unknown action"); if (d.actions && !d.actions.length) throw fail(400, "Add an action"); } });
automation.post("/runs/:id/retry", handle(async (req, res) => res.json(await events.retry(req.org, req.params.id))));
automation.post("/dead/:id/close", handle(async (req, res) => { await M.DeadLetter.updateOne({ _id: req.params.id, organizationId: req.org }, { status: "closed" }); res.json({ ok: true }); }));
// Start a workflow by hand (test)
automation.post("/run/:key", handle(async (req, res) => {
  const w = WORKFLOWS.find((x) => x.key === req.params.key);
  if (!w) throw fail(404, "Unknown workflow");
  res.json(await events.startRun(req.org, { ...w, engine: "n8n" }, w.event || "manual", req.body.payload || {}, `${w.key}:manual:${Date.now()}`));
}));

/* ---------- /api/audit, /api/governance, /api/me ---------- */
const auditRoutes = express.Router();
auditRoutes.get("/", handle(async (req, res) => {
  const q = { organizationId: req.org };
  for (const k of ["action", "entity", "entityId", "actorId"]) if (req.query[k]) q[k] = String(req.query[k]);
  if (req.query.q) q.summary = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  res.json(await M.AuditLog.find(q).sort({ createdAt: -1 }).limit(300).lean());
}));
const governanceRoutes = express.Router();
governanceRoutes.get("/", handle(async (req, res) => res.json({ kinds: Object.keys(governance.KINDS), exports: await M.ExportJob.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(30).lean(), deletions: await M.DeletionRequest.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(50).lean(), retention: { defaults: governance.RETENTION_DEFAULTS, own: await M.DataRetentionPolicy.find({ organizationId: req.org }).lean() } })));
governanceRoutes.post("/export", handle(async (req, res) => { need(req, "data.export"); const k = governance.KINDS[req.body.kind]; if (k) need(req, k[1]); else need(req, "*"); res.json(await governance.startExport(req.org, req.body, req.user)); }));
governanceRoutes.get("/export/:id", handle(async (req, res) => {
  const j = await M.ExportJob.findOne({ _id: req.params.id, organizationId: req.org }).lean();
  if (!j?.file) throw fail(404, "Not ready");
  const k = governance.KINDS[j.kind.split(":")[0]]; if (k) need(req, k[1]); else need(req, "*");
  res.setHeader("Content-Disposition", `attachment; filename="${j.kind.replace(":", ".")}"`);
  res.type(j.file.split(".").pop()).send(await storage.get(j.file));
}));
governanceRoutes.post("/erase", handle(async (req, res) => { if (String(req.body.subject || "").length < 5) throw fail(400, "Write a phone number, email or customer id"); res.json(await governance.erase(req.org, req.body.subject, { by: req.user })); }));
governanceRoutes.put("/retention", handle(async (req, res) => {
  const { entity, days } = req.body;
  if (!(entity in governance.RETENTION_DEFAULTS)) throw fail(400, "Unknown data");
  await M.DataRetentionPolicy.updateOne({ organizationId: req.org, entity }, { days: Math.max(0, Math.min(3650, Number(days) || 0)) }, { upsert: true });
  res.json({ ok: true });
}));

const me = express.Router();
me.get("/", handle(async (req, res) => res.json({ user: req.user, role: req.role, perms: req.perms, preferences: await M.NotificationPreference.findOne({ organizationId: req.org, userId: req.user.id }).lean() })));
// "Send test notification" (Security): an email to me and an alert on my devices, with the result of each
me.post("/test-notification", handle(async (req, res) => {
  const N = require("../platform/notifications"), base = require("../config").PUBLIC_BASE_URL;
  const [email, push] = await Promise.all([
    N.sendEmailNow(req.user.email, "MarketingFlow test notification", "Email notifications work for your account.", base ? `${base}/#security` : ""),
    require("../services/push").pushToUser(req.org, req.user.id, { title: "MarketingFlow test ✅", body: "Phone / computer alerts work on this device.", url: "/#security" }),
  ]);
  res.json({ email: { ...email, to: req.user.email }, push, status: N.emailStatus() });
}));
me.get("/notification-status", handle(async (req, res) => {
  const P = require("../services/push");
  res.json({ email: require("../platform/notifications").emailStatus(), push: P.pushReady(), devices: await M.PushSubscription.countDocuments({ organizationId: req.org, userId: req.user.id }) });
}));
me.put("/preferences", handle(async (req, res) => {
  const d = pick(req.body, ["channels", "quietFrom", "quietTo", "digest", "muted"]);
  for (const k of ["quietFrom", "quietTo"]) if (d[k] && !/^\d{2}:\d{2}$/.test(d[k])) throw fail(400, "Write times like 22:00");
  res.json(await M.NotificationPreference.findOneAndUpdate({ organizationId: req.org, userId: req.user.id }, d, { upsert: true, new: true }).lean());
}));
// Filters somebody saved for a page (ads, calendar, analytics): only for this person
me.get("/filters", handle(async (req, res) => res.json(await M.SavedFilter.find({ organizationId: req.org, userId: req.user.id, ...(req.query.page ? { page: String(req.query.page) } : {}) }).sort({ name: 1 }).limit(60).lean())));
me.post("/filters", handle(async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60), page = String(req.body.page || "").trim().slice(0, 30), f = req.body.filter;
  if (!name || !page || !f || typeof f !== "object" || Array.isArray(f)) throw fail(400, "Write a name");
  const filter = Object.fromEntries(Object.entries(f).filter(([k, v]) => /^\w{1,30}$/.test(k) && ["string", "number", "boolean"].includes(typeof v) && v !== "").slice(0, 20).map(([k, v]) => [k, String(v).slice(0, 100)]));
  if ((await M.SavedFilter.countDocuments({ organizationId: req.org, userId: req.user.id })) >= 60) throw fail(400, "At most 60 saved filters");
  res.json(await M.SavedFilter.findOneAndUpdate({ organizationId: req.org, userId: req.user.id, page, name }, { filter }, { upsert: true, new: true }).lean());
}));
me.delete("/filters/:id", handle(async (req, res) => { const r = await M.SavedFilter.deleteOne({ _id: req.params.id, organizationId: req.org, userId: req.user.id }); if (!r.deletedCount) throw fail(404, "Not found"); res.json({ ok: true }); }));
me.put("/language", handle(async (req, res) => { await runSystem(() => M.User.updateOne({ _id: req.user.id }, { language: req.body.language === "bn" ? "bn" : "en" })); forgetSessions(); res.json({ ok: true }); }));

module.exports = { onboarding, workspaces, team, agency, billing, approvalRoutes, automation, auditRoutes, governanceRoutes, me };
