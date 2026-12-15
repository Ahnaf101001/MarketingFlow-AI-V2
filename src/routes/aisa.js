// /api/v1/aisa: the DIT-AISA-SRS-001 workspace API. Every answer is { ok, data, error, request_id }; lists are
// { items, nextCursor, asOf } with cursor pagination; commits (top-ups, booking confirmation) need an Idempotency-Key.
// The tenant comes from the logged-in membership (req.org), never from the body.
const express = require("express");
const M = require("../models");
const { fail } = require("../lib/errors");
const { need, can } = require("../platform/permissions");
const { envelope: E, page, pick } = require("../aisa/util");
const agents = require("../aisa/agents");
const wallet = require("../aisa/wallet");
const booking = require("../aisa/booking");
const followups = require("../aisa/followups");
const workflows = require("../aisa/workflows");
const gen = require("../aisa/generation");
const ops = require("../aisa/ops");
const tools = require("../aisa/tools");
const realtime = require("../aisa/realtime");
const audit = require("../aisa/audit");

const router = express.Router();
const id = (req) => String(req.params.id);
const actor = (req) => req.user.id;
const isManager = (req) => req.role === "owner" || /manager|admin/i.test(String(req.role || ""));
const listOf = (Model, req, filter = {}, select) => page(Model, { organizationId: req.org, ...filter }, { limit: req.query.limit, cursor: req.query.cursor, select });

// ---------- overview of the modules (M01–M24 status for this workspace) ----------
router.get("/overview", E(async (req) => {
  const org = req.org, c = (Model, f = {}) => Model.countDocuments({ organizationId: org, ...f });
  const w = await wallet.wallet(org);
  const [agentsN, published, services, bookings, couriers, rules, fu, cr, wf, camp, leads] = await Promise.all([c(M.AisaAgent), c(M.AisaAgent, { activeVersionId: { $ne: null } }), c(M.AisaService), c(M.AisaBooking, { status: "confirmed" }), c(M.AisaCourierConnection), c(M.AisaFollowupRule), c(M.AisaFollowup, { state: "scheduled" }), c(M.AisaCommentRule), c(M.AisaWorkflow), c(M.AisaCampaign), c(M.AisaLead)]);
  return { wallet: { postedPoisha: w.postedPoisha, heldPoisha: w.heldPoisha, availablePoisha: w.availablePoisha, low: w.low }, agents: { total: agentsN, published }, booking: { services, confirmed: bookings }, couriers, followups: { rules, scheduled: fu }, commentRules: cr, workflows: wf, campaigns: camp, leads, readiness: await agents.readiness(org), realtime: realtime.stats(), paidAi: "off unless a Platform Admin opens the paid-AI lock" };
}));

// ---------- M04 agents ----------
router.get("/models", E(async () => (await agents.listModels()).map(({ providerKeyRef, ...m }) => m)));
router.get("/tools", E(async () => ({ allowlist: tools.TOOL_NAMES, mutating: [...tools.MUTATING], definitions: tools.definitions() })));
router.get("/agents", E(async (req) => { need(req, "settings.view"); return listOf(M.AisaAgent, req); }));
router.post("/agents", E(async (req, res) => { need(req, "settings.edit"); const b = pick(req.body, ["name", "config"], ["name"]); res.status(201); return agents.create(req.org, b, actor(req)); }));
router.get("/agents/:id", E(async (req) => { need(req, "settings.view"); const a = await agents.get(req.org, id(req)); return { ...a, problems: await agents.validate(req.org, a.draft), versions: await agents.versions(req.org, a._id), channels: await M.AisaAgentChannel.find({ organizationId: req.org, agentId: a._id }).lean() }; }));
router.put("/agents/:id/draft", E(async (req) => { need(req, "settings.edit"); return agents.saveDraft(req.org, id(req), pick(req.body, ["config", "expectedRevision"], ["config"]), actor(req)); }));
router.post("/agents/:id/validate", E(async (req) => { need(req, "settings.view"); const a = await agents.get(req.org, id(req)); const problems = [...(await agents.validate(req.org, a.draft)), ...(await agents.readiness(req.org)).map((m) => ({ field: "workspace", message: m }))]; return { ok: !problems.length, problems }; }));
router.post("/agents/:id/publish", E(async (req, res) => { need(req, "settings.edit"); res.status(201); return agents.publish(req.org, id(req), pick(req.body, ["expectedRevision"]), actor(req)); }));
router.post("/agents/:id/rollback", E(async (req) => { need(req, "settings.edit"); return agents.rollback(req.org, id(req), pick(req.body, ["versionId", "expectedRevision"], ["versionId"]), actor(req)); }));
router.get("/agents/:id/versions", E(async (req) => { need(req, "settings.view"); return agents.versions(req.org, id(req)); }));
router.post("/agents/:id/channels", E(async (req) => { need(req, "settings.edit"); const b = pick(req.body, ["channel", "enabled"], ["channel"]); return agents.setChannel(req.org, id(req), b.channel, !!b.enabled, actor(req)); }));
router.post("/agents/:id/playground", E(async (req) => { need(req, "settings.view"); return agents.playground(req.org, id(req), pick(req.body, ["message", "toolCalls"])); }));

