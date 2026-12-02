// Audit log (SRS 15): who did what, when, on which record. Secrets never reach it.
const crypto = require("crypto");
const { AuditLog } = require("../models");
const { context, runSystem, runRequest } = require("../lib/tenant");

const HIDE = /pass(word)?|secret|token|apikey|api_key|credential|code|authorization/i;
function clean(v, depth = 0) {
  if (v == null || depth > 4) return v == null ? v : "…";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clean(x, depth + 1));
  if (typeof v === "object" && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).slice(0, 40).map(([k, x]) => [k.replace(/[.$]/g, "_"), HIDE.test(k) ? "[hidden]" : clean(x, depth + 1)]));
  return typeof v === "string" ? v.slice(0, 500) : v;
}

// audit(org, "refund.approve", { entity, entityId, summary, before, after, actor })
async function audit(org, action, { entity = "", entityId = "", summary = "", before = null, after = null, actor = null, actorType, ip = "", requestId = "" } = {}) {
  const who = actor || context()?.actor || null;
  await runSystem(() => AuditLog.create({ // the log may be about another workspace (switching, agency, platform)
    organizationId: org || "platform", action, entity, entityId: String(entityId || ""), summary: String(summary).slice(0, 500), before: clean(before), after: clean(after),
    actorId: who?.id || null, actorName: typeof who === "string" ? who : who?.name || "system", actorType: actorType || (who && typeof who !== "string" ? "user" : "system"), ip, requestId,
  })).catch((e) => console.warn("audit:", e.message));
}

// Express, first: every request has an id. It is in the answer, in the audit log and in every log line.
function requestId(req, res, next) {
  req.requestId = String(req.headers["x-request-id"] || "").replace(/[^\w.-]/g, "").slice(0, 64) || crypto.randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  runRequest(req.requestId, next);
}

// Express: writes one row for each successful change
function auditRequests(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const path = req.originalUrl.split("?")[0];
  if (/\/(quote|test|suggest|read|simulate)$/.test(path)) return next();
  const body = clean(req.body);
  res.on("finish", () => {
    if (res.statusCode >= 400 || !req.org) return;
    const parts = path.replace(/^\/api\/(v1\/)?/, "").split("/");
    const id = parts.find((p) => /^[0-9a-f]{24}$/i.test(p)) || "";
    audit(req.org, `${req.method} ${parts.filter((p) => p !== id).join("/")}`, { entity: parts[0], entityId: id, after: body, actor: req.user, ip: req.ip, requestId: req.requestId });
  });
  next();
}

module.exports = { audit, auditRequests, requestId, clean };
