// One approval queue for everything that needs a person first (SRS 1.3 no. 5): posts, ad activation and changes,
// high-value orders, refunds, regulated products. kind decides what happens after the decision.
const { Approval, ApprovalComment, Membership } = require("../models");
const { fail } = require("../lib/errors");
const { notify } = require("../lib/notify");
const { audit } = require("./audit");
const { allows } = require("./permissions");

// kind -> { approve(org, approval, by), reject(org, approval, by, note), mfa(approval) }
const handlers = new Map();
const onDecision = (kind, h) => handlers.set(kind, h);

async function request(org, { kind, refId, title, summary = "", before = null, after = null, amount = 0, needs = "", chain = [], by = null, client = false }) {
  const open = await Approval.findOne({ organizationId: org, kind, refId, status: "pending" });
  if (open) { Object.assign(open, { title, summary, before, after, amount, needs, chain, step: 0 }); await open.save(); return open; } // it changed, so everybody looks again
  const a = await Approval.create({ organizationId: org, kind, refId, title, summary, before, after, amount, needs, chain, requestedBy: by?.id || "", requestedByName: by?.name || "system", client });
  await notify(org, `Approval needed: ${title}`, summary, "approvals");
  await require("./events").emit(org, client ? "approval.client" : "approval.requested", { approvalId: a._id, kind, title, needs }, { id: `approval:${a._id}` });
  return a;
}

// chain = user ids or permissions that decide one after another (a brand's approval chain)
function mayDecide(a, { userId, perms }) {
  const step = a.chain?.[a.step];
  if (step) return step === userId || allows(perms, step);
  return allows(perms, a.needs || "*");
}

async function decide(org, id, { decision, note = "", user, perms, freshMfa }) {
  const a = await Approval.findOne({ _id: id, organizationId: org });
  if (!a) throw fail(404, "Approval not found");
  if (a.status !== "pending") throw fail(409, "This was already decided");
  if (!["approve", "reject", "changes"].includes(decision)) throw fail(400, "Choose approve, reject or request changes");
  if (!mayDecide(a, { userId: user.id, perms })) throw fail(403, "Your role can't decide this", "NO_PERMISSION");
  if (decision !== "approve" && !note.trim()) throw fail(400, "Write why");
  const h = handlers.get(a.kind);
  if (decision === "approve" && h?.mfa && (await h.mfa(a))) await freshMfa();

  a.decisions = [...(a.decisions || []), { by: user.name, userId: user.id, decision, note, at: new Date(), step: a.step }];
  const last = !a.chain?.length || a.step >= a.chain.length - 1;
  if (decision === "approve" && !last) {
    a.step += 1;
    await a.save();
    return a.toObject();
  }
  const status = { approve: "approved", reject: "rejected", changes: "changes_requested" }[decision];
  const claimed = await Approval.updateOne({ _id: a._id, organizationId: org, status: "pending" }, { status, decisions: a.decisions });
  if (!claimed.modifiedCount) throw fail(409, "This was already decided");
  a.status = status;
  if (note) await ApprovalComment.create({ organizationId: org, approvalId: a._id, by: user.name, text: note.slice(0, 1000) });
  try {
    await (decision === "approve" ? h?.approve?.(org, a, user.name) : h?.reject?.(org, a, user.name, note, decision));
  } catch (e) {
    // the thing itself could not be done (e.g. Meta said no): the approval stays open with the reason
    await Approval.updateOne({ _id: a._id, organizationId: org }, { status: "pending", $push: { decisions: { by: "system", decision: "failed", note: e.message, at: new Date() } } });
    throw e;
  }
  await audit(org, `approval.${status}`, { entity: a.kind, entityId: a.refId, summary: a.title, before: a.before, after: a.after, actor: user });
  return a.toObject();
}

// Reminder after 12 hours, escalation to the owner after 36 (WF-MKT-004)
async function remind(org) {
  const now = Date.now();
  let n = 0;
  for (const a of await Approval.find({ organizationId: org, status: "pending" }).limit(200)) {
    const age = now - a.createdAt;
    if (age > 36 * 3600e3 && !a.escalatedAt) { a.escalatedAt = new Date(); await notify(org, `⏰ Still waiting for approval: ${a.title}`, "Waiting for more than 36 hours", "approvals"); n++; }
    else if (age > 12 * 3600e3 && !a.remindedAt) { a.remindedAt = new Date(); await notify(org, `Reminder: ${a.title}`, "Waiting for approval", "approvals"); n++; }
    else continue;
    await a.save();
  }
  return n;
}

const approversOf = (org) => Membership.find({ organizationId: org, status: "active" }).lean();

module.exports = { onDecision, request, decide, mayDecide, remind, approversOf };