// ---------- M23 wallet ----------
router.get("/wallet", E(async (req) => { need(req, "billing.view"); return { ...(await wallet.wallet(req.org)), priceBook: await wallet.currentPriceBook() }; }));
router.get("/wallet/transactions", E(async (req) => { need(req, "billing.view"); return listOf(M.AisaWalletEntry, req); }));
router.get("/usage-events", E(async (req) => { need(req, "billing.view"); return listOf(M.AisaUsageEvent, req); }));
router.post("/wallet/topups", ops.idempotent({ required: true }), E(async (req, res) => { need(req, "billing.edit"); res.status(201); return wallet.createTopup(req.org, pick(req.body, ["amountPoisha", "currency", "gateway"], ["amountPoisha"])); }));
router.get("/wallet/topups", E(async (req) => { need(req, "billing.view"); return listOf(M.AisaTopup, req); }));
router.put("/wallet/budget", E(async (req) => {
  need(req, "billing.edit");
  const b = pick(req.body, ["lowBalancePoisha", "dailyBudgetPoisha"]);
  const set = {};
  for (const k of Object.keys(b)) { const n = Number(b[k]); if (!Number.isSafeInteger(n) || n < 0) throw fail(400, `${k} must be whole poisha`, "INVALID_AMOUNT"); set[k] = n; }
  await wallet.wallet(req.org);
  return M.AisaWallet.findOneAndUpdate({ organizationId: req.org, currency: "BDT" }, { $set: set }, { new: true }).lean();
}));
router.get("/wallet/reconcile", E(async (req) => { need(req, "billing.view"); return wallet.reconcile(req.org); }));
router.get("/wallet/adjustments", E(async (req) => { need(req, "billing.view"); return listOf(M.AisaAdjustment, req); }));

// ---------- M18 booking ----------
router.get("/services", E(async (req) => { need(req, "orders.view"); const s = await M.AisaService.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(); const r = await M.AisaResource.find({ organizationId: req.org }).lean(); return s.map((x) => ({ ...x, resources: r.filter((y) => y.serviceId === x._id) })); }));
router.post("/services", E(async (req, res) => { need(req, "orders.edit"); res.status(201); return booking.createService(req.org, pick(req.body, ["name", "durationMin", "pricePoisha", "capacity", "leadTimeMin", "cancelPolicy", "schedule", "resources"], ["name"])); }));
router.get("/services/:id/slots", E(async (req) => { need(req, "orders.view"); return booking.searchSlots(req.org, { serviceId: id(req), from: req.query.from, to: req.query.to, limit: Number(req.query.limit) || 20 }); }));
router.get("/bookings", E(async (req) => { need(req, "orders.view"); return listOf(M.AisaBooking, req, req.query.status ? { status: String(req.query.status) } : {}); }));
router.post("/bookings/hold", E(async (req, res) => { need(req, "orders.edit"); res.status(201); return booking.hold(req.org, pick(req.body, ["serviceId", "slotRef", "resourceId", "startsAt", "contact"], ["serviceId"])); }));
router.post("/bookings/:id/confirm", ops.idempotent({ required: true }), E(async (req, res) => { need(req, "orders.edit"); res.status(201); return booking.confirm(req.org, id(req), { confirmKey: `staff:${req.headers["idempotency-key"]}` }); }));
router.post("/bookings/:id/reschedule", E(async (req) => { need(req, "orders.edit"); return booking.reschedule(req.org, id(req), pick(req.body, ["startsAt", "resourceId"], ["startsAt"])); }));
router.post("/bookings/:id/status", E(async (req) => { need(req, "orders.edit"); return booking.setStatus(req.org, id(req), pick(req.body, ["status"], ["status"]).status); }));

