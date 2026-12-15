// Break-glass support access (DIT-AISA-SRS-001 FR-M01-04, AC-M01-02).
// A Platform Admin can read a tenant's private data only with a grant that has a case reference, a reason, a scope and an
// expiry, and that a different Platform Admin approved. Every step is in the immutable platform audit.
const M = require("../models");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const audit = require("./audit");

const MAX_HOURS = 72;
const SCOPES = ["conversations.read", "orders.read", "customers.read", "wallet.read", "agents.read", "knowledge.read"];

async function request({ tenantId, adminUserId, caseRef, reason, scope, hours }, requestedBy) {
  if (!tenantId || !caseRef || !String(reason || "").trim()) throw fail(400, "Tenant, case reference and reason are required", "REQUIRED");
  const s = [].concat(scope || []).filter((x) => SCOPES.includes(x));
  if (!s.length) throw fail(400, `Choose a scope: ${SCOPES.join(", ")}`, "REQUIRED");
  const h = Math.min(Math.max(Number(hours) || 4, 1), MAX_HOURS);
  return runSystem(async () => {
    if (!(await M.Organization.exists({ _id: tenantId }))) throw fail(404, "Tenant not found", "NOT_FOUND");
    const g = await M.AisaSupportGrant.create({ tenantId, adminUserId: adminUserId || requestedBy, requestedBy, caseRef: String(caseRef).slice(0, 80), reason: String(reason).slice(0, 500), scope: s, expiresAt: new Date(Date.now() + h * 3600e3) });
    await audit.platform(requestedBy, "support_grant.requested", `tenant:${tenantId}`, `${caseRef}: ${reason}`, { scope: s, hours: h });
    return g.toObject();
  });
}

async function decide(id, approverId, approve = true) {
  return runSystem(async () => {
    const g = await M.AisaSupportGrant.findById(id).lean();
    if (!g) throw fail(404, "Grant not found", "NOT_FOUND");
    if (g.state !== "requested") throw fail(409, `This grant is ${g.state}`, "INVALID_STATE");
    if (approve && (approverId === g.requestedBy || approverId === g.adminUserId)) throw fail(403, "A different Platform Admin must approve break-glass access", "DUAL_APPROVAL");
    if (approve && g.expiresAt <= new Date()) throw fail(409, "This request has expired", "EXPIRED");
    const done = await M.AisaSupportGrant.findOneAndUpdate({ _id: id, state: "requested" }, { $set: approve ? { state: "approved", approvedBy: approverId, approvedAt: new Date() } : { state: "rejected", approvedBy: approverId } }, { new: true }).lean();
    if (!done) throw fail(409, "Already decided", "INVALID_STATE");
    await audit.platform(approverId, approve ? "support_grant.approved" : "support_grant.rejected", `tenant:${g.tenantId}`, g.caseRef);
    return done;
  });
}

async function revoke(id, actorId) {
  return runSystem(async () => {
    const g = await M.AisaSupportGrant.findOneAndUpdate({ _id: id, state: { $in: ["requested", "approved"] } }, { $set: { state: "revoked", revokedAt: new Date() } }, { new: true }).lean();
    if (!g) throw fail(409, "Not active", "INVALID_STATE");
    await audit.platform(actorId, "support_grant.revoked", `tenant:${g.tenantId}`, g.caseRef);
    return g;
  });
}

// The one question every admin read of private tenant data asks first
async function active(adminUserId, tenantId, scope) {
  return runSystem(() => M.AisaSupportGrant.findOne({ adminUserId, tenantId, state: "approved", revokedAt: null, expiresAt: { $gt: new Date() }, scope }).lean());
}
async function requireGrant(adminUserId, tenantId, scope) {
  const g = await active(adminUserId, tenantId, scope);
  if (!g) throw fail(403, "Break-glass access needs an approved, unexpired grant for this tenant and scope", "NO_SUPPORT_GRANT");
  await audit.platform(adminUserId, "support_grant.used", `tenant:${tenantId}`, g.caseRef, { scope });
  return g;
}

const list = (filter = {}) => runSystem(() => M.AisaSupportGrant.find(filter).sort({ createdAt: -1 }).limit(200).lean());

module.exports = { request, decide, revoke, active, requireGrant, list, SCOPES, MAX_HOURS };
