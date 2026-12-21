// Workspace settings: business profile, AI agent, comments, delivery zones.
const router = require("express").Router();
const { Organization } = require("../models");
const { handle, fail } = require("../lib/errors");
const { toList } = require("../lib/utils");
const { forgetSessions } = require("../middleware/auth");
const { DEFAULT_ZONES, DISTRICT_NAMES, canonicalDistrict, findZone } = require("../lib/places");
const { aiReady } = require("../lib/ai");
const { setShopAI } = require("../services/aiSwitch");
const { DEFAULT_INTRO } = require("../lib/intro");
const gateway = require("../ai/gateway");
const crypto = require("crypto");
const { PUBLIC_BASE_URL } = require("../config");

// Anything that changes what the AI may say: answers kept in the cache are forgotten
router.use((req, res, next) => { if (req.method !== "GET") res.on("finish", () => { if (res.statusCode < 400) gateway.invalidate(req.org, "support").catch(() => {}); }); next(); });

router.get("/", handle(async (req, res) => {
  const o = (await Organization.findById(req.org)).toObject(); // toObject: a workspace saved before a setting existed shows its default
  res.json({
    profile: { name: o.name, phone: o.phone, logoUrl: o.logoUrl, returnPolicy: o.returnPolicy, orderPrefix: o.orderPrefix },
    ai: { enabled: true, autoConfirm: true, tone: "friendly", handoffBelow: 60, knowledge: "", deliveryTime: "", handoffMessage: "", followUp: true, recoveryMinutes: 120, introOn: true, introText: "", ...(o.ai || {}), defaultIntro: DEFAULT_INTRO, ready: aiReady() },
    comments: { autoReply: true, sendDm: true, delaySec: 30, needApproval: false, hideSpam: false, blockedWords: [], ...(o.comments || {}) },
    zones: o.zones?.length ? o.zones : DEFAULT_ZONES,
    commerce: o.commerce || {}, approvals: o.approvals || {}, support: o.support || {}, crm: o.crm || {}, analytics: o.analytics || {}, security: o.security || {}, workspace: { timezone: o.timezone, currency: o.currency, country: o.country, uiLanguage: o.uiLanguage },
    usingDefaultZones: !o.zones?.length,
    districts: DISTRICT_NAMES,
  });
}));