// ---------- M13 couriers ----------
router.get("/couriers", E(async (req) => { need(req, "fulfilment.view"); return ops.listCouriers(req.org); }));
router.post("/couriers", E(async (req, res) => { need(req, "fulfilment.edit"); res.status(201); const c = await ops.addCourier(req.org, pick(req.body, ["provider", "accountRef", "secretRef", "autoBook"], ["provider", "accountRef"]), actor(req)); delete c.secretRef; return c; }));
router.post("/couriers/:id/test", E(async (req) => { need(req, "fulfilment.edit"); return ops.testCourier(req.org, id(req)); }));

// ---------- M16 follow-ups ----------
router.get("/followup-rules", E(async (req) => { need(req, "automation.view"); return M.AisaFollowupRule.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(); }));
router.post("/followup-rules", E(async (req, res) => { need(req, "automation.edit"); res.status(201); return followups.createRule(req.org, pick(req.body, ["name", "triggerType", "config"], ["name", "triggerType"]), actor(req)); }));
router.post("/followup-rules/:id/enable", E(async (req) => {
  need(req, "automation.edit");
  const on = !!pick(req.body, ["enabled"]).enabled;
  const r = await M.AisaFollowupRule.findOneAndUpdate({ _id: id(req), organizationId: req.org }, { $set: { enabled: on }, $inc: { version: 1 } }, { new: true }).lean();
  if (!r) throw fail(404, "Rule not found", "NOT_FOUND");
  if (!on) r.canceled = await followups.cancelForRule(req.org, r._id);
  return r;
}));
router.get("/followups", E(async (req) => { need(req, "automation.view"); return listOf(M.AisaFollowup, req, req.query.state ? { state: String(req.query.state) } : {}); }));
router.post("/followups/:id/cancel", E(async (req) => { need(req, "automation.edit"); const f = await M.AisaFollowup.findOneAndUpdate({ _id: id(req), organizationId: req.org, state: "scheduled" }, { $set: { state: "canceled", reason: "canceled by staff" } }, { new: true }).lean(); if (!f) throw fail(409, "Not scheduled", "INVALID_STATE"); return f; }));

// ---------- M11 comment rules ----------
router.get("/comment-rules", E(async (req) => { need(req, "comments.view"); return M.AisaCommentRule.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(); }));
router.post("/comment-rules", E(async (req, res) => { need(req, "comments.reply"); const b = pick(req.body, ["name", "channel", "postRef", "trigger", "response"], ["name"]); res.status(201); return (await M.AisaCommentRule.create({ organizationId: req.org, createdBy: actor(req), ...b, enabled: false })).toObject(); }));
router.put("/comment-rules/:id", E(async (req) => { need(req, "comments.reply"); const b = pick(req.body, ["name", "postRef", "trigger", "response"]); const r = await M.AisaCommentRule.findOneAndUpdate({ _id: id(req), organizationId: req.org }, { $set: b, $inc: { version: 1 } }, { new: true }).lean(); if (!r) throw fail(404, "Rule not found", "NOT_FOUND"); return r; }));
router.post("/comment-rules/:id/enable", E(async (req) => { need(req, "comments.reply"); const r = await M.AisaCommentRule.findOneAndUpdate({ _id: id(req), organizationId: req.org }, { $set: { enabled: !!pick(req.body, ["enabled"]).enabled } }, { new: true }).lean(); if (!r) throw fail(404, "Rule not found", "NOT_FOUND"); return r; }));
router.post("/comment-rules/preview", E(async (req) => { need(req, "comments.view"); const b = pick(req.body, ["text", "postRef"], ["text"]); return { class: ops.classifyComment(b.text) }; }));

