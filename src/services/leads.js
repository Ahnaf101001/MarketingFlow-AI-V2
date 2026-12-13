// Leads (SRS 7.12): Facebook Lead Ads and other enquiries -> one CRM record -> score -> assignment -> follow-up.
const { LeadSubmission, LeadForm, SocialAccount, Customer, AssignmentRule, Membership, User, Conversation, Activity, FollowUp, Campaign } = require("../models");
const { graph } = require("../lib/graph");
const { encrypt, decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const { runSystem } = require("../lib/tenant");
const { emit } = require("../platform/events");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const crm = require("./crm");
const time = require("../lib/time");

// Field names Facebook forms use -> ours. A shop's own mapping (LeadForm.fieldMap) wins.
const MAP = { full_name: "name", name: "name", first_name: "name", phone_number: "phone", phone: "phone", mobile: "phone", email: "email", city: "district", state: "district", street_address: "address", message: "message", comments: "message" };

// Step 1: the webhook only tells the lead's id (verified in routes/webhooks.js). Same id twice = same row.
async function receive(org, { leadId, formId = "", pageId = "", adId = "", campaignId = "", createdTime = null, source = "facebook" }) {
  try {
    const row = await LeadSubmission.create({ organizationId: org, leadId: String(leadId), formId, pageId, adId, campaignId, createdTime: createdTime ? new Date(createdTime) : new Date(), source });
    await emit(org, "lead.received", { submissionId: row._id, leadId: row.leadId, formId, source }, { id: `lead:${row.leadId}` });
    return row;
  } catch (e) {
    if (e.code === 11000) return null;
    throw e;
  }
}

// Step 2: ask Meta for the answers
async function retrieve(org, submissionId) {
  const row = await LeadSubmission.findOne({ _id: submissionId, organizationId: org }).select("+data");
  if (!row) throw fail(404, "Lead not found");
  if (row.data) return row;
  const page = await SocialAccount.findOne({ organizationId: org, platform: "Facebook", accountId: row.pageId }).select("+accessToken");
  if (!page) throw fail(400, "The Page of this lead is not connected");
  const r = await graph(`/${row.leadId}`, { token: decrypt(page.accessToken), params: { fields: "field_data,created_time,ad_id,campaign_id,form_id" } }).catch(async (e) => {
    row.status = "failed"; row.error = e.message;
    await row.save();
    await notify(org, "A lead could not be read", e.message, "leads");
    throw e;
  });
  const answers = Object.fromEntries((r.field_data || []).map((f) => [f.name, (f.values || []).join(", ")]));
  Object.assign(row, { data: encrypt(JSON.stringify(answers)), formId: r.form_id || row.formId, adId: r.ad_id || row.adId, campaignId: r.campaign_id || row.campaignId, status: "retrieved", error: "" });
  await row.save();
  return row;
}

async function fieldsOf(org, row) {
  const answers = row.data ? JSON.parse(decrypt(row.data)) : {};
  const form = row.formId ? await LeadForm.findOne({ organizationId: org, formId: row.formId }).lean() : null;
  const out = { extra: {} };
  for (const [k, v] of Object.entries(answers)) { const to = form?.fieldMap?.[k] || MAP[k.toLowerCase()]; if (to) out[to] = v; else out.extra[k] = v; }
  return out;
}

// Step 3: one CRM record per person; every touch is kept for attribution
async function toCrm(org, submissionId) {
  const row = await LeadSubmission.findOne({ _id: submissionId, organizationId: org }).select("+data");
  if (!row) throw fail(404, "Lead not found");
  const f = await fieldsOf(org, row);
  const campaign = row.campaignId ? await Campaign.findOne({ organizationId: org, metaId: row.campaignId }).select("name").lean() : null;
  const c = await crm.upsert(org, { name: f.name, phone: f.phone, email: f.email, district: f.district, address: f.address, stage: "lead", source: row.source === "facebook" ? "lead_ad" : row.source, identities: [], touch: { source: row.source, formId: row.formId, adId: row.adId, campaignId: row.campaignId, campaign: campaign?.name || "", leadId: row.leadId } });
  const address = c.phone || c.email;
  if (address) await crm.setConsent(org, { customerId: c._id, address, channel: "all", granted: true, source: `lead form ${row.formId || row.source}`, basis: "person submitted the form" });
  Object.assign(row, { customerId: c._id, consent: address ? "form" : "", status: "in_crm" });
  await row.save();
  await Activity.create({ organizationId: org, customerId: c._id, kind: "lead", text: `Lead from ${row.source}${campaign ? ` · ${campaign.name}` : ""}`, refId: row._id });
  return { row, customer: c, fields: f };
}

// Step 4: score by rules; the model may only add an intent with its reason (FR-MKT-LEAD-05)
const SOURCE_POINTS = { facebook: 15, messenger: 20, whatsapp: 25, instagram: 15, website: 20, comment: 10, manual: 10 };
function ruleScore(row, f, c) {
  const s = [];
  const add = (points, why) => s.push({ points, why });
  if (c.phone) add(25, "valid phone"); if (c.email) add(10, "email"); if (f.name) add(5, "name"); if (f.district || c.district) add(5, "location known");
  add(SOURCE_POINTS[row.source] || 5, `source: ${row.source}`);
  const text = [f.message, ...Object.values(f.extra || {})].join(" ");
  if (/(order|buy|price|নিব|নেব|কিনব|অর্ডার|দাম|now|today|আজ|urgent|জরুরি|ready|budget|বাজেট)/i.test(text)) add(20, "words of buying");
  if (Object.keys(f.extra || {}).length >= 2) add(10, "answered extra questions");
  if (c.orderCount) add(15, "bought before");
  if (/(test|asdf|xxx|fake)/i.test(`${f.name} ${text}`)) add(-60, "looks like a test");
  return { score: Math.max(0, Math.min(100, s.reduce((n, x) => n + x.points, 0))), reasons: s.map((x) => `${x.points > 0 ? "+" : ""}${x.points} ${x.why}`) };
}
async function score(org, submissionId, { ai = true } = {}) {
  const row = await LeadSubmission.findOne({ _id: submissionId, organizationId: org }).select("+data");
  if (!row) throw fail(404, "Lead not found");
  const f = await fieldsOf(org, row);
  const c = row.customerId ? await Customer.findOne({ _id: row.customerId, organizationId: org }).lean() : {};
  const { score: n, reasons } = ruleScore(row, f, c || {});
  Object.assign(row, { score: n, status: "scored" });
  const text = [f.message, ...Object.entries(f.extra || {}).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join("\n");
  if (ai && text.length > 8) {
    const r = await gateway.run({ org, task: "lead.qualify", user: V.untrusted(V.maskPII(text), "lead answers"), refId: row._id, degraded: () => null }).catch(() => null);
    if (r?.data?.intent) Object.assign(row, { intent: r.data.intent, summary: `${r.data.summary} (${r.data.reason})`.slice(0, 400), confidence: Math.round(r.data.confidence > 1 ? r.data.confidence : r.data.confidence * 100) });
  }
  await row.save();
  if (row.customerId) {
    const stage = n >= 60 || row.intent === "hot" ? "qualified" : c.pipelineStage || "new";
    await Customer.updateOne({ _id: row.customerId, organizationId: org }, { score: n, scoreReasons: reasons, pipelineStage: stage });
    if (stage === "qualified" && c.pipelineStage !== "qualified") await emit(org, "lead.qualified", { customerId: row.customerId, submissionId: row._id, score: n }, { id: `qualified:${row.customerId}` });
  }
  return row.toObject();
}

// Step 5: who gets it. Rules first (product, location, language…), then the person with the least open work (FR-MKT-LEAD-04)
async function assign(org, customerId, context = {}) {
  const c = await Customer.findOne({ _id: customerId, organizationId: org });
  if (!c) throw fail(404, "Customer not found");
  if (c.assignedTo) return c.assignedTo;
  const hour = time.hour(new Date(), await time.tzOf(org));
  let people = [];
  for (const rule of await AssignmentRule.find({ organizationId: org, active: true }).sort({ order: 1 })) {
    const m = rule.match || {};
    if (m.district && m.district !== c.district) continue;
    if (m.language && m.language !== c.language) continue;
    if (m.source && m.source !== (context.source || c.source)) continue;
    if (m.product && !String(context.product || "").toLowerCase().includes(String(m.product).toLowerCase())) continue;
    if (m.fromHour != null && m.toHour != null && !(hour >= m.fromHour && hour < m.toHour)) continue;
    people = rule.userIds;
    if (people.length) {
      const i = (rule.lastIndex + 1) % people.length; // round-robin
      await AssignmentRule.updateOne({ _id: rule._id, organizationId: org }, { lastIndex: i });
      people = [...people.slice(i), ...people.slice(0, i)];
      break;
    }
  }
  const team = await Membership.find({ organizationId: org, status: "active", role: { $in: ["sales_executive", "supervisor", "owner"] } }).lean();
  if (!people.length) people = team.map((t) => t.userId);
  if (!people.length) people = (await runSystem(() => User.find({ organizationId: org }).select("_id").limit(1).lean())).map((u) => u._id);
  const open = await Customer.aggregate([{ $match: { organizationId: org, assignedTo: { $in: people }, pipelineStage: { $in: ["new", "contacted", "qualified", "proposal"] } } }, { $group: { _id: "$assignedTo", n: { $sum: 1 } } }]);
  const load = (id) => open.find((o) => o._id === id)?.n || 0;
  const capacity = (id) => team.find((t) => t.userId === id)?.capacity ?? 50;
  const pick = people.find((id) => load(id) < capacity(id)) || people.sort((a, b) => load(a) - load(b))[0];
  if (!pick) return null;
  c.assignedTo = pick;
  await c.save();
  await Activity.create({ organizationId: org, customerId: c._id, kind: "assigned", text: "Assigned by rules", refId: pick });
  return pick;
}

async function notifySales(org, submissionId) {
  const row = await LeadSubmission.findOne({ _id: submissionId, organizationId: org }).lean();
  const c = row?.customerId ? await Customer.findOne({ _id: row.customerId, organizationId: org }).lean() : null;
  await notify(org, `🎯 New lead: ${c?.name || "someone"}`, `Score ${row?.score ?? 0}${row?.intent ? ` · ${row.intent}` : ""}${row?.summary ? ` · ${row.summary}` : ""}`, "leads");
  if (c) await FollowUp.create({ organizationId: org, customerId: c._id, channel: "task", dueAt: new Date(Date.now() + 2 * 3600e3), text: "Call the new lead", assignedTo: c.assignedTo });
}

// A chat, comment or website visitor becomes a lead (9.14)
async function fromConversation(org, conv, source) {
  if (conv.customerId || String(conv.psid).startsWith("sim_")) return null;
  const kind = { Messenger: "psid", Instagram: "igsid", WhatsApp: "whatsapp", Website: "web" }[conv.channel] || "psid";
  const c = await crm.upsert(org, { name: conv.customerName !== "Customer" ? conv.customerName : "", phone: conv.channel === "WhatsApp" ? conv.psid.replace(/^wa_/, "+") : conv.draft?.phone, language: conv.language, source: source || conv.channel.toLowerCase(), identities: [{ kind, value: conv.psid }], touch: { source: conv.channel.toLowerCase(), adId: conv.adContext?.adId || "", title: conv.adContext?.title || "" } });
  conv.customerId = c._id;
  // a chat that is not saved yet gets the id with its first save (the caller saves it)
  if (!conv.isNew) await Conversation.updateOne({ _id: conv._id, organizationId: org }, { customerId: c._id }, { timestamps: false });
  return c;
}

// The whole way at once (used when n8n is not reachable, and by the manual form)
async function process(org, submissionId) {
  const row = await LeadSubmission.findOne({ _id: submissionId, organizationId: org }).select("+data").lean();
  if (!row?.data) await retrieve(org, submissionId);
  await toCrm(org, submissionId);
  const s = await score(org, submissionId);
  if (s.customerId) await assign(org, s.customerId, { source: s.source });
  await notifySales(org, submissionId);
  return s;
}
async function createManual(org, { source = "manual", consent = false, ...fields }) {
  if (!crm.e164(fields.phone) && !crm.cleanEmail(fields.email)) throw fail(400, "Write a valid phone number or email");
  const row = await LeadSubmission.create({ organizationId: org, leadId: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, source, createdTime: new Date(), status: "retrieved", data: encrypt(JSON.stringify(fields)), consent: consent ? "given" : "" });
  await emit(org, "lead.received", { submissionId: row._id, leadId: row.leadId, source }, { id: `lead:${row.leadId}` });
  return row.toObject();
}

// FR-MKT-LEAD-06: leads that are stuck for more than 15 minutes
async function delayed(org) {
  const rows = await LeadSubmission.find({ organizationId: org, status: { $in: ["received", "failed", "retrieved"] }, createdAt: { $lt: new Date(Date.now() - 15 * 60e3), $gt: new Date(Date.now() - 2 * 86400e3) } }).limit(50).lean();
  if (rows.length) await notify(org, `${rows.length} leads are waiting`, "They could not be processed yet. Open Leads to try again.", "leads");
  return rows;
}

module.exports = { receive, retrieve, toCrm, ruleScore, score, assign, notifySales, fromConversation, process, createManual, delayed, fieldsOf, LEAD_MAP: MAP };