// The chat on the shop's own website: its public key and the code to paste (made the first time it's opened)
async function widgetInfo(req, org) {
  if (!org.widgetKey) {
    org.widgetKey = crypto.randomBytes(12).toString("hex");
    await Organization.updateOne({ _id: org._id }, { $set: { widgetKey: org.widgetKey } });
  }
  const proto = req.protocol || String(req.headers["x-forwarded-proto"] || "http").split(",")[0];
  const site = /^https?:\/\//.test(PUBLIC_BASE_URL) ? PUBLIC_BASE_URL.replace(/\/+$/, "") : `${proto}://${req.headers.host}`;
  const { widgetSnippet, widgetGreeting } = require("./widget");
  return { key: org.widgetKey, on: org.widgetOn !== false, color: org.widgetColor || "#5b47e0", greeting: org.widgetGreeting || "",
    defaultGreeting: widgetGreeting({ name: org.name }), testUrl: `${site}/chat-test/${org.widgetKey}`, code: widgetSnippet(site, org.widgetKey) };
}
router.get("/widget", handle(async (req, res) => res.json(await widgetInfo(req, await Organization.findById(req.org).select("name widgetKey widgetOn widgetColor widgetGreeting").lean()))));
router.put("/widget", handle(async (req, res) => {
  const set = {};
  if (req.body.on !== undefined) set.widgetOn = !!req.body.on;
  if (/^#[0-9a-f]{6}$/i.test(req.body.color || "")) set.widgetColor = req.body.color;
  if (req.body.greeting !== undefined) set.widgetGreeting = String(req.body.greeting || "").replace(/[<>]/g, "").trim().slice(0, 300);
  await Organization.updateOne({ _id: req.org }, { $set: set });
  res.json(await widgetInfo(req, await Organization.findById(req.org).select("name widgetKey widgetOn widgetColor widgetGreeting").lean()));
}));

router.put("/profile", handle(async (req, res) => {
  const b = req.body;
  if (!String(b.name || "").trim()) throw fail(400, "Business name can't be empty");
  await Organization.updateOne({ _id: req.org }, {
    name: String(b.name).trim().slice(0, 100), phone: String(b.phone || ""), logoUrl: String(b.logoUrl || ""), returnPolicy: String(b.returnPolicy || ""),
    orderPrefix: String(b.orderPrefix || "ORD-").replace(/[^A-Za-z0-9-]/g, "").slice(0, 10) || "ORD-",
  });
  res.json({ ok: true });
}));

// The "AI answers your customers" switch: on/off for every chat at once, saved the moment you flip it
router.post("/ai/switch", handle(async (req, res) => {
  res.json({ ok: true, ...(await setShopAI(req.org, !!req.body.on)) });
}));

router.put("/ai", handle(async (req, res) => {
  const b = req.body;
  await Organization.updateOne({ _id: req.org }, {
    ai: {
      enabled: !!b.enabled, autoConfirm: !!b.autoConfirm, tone: String(b.tone || "friendly"),
      handoffBelow: Math.max(0, Math.min(100, Number(b.handoffBelow) || 0)),
      knowledge: String(b.knowledge || "").slice(0, 20000), deliveryTime: String(b.deliveryTime || ""), handoffMessage: String(b.handoffMessage || ""),
      followUp: b.followUp === undefined ? true : !!b.followUp,
      recoveryMinutes: Math.min(1200, Math.max(30, Math.round(Number(b.recoveryMinutes) || 120))),
      viaN8n: !!b.viaN8n,
      introOn: b.introOn === undefined ? true : !!b.introOn,
      introText: String(b.introText || "").trim() === DEFAULT_INTRO ? "" : String(b.introText || "").trim().slice(0, 500),
    },
  });
  res.json({ ok: true });
}));

// "Teach the AI" from a chat: a question and the right answer go into the shop knowledge,
// so next time the AI answers it by itself. { question, answer }
router.post("/teach", handle(async (req, res) => {
  const q = String(req.body.question || "").trim().slice(0, 300), a = String(req.body.answer || "").trim().slice(0, 1000);
  if (!a) throw fail(400, "Write the answer the AI should give");
  const org = await Organization.findById(req.org).select("ai").lean();
  const old = org?.ai?.knowledge || "";
  const entry = `${q ? `Q: ${q}\n` : ""}A: ${a}`;
  if (old.length + entry.length > 20000) throw fail(400, "Shop knowledge is full. Remove some old lines in Setup → Settings first");
  await Organization.updateOne({ _id: req.org }, { $set: { "ai.knowledge": `${old.trim()}\n\n${entry}`.trim() } });
  res.json({ ok: true });
}));

// Order, stock, payment, return and risk policies
router.put("/commerce", handle(async (req, res) => {
  const b = req.body, n = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" ? Number(v) : d));
  const set = {};
  if (b.reserveMinutes !== undefined) set.reserveMinutes = n(b.reserveMinutes, 0, 43200, 2880);
  if (b.deductAt !== undefined) { if (!["confirm", "paid", "ship"].includes(b.deductAt)) throw fail(400, "Choose when stock is deducted"); set.deductAt = b.deductAt; }
  if (b.highValueOver !== undefined) set.highValueOver = n(b.highValueOver, 0, 1e9, 20000);
  if (b.codVerify !== undefined) set.codVerify = !!b.codVerify;
  if (b.duplicateHours !== undefined) set.duplicateHours = n(b.duplicateHours, 0, 720, 48);
  if (b.returnDays !== undefined) set.returnDays = n(b.returnDays, 0, 365, 7);
  if (b.returnNeedsProof !== undefined) set.returnNeedsProof = !!b.returnNeedsProof;
  if (Array.isArray(b.returnConditions)) { const CONDITIONS = require("../services/returns").CONDITIONS; set.returnConditions = b.returnConditions.filter((x) => CONDITIONS.includes(x)); if (!set.returnConditions.length) throw fail(400, "Choose at least one condition"); }
  if (b.refundApproval !== undefined) set.refundApproval = !!b.refundApproval;
  if (b.refundMfaOver !== undefined) set.refundMfaOver = n(b.refundMfaOver, 0, 1e9, 5000);
  for (const k of ["expressEnabled", "expressChargeVip", "autoAssignCourier", "autoBookCourier"]) if (b[k] !== undefined) set[k] = !!b[k];
  if (b.expressInside !== undefined) set.expressInside = n(b.expressInside, 0, 5000, 100);
  if (b.expressSub !== undefined) set.expressSub = n(b.expressSub, 0, 5000, 150);
  if (b.expressOutside !== undefined) set.expressOutside = n(b.expressOutside, 0, 5000, 200);
  if (b.vipThreshold !== undefined) set.vipThreshold = n(b.vipThreshold, 0, 1e9, 20000);
  if (Array.isArray(b.riskHold)) set.riskHold = b.riskHold.filter((x) => ["Medium", "High", "Critical"].includes(x)).concat(["High", "Critical"]).filter((x, i, a) => a.indexOf(x) === i); // High and Critical always wait for a person
  await Organization.updateOne({ _id: req.org }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`commerce.${k}`, v])) });
  res.json({ ok: true });
}));
// How duplicates are found, what "engagement" means, and who needs two-step login
router.put("/crm", handle(async (req, res) => {
  const x = Number(req.body.dedupThreshold);
  if (!(x >= 0.5 && x <= 1)) throw fail(400, "Choose a number from 0.5 to 1");
  await Organization.updateOne({ _id: req.org }, { $set: { "crm.dedupThreshold": Math.round(x * 100) / 100 } });
  res.json({ ok: true });
}));
router.put("/analytics", handle(async (req, res) => {
  const { ENGAGEMENT_PARTS, ENGAGEMENT_PER } = require("../services/metrics2");
  const parts = [].concat(req.body.parts || []).filter((x) => ENGAGEMENT_PARTS.includes(x));
  const per = String(req.body.per || "reach");
  if (!parts.length || !ENGAGEMENT_PER.includes(per)) throw fail(400, "Choose what counts as engagement");
  await Organization.updateOne({ _id: req.org }, { $set: { "analytics.engagement": { parts, per } } });
  res.json({ ok: true });
}));
router.put("/security", handle(async (req, res) => {
  const { need } = require("../platform/permissions");
  need(req, "users.edit");
  const v = String(req.body.requireMfa || "off");
  if (!["off", "admins", "everyone"].includes(v)) throw fail(400, "Choose off, admins or everyone");
  if (v !== "off" && !req.user.mfaOn) throw fail(400, "Turn on two-step login for yourself first", "MFA_SETUP");
  await Organization.updateOne({ _id: req.org }, { $set: { "security.requireMfa": v } });
  forgetSessions();
  res.json({ ok: true });
}));
router.put("/approvals", handle(async (req, res) => {
  const set = Object.fromEntries(["content", "regulatedClaims"].filter((k) => req.body[k] !== undefined).map((k) => [`approvals.${k}`, !!req.body[k]]));
  await Organization.updateOne({ _id: req.org }, { $set: set }); // ad activation and live ad changes always need approval
  res.json({ ok: true });
}));
router.put("/support", handle(async (req, res) => {
  const set = {};
  for (const [k, lo, hi] of [["slaMinutes", 1, 10080], ["escalateMinutes", 1, 10080], ["failedAnswers", 1, 10]]) if (req.body[k] !== undefined) set[`support.${k}`] = Math.max(lo, Math.min(hi, Number(req.body[k]) || lo));
  if (req.body.departments !== undefined) set["support.departments"] = toList(req.body.departments).slice(0, 20);
  await Organization.updateOne({ _id: req.org }, { $set: set });
  res.json({ ok: true });
}));