// ---------- M20 workflows ----------
router.get("/workflows", E(async (req) => { need(req, "automation.view"); return M.AisaWorkflow.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(); }));
router.post("/workflows", E(async (req, res) => { need(req, "automation.edit"); res.status(201); return workflows.create(req.org, pick(req.body, ["name", "graph"], ["name"]), actor(req)); }));
router.get("/workflows/:id", E(async (req) => { need(req, "automation.view"); const w = await M.AisaWorkflow.findOne({ _id: id(req), organizationId: req.org }).lean(); if (!w) throw fail(404, "Workflow not found", "NOT_FOUND"); return { ...w, problems: await workflows.validate(req.org, w.draft), versions: await M.AisaWorkflowVersion.find({ organizationId: req.org, workflowId: w._id }).sort({ versionNo: -1 }).lean(), nodeTypes: workflows.NODE_TYPES, triggers: workflows.TRIGGERS }; }));
router.put("/workflows/:id/draft", E(async (req) => { need(req, "automation.edit"); return workflows.saveDraft(req.org, id(req), pick(req.body, ["graph", "expectedRevision"], ["graph"])); }));
router.post("/workflows/:id/validate", E(async (req) => { need(req, "automation.view"); const w = await M.AisaWorkflow.findOne({ _id: id(req), organizationId: req.org }).lean(); if (!w) throw fail(404, "Workflow not found", "NOT_FOUND"); const problems = await workflows.validate(req.org, req.body?.graph || w.draft); return { ok: !problems.length, problems }; }));
router.post("/workflows/:id/dry-run", E(async (req) => { need(req, "automation.view"); const w = await M.AisaWorkflow.findOne({ _id: id(req), organizationId: req.org }).lean(); if (!w) throw fail(404, "Workflow not found", "NOT_FOUND"); const problems = await workflows.validate(req.org, w.draft); if (problems.length) throw Object.assign(fail(422, problems.join("; "), "INVALID_GRAPH")); const ev = pick(req.body, ["type", "data"], ["type"]); return workflows.execute(req.org, w.draft, { key: `dry:${Date.now()}`, type: ev.type, data: ev.data || {} }, { dryRun: true }); }));
router.post("/workflows/:id/publish", E(async (req, res) => { need(req, "automation.edit"); res.status(201); return workflows.publish(req.org, id(req), actor(req)); }));
router.post("/workflows/:id/pause", E(async (req) => { need(req, "automation.edit"); return workflows.setEnabled(req.org, id(req), false, actor(req)); }));
router.post("/workflows/:id/resume", E(async (req) => { need(req, "automation.edit"); return workflows.setEnabled(req.org, id(req), true, actor(req)); }));
router.get("/workflows/:id/runs", E(async (req) => { need(req, "automation.view"); const v = await M.AisaWorkflowVersion.find({ organizationId: req.org, workflowId: id(req) }).select("_id").lean(); return listOf(M.AisaWorkflowRun, req, { workflowVersionId: { $in: v.map((x) => x._id) } }); }));

// ---------- M19 campaigns ----------
router.get("/campaigns", E(async (req) => { need(req, "automation.view"); return listOf(M.AisaCampaign, req); }));
router.post("/campaigns", E(async (req, res) => { need(req, "automation.edit"); res.status(201); return ops.createCampaign(req.org, pick(req.body, ["name", "channel", "templateId", "recipients", "scheduledAt", "budgetPoisha"], ["name"]), actor(req)); }));
router.post("/campaigns/:id/approve", E(async (req) => { need(req, "automation.edit"); return ops.approveCampaign(req.org, id(req), actor(req)); }));
router.post("/campaigns/:id/launch", E(async (req) => { need(req, "automation.edit"); return ops.launchCampaign(req.org, id(req)); }));
router.post("/campaigns/:id/pause", E(async (req) => { need(req, "automation.edit"); return ops.pauseCampaign(req.org, id(req)); }));
router.get("/campaigns/:id/report", E(async (req) => { need(req, "automation.view"); return ops.campaignReport(req.org, id(req)); }));

// ---------- M15 leads ----------
router.get("/leads", E(async (req) => { need(req, "leads.view"); return listOf(M.AisaLead, req, req.query.stage ? { stage: String(req.query.stage) } : {}); }));
router.post("/leads", E(async (req, res) => { need(req, "leads.edit"); res.status(201); return ops.createLead(req.org, pick(req.body, ["conversationId", "customerId", "intent", "opportunity"], ["intent"]), actor(req)); }));
router.post("/leads/:id/stage", E(async (req) => { need(req, "leads.edit"); return ops.setLeadStage(req.org, id(req), pick(req.body, ["stage", "outcomeRef", "note", "reason"], ["stage"]), { id: actor(req), isManager: isManager(req) }); }));

