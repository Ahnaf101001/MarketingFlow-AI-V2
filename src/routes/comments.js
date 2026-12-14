// Facebook comments: list, send/edit a reply, skip, hide, and the test simulator.
const router = require("express").Router();
const crypto = require("crypto");
const { Comment, SocialAccount } = require("../models");
const { handle, fail } = require("../lib/errors");
const engine = require("../services/comments");
const { audit } = require("../platform/audit");

const TABS = { needs_you: ["needs_human", "approval", "failed"], waiting: ["waiting"], replied: ["replied"], spam: ["spam"], all: null };

router.get("/", handle(async (req, res) => {
  const statuses = TABS[req.query.tab || "needs_you"];
  const q = { organizationId: req.org, ...(["comment", "mention"].includes(req.query.kind) ? { kind: req.query.kind === "mention" ? "mention" : { $ne: "mention" } } : {}), ...(statuses ? { status: { $in: statuses } } : {}) };
  const [rows, needsYou, replied] = await Promise.all([
    Comment.find(q).sort({ createdAt: -1 }).limit(200).lean(),
    Comment.countDocuments({ organizationId: req.org, status: { $in: TABS.needs_you } }),
    Comment.countDocuments({ organizationId: req.org, status: "replied" }),
  ]);
  res.json({ rows, needsYou, replied });
}));

// "Sync recent comments": comments on the Page's recent posts that the webhook did not bring (see services/comments.js)
router.post("/sync", handle(async (req, res) => {
  const r = await engine.syncRecent(req.org, { posts: Number(req.body.posts) || 10, hours: Number(req.body.hours) || 48 });
  await audit(req.org, "comments.synced", { entity: "Comment", actor: req.user, summary: `${r.added} added, ${r.answered} answered, ${r.posts} posts` });
  res.json(r);
}));

async function findComment(req) {
  const c = await Comment.findOne({ _id: req.params.id, organizationId: req.org });
  if (!c) throw fail(404, "Comment not found");
  return c;
}

// Send a public reply now (approve the suggested text or write your own)
router.post("/:id/reply", handle(async (req, res) => {
  const c = await findComment(req);
  const text = String(req.body.text || c.reply || "").trim();
  if (!text) throw fail(400, "Write a reply");
  // Meta's refusal stays on the comment (shown in #comments) as well as in the answer
  try { await engine.postPublicReply(req.org, c, text); }
  catch (e) { c.error = `Reply under the comment failed: ${engine.metaProblem(e)}`; c.status = "failed"; await c.save(); throw e; }
  await c.save();
  res.json(c);
}));

router.post("/:id/dm", handle(async (req, res) => {
  const c = await findComment(req);
  if (c.dmSent) throw fail(400, "A message was already sent for this comment (Facebook allows one)");
  try { await engine.sendDm(req.org, c); }
  catch (e) { c.error = `Private message failed: ${engine.metaProblem(e)}`; await c.save(); throw e; }
  await c.save();
  res.json(c);
}));

router.post("/:id/skip", handle(async (req, res) => {
  const c = await findComment(req);
  c.status = "ignored";
  c.replySendAt = null;
  await c.save();
  res.json(c);
}));

router.post("/:id/hide", handle(async (req, res) => {
  const c = await findComment(req);
  await engine.hideOnFacebook(req.org, c, true);
  c.status = "spam";
  c.note = "hidden by you";
  c.actions.push({ action: "hide", by: req.user.name, at: new Date(), ref: c.commentId });
  await c.save();
  res.json(c);
}));

router.post("/:id/delete", handle(async (req, res) => {
  const c = await findComment(req);
  if (c.kind === "mention") throw fail(400, "Somebody else's post can't be deleted. Report it instead.");
  const r = await engine.removeOnPlatform(req.org, c, req.user.name);
  await audit(req.org, "comment.deleted", { entity: "Comment", entityId: c._id, actor: req.user, summary: `${c.fromName}: ${c.message.slice(0, 80)}` });
  res.json(r);
}));
router.post("/:id/report", handle(async (req, res) => {
  const c = await findComment(req);
  if (!String(req.body.reason || "").trim()) throw fail(400, "Write why");
  const r = await engine.report(req.org, c, req.user.name, req.body.reason);
  await audit(req.org, "comment.reported", { entity: "Comment", entityId: c._id, actor: req.user, summary: String(req.body.reason).slice(0, 200) });
  res.json(r);
}));

// Simulator: runs the whole engine without Facebook
router.post("/simulate", handle(async (req, res) => {
  const message = String(req.body.message || "").trim();
  if (!message) throw fail(400, "Write a test comment");
  const page = await SocialAccount.findOne({ organizationId: req.org, platform: "Facebook" }).lean();
  const comment = await engine.handleNewComment(req.org, {
    pageId: page?.accountId || "sim_page", commentId: `sim_${crypto.randomBytes(6).toString("hex")}`, postId: "sim_post",
    fromName: req.body.name || "Test customer", message,
  });
  res.json(comment);
}));

module.exports = router;