router.put("/comments", handle(async (req, res) => {
  const b = req.body;
  await Organization.updateOne({ _id: req.org }, {
    comments: { autoReply: !!b.autoReply, sendDm: !!b.sendDm, needApproval: !!b.needApproval, hideSpam: !!b.hideSpam, delaySec: Math.max(0, Math.min(600, Number(b.delaySec) || 0)), blockedWords: toList(b.blockedWords) },
  });
  res.json({ ok: true });
}));

// zones: [{ name, fee, freeOver, districts: "Dhaka, Gazipur", areas: "savar, ashulia", isDefault }]  or { reset: true }
router.put("/zones", handle(async (req, res) => {
  if (req.body.reset) {
    await Organization.updateOne({ _id: req.org }, { zones: [] });
    return res.json({ ok: true });
  }
  const zones = (req.body.zones || []).map((z) => ({
    name: String(z.name || "").trim(), fee: Math.max(0, Number(z.fee) || 0), freeOver: Math.max(0, Number(z.freeOver) || 0),
    districts: toList(z.districts).map(canonicalDistrict).filter(Boolean), areas: toList(z.areas).map((a) => a.toLowerCase()), isDefault: !!z.isDefault,
  })).filter((z) => z.name);
  if (!zones.length) throw fail(400, "Add at least one zone");
  if (zones.filter((z) => z.isDefault).length !== 1) throw fail(400, "Mark exactly one zone as default (used when the address isn't recognised)");
  await Organization.updateOne({ _id: req.org }, { zones });
  res.json({ ok: true });
}));

router.post("/zones/test", handle(async (req, res) => {
  const o = await Organization.findById(req.org).select("zones").lean();
  res.json(findZone(o.zones, { address: req.body.address, district: req.body.district }));
}));

module.exports = router;
