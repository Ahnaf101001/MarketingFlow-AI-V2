// Operations of the DIT-AISA-SRS-001 layer that are small enough to live together:
// Idempotency-Key handling, couriers (M13), comment rules (M11), campaigns (M19), leads (M15), inbox notes / read markers / tags (M06).
const M = require("../models");
const { fail } = require("../lib/errors");
const { sha256, isDup, opKey } = require("./util");
const audit = require("./audit");

// ---------- Idempotency-Key (Section 10): same key + body → the first answer again; same key + other body → 409 ----------
function idempotent({ required = false } = {}) {
  return async (req, res, next) => {
    const key = String(req.headers["idempotency-key"] || "").trim();
    if (!key) return required ? res.status(400).json({ ok: false, data: null, error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: "This action needs an Idempotency-Key header", retryable: false }, request_id: req.requestId || null }) : next();
    if (key.length > 200) return res.status(400).json({ ok: false, data: null, error: { code: "INVALID", message: "Idempotency-Key is too long", retryable: false }, request_id: req.requestId || null });
    const where = { organizationId: req.org, actorKey: String(req.user?.id || "anon"), routeKey: `${req.method} ${req.baseUrl}${req.route?.path || req.path}`, requestKey: key };
    const bodyHash = sha256(req.body || {});
    const prior = await M.AisaIdempotencyKey.findOne(where).lean();
    if (prior) {
      if (prior.bodyHash !== bodyHash) return res.status(409).json({ ok: false, data: null, error: { code: "IDEMPOTENCY_MISMATCH", message: "This Idempotency-Key was used with a different request", retryable: false }, request_id: req.requestId || null });
      if (prior.state === "done") { res.setHeader("Idempotent-Replay", "true"); return res.status(prior.status || 200).json(prior.result); }
      return res.status(409).json({ ok: false, data: null, error: { code: "IN_PROGRESS", message: "The same request is still running", retryable: true }, request_id: req.requestId || null });
    }
    try { await M.AisaIdempotencyKey.create({ ...where, bodyHash }); } catch (e) { if (isDup(e)) return res.status(409).json({ ok: false, data: null, error: { code: "IN_PROGRESS", message: "The same request is still running", retryable: true }, request_id: req.requestId || null }); throw e; }
    const json = res.json.bind(res);
    // the result is stored BEFORE the answer leaves: a client that retries at once gets the replay, never "still running"
    res.json = (body) => {
      const done = res.statusCode < 500 ? M.AisaIdempotencyKey.updateOne(where, { $set: { state: "done", status: res.statusCode, result: body } }) : M.AisaIdempotencyKey.deleteOne(where);
      Promise.resolve(done).catch(() => {}).then(() => json(body));
      return res;
    };
    next();
  };
}

// ---------- couriers: secret references only; partner validation decides "connected" ----------
const COURIERS = { pathao: "PATHAO", steadfast: "STEADFAST", redx: "REDX" };
async function addCourier(org, { provider, accountRef, secretRef, autoBook = false }, actorId) {
  if (!COURIERS[provider]) throw fail(400, "Courier must be pathao, steadfast or redx", "INVALID");
  if (!String(accountRef || "").trim()) throw fail(400, "Account reference is required", "REQUIRED");
  if (secretRef && !/^[A-Z][A-Z0-9_]{2,60}$/.test(secretRef)) throw fail(400, "secretRef is the NAME of a server secret (e.g. PATHAO_SHOP1_KEY), never the secret itself", "INVALID_SECRET_REF");
  const c = await M.AisaCourierConnection.create({ organizationId: org, provider, accountRef: String(accountRef).trim().slice(0, 80), secretRef: secretRef || "", autoBook: !!autoBook });
  await audit.tenant(org, { actorId, action: "courier.connected", entityType: "courier", entityId: c._id, after: { provider } });
  return c.toObject();
}
async function testCourier(org, id) {
  const c = await M.AisaCourierConnection.findOne({ _id: id, organizationId: org }).lean();
  if (!c) throw fail(404, "Courier connection not found", "NOT_FOUND");
  const hasSecret = !!(c.secretRef && process.env[c.secretRef]);
  const partner = String(process.env[`${COURIERS[c.provider]}_PARTNER_VALIDATED`] || "") === "1";
  const status = hasSecret && partner ? "connected" : hasSecret ? "degraded" : "pending";
  const lastError = status === "connected" ? "" : !hasSecret ? "The secret is not set on the server yet" : "Partner validation with the courier is pending: bookings stay manual";
  return M.AisaCourierConnection.findOneAndUpdate({ _id: id, organizationId: org }, { $set: { status, lastError, lastTestAt: new Date() } }, { new: true }).select("-secretRef").lean();
}
const listCouriers = (org) => M.AisaCourierConnection.find({ organizationId: org }).select("-secretRef").sort({ createdAt: -1 }).lean();