// ---------- M06 / M17 inbox additions ----------
router.get("/conversations/:id/notes", E(async (req) => { need(req, "inbox.view"); return ops.notes(req.org, id(req)); }));
router.post("/conversations/:id/notes", E(async (req, res) => { need(req, "inbox.reply"); res.status(201); return ops.addNote(req.org, id(req), pick(req.body, ["body"], ["body"]).body, actor(req)); }));
router.post("/conversations/:id/read", E(async (req) => { need(req, "inbox.view"); return ops.markRead(req.org, id(req), actor(req), pick(req.body, ["lastSequence"]).lastSequence); }));
router.post("/conversations/:id/takeover", E(async (req) => {
  need(req, "inbox.reply");
  const g = await gen.bump(req.org, id(req), "HUMAN_ACTIVE");
  if (g === null) throw fail(404, "Conversation not found", "NOT_FOUND");
  await M.Conversation.updateOne({ _id: id(req), organizationId: req.org }, { $set: { aiPaused: true, assignedTo: actor(req) } }, { timestamps: false });
  const canceled = await followups.cancelForConversation(req.org, id(req), "a person took over");
  await realtime.publish(req.org, "conversation.updated", "conversation", id(req), { mode: "HUMAN_ACTIVE", generation: g });
  await audit.tenant(req.org, { actorId: actor(req), action: "conversation.takeover", entityType: "conversation", entityId: id(req) });
  return { mode: "HUMAN_ACTIVE", generation: g, followupsCanceled: canceled };
}));
// resume AI: an explicit, authorised action (inbox.assign), never for an opted-out customer (FR-M17-04, AC-M17-03)
router.post("/conversations/:id/resume", E(async (req) => {
  need(req, "inbox.assign");
  const conv = await M.Conversation.findOne({ _id: id(req), organizationId: req.org }).select("psid channel").lean();
  if (!conv) throw fail(404, "Conversation not found", "NOT_FOUND");
  if (await followups.optedOut(req.org, conv)) throw fail(422, "The customer opted out: the AI can't resume", "OPTED_OUT");
  const g = await gen.resumeAi(req.org, id(req));
  await realtime.publish(req.org, "conversation.updated", "conversation", id(req), { mode: "AI_ACTIVE", generation: g });
  await audit.tenant(req.org, { actorId: actor(req), action: "conversation.ai_resumed", entityType: "conversation", entityId: id(req) });
  return { mode: "AI_ACTIVE", generation: g };
}));
router.post("/tags", E(async (req, res) => { need(req, "inbox.reply"); res.status(201); return ops.tag(req.org, pick(req.body, ["name", "entityType", "entityId"], ["name", "entityId"])); }));
router.get("/tags", E(async (req) => { need(req, "inbox.view"); return M.AisaTag.find({ organizationId: req.org }).sort({ name: 1 }).lean(); }));

// ---------- channel templates, privacy requests, realtime catch-up ----------
router.get("/templates", E(async (req) => { need(req, "automation.view"); return M.AisaChannelTemplate.find({ organizationId: req.org }).sort({ createdAt: -1 }).lean(); }));
router.post("/templates", E(async (req, res) => { need(req, "automation.edit"); const b = pick(req.body, ["channel", "externalId", "locale", "category", "content"], ["channel", "externalId"]); res.status(201); return (await M.AisaChannelTemplate.create({ organizationId: req.org, ...b, approvalState: "draft" })).toObject(); }));
router.post("/templates/:id/state", E(async (req) => { need(req, "automation.edit"); const s = pick(req.body, ["approvalState"], ["approvalState"]).approvalState; const t = await M.AisaChannelTemplate.findOneAndUpdate({ _id: id(req), organizationId: req.org }, { $set: { approvalState: s } }, { new: true, runValidators: true }).lean(); if (!t) throw fail(404, "Template not found", "NOT_FOUND"); return t; }));
router.get("/privacy-requests", E(async (req) => { need(req, "customers.view"); return listOf(M.AisaPrivacyRequest, req); }));
router.post("/privacy-requests", E(async (req, res) => { need(req, "customers.edit"); const b = pick(req.body, ["customerId", "type", "notes"], ["type"]); res.status(201); return (await M.AisaPrivacyRequest.create({ organizationId: req.org, requestedBy: actor(req), ...b })).toObject(); }));
router.get("/events", E(async (req) => { need(req, "inbox.view"); const rows = await realtime.catchUp(req.org, req.query.cursor, 200); return { items: rows.map((e) => ({ type: e.eventType, entity: e.aggregateType, id: e.aggregateId, data: e.payload, cursor: e.sequence, at: e.createdAt })), nextCursor: rows.length ? rows[rows.length - 1].sequence : Number(req.query.cursor) || 0, asOf: new Date().toISOString() }; }));
router.get("/me/permissions", E(async (req) => ({ role: req.role, canEditAgents: can(req, "settings.edit"), canBill: can(req, "billing.edit"), canAutomate: can(req, "automation.edit"), canResume: can(req, "inbox.assign") })));

module.exports = router;
