// Customer inbox: chats, staff replies, AI on/off, order draft, and the test simulator.
const router = require("express").Router();
const crypto = require("crypto");
const { Conversation, Message, Order, Product, Organization } = require("../models");
const { handle, fail } = require("../lib/errors");
const { escapeRegex } = require("../lib/utils");
const { needBranch } = require("../platform/permissions");
const messenger = require("../services/messenger");
const agent = require("../services/agent");
const support = require("../services/support");
const photos = require("../services/photos");
const gen = require("../aisa/generation"); // DIT-AISA-SRS-001 takeover guard
const followups = require("../aisa/followups");

// Facebook gives names only after App Review, so a nameless customer gets the end of their id: "Customer 4821"
const displayName = (c) => (c.customerName && c.customerName !== "Customer" ? c.customerName : `Customer ${String(c.psid || "").slice(-4)}`.trim());
const shopAiOn = async (org) => (await Organization.findById(org).select("ai").lean())?.ai?.enabled !== false;

const listRow = (c) => ({
  _id: c._id, customerName: displayName(c), avatar: c.avatar, channel: c.channel, lastMessage: c.lastMessage, status: c.status,
  priority: c.priority, department: c.department, assignedTo: c.assignedTo, slaDueAt: c.slaDueAt, language: c.language,
  unread: c.unread, aiPaused: c.aiPaused, updatedAt: c.updatedAt, draftStatus: c.draft?.status || null, lastOrderNo: c.lastOrderNo,
});

async function findConversation(req) {
  const c = await Conversation.findOne({ _id: req.params.id, organizationId: req.org });
  if (!c) throw fail(404, "Chat not found");
  needBranch(req, c.branchId);
  return c;
}

router.get("/", handle(async (req, res) => {
  const q = { organizationId: req.org };
  const tab = req.query.tab || "open";
  if (tab === "open") q.status = { $ne: "closed" };
  if (tab === "needs_human") q.status = "needs_human";
  if (tab === "closed") q.status = "closed";
  if (tab === "mine") q.assignedTo = req.user.id;
  for (const k of ["channel", "department", "priority"]) if (req.query[k]) q[k] = String(req.query[k]);
  if (req.branchIds?.length) q.branchId = { $in: [...req.branchIds, null] };
  if (req.query.q) { const re = new RegExp(escapeRegex(req.query.q), "i"); q.$or = [{ customerName: re }, { lastMessage: re }, { "draft.phone": re }];
    // whole words anywhere in the history, by the index of the message collection
    const hits = await Message.find({ organizationId: req.org, $text: { $search: `"${String(req.query.q).replace(/"/g, " ").trim()}"` } }).select("conversationId").limit(200).lean().catch(() => []);
    if (hits.length) q.$or.push({ _id: { $in: [...new Set(hits.map((h) => h.conversationId))] } });
  }
  const [rows, needsHuman, aiOn] = await Promise.all([
    Conversation.find(q).select("-messages").sort({ updatedAt: -1 }).limit(200).lean(),
    Conversation.countDocuments({ organizationId: req.org, status: "needs_human" }),
    shopAiOn(req.org),
  ]);
  res.json({ rows: rows.map(listRow), needsHuman, aiOn });
}));

router.get("/:id", handle(async (req, res) => {
  const c = await findConversation(req);
  if (c.unread) await Conversation.updateOne({ _id: c._id }, { unread: 0 }, { timestamps: false });
  // The page asks every few seconds: answer "nothing new" when the chat didn't change
  if (req.query.since && req.query.since === c.updatedAt.toISOString()) return res.json({ unchanged: true });
  c.unread = 0;
  const draft = c.draft || { items: [] };
  const orders = await Order.find({ organizationId: req.org, $or: [{ conversationId: c._id }, ...(draft.phone ? [{ phone: draft.phone }] : [])] }).sort({ createdAt: -1 }).limit(5).lean();
  res.json({
    ...c.toJSON(), customerName: displayName(c), aiOn: await shopAiOn(req.org),
    canReply: messenger.canReply(c, { human: true }), replyWindow: messenger.replyWindow(c), simulator: messenger.isSimulator(c),
    totals: agent.draftTotal(draft), missing: draft.status === "placed" ? [] : agent.draftMissing(draft), orders,
  });
}));

