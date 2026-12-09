// Sign up, log in, log out, "who am I", change password.
const router = require("express").Router();
const { User, Organization, Session } = require("../models");
const { handle, fail } = require("../lib/errors");
const { hashPassword, checkPassword } = require("../lib/crypto");
const { isAdminEmail, blockedReason } = require("../services/account");
const { startSession, endSession, currentUser, requireLogin, forgetSessions } = require("../middleware/auth");
const { DEFAULT_TENANT, ALLOW_SIGNUP, SUPPORT_CONTACT } = require("../config");
const { sha256 } = require("../lib/crypto");
const mfa = require("../platform/mfa");
const { runSystem } = require("../lib/tenant");
const { audit } = require("../platform/audit");

const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

// The login page asks this: can people create their own account? who to contact for a new password?
router.get("/options", handle(async (req, res) => {
  res.json({ signup: ALLOW_SIGNUP || !(await User.exists({})), support: SUPPORT_CONTACT });
}));

router.post("/signup", handle(async (req, res) => {
  if (!ALLOW_SIGNUP && (await User.exists({}))) throw fail(403, "Accounts are created by MarketingFlow. Please contact us.");
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const business = String(req.body.business || "").trim() || `${name}'s shop`;
  if (name.length < 2) throw fail(400, "Write your name");
  if (name.length > 100 || business.length > 100) throw fail(400, "Names can have at most 100 letters");
  if (!validEmail(email)) throw fail(400, "Write a valid email");
  if (password.length < 8) throw fail(400, "Password must be at least 8 characters");
  if (await User.exists({ email })) throw fail(409, "This email already has an account. Log in instead.");

  // The very first account takes over the existing workspace, so data from the old version stays
  let orgId;
  if (!(await User.exists({}))) {
    orgId = DEFAULT_TENANT;
    await Organization.updateOne({ _id: orgId }, { $set: { name: business } }, { upsert: true });
  } else {
    const { trialDays } = await require("../services/platformSettings").load();
    orgId = (await Organization.create({ name: business, expiresAt: trialDays ? new Date(Date.now() + trialDays * 86400e3) : null }))._id;
  }
  const user = await User.create({ organizationId: orgId, name, email, passwordHash: await hashPassword(password), lastLoginAt: new Date() });
  await startSession(req, res, user);
  await audit(orgId, "signup", { actor: { id: user._id, name }, summary: email, ip: req.ip });
  res.json({ ok: true });
}));

const failedByIp = new Map(); // ip -> [timestamps]
router.post("/login", handle(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const recent = (failedByIp.get(req.ip) || []).filter((t) => Date.now() - t < 15 * 60e3);
  if (recent.length >= 10) throw fail(429, "Too many wrong attempts. Wait 15 minutes.");

  const user = await User.findOne({ email }).select("+passwordHash");
  if (user?.lockedUntil > new Date()) throw fail(429, "This account is locked for 15 minutes after 5 wrong passwords.");
  if (!user || !(await checkPassword(req.body.password, user.passwordHash))) {
    if (failedByIp.size > 20000) failedByIp.clear();
    failedByIp.set(req.ip, [...recent, Date.now()]);
    if (user) {
      user.failedLogins += 1;
      if (user.failedLogins >= 5) { user.lockedUntil = new Date(Date.now() + 15 * 60e3); user.failedLogins = 0; }
      await user.save();
    }
    throw fail(401, "Wrong email or password");
  }
  const org = await Organization.findById(user.organizationId).select("suspended expiresAt graceDays").lean();
  const blocked = isAdminEmail(user.email) ? null : blockedReason(org);
  if (blocked === "suspended") throw fail(403, "Your account is suspended. Please contact MarketingFlow.");
  // an expired account can still log in: it sees the "plan has ended" screen
  user.failedLogins = 0;
  user.lockedUntil = null;
  user.lastLoginAt = new Date();
  await user.save();
  await startSession(req, res, user, { mfaPending: !!user.mfaOn });
  await audit(user.organizationId, "login", { actor: { id: user._id, name: user.name }, ip: req.ip });
  res.json({ ok: true, mfa: !!user.mfaOn });
}));

