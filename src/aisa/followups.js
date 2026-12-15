// Bounded follow-ups (DIT-AISA-SRS-001 M16). One job per rule × trigger (unique key). It is cancelled by a customer reply,
// a human takeover, an opt-out or a paused rule (AC-M16-01). At run time it re-checks expiry (AC-M16-03), consent and the
// messaging window (AC-M16-02); an ineligible job is skipped with a reason, never postponed without end.
const M = require("../models");
const { fail } = require("../lib/errors");
const { isDup } = require("./util");

const WINDOW_HOURS = 24; // standard Messenger / Instagram / WhatsApp free-form window

// Latest consent for this chat's customer address: false = opted out
async function optedOut(org, conv) {
  if (!conv) return false;
  const last = await M.ConsentRecord.findOne({ organizationId: org, address: String(conv.psid || ""), channel: { $in: [String(conv.channel || "").toLowerCase(), "all", "marketing"] } }).sort({ at: -1, createdAt: -1 }).lean();
  return !!last && last.granted === false;
}

async function createRule(org, body, actorId) {
  const r = await M.AisaFollowupRule.create({ organizationId: org, createdBy: actorId, name: String(body.name || "").trim(), triggerType: body.triggerType, enabled: false, config: { delayMinutes: 120, maxAttempts: 1, quietHours: { start: 22, end: 8 }, windowHours: WINDOW_HOURS, message: "", ...(body.config || {}) } });
  if (r.config.maxAttempts > 3) throw fail(400, "At most 3 attempts", "INVALID");
  return r.toObject();
}

// The next time outside quiet hours (Asia/Dhaka, +06:00)
function outsideQuiet(at, quiet) {
  if (!quiet) return at;
  const local = new Date(at.getTime() + 360 * 60000), h = local.getUTCHours();
  const { start = 22, end = 8 } = quiet;
  const inQuiet = start > end ? h >= start || h < end : h >= start && h < end;
  if (!inQuiet) return at;
  const d = new Date(local); d.setUTCHours(end, 0, 0, 0);
  if (d <= local) d.setUTCDate(d.getUTCDate() + 1);
  return new Date(d.getTime() - 360 * 60000);
}

async function schedule(org, { ruleId, conversationId, triggerKey }) {
  const rule = await M.AisaFollowupRule.findOne({ _id: String(ruleId), organizationId: org }).lean();
  if (!rule || !rule.enabled) throw fail(422, "The follow-up rule is not published (enabled)", "RULE_NOT_ACTIVE");
  const conv = await M.Conversation.findOne({ _id: String(conversationId), organizationId: org }).select("psid channel aiPaused lastCustomerAt").lean();
  if (!conv) throw fail(404, "Conversation not found", "NOT_FOUND");
  if (await optedOut(org, conv)) throw fail(422, "The customer opted out: no follow-up", "OPTED_OUT");
  const runAt = outsideQuiet(new Date(Date.now() + (rule.config?.delayMinutes ?? 120) * 60000), rule.config?.quietHours);
  const windowEnd = conv.lastCustomerAt ? new Date(new Date(conv.lastCustomerAt).getTime() + (rule.config?.windowHours || WINDOW_HOURS) * 3600e3) : runAt;
  const expiresAt = new Date(Math.max(runAt.getTime() + 3600e3, windowEnd.getTime()));
  try {
    return (await M.AisaFollowup.create({ organizationId: org, ruleId: rule._id, conversationId: String(conversationId), triggerKey: String(triggerKey), runAt, expiresAt })).toObject();
  } catch (e) {
    if (isDup(e)) return M.AisaFollowup.findOne({ organizationId: org, ruleId: rule._id, triggerKey: String(triggerKey) }).lean();
    throw e;
  }
}

async function cancelForConversation(org, conversationId, reason) {
  const r = await M.AisaFollowup.updateMany({ organizationId: org, conversationId: String(conversationId), state: "scheduled" }, { $set: { state: "canceled", reason: String(reason || "canceled") } });
  return r.modifiedCount || 0;
}
async function cancelForRule(org, ruleId, reason = "rule paused") {
  return (await M.AisaFollowup.updateMany({ organizationId: org, ruleId: String(ruleId), state: "scheduled" }, { $set: { state: "canceled", reason } })).modifiedCount || 0;
}

// Runs the due jobs once. send(conv, text) does the real sending (the worker passes messenger.sendText).
async function runDue(org, send, now = new Date()) {
  const due = await M.AisaFollowup.find({ organizationId: org, state: "scheduled", runAt: { $lte: now } }).limit(100).lean();
  const out = { sent: 0, skipped: 0, canceled: 0, failed: 0 };
  for (const f of due) {
    const claim = await M.AisaFollowup.findOneAndUpdate({ _id: f._id, organizationId: org, state: "scheduled" }, { $inc: { attempts: 1 } }, { new: true }).lean();
    if (!claim) continue;
    const end = async (state, reason) => { await M.AisaFollowup.updateOne({ _id: f._id, organizationId: org }, { $set: { state, reason } }); out[state === "sent" ? "sent" : state]++; };
    if (claim.expiresAt <= now) { await end("skipped", "expired"); continue; }
    const rule = await M.AisaFollowupRule.findOne({ _id: f.ruleId, organizationId: org }).lean();
    if (!rule?.enabled) { await end("canceled", "rule paused"); continue; }
    const conv = await M.Conversation.findOne({ _id: f.conversationId, organizationId: org });
    if (!conv) { await end("skipped", "conversation gone"); continue; }
    if (conv.aiPaused) { await end("canceled", "a person took over"); continue; }
    if (await optedOut(org, conv)) { await end("canceled", "opted out"); continue; }
    const windowHours = rule.config?.windowHours || WINDOW_HOURS;
    if (!conv.lastCustomerAt || now - new Date(conv.lastCustomerAt) > windowHours * 3600e3) { await end("skipped", "messaging window closed: needs an approved template"); continue; }
    try {
      await send(conv, String(rule.config?.message || "").trim() || "আপনার অর্ডার নিয়ে কোনো প্রশ্ন থাকলে জানাবেন 🙏");
      await end("sent", "");
    } catch (e) {
      const transient = /timeout|ECONN|5\d\d|rate/i.test(String(e.message));
      if (transient && claim.attempts < (rule.config?.maxAttempts || 1)) await M.AisaFollowup.updateOne({ _id: f._id, organizationId: org }, { $set: { runAt: new Date(now.getTime() + 5 * 60000), reason: `retry: ${String(e.message).slice(0, 120)}` } });
      else await end("failed", String(e.message).slice(0, 200));
    }
  }
  return out;
}

module.exports = { optedOut, createRule, schedule, cancelForConversation, cancelForRule, runDue, outsideQuiet, WINDOW_HOURS };