// ---------- comment rules (M11) ----------
const PII = /(\b01[3-9]\d{8}\b|\+?880\d{10}|@[a-z0-9.-]+\.[a-z]{2,}|order\s*#?\d+|অর্ডার\s*#?\d+|house|road|বাসা|রোড)/i;
function classifyComment(text) {
  const t = String(text || "");
  if (/(http|www\.|t\.me|whatsapp\.com\/|earn money|crypto|bet)/i.test(t)) return "spam";
  if (/(complain|refund|fraud|worst|bad|damaged|অভিযোগ|রিফান্ড|প্রতারণা|খারাপ|নষ্ট|পাইনি)/i.test(t)) return "complaint";
  if (/(price|dam|দাম|koto|কত|available|stock|আছে|size|সাইজ|order|অর্ডার|inbox|ইনবক্স)/i.test(t)) return "product_inquiry";
  return "general";
}
// Picks the rule and the actions for one comment; records each action once (unique comment × rule × type). send = { public, private, handoff }
async function applyCommentRules(org, comment, send = {}) {
  const rules = await M.AisaCommentRule.find({ organizationId: org, enabled: true, $or: [{ postRef: null }, { postRef: String(comment.postRef || "") }] }).sort({ postRef: -1, createdAt: 1 }).lean();
  if (!rules.length) return null;
  const cls = classifyComment(comment.text);
  const rule = rules.find((r) => (r.trigger?.classes || ["product_inquiry"]).includes(cls) && (!(r.trigger?.keywords || []).length || r.trigger.keywords.some((k) => String(comment.text || "").toLowerCase().includes(String(k).toLowerCase()))));
  if (!rule) return { class: cls, rule: null, actions: [] };
  const actions = [];
  const once = async (actionType, fn) => {
    try { await M.AisaCommentAction.create({ organizationId: org, commentId: String(comment.id), ruleId: rule._id, actionType }); } catch (e) { if (isDup(e)) { actions.push({ actionType, state: "duplicate" }); return; } throw e; }
    try { const r = await fn(); await M.AisaCommentAction.updateOne({ organizationId: org, commentId: String(comment.id), ruleId: rule._id, actionType }, { $set: { state: r?.skipped ? "skipped" : "done", providerRef: r?.id || null, reason: r?.skipped || "" } }); actions.push({ actionType, state: r?.skipped ? "skipped" : "done", reason: r?.skipped }); }
    catch (e) { await M.AisaCommentAction.updateOne({ organizationId: org, commentId: String(comment.id), ruleId: rule._id, actionType }, { $set: { state: "failed", reason: String(e.message).slice(0, 200) } }); actions.push({ actionType, state: "failed" }); }
  };
  const personal = PII.test(String(comment.text || ""));
  if (cls === "spam") return { class: cls, rule: rule._id, actions };
  if (cls === "complaint" || personal) { // personal details or a complaint: never answered with details in public (AC-M11-03)
    await once("handoff", () => (send.handoff ? send.handoff(comment, rule) : { skipped: "no handoff sender" }));
    return { class: cls, rule: rule._id, actions };
  }
  const pub = String(rule.response?.publicReply || "").trim();
  if (pub) await once("public_reply", () => (PII.test(pub) ? { skipped: "reply text contains personal data" } : send.public ? send.public(comment, pub) : { skipped: "no public sender" }));
  const priv = String(rule.response?.privateReply || "").trim();
  if (priv) {
    const ageDays = comment.createdAt ? (Date.now() - new Date(comment.createdAt)) / 86400e3 : 0;
    await once("private_reply", () => (ageDays > 7 || comment.privateReplyAllowed === false ? { skipped: "private reply window closed" } : send.private ? send.private(comment, priv) : { skipped: "no private sender" })); // AC-M11-02
  }
  return { class: cls, rule: rule._id, actions };
}

// ---------- campaigns (M19): consent snapshot, approval by another person, consent again at send time, pause stops unsent ----------
async function consentGranted(org, address) {
  const last = await M.ConsentRecord.findOne({ organizationId: org, address: String(address) }).sort({ at: -1, createdAt: -1 }).lean();
  return last?.granted === true; // unknown consent is excluded
}
async function createCampaign(org, { name, channel = "messenger", templateId = null, recipients = [], scheduledAt = null, budgetPoisha = 0 }, actorId) {
  const audience = [];
  for (const r of [...new Set([].concat(recipients).map(String))].slice(0, 5000)) if (await consentGranted(org, r)) audience.push(r);
  const c = await M.AisaCampaign.create({ organizationId: org, createdBy: actorId, name: String(name || "").trim() || "Campaign", channel, templateId, scheduledAt, budgetPoisha: Math.max(0, parseInt(budgetPoisha, 10) || 0), audienceVersion: 1, audienceSize: audience.length, segment: { recipients: audience } });
  return { ...c.toObject(), excluded: [].concat(recipients).length - audience.length };
}
const MARKETING_CHANNELS = ["whatsapp"]; // Messenger / Instagram have no general marketing-message API for this product
async function approveCampaign(org, id, approverId) {
  const c = await M.AisaCampaign.findOne({ _id: id, organizationId: org }).lean();
  if (!c) throw fail(404, "Campaign not found", "NOT_FOUND");
  if (c.createdBy === approverId) throw fail(403, "Another person with campaign rights must approve", "DUAL_APPROVAL");
  return M.AisaCampaign.findOneAndUpdate({ _id: id, organizationId: org, state: "draft" }, { $set: { approvedBy: approverId, state: c.scheduledAt ? "scheduled" : "draft" } }, { new: true }).lean();
}
async function launchCampaign(org, id) {
  const c = await M.AisaCampaign.findOne({ _id: id, organizationId: org }).lean();
  if (!c) throw fail(404, "Campaign not found", "NOT_FOUND");
  if (!c.approvedBy) throw fail(422, "The campaign is not approved", "NOT_APPROVED");
  if (!MARKETING_CHANNELS.includes(c.channel)) throw fail(422, `${c.channel} has no supported marketing-message API: the campaign can't launch`, "CHANNEL_UNSUPPORTED");
  const t = c.templateId ? await M.AisaChannelTemplate.findOne({ _id: c.templateId, organizationId: org }).lean() : null;
  if (!t || t.approvalState !== "approved") throw fail(422, "The template is not approved by the channel", "TEMPLATE_NOT_APPROVED");
  for (const r of c.segment?.recipients || []) await M.AisaCampaignDelivery.updateOne({ organizationId: org, campaignId: c._id, recipientKey: r }, { $setOnInsert: { organizationId: org, campaignId: c._id, recipientKey: r, state: "queued" } }, { upsert: true });
  return M.AisaCampaign.findOneAndUpdate({ _id: id, organizationId: org, state: { $in: ["draft", "scheduled", "paused"] } }, { $set: { state: "running" } }, { new: true }).lean();
}
async function pauseCampaign(org, id) { return M.AisaCampaign.findOneAndUpdate({ _id: id, organizationId: org, state: { $in: ["running", "scheduled"] } }, { $set: { state: "paused" } }, { new: true }).lean(); }
// One delivery batch. send(recipientKey) does the channel call.
async function sendCampaignBatch(org, id, send, limit = 50) {
  const out = { sent: 0, skipped: 0, failed: 0, stopped: false };
  const rows = await M.AisaCampaignDelivery.find({ organizationId: org, campaignId: id, state: "queued" }).limit(limit).lean();
  for (const d of rows) {
    const c = await M.AisaCampaign.findOne({ _id: id, organizationId: org }).select("state").lean();
    if (c?.state !== "running") { out.stopped = true; break; } // pause stops unsent work (AC-M19-03)
    if (!(await consentGranted(org, d.recipientKey))) { await M.AisaCampaignDelivery.updateOne({ _id: d._id, organizationId: org, state: "queued" }, { $set: { state: "skipped", skipReason: "opted out" } }); out.skipped++; continue; } // AC-M19-01
    try { const r = await send(d.recipientKey); await M.AisaCampaignDelivery.updateOne({ _id: d._id, organizationId: org, state: "queued" }, { $set: { state: "sent", providerMessageId: r?.id || null }, $inc: { attempts: 1 } }); out.sent++; }
    catch (e) { await M.AisaCampaignDelivery.updateOne({ _id: d._id, organizationId: org }, { $set: { state: "failed", skipReason: String(e.message).slice(0, 120) }, $inc: { attempts: 1 } }); out.failed++; }
  }
  if (!out.stopped && !(await M.AisaCampaignDelivery.exists({ organizationId: org, campaignId: id, state: "queued" }))) await M.AisaCampaign.updateOne({ _id: id, organizationId: org, state: "running" }, { $set: { state: "completed" } });
  return out;
}
async function campaignReport(org, id) {
  const rows = await M.AisaCampaignDelivery.aggregate([{ $match: { organizationId: org, campaignId: String(id) } }, { $group: { _id: "$state", n: { $sum: 1 } } }]);
  return Object.fromEntries(["queued", "sent", "delivered", "failed", "skipped"].map((s) => [s, rows.find((r) => r._id === s)?.n || 0]));
}

// ---------- leads (M15) ----------
const LEAD_NEXT = { new: ["qualified", "interested", "lost"], qualified: ["interested", "won", "lost"], interested: ["won", "lost", "qualified"], won: [], lost: ["new"] };
async function createLead(org, { conversationId = null, customerId = null, intent = "", opportunity = "" }, actorId) {
  const key = opKey(org, conversationId || customerId || "manual", "lead", String(opportunity || intent).toLowerCase());
  return M.AisaLead.findOneAndUpdate({ organizationId: org, opportunityKey: key }, { $setOnInsert: { organizationId: org, opportunityKey: key, conversationId, customerId, intent: String(intent).slice(0, 120), stage: "new", createdBy: actorId, history: [{ stage: "new", at: new Date(), by: actorId }] } }, { upsert: true, new: true }).lean().catch(async (e) => { if (isDup(e)) return M.AisaLead.findOne({ organizationId: org, opportunityKey: key }).lean(); throw e; });
}
async function setLeadStage(org, id, { stage, outcomeRef = null, note = "", reason = "" }, actor) {
  const l = await M.AisaLead.findOne({ _id: id, organizationId: org }).lean();
  if (!l) throw fail(404, "Lead not found", "NOT_FOUND");
  if (!(LEAD_NEXT[l.stage] || []).includes(stage)) throw fail(409, `A ${l.stage} lead can't move to ${stage}`, "INVALID_TRANSITION");
  if (stage === "won") {
    const evidence = outcomeRef && ((await M.Order.exists({ organizationId: org, $or: [{ _id: String(outcomeRef) }, { orderNo: String(outcomeRef) }] })) || (await M.AisaBooking.exists({ organizationId: org, _id: String(outcomeRef), status: { $in: ["confirmed", "checked_in", "completed"] } })));
    const authorised = actor.isManager && String(note).trim().length >= 10;
    if (!evidence && !authorised) throw fail(422, "Won needs a linked order or booking, or a manager's note (at least 10 characters)", "WON_NEEDS_EVIDENCE"); // AC-M15-02
  }
  return M.AisaLead.findOneAndUpdate({ _id: id, organizationId: org, stage: l.stage }, { $set: { stage, outcomeRef: outcomeRef || l.outcomeRef, outcomeNote: note || l.outcomeNote }, $push: { history: { stage, at: new Date(), by: actor.id, reason: String(reason).slice(0, 200) } } }, { new: true }).lean();
}

// ---------- inbox: internal notes (never sent), read markers, tags ----------
async function addNote(org, conversationId, body, authorId) {
  if (!(await M.Conversation.exists({ _id: String(conversationId), organizationId: org }))) throw fail(404, "Conversation not found", "NOT_FOUND");
  if (!String(body || "").trim()) throw fail(400, "Write the note", "REQUIRED");
  return (await M.AisaNote.create({ organizationId: org, conversationId: String(conversationId), authorId, body: String(body).slice(0, 4000) })).toObject();
}
const notes = (org, conversationId) => M.AisaNote.find({ organizationId: org, conversationId: String(conversationId) }).sort({ createdAt: 1 }).limit(500).lean();
async function markRead(org, conversationId, userId, lastSequence) {
  const n = Math.max(0, parseInt(lastSequence, 10) || 0);
  // monotonic: a late, older marker never moves it back
  await M.AisaReadMarker.updateOne({ organizationId: org, conversationId: String(conversationId), userId }, { $max: { lastSequence: n }, $set: { lastReadAt: new Date() }, $setOnInsert: { organizationId: org, conversationId: String(conversationId), userId } }, { upsert: true }).catch((e) => { if (!isDup(e)) throw e; });
  return M.AisaReadMarker.findOne({ organizationId: org, conversationId: String(conversationId), userId }).lean();
}
async function tag(org, { name, entityType = "conversation", entityId }) {
  if (!String(name || "").trim()) throw fail(400, "Tag name is required", "REQUIRED");
  const model = { conversation: M.Conversation, customer: M.Customer, order: M.Order, lead: M.AisaLead }[entityType];
  if (!model) throw fail(400, "Unknown entity type", "INVALID");
  if (!(await model.exists({ _id: String(entityId), organizationId: org }))) throw fail(404, "Not found in this workspace", "NOT_FOUND");
  const t = await M.AisaTag.findOneAndUpdate({ organizationId: org, name: String(name).trim().slice(0, 40) }, { $setOnInsert: { organizationId: org, name: String(name).trim().slice(0, 40) } }, { upsert: true, new: true }).lean().catch(async (e) => { if (isDup(e)) return M.AisaTag.findOne({ organizationId: org, name: String(name).trim().slice(0, 40) }).lean(); throw e; });
  await M.AisaEntityTag.updateOne({ organizationId: org, tagId: t._id, entityType, entityId: String(entityId) }, { $setOnInsert: { organizationId: org, tagId: t._id, entityType, entityId: String(entityId) } }, { upsert: true }).catch((e) => { if (!isDup(e)) throw e; });
  return t;
}

module.exports = { idempotent, addCourier, testCourier, listCouriers, classifyComment, applyCommentRules, createCampaign, approveCampaign, launchCampaign, pauseCampaign, sendCampaignBatch, campaignReport, createLead, setLeadStage, addNote, notes, markRead, tag, consentGranted, LEAD_NEXT };
