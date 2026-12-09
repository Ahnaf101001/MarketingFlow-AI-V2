// Login sessions with an HttpOnly cookie.
// After requireLogin runs, every route has req.user, req.org (the workspace id) and req.perms, and the tenant
// context is open (lib/tenant.js), so no query can leave the workspace.
const { Session, User, Organization, Membership, Role } = require("../models");
const { isAdminEmail, blockedReason } = require("../services/account");
const settings = require("../services/platformSettings");
const { sha256, randomToken } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { DAY } = require("../lib/utils");
const { runTenant, runSystem } = require("../lib/tenant");
const { ROLES, allows } = require("../platform/permissions");

const COOKIE = "mf_session";
const SESSION_DAYS = 30;
const MFA_FRESH = 10 * 60e3; // sensitive actions need a code from the last 10 minutes

function readCookie(req, name) {
  const pair = String(req.headers.cookie || "").split(";").map((c) => c.trim()).find((c) => c.startsWith(name + "="));
  if (!pair) return null;
  try { return decodeURIComponent(pair.slice(name.length + 1)); } catch { return null; } // a broken cookie = not logged in
}

function writeCookie(req, res, value, maxAgeSeconds) {
  const https = req.secure || String(req.headers["x-forwarded-proto"] || "").includes("https");
  res.setHeader("Set-Cookie", `${COOKIE}=${value}; HttpOnly; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${https ? "; Secure" : ""}`);
}

async function startSession(req, res, user, { mfaPending = false } = {}) {
  const token = randomToken();
  await runSystem(() => Session.create({ _id: sha256(token), userId: user._id || user.id, organizationId: user.organizationId, mfaPending, expiresAt: new Date(Date.now() + SESSION_DAYS * DAY) }));
  writeCookie(req, res, token, SESSION_DAYS * 86400);
}

async function endSession(req, res) {
  const token = readCookie(req, COOKIE);
  remembered.clear();
  if (token) await runSystem(() => Session.deleteOne({ _id: sha256(token) }));
  writeCookie(req, res, "", 0);
}

// What a person may do in a workspace: their own shop = owner, otherwise their membership
async function accessIn(user, org) {
  if (user.organizationId === org) {
    const own = await Membership.findOne({ organizationId: org, userId: user._id }).lean();
    if (!own) return { role: "owner", perms: ["*"], assetIds: [], branchIds: [], brandIds: [] };
    return own.status === "active" ? membershipAccess(own) : null;
  }
  const m = await Membership.findOne({ organizationId: org, userId: user._id, status: "active" }).lean();
  return m ? membershipAccess(m) : null;
}
async function membershipAccess(m) {
  const custom = m.customRoleId ? await Role.findOne({ _id: m.customRoleId, organizationId: m.organizationId }).lean() : null;
  return { role: custom ? `custom:${custom.name}` : m.role, perms: custom ? custom.permissions : ROLES[m.role]?.permissions || [], assetIds: m.assetIds || [], branchIds: m.branchIds || [], brandIds: m.brandIds || [] };
}

// The workspace may ask for two-step login: of its owners and admins (people who may change the team, money or settings), or of everybody
const ADMIN_RIGHTS = ["users.edit", "settings.edit", "billing.edit", "payments.refund", "data.delete"];
const mfaRule = (rule, perms) => rule === "everyone" || (rule === "admins" && ADMIN_RIGHTS.some((r) => allows(perms || [], r)));