// The whole history, page by page (the chat itself holds the newest 300): ?before=<time>
router.get("/:id/messages", handle(async (req, res) => {
  const c = await findConversation(req);
  const before = new Date(req.query.before || Date.now() + 1000);
  if (isNaN(before)) throw fail(400, "Not a time");
  const rows = await Message.find({ organizationId: req.org, conversationId: c._id, at: { $lt: before } }).sort({ at: -1 }).limit(100).lean();
  res.json({ rows: rows.reverse(), more: rows.length === 100 });
}));

// Staff reply. The AI pauses for this chat so the two don't talk over each other.
router.post("/:id/reply", handle(async (req, res) => {
  const text = String(req.body.text || "").trim();
  if (!text) throw fail(400, "Write a message");
  const c = await findConversation(req);
  await messenger.oneAtATime(`${req.org}:${c.psid}`, async () => {
    const fresh = await Conversation.findById(c._id);
    const sent = await messenger.sendText(req.org, fresh, text, [], { human: true }); // throws when Meta refuses: nothing is saved then
    messenger.addMessage(fresh, "agent", text, { mid: sent?.message_id || null }); // Meta's id: delivery and read receipts find it
    await support.replied(req.org, fresh, req.user.id);
    fresh.suggestion = null;
    if (!fresh.aiPaused || gen.modeOf(fresh) !== "HUMAN_ACTIVE") await gen.bump(req.org, fresh._id, "HUMAN_ACTIVE"); // AC-M17-01: a running AI answer is dropped
    followups.cancelForConversation(req.org, fresh._id, "a person replied").catch(() => {});
    fresh.aiPaused = true;
    if (fresh.status !== "open") fresh.status = "open";
    await fresh.save();
  });
  res.json({ ok: true });
}));

// The shop sends a photo: { productId } = that product's photo, or { image: "data:image/jpeg;base64,..." } from the phone
router.post("/:id/photo", handle(async (req, res) => {
  const c = await findConversation(req);
  let image, caption = "📷 Photo";
  if (req.body.productId) {
    const p = await Product.findOne({ _id: req.body.productId, organizationId: req.org }).select("name imageUrl").lean();
    if (!p?.imageUrl) throw fail(400, "This product has no photo yet. Add one in Products.");
    image = p.imageUrl; caption = `📷 ${p.name}`;
  } else image = await photos.savePhoto(req.org, req.body.image, { kind: "chat" });
  if (!messenger.offFacebook(c) && !photos.publicPhotoUrl(image)) throw fail(400, "Photos can only be sent when the site has a public https address (PUBLIC_BASE_URL in .env)");
  let error = null;
  await messenger.oneAtATime(`${req.org}:${c.psid}`, async () => {
    const fresh = await Conversation.findById(c._id);
    const msg = await messenger.replyPhoto(req.org, fresh, "agent", { image, publicUrl: photos.publicPhotoUrl(image), caption });
    error = msg.error;
    if (!fresh.aiPaused) await gen.bump(req.org, fresh._id, "HUMAN_ACTIVE");
    fresh.aiPaused = true;
    if (fresh.status !== "open") fresh.status = "open";
    await fresh.save();
  });
  if (error) throw fail(400, error);
  res.json({ ok: true });
}));

router.post("/:id/ai", handle(async (req, res) => {
  const c = await findConversation(req);
  if (req.body.on && !(await shopAiOn(req.org))) throw fail(400, "The AI is off for all chats. Turn it on in Settings → AI.");
  c.aiPaused = !req.body.on;
  // both ways add 1: "off" stops a running AI answer, "on" stops an old queued one from waking up (FR-M17-04)
  c.generation = await gen.bump(req.org, c._id, req.body.on ? "AI_ACTIVE" : "HUMAN_ACTIVE");
  c.mode = req.body.on ? "AI_ACTIVE" : "HUMAN_ACTIVE";
  if (!req.body.on) followups.cancelForConversation(req.org, c._id, "a person took over").catch(() => {});
  messenger.addMessage(c, "system", req.body.on ? `AI turned on by ${req.user.name}` : `${req.user.name} took over (AI off)`);
  if (req.body.on && c.status === "needs_human") { c.status = "open"; c.handoffReason = null; }
  if (req.body.on) await support.released(req.org, c); else { c.assignedTo ||= req.user.id; await support.replied(req.org, c, req.user.id); }
  await c.save();
  res.json({ ok: true });
}));

