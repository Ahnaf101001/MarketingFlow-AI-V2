// Abandoned cart & unconfirmed quote recovery (21 Dec). A customer put an order together in a chat (items chosen, maybe
// the summary card sent) and went quiet. After the shop's idle window (Setup → Settings → AI agent: 30 min … 20 h,
// default 2 h) ONE reminder goes out in the customer's own language: every line of the order with its total (the same
// quote the chat showed, worked out in code), and Confirm / Modify buttons.
//
// Never: twice for the same silence, outside Meta's 24-hour reply window, to a customer who wrote "stop", when a person
// took over the chat, or when the shop switched reminders off. Two timers may run at once (the BullMQ timer and n8n's
// WF-COM-014): the reminder is claimed atomically on the chat first, so only one of them sends it.
//
// Recovered = the same chat placed an order within 7 days of the reminder (markRecovered, called by agent.js when the
// order is created); its total is the recovered revenue on the Overview and Analytics cards.
const { Conversation, Organization, RecoveryAttempt, ConsentRecord } = require("../models");
const { taka } = require("../lib/utils");
const { runTenant, runSystem } = require("../lib/tenant");

const DEFAULT_IDLE_MIN = 120;
const MIN_IDLE = 30, MAX_IDLE = 20 * 60;
const WINDOW_GUARD_MS = 23 * 3600e3; // Meta allows replies for 24 h after the customer's last message: stop 1 h before
const RECOVERY_DAYS = 7;
const CHANNELS = ["Messenger", "Instagram", "WhatsApp", "Website"];
const BUTTONS = { bn: ["✅ Confirm", "✏️ Modify"], banglish: ["✅ Confirm", "✏️ Modify"], en: ["✅ Confirm", "✏️ Modify"] };

const idleMinutes = (settings) => Math.min(MAX_IDLE, Math.max(MIN_IDLE, Math.round(Number(settings?.ai?.recoveryMinutes) || DEFAULT_IDLE_MIN)));
const langOf = (conv) => (["bn", "en", "banglish"].includes(conv?.language) ? conv.language : "bn");

// The reminder text, from the draft's own quote: "• KS 32 Kitchen Scale: 12 × ৳1,858 = ৳22,296" … "Total: ৳22,376"
function recoveryText(draft, total, lang = "bn") {
  const flow = require("./orderFlow");
  const L = ["bn", "en", "banglish"].includes(lang) ? lang : "bn";
  const lines = (draft.items || []).map((i) => `• ${flow.lineCalc(i)}`).join("\n");
  const fee = draft.zone?.name ? total.fee : null;
  const sum = fee !== null ? total.total : total.net ?? total.subtotal;
  const head = {
    bn: draft.status === "awaiting_confirm" ? "আপনার অর্ডারটি এখনো কনফার্ম করা হয়নি 😊 আপনার জন্য রাখা আছে:" : "আপনার বাছাই করা পণ্যগুলো এখনো রাখা আছে 😊",
    banglish: draft.status === "awaiting_confirm" ? "Apnar order ta ekhono confirm kora hoyni 😊 Apnar jonno rakha ache:" : "Apnar pochonder product gulo ekhono rakha ache 😊",
    en: draft.status === "awaiting_confirm" ? "Your order isn't confirmed yet 😊 We're holding it for you:" : "The items you picked are still saved for you 😊",
  }[L];
  const totalLine = fee !== null
    ? { bn: `ডেলিভারি ${taka(fee)} সহ মোট: ${taka(sum)}`, banglish: `Delivery ${taka(fee)} shoho mot: ${taka(sum)}`, en: `Total with delivery ${taka(fee)}: ${taka(sum)}` }[L]
    : { bn: `মোট (ডেলিভারি ছাড়া): ${taka(sum)}`, banglish: `Mot (delivery charara): ${taka(sum)}`, en: `Total before delivery: ${taka(sum)}` }[L];
  const ask = { bn: 'অর্ডার করতে "Confirm" চাপুন, কিছু বদলাতে চাইলে "Modify" 🙏', banglish: 'Order korte "Confirm" chapun, kichu bodlate chaile "Modify" 🙏', en: 'Tap "Confirm" to place it, or "Modify" to change anything 🙏' }[L];
  return [head, lines, totalLine, ask].filter(Boolean).join("\n");
}

// The customer said "stop" (crm.OPT_OUT): no reminders either
async function optedOut(org, conv) {
  const addresses = [conv.psid, conv.draft?.phone].filter(Boolean).map(String);
  if (!addresses.length || !ConsentRecord) return false;
  const last = await ConsentRecord.findOne({ organizationId: org, address: { $in: addresses } }).sort({ at: -1, createdAt: -1 }).lean();
  return !!last && last.granted === false;
}

// Chats of one shop whose unfinished order waited longer than the idle window (and is still inside Meta's window)
function dueQuery(org, idleMin, now = Date.now()) {
  return {
    organizationId: org,
    channel: { $in: CHANNELS },
    status: "open",
    aiPaused: { $ne: true },
    "draft.status": { $in: ["collecting", "awaiting_confirm"] },
    "draft.items.0": { $exists: true },
    lastCustomerAt: { $lte: new Date(now - idleMin * 60e3), $gte: new Date(now - WINDOW_GUARD_MS) },
  };
}

