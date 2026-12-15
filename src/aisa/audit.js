// Immutable audit for the DIT-AISA-SRS-001 layer: platform actions (aisa_platform_audit, global) and tenant actions
// (aisa_audit_events). Both are append-only; secrets and raw customer text are never written (FR-M01-04, 7.1).
const { runSystem } = require("../lib/tenant");

const SECRET = /(token|secret|password|key|authorization|cookie)/i;
function redact(x, depth = 0) {
  if (!x || typeof x !== "object" || depth > 6) return x;
  if (Array.isArray(x)) return x.slice(0, 50).map((v) => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, SECRET.test(k) ? "[redacted]" : /phone|address|email/i.test(k) && typeof v === "string" ? v.replace(/.(?=.{3})/g, "•") : redact(v, depth + 1)]));
}

function platform(actorUserId, action, entityRef = "", reason = "", details = {}) {
  const M = require("../models");
  return runSystem(() => M.AisaPlatformAudit.create({ actorUserId: actorUserId || null, action, entityRef, reason: String(reason || "").slice(0, 500), details: redact(details) })).catch((e) => console.warn("aisa audit:", e.message));
}
function tenant(org, { actorType = "user", actorId = null, action, entityType = "", entityId = null, reason = "", before = null, after = null, correlationId = "" }) {
  const M = require("../models");
  return M.AisaAuditEvent.create({ organizationId: org, actorType, actorId, action, entityType, entityId, reason: String(reason || "").slice(0, 500), beforeRedacted: redact(before), afterRedacted: redact(after), correlationId }).catch((e) => console.warn("aisa audit:", e.message));
}

module.exports = { platform, tenant, redact };
