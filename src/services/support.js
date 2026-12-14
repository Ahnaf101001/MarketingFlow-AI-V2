// Human handoff and support (SRS 9.5): who takes over, how fast, and what happens when nobody answers.
// Everything here is rules; the AI only writes the summary the person reads.
const shortCache = require("../lib/shortCache");
const { Conversation, AgentAssignment, Membership, SlaPolicy, SupportTicket, Organization, CannedReply, AutoReplyRule, User } = require("../models");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const { runSystem, runTenant } = require("../lib/tenant");
const { emit } = require("../platform/events");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const { normalizeText } = require("../lib/places");

const URGENT = /(fraud|প্রতারণা|police|পুলিশ|legal|মামলা|allerg|এলার্জি|emergency|জরুরি)/i;
const DEPARTMENT = [["Accounts", /refund|payment|bkash|nagad|টাকা|রিফান্ড|পেমেন্ট|বিকাশ/i], ["Delivery", /deliver|courier|parcel|ডেলিভারি|কুরিয়ার|পার্সেল|পাইনি/i], ["Support", /complain|damaged|broken|অভিযোগ|নষ্ট|ভাঙা|ফেরত|return|exchange/i], ["Sales", /price|order|buy|discount|দাম|অর্ডার|কিনব|ডিসকাউন্ট/i]];

async function slaMinutes(org, priority) {
  const p = await SlaPolicy.findOne({ organizationId: org, priority, active: true }).lean();
  if (p) return p.firstResponseMin;
  return (await Organization.findById(org).select("support").lean())?.support?.slaMinutes || 30;
}

// department, language, branch and workload decide (FR-COM-HO-03)
async function pickAgent(org, { department, language, branchId }) {
  const team = await Membership.find({ organizationId: org, status: "active", online: true, role: { $in: ["support_agent", "supervisor", "sales_executive"] } }).lean();
  const fits = (m) => (!m.departments?.length || m.departments.includes(department)) && (!language || !m.languages?.length || m.languages.includes(language)) && (!branchId || !m.branchIds?.length || m.branchIds.includes(branchId));
  let people = team.filter(fits);
  if (!people.length) people = team;
  if (!people.length) return null;
  const open = await AgentAssignment.aggregate([{ $match: { organizationId: org, releasedAt: null, userId: { $in: people.map((p) => p.userId) } } }, { $group: { _id: "$userId", n: { $sum: 1 } } }]);
  const load = (id) => open.find((o) => o._id === id)?.n || 0;
  const free = people.filter((p) => load(p.userId) < (p.capacity || 20));
  return (free.length ? free : people).sort((a, b) => load(a.userId) - load(b.userId))[0].userId;
}

async function summarise(org, conv) {
  const chat = conv.messages.filter((m) => m.from !== "system").slice(-16).map((m) => `${m.from === "customer" ? "CUSTOMER" : "SHOP"}: ${m.text}`).join("\n");
  const last = [...conv.messages].reverse().find((m) => m.from === "customer")?.text || "";
  const r = await gateway.run({ org, task: "support.summary", maxWaitMs: 12e3, user: V.untrusted(V.maskPII(chat), "chat"), degraded: () => ({ summary: `Last message: ${last.slice(0, 200)}`, wants: "" }) }).catch(() => null);
  return String(r?.data?.summary || `Last message: ${last.slice(0, 200)}`).slice(0, 600);
}

// The AI gives a chat to a person: AI paused, person chosen, clock started, summary written
async function handoff(org, conv, reason) {
  const last = [...conv.messages].reverse().find((m) => m.from === "customer")?.text || "";
  const text = `${reason} ${last}`;
  conv.priority = URGENT.test(text) ? "urgent" : /^(high-value|high-risk|critical-risk) order|complain|refund|fraud|অভিযোগ|রিফান্ড|ফেরত/i.test(text) ? "high" : conv.priority === "low" ? "normal" : conv.priority || "normal";
  conv.department ||= (DEPARTMENT.find(([, re]) => re.test(text)) || ["Support"])[0];
  conv.language ||= V.detectLanguage(last);
  conv.slaDueAt = new Date(Date.now() + (await slaMinutes(org, conv.priority)) * 60e3);
  conv.slaAlertedAt = null;
  conv.escalatedAt = null;
  if (!conv.assignedTo) conv.assignedTo = await pickAgent(org, conv);
  await AgentAssignment.updateMany({ organizationId: org, conversationId: conv._id, releasedAt: null }, { releasedAt: new Date() });
  await AgentAssignment.create({ organizationId: org, conversationId: conv._id, userId: conv.assignedTo, reason, department: conv.department, priority: conv.priority, assignedAt: new Date(), slaDueAt: conv.slaDueAt });
  conv.summary = await summarise(org, conv);
  await emit(org, "handoff.requested", { conversationId: conv._id, reason, priority: conv.priority, department: conv.department, assignedTo: conv.assignedTo }, { id: `handoff:${conv._id}:${Date.now()}` });
  if (conv.priority !== "normal" && /complain|refund|অভিযোগ|রিফান্ড|ফেরত|damaged|নষ্ট/i.test(text)) await openTicket(org, { subject: `${conv.customerName}: ${reason}`.slice(0, 120), body: last.slice(0, 1000), kind: /refund|রিফান্ড/i.test(text) ? "refund" : "complaint", priority: conv.priority, department: conv.department, conversationId: conv._id, customerId: conv.customerId, assignedTo: conv.assignedTo });
}