// One chat: checks, then claim (atomic), then send. -> "sent" | a reason it was skipped
async function remindOne(org, conv, settings, { now = Date.now() } = {}) {
  const messenger = require("./messenger"), agent = require("./agent");
  if (conv.reminderAt && conv.lastCustomerAt && conv.reminderAt > conv.lastCustomerAt) return "already reminded";
  const last = conv.messages?.[conv.messages.length - 1];
  if (!last || last.from !== "ai") return "the customer or the shop spoke last";
  if (!messenger.canReply(conv)) return "outside the 24-hour window";
  if (await optedOut(org, conv)) return "opted out";
  const claimed = await Conversation.updateOne(
    { _id: conv._id, organizationId: org, $or: [{ reminderAt: null }, { reminderAt: { $lt: conv.lastCustomerAt } }] },
    { reminderAt: new Date(now) }, { timestamps: false });
  if (!claimed.modifiedCount) return "claimed by another timer";
  const fresh = await Conversation.findOne({ _id: conv._id, organizationId: org });
  const total = agent.draftTotal(fresh.draft);
  const lang = langOf(fresh);
  await messenger.reply(org, fresh, "ai", recoveryText(fresh.draft, total, lang), BUTTONS[lang]);
  // "Confirm" / "Modify" are read by agent.js (a draft still missing details asks for them on "Confirm")
  fresh.reminderAt = new Date(now);
  await fresh.save();
  await RecoveryAttempt.create({ organizationId: org, conversationId: String(fresh._id), customerName: fresh.customerName || "", channel: fresh.channel, items: (fresh.draft.items || []).map((i) => ({ productId: i.productId, name: i.name, qty: i.qty, price: i.price })), total: total.total, lang, sentAt: new Date(now) });
  return "sent";
}

async function sweep(org, { now = Date.now() } = {}) {
  const settings = await Organization.findById(org).select("ai suspended").lean();
  if (!settings || settings.suspended || settings.ai?.enabled === false || settings.ai?.followUp === false) return { sent: 0, checked: 0, skipped: {} };
  const idle = idleMinutes(settings);
  const rows = await Conversation.find(dueQuery(org, idle, now)).limit(200);
  const skipped = {};
  let sent = 0;
  for (const conv of rows) {
    const r = await remindOne(org, conv, settings, { now }).catch((e) => `error: ${e.message}`);
    if (r === "sent") sent++; else skipped[r] = (skipped[r] || 0) + 1;
  }
  return { sent, checked: rows.length, idleMinutes: idle, skipped };
}

// Every shop (the BullMQ timer). n8n's WF-COM-014 calls sweep() per shop; the claim keeps it to one reminder.
async function sweepAll() {
  const orgs = await runSystem(() => Conversation.distinct("organizationId", { "draft.status": { $in: ["collecting", "awaiting_confirm"] }, "draft.items.0": { $exists: true }, lastCustomerAt: { $gte: new Date(Date.now() - WINDOW_GUARD_MS) } }));
  let sent = 0;
  for (const org of orgs) sent += (await runTenant(org, () => sweep(org)).catch((e) => { console.warn("cart recovery:", e.message); return { sent: 0 }; })).sent;
  return sent;
}

// An order from a chat that got a reminder in the last 7 days: that reminder recovered it
async function markRecovered(org, conversationId, order) {
  if (!conversationId || !order) return null;
  const since = new Date(Date.now() - RECOVERY_DAYS * 86400e3);
  return RecoveryAttempt.findOneAndUpdate(
    { organizationId: org, conversationId: String(conversationId), status: "sent", sentAt: { $gte: since } },
    { status: "recovered", orderId: String(order._id), orderNo: order.orderNo, recoveredAt: new Date(), recoveredTotal: order.total },
    { sort: { sentAt: -1 }, new: true });
}

// The Overview / Analytics card: open (abandoned) carts now, reminders sent, recovered orders and revenue in the period
async function stats(org, { days = 30 } = {}) {
  const since = new Date(Date.now() - days * 86400e3);
  const settings = await Organization.findById(org).select("ai").lean();
  const idle = idleMinutes(settings);
  const [abandoned, attempts] = await Promise.all([
    Conversation.find({ organizationId: org, "draft.status": { $in: ["collecting", "awaiting_confirm"] }, "draft.items.0": { $exists: true }, lastCustomerAt: { $lte: new Date(Date.now() - idle * 60e3), $gte: since } }).select("draft customerName lastCustomerAt reminderAt channel").limit(500).lean(),
    RecoveryAttempt.find({ organizationId: org, sentAt: { $gte: since } }).select("status total recoveredTotal").lean(),
  ]);
  const agent = require("./agent");
  const atRisk = abandoned.reduce((s, c) => s + (agent.draftTotal(c.draft).total || 0), 0);
  const recovered = attempts.filter((a) => a.status === "recovered");
  const recoveredRevenue = recovered.reduce((s, a) => s + (a.recoveredTotal || 0), 0);
  return {
    days, idleMinutes: idle, enabled: settings?.ai?.followUp !== false,
    abandoned: abandoned.length, atRisk,
    reminded: attempts.length, recovered: recovered.length, recoveredRevenue,
    rate: attempts.length ? Math.round((recovered.length / attempts.length) * 1000) / 10 : 0,
    open: abandoned.slice(0, 8).map((c) => ({ id: c._id, customer: c.customerName, channel: c.channel, items: (c.draft.items || []).length, total: agent.draftTotal(c.draft).total, idleSince: c.lastCustomerAt, reminded: !!(c.reminderAt && c.reminderAt > c.lastCustomerAt) })),
  };
}

module.exports = { sweep, sweepAll, remindOne, recoveryText, markRecovered, stats, idleMinutes, optedOut, dueQuery, DEFAULT_IDLE_MIN, MIN_IDLE, MAX_IDLE };