// The code after the password, and again before sensitive actions
router.post("/mfa", handle(async (req, res) => {
  const who = await currentUser(req);
  if (!who) throw fail(401, "Please log in", "LOGIN_REQUIRED");
  await mfa.proveSession(who.sessionId, who.user.id, req.body.code);
  await audit(who.org, "mfa.verified", { actor: who.user, ip: req.ip });
  res.json({ ok: true });
}));
router.post("/mfa/setup", requireLogin, handle(async (req, res) => res.json(await mfa.setup(req.user))));
router.post("/mfa/confirm", requireLogin, handle(async (req, res) => {
  const recovery = await mfa.confirm(req.user, req.body.code);
  await audit(req.org, "mfa.enabled", { actor: req.user, ip: req.ip });
  res.json({ ok: true, recovery });
}));
// Whether this person may turn two-step login off, and why not (the Security page shows the reason)
async function offRule(req) {
  if (req.user.isAdmin && require("../services/platformSettings").current().requireAdminMfa) return "Every Super Admin must use two-step login (Super Admin → System settings → Security and AI).";
  const org = await runSystem(() => Organization.findById(req.org).select("security").lean());
  if (require("../middleware/auth").mfaRule(org?.security?.requireMfa, req.perms)) return "This workspace requires two-step login for your role (Setup → Policies → Two-step login).";
  return "";
}
router.get("/mfa/status", requireLogin, handle(async (req, res) => {
  const blocked = req.user.mfaOn ? await offRule(req) : "";
  res.json({ on: !!req.user.mfaOn, canTurnOff: !!req.user.mfaOn && !blocked, offBlockedBy: blocked, recoveryLeft: req.user.mfaOn ? await mfa.recoveryLeft(req.user.id) : 0 });
}));
const turnOff = handle(async (req, res) => {
  const blocked = await offRule(req);
  if (blocked) throw fail(400, blocked, "MFA_REQUIRED_BY_POLICY");
  await mfa.turnOff(req.user, req.body.code);
  await audit(req.org, "mfa.disabled", { actor: req.user, ip: req.ip, summary: "Two-step login turned off" });
  res.json({ ok: true });
});
router.post("/mfa/off", requireLogin, turnOff);
router.post("/2fa/disable", requireLogin, turnOff);
router.post("/mfa/recovery", requireLogin, handle(async (req, res) => {
  const recovery = await mfa.regenerateRecovery(req.user, req.body.code);
  await audit(req.org, "mfa.recovery_regenerated", { actor: req.user, ip: req.ip, summary: "New recovery codes" });
  res.json({ ok: true, recovery });
}));

router.post("/logout", handle(async (req, res) => {
  await endSession(req, res);
  res.json({ ok: true });
}));

router.get("/me", handle(async (req, res) => {
  const who = await currentUser(req);
  if (!who) return res.status(401).json({ error: "Please log in", code: "LOGIN_REQUIRED" });
  const org = await Organization.findById(who.org).select("name").lean();
  if (who.mfaPending) return res.status(401).json({ error: "Enter your code", code: "MFA_REQUIRED" });
  res.json({ role: who.role, perms: who.perms, org: who.org, homeOrg: who.homeOrg, kind: who.orgKind, onboarded: who.onboarded, timezone: who.timezone, currency: who.currency, needsMfa: who.needsMfa, user: who.user, business: org?.name || "My business", blocked: who.blocked, expiresAt: who.expiresAt, support: SUPPORT_CONTACT });
}));

// "Set your password" link from an invite or a reset (the Super Admin makes the link)
router.get("/set-password", handle(async (req, res) => {
  const user = await User.findOne({ resetTokenHash: sha256(String(req.query.token || "")), resetExpiresAt: { $gt: new Date() } }).lean();
  if (!user) throw fail(400, "This link has expired or was already used. Ask MarketingFlow for a new one.");
  res.json({ name: user.name, email: user.email });
}));

router.post("/set-password", handle(async (req, res) => {
  const user = await User.findOne({ resetTokenHash: sha256(String(req.body.token || "")), resetExpiresAt: { $gt: new Date() } });
  if (!user) throw fail(400, "This link has expired or was already used. Ask MarketingFlow for a new one.");
  if (String(req.body.password || "").length < 8) throw fail(400, "Password must be at least 8 characters");
  user.passwordHash = await hashPassword(req.body.password);
  user.resetTokenHash = null; // the link works only once
  user.resetExpiresAt = null;
  user.failedLogins = 0;
  user.lockedUntil = null;
  user.lastLoginAt = new Date();
  await user.save();
  await Session.deleteMany({ userId: user._id }); // old logins end
  forgetSessions();
  await startSession(req, res, user, { mfaPending: !!user.mfaOn }); // a new password doesn't replace the second step
  res.json({ ok: true, mfa: !!user.mfaOn });
}));

router.post("/password", requireLogin, handle(async (req, res) => {
  const user = await User.findById(req.user.id).select("+passwordHash");
  if (!(await checkPassword(req.body.current, user.passwordHash))) throw fail(400, "Current password is wrong");
  if (String(req.body.next || "").length < 8) throw fail(400, "New password must be at least 8 characters");
  user.passwordHash = await hashPassword(req.body.next);
  await user.save();
  await Session.deleteMany({ userId: user._id }); // log out everywhere...
  forgetSessions();
  await startSession(req, res, { _id: user._id, organizationId: req.org }); // ...except here, in the same workspace
  res.json({ ok: true });
}));

module.exports = router;