async function assign(org, conversationId, { userId, department, priority, branchId }, by) {
  const conv = await Conversation.findOne({ _id: conversationId, organizationId: org });
  if (!conv) throw fail(404, "Chat not found");
  if (userId && userId !== "auto" && !(await isMember(org, userId))) throw fail(400, "This person is not in your team");
  if (department) conv.department = department;
  if (branchId !== undefined) conv.branchId = branchId || null;
  if (priority) conv.priority = priority;
  if (userId) conv.assignedTo = userId === "auto" ? await pickAgent(org, conv) : userId;
  conv.slaDueAt = new Date(Date.now() + (await slaMinutes(org, conv.priority)) * 60e3);
  await AgentAssignment.updateMany({ organizationId: org, conversationId, releasedAt: null }, { releasedAt: new Date() });
  await AgentAssignment.create({ organizationId: org, conversationId, userId: conv.assignedTo, reason: `by ${by}`, department: conv.department, priority: conv.priority, assignedAt: new Date(), slaDueAt: conv.slaDueAt });
  await conv.save();
  return conv.toObject();
}
async function isMember(org, userId) {
  return !!(await Membership.exists({ organizationId: org, userId, status: "active" })) || runSystem(async () => !!(await User.exists({ _id: userId, organizationId: org })));
}

// A person answered: the clock stops
async function replied(org, conv, userId) {
  const now = new Date();
  conv.slaDueAt = null;
  conv.firstReplyAt ||= now;
  const open = await AgentAssignment.findOne({ organizationId: org, conversationId: conv._id, releasedAt: null }).sort({ createdAt: -1 });
  if (!open) { await AgentAssignment.create({ organizationId: org, conversationId: conv._id, userId, reason: "took over", department: conv.department, assignedAt: now, firstReplyAt: now }); return; }
  if (!open.firstReplyAt) { open.firstReplyAt = now; open.userId ||= userId; open.breached = !!(open.slaDueAt && now > open.slaDueAt); await open.save(); }
}
async function released(org, conv) { await AgentAssignment.updateMany({ organizationId: org, conversationId: conv._id, releasedAt: null }, { releasedAt: new Date(), resolvedAt: new Date() }); conv.assignedTo = null; conv.slaDueAt = null; }

/* ---------- tickets ---------- */
async function openTicket(org, t) {
  const p = await SlaPolicy.findOne({ organizationId: org, priority: t.priority || "normal", active: true }).lean();
  return SupportTicket.create({ organizationId: org, ...t, dueAt: new Date(Date.now() + (p?.resolutionMin || 1440) * 60e3) });
}

// Every 2 minutes: chats nobody answered (FR-COM-AR-04), escalation, overdue tickets
async function checkSla() {
  const now = new Date();
  const late = await runSystem(() => Conversation.find({ status: { $ne: "closed" }, channel: { $ne: "Simulator" }, slaDueAt: { $lt: now, $ne: null } }).select("organizationId customerName assignedTo priority slaAlertedAt escalatedAt slaDueAt department").limit(500).lean());
  for (const c of late) await runTenant(c.organizationId, async () => {
    const org = c.organizationId;
    if (!c.slaAlertedAt) {
      await Conversation.updateOne({ _id: c._id, organizationId: org }, { slaAlertedAt: now }, { timestamps: false });
      await AgentAssignment.updateMany({ organizationId: org, conversationId: c._id, releasedAt: null, firstReplyAt: null }, { breached: true });
      await notify(org, `⏰ ${c.customerName} is waiting for an answer`, "The answer time is over", `inbox?open=${c._id}`);
      await emit(org, "message.unanswered", { conversationId: c._id, assignedTo: c.assignedTo }, { id: `sla:${c._id}:${c.slaDueAt.getTime()}` });
    } else if (!c.escalatedAt) {
      const minutes = (await Organization.findById(org).select("support").lean())?.support?.escalateMinutes || 60;
      if (now - c.slaDueAt < minutes * 60e3) return;
      const boss = await Membership.findOne({ organizationId: org, status: "active", role: "supervisor" }).lean();
      await Conversation.updateOne({ _id: c._id, organizationId: org }, { escalatedAt: now, priority: "urgent", ...(boss ? { assignedTo: boss.userId } : {}) }, { timestamps: false });
      await AgentAssignment.updateMany({ organizationId: org, conversationId: c._id, releasedAt: null }, { escalatedTo: boss?.userId || "owner" });
      await notify(org, `🚨 Escalated: ${c.customerName}`, "Nobody answered in time", `inbox?open=${c._id}`);
    }
  }).catch((e) => console.warn("sla:", e.message));
  const tickets = await runSystem(() => SupportTicket.find({ status: { $in: ["open", "in_progress"] }, dueAt: { $lt: now, $ne: null }, escalated: false }).limit(200).lean());
  for (const t of tickets) await runTenant(t.organizationId, async () => { await SupportTicket.updateOne({ _id: t._id, organizationId: t.organizationId }, { escalated: true }); await notify(t.organizationId, `🚨 Ticket is late: ${t.subject}`, "", "support"); });
  return late.length;
}