// Returns { user, org, perms… } for the logged-in person, or null
const remembered = new Map(); // session id -> { who, until }
async function currentUser(req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const id = sha256(token);
  const hit = remembered.get(id);
  if (hit && hit.until > Date.now()) return hit.who;
  return runSystem(async () => {
    const session = await Session.findById(id).lean();
    if (!session || session.expiresAt < new Date()) return null;
    const user = await User.findById(session.userId).lean();
    if (!user) return null;
    const access = await accessIn(user, session.organizationId);
    if (!access) return null; // removed from the team
    const org = await Organization.findById(session.organizationId).select("name suspended expiresAt graceDays agencyOrgId kind onboarded uiLanguage timezone currency security").lean();
    const isAdmin = isAdminEmail(user.email);
    const who = {
      sessionId: id, mfaAt: session.mfaAt, mfaPending: !!session.mfaPending,
      user: { id: user._id, name: user.name, email: user.email, avatar: user.avatar || "", isAdmin, mfaOn: !!user.mfaOn, language: user.language || org?.uiLanguage || "en" },
      org: session.organizationId, homeOrg: user.organizationId, orgName: org?.name, orgKind: org?.kind || "business", agencyOrgId: org?.agencyOrgId || null, onboarded: !!org?.onboarded,
      ...access,
      blocked: isAdmin ? null : blockedReason(org), // "suspended" | "expired" | null
      expiresAt: org?.expiresAt || null, timezone: org?.timezone || "Asia/Dhaka", currency: org?.currency || "BDT",
      needsMfa: !user.mfaOn && mfaRule(org?.security?.requireMfa, access.perms),
    };
    if (remembered.size > 5000) remembered.clear();
    remembered.set(id, { who, until: Date.now() + 15000 }); // several web instances: a change reaches all of them within 15 s
    return who;
  });
}
const forgetSessions = () => remembered.clear(); // call after a password, role or workspace change

async function requireLogin(req, res, next) {
  try {
    const who = await currentUser(req);
    if (!who) return res.status(401).json({ error: "Please log in", code: "LOGIN_REQUIRED" });
    if (who.mfaPending) return res.status(401).json({ error: "Enter the code from your authenticator app", code: "MFA_REQUIRED" });
    // a plan that ended: only the Billing page still works, so the shop can pay
    const paying = who.blocked === "expired" && /^\/api\/billing(\/|\?|$)/.test(req.originalUrl.replace(/^\/api\/v1\//, "/api/")) && (req.method === "GET" || /^\/api\/(v1\/)?billing\/payments\/?(\?|$)/.test(req.originalUrl));
    if (who.blocked && !paying) return res.status(403).json({ error: who.blocked === "expired" ? "Your plan has ended" : "Your account is suspended", code: "ACCOUNT_BLOCKED" });
    // only the pages that turn it on still work
    if (who.needsMfa && !/^\/api\/(v1\/)?(auth|me|workspaces|notifications)(\/|\?|$)/.test(req.originalUrl)) return res.status(403).json({ error: "This workspace needs two-step login. Turn it on under Workspace → Security.", code: "MFA_SETUP" });
    Object.assign(req, { user: who.user, org: who.org, perms: who.perms, role: who.role, assetIds: who.assetIds, branchIds: who.branchIds, sessionId: who.sessionId, mfaAt: who.mfaAt, homeOrg: who.homeOrg, timezone: who.timezone });
    runTenant(who.org, next, { actor: who.user });
  } catch (e) {
    next(e);
  }
}

// Only for routes/admin*.js (put it after requireLogin). The Super Admin works across shops.
function requireAdmin(req, res, next) {
  if (!req.user?.isAdmin) return res.status(403).json({ error: "Super Admin only" });
  if (!req.user.mfaOn && settings.current().requireAdminMfa) return res.status(403).json({ error: "Super Admins need two-step login: turn it on under Workspace → Security", code: "MFA_SETUP" });
  runSystem(next);
}

// Sensitive actions (paid AI, big refunds, role changes): the person must have typed an MFA code in the last 10 minutes
async function requireFreshMfa(req) {
  const session = await runSystem(() => Session.findById(req.sessionId).select("mfaAt").lean());
  if (!req.user.mfaOn) throw fail(403, "Turn on two-step login first (Settings → Security)", "MFA_SETUP");
  if (!session?.mfaAt || Date.now() - new Date(session.mfaAt) > MFA_FRESH) throw fail(403, "Type the code from your authenticator app to continue", "MFA_REAUTH");
}

module.exports = { mfaRule, requireAdmin, requireLogin, requireFreshMfa, currentUser, startSession, endSession, forgetSessions, accessIn };