router.post("/:id/assign", handle(async (req, res) => { await findConversation(req); res.json(await support.assign(req.org, req.params.id, req.body, req.user.name)); }));
router.post("/:id/summary", handle(async (req, res) => { const c = await findConversation(req); c.summary = await support.summarise(req.org, c); await c.save(); res.json({ summary: c.summary }); }));

router.post("/:id/status", handle(async (req, res) => {
  if (!["open", "closed"].includes(req.body.status)) throw fail(400, "Status must be open or closed");
  const c = await findConversation(req);
  c.status = req.body.status;
  await c.save();
  res.json({ ok: true });
}));

// Staff edits the order draft: { name, phone, address, district, items:[{productId, variantId, qty}] }
router.put("/:id/draft", handle(async (req, res) => {
  const c = await findConversation(req);
  const settings = await agent.aiSettings(req.org);
  const products = await Product.find({ organizationId: req.org, archived: { $ne: true } }).lean();
  if (c.draft?.status === "placed") c.draft = { ...c.draft, items: [], status: "collecting" };
  else if (c.draft?.status === "awaiting_confirm") c.draft = { ...c.draft, status: "collecting" };
  agent.updateDraft(c, settings, products, req.body);
  if (Array.isArray(req.body.items) && !req.body.items.length) { c.draft.items = []; c.markModified("draft"); }
  await c.save();
  res.json({ ok: true });
}));

router.post("/:id/place-order", handle(async (req, res) => {
  const c = await findConversation(req);
  const settings = await agent.aiSettings(req.org);
  let order;
  try { order = await agent.placeOrderFromDraft(req.org, c, settings, req.user.name); }
  catch (e) { throw fail(e.status || 400, e.message); }
  if (req.body.tellCustomer !== false && messenger.canReply(c)) await messenger.reply(req.org, c, "agent", agent.orderPlacedText(order, settings));
  await c.save();
  res.json(order);
}));

router.post("/:id/suggest", handle(async (req, res) => {
  res.json(await agent.suggestReply(req.org, await findConversation(req)));
}));

router.delete("/:id", handle(async (req, res) => {
  await findConversation(req);
  await Conversation.deleteOne({ _id: req.params.id, organizationId: req.org });
  res.json({ ok: true });
}));

// Simulator: chat with your own AI agent without Facebook. Nothing is sent to Meta.
// Test chat. { text } or { image: "data:image/jpeg;base64,…" } to test what the AI does with a photo
router.post("/simulate", handle(async (req, res) => {
  const image = /^data:image\/(jpeg|png|webp);base64,/.test(String(req.body.image || "")) ? String(req.body.image) : null;
  const text = image ? "[image]" : String(req.body.text || "").trim();
  if (!text) throw fail(400, "Write a message");
  let id = req.body.conversationId;
  if (!id) {
    const c = await Conversation.create({ organizationId: req.org, psid: `sim_${crypto.randomBytes(6).toString("hex")}`, channel: "Simulator", customerName: req.body.name || "Test customer" });
    id = c._id;
  }
  await messenger.oneAtATime(`${req.org}:conv:${id}`, async () => {
    const c = await Conversation.findOne({ _id: id, organizationId: req.org });
    if (!c || !messenger.isSimulator(c)) throw fail(404, "Simulator chat not found");
    messenger.addMessage(c, "customer", image ? "📷 [photo]" : text);
    await agent.handleCustomerMessage(req.org, c, text, { images: image ? [image] : [] });
    await c.save();
  });
  res.json({ ok: true, conversationId: id });
}));

module.exports = router;