// Customer messages nobody (no AI, no person) answered get a clock too
async function watchUnanswered(org, conv) {
  if (conv.slaDueAt) return;
  conv.slaDueAt = new Date(Date.now() + (await slaMinutes(org, conv.priority)) * 60e3);
  conv.slaAlertedAt = null;
}

// Agent performance: from the database, not from the AI
async function performance(org, days = 30) {
  const since = new Date(Date.now() - days * 86400e3);
  const rows = await AgentAssignment.aggregate([
    { $match: { organizationId: org, createdAt: { $gte: since }, userId: { $ne: null } } },
    { $group: { _id: "$userId", chats: { $sum: 1 }, breached: { $sum: { $cond: ["$breached", 1, 0] } }, firstResponseMs: { $avg: { $cond: [{ $and: ["$firstReplyAt", "$assignedAt"] }, { $subtract: ["$firstReplyAt", "$assignedAt"] }, null] } }, resolutionMs: { $avg: { $cond: [{ $and: ["$resolvedAt", "$assignedAt"] }, { $subtract: ["$resolvedAt", "$assignedAt"] }, null] } }, csat: { $avg: "$csat" } } },
  ]);
  const users = await runSystem(() => User.find({ _id: { $in: rows.map((r) => r._id) } }).select("name").lean());
  return rows.map((r) => ({ userId: r._id, name: users.find((u) => u._id === r._id)?.name || "?", chats: r.chats, breached: r.breached, firstResponseMin: r.firstResponseMs == null ? null : Math.round(r.firstResponseMs / 6000) / 10, resolutionMin: r.resolutionMs == null ? null : Math.round(r.resolutionMs / 6000) / 10, csat: r.csat == null ? null : Math.round(r.csat * 10) / 10 }));
}

/* ---------- rules before the AI (FR-COM-AR-01, AR-03) ---------- */
// An approved quick answer: the same question, or all the keywords
// A keyword quick answer fits a message that is about its topic only: "cash on delivery ache?" yes, but
// "delivery charge koto ar cash on delivery ache?" asks two things and got only the cash-on-delivery line.
// At most 4 words more than the keywords; longer messages go on to the approved facts and the model.
function keywordHit(t, keywords = []) {
  const ks = keywords.map((k) => normalizeText(k)).filter(Boolean);
  if (!ks.length || !ks.every((k) => t.includes(k))) return false;
  const keyWords = ks.reduce((n, k) => n + k.split(" ").filter(Boolean).length, 0);
  return t.split(" ").filter(Boolean).length <= keyWords + 4;
}
async function cannedAnswer(org, text) {
  const t = normalizeText(text);
  if (t.length < 4) return null;
  const rows = await shortCache.memo("canned", org, 15000, () => CannedReply.find({ organizationId: org, active: true }).lean());
  const hit = rows.find((r) => r.question && normalizeText(r.question) === t) || rows.find((r) => keywordHit(t, r.keywords));
  // the use count is not waited for (it is not part of the answer), and it does not clear the cache (no hook on $inc)
  if (hit) CannedReply.collection.updateOne({ _id: hit._id, organizationId: org }, { $inc: { uses: 1 } }).catch(() => {});
  return hit || null;
}

// What may the AI do here: off | suggest | auto (above a confidence). Most exact rule wins.
async function replyMode(org, channel, intent) {
  const rows = await AutoReplyRule.find({ organizationId: org, channel: { $in: [channel, "*"] }, intent: { $in: [intent || "*", "*"] } }).lean();
  const weight = (r) => (r.channel !== "*" ? 2 : 0) + (r.intent !== "*" ? 1 : 0);
  return rows.sort((a, b) => weight(b) - weight(a))[0] || { mode: "auto", threshold: null };
}

module.exports = { handoff, assign, replied, released, openTicket, checkSla, watchUnanswered, performance, cannedAnswer, keywordHit, replyMode, pickAgent, summarise, isMember };
