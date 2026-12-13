// Comment engine for Facebook and Instagram posts.
//
// New comment -> spam check -> category (price, stock, size, delivery, order, complaint, praise, other)
//   -> buying question: private Messenger reply (DM), and the chat continues with the AI agent
//   -> public reply from a fixed template with your real prices, sent after a delay (or after you approve)
//   -> complaints and negative comments: nothing is sent, the comment waits for you in "Needs you"
const { Comment, Conversation, Product, Organization } = require("../models");
const { blockedReason } = require("./account");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { taka } = require("../lib/utils");
const { normalizeText, DEFAULT_ZONES } = require("../lib/places");
const { notify } = require("../lib/notify");
const { priceOf } = require("./stock");
const { activeOffer, offerLabel } = require("../lib/offer");
const messenger = require("./messenger");
const { emit } = require("../platform/events");
const { runTenant } = require("../lib/tenant");
const V = require("../ai/validate");

const RULES = [
  ["complaint", /(fake|ভুয়া|বাটপার|batpar|প্রতারক|scam|cheat|worst|খারাপ|kharap|নষ্ট|damaged|broken|refund|রিফান্ড|ফেরত|পাইনি|pai nai|paini|not received|ধোকা|dhoka|বাজে|baje)/i],
  ["order", /(\border\b|অর্ডার|nibo|নিব|নেব|lagbe|লাগবে|\bbuy\b|kinbo|কিনব|confirm|\binbox\b|ইনবক্স|\bib\b|\bdm\b|\bpm\b)/i],
  ["delivery", /(delivery|ডেলিভারি|courier|কুরিয়ার|charge|চার্জ|কবে পাব|kobe pabo|ঢাকার বাইরে|outside dhaka)/i],
  ["price", /(price|prize|\bdam\b|daam|দাম|প্রাইস|কত টাকা|koto taka|\bkoto\b|কত|how much|\bpp\b)/i],
  ["size", /(\bsize\b|সাইজ|\bcolou?r\b|কালার|রং|\bxxl\b|\bxl\b|মাপ)/i],
  ["stock", /(available|\bache\b|\base\b|আছে|stock|স্টক|pawa jabe|পাওয়া যাবে)/i],
  ["praise", /(nice|good|great|awesome|wow|love|beautiful|sundor|সুন্দর|ভালো|valo|bhalo|অসাধারণ|দারুণ|darun|❤|😍|👍|🥰)/i],
];
const BUYING = ["price", "stock", "size", "delivery", "order"];
// "I want to talk to a person", "manager ke den": never answered by a template, a person takes it
const WANTS_PERSON = /\b(human|real person|manager|owner|call me|talk to (?:someone|a person|you))\b|manush|মানুষ|ম্যানেজার|কারো সাথে কথা|ফোন দিন|কল দিন|kotha bolte/i;
const SPAM = /(https?:\/\/|www\.|\.com\b|t\.me\/|bit\.ly|wa\.me)/i;

function categorize(text, blockedWords = []) {
  const t = String(text || "");
  const blocked = blockedWords.find((w) => w && t.toLowerCase().includes(w.toLowerCase()));
  if (blocked) return { category: "spam", note: `contains blocked word "${blocked}"` };
  if (SPAM.test(t)) return { category: "spam", note: "contains a link" };
  if (/(.)\1{9,}/u.test(t)) return { category: "spam", note: "repeated characters" };
  if (WANTS_PERSON.test(t)) return { category: "complaint", note: "asks for a person" };
  const rule = RULES.find(([, re]) => re.test(t));
  return { category: rule ? rule[0] : "other", note: rule ? "" : "no rule matched" };
}

// what a reply needs of a product (the whole catalogue was read for every comment)
const REPLY_FIELDS = "name nameBn price variants offer alwaysAvailable metaSource.postId metaSource.postIds";
const productsFor = (org) => Product.find({ organizationId: org, archived: { $ne: true } }).select(REPLY_FIELDS).lean();
// The product a comment is about: named in it, else the product the post itself shows ("Price?" under a product post;
// the post was linked to the product by the Page scan, services/metaProductScan.js)
function productOf(comment, products) {
  const named = mentionedProducts(comment.message, products)[0];
  if (named || !comment.postId) return named || null;
  const post = String(comment.postId), bare = post.split("_").pop();
  const onPost = products.filter((p) => [p.metaSource?.postId, ...(p.metaSource?.postIds || [])].some((x) => x && (x === post || String(x).split("_").pop() === bare)));
  return onPost.length === 1 ? onPost[0] : null; // a post with several products: the reply names none (the DM asks)
}

// Products whose name appears in the comment
function mentionedProducts(text, products) {
  const t = normalizeText(text);
  return products.filter((p) => [p.name, p.nameBn].filter(Boolean).some((n) => normalizeText(n).split(" ").filter((w) => w.length > 2).some((w) => t.includes(` ${w} `))));
}

// Public reply templates: only facts from your database
function templateReply(category, product, zones) {
  const prices = product ? [...new Set(product.variants.map((v) => priceOf(product, v)))].sort((a, b) => a - b) : [];
  const priceText = prices.length > 1 ? `${taka(prices[0])} – ${taka(prices[prices.length - 1])}` : prices.length ? taka(prices[0]) : "";
  const has = (v) => product.alwaysAvailable || v.available > 0;
  const sizes = product ? product.variants.filter((v) => has(v) && v.name !== "Default").map((v) => v.name).join(", ") : "";
  const inStock = product && product.variants.some(has);
  const inside = zones.find((z) => (z.districts || []).includes("Dhaka")) || zones[0];
  const outside = zones.find((z) => z.isDefault) || zones[zones.length - 1];
  switch (category) {
    case "price": return product ? `${product.name} এর দাম ${priceText}${activeOffer(product) ? ` (🏷️ ${offerLabel(activeOffer(product))} অফারে)` : ""}। বিস্তারিত ইনবক্সে পাঠিয়েছি ✅` : "দাম ও বিস্তারিত ইনবক্সে পাঠিয়েছি, চেক করুন ✅";
    case "stock": return !product ? "বিস্তারিত ইনবক্সে পাঠিয়েছি ✅" : inStock ? `জি, ${product.name} স্টকে আছে ✅${sizes ? ` (${sizes})` : ""} অর্ডার করতে ইনবক্স চেক করুন।` : `দুঃখিত, ${product.name} এখন স্টকে নেই। ইনবক্সে অন্য অপশন জানাচ্ছি 🙏`;
    case "size": return product && sizes ? `${product.name} পাওয়া যাচ্ছে: ${sizes}। ইনবক্সে বিস্তারিত পাঠিয়েছি ✅` : "সাইজ/কালারের বিস্তারিত ইনবক্সে পাঠিয়েছি ✅";
    case "delivery": return `ডেলিভারি চার্জ: ${inside.name} ${taka(inside.fee)}, ${outside.name} ${taka(outside.fee)}। ক্যাশ অন ডেলিভারি ✅`;
    case "order": return "ধন্যবাদ! ইনবক্সে মেসেজ পাঠিয়েছি, সেখানে অর্ডারটি কনফার্ম করুন ✅";
    case "praise": return "ধন্যবাদ ❤️";
    default: return "";
  }
}

const isSimulated = (c) => String(c.commentId).startsWith("sim_");

async function pageToken(org, pageId) {
  const page = await messenger.pageOf(org, pageId);
  return { page, token: decrypt(page.accessToken) };
}

// Private reply: Meta allows exactly one Messenger message per comment. It opens a chat in the inbox.
async function sendDm(org, comment) {
  if (comment.dmSent) return;
  // Meta allows ONE private reply per comment: a saved comment is claimed first, so a retried workflow step or a second
  // worker never sends it twice (released again when sending fails)
  const saved = comment._id && !comment.isNew;
  if (saved && !(await Comment.updateOne({ _id: comment._id, organizationId: org, dmSent: { $ne: true } }, { $set: { dmSent: true } })).modifiedCount) { comment.dmSent = true; return; }
  try { await sendDmNow(org, comment); }
  catch (e) { if (saved) await Comment.updateOne({ _id: comment._id, organizationId: org }, { $set: { dmSent: false } }).catch(() => {}); throw e; }
}
async function sendDmNow(org, comment) {
  const text = `আসসালামু আলাইকুম ${String(comment.fromName).replace(/^@/, "").split(" ")[0]}! 👋 আপনার কমেন্টের জন্য ধন্যবাদ। কোন পণ্য, সাইজ/কালার আর কয়টা লাগবে জানালে এখানেই অর্ডার রেডি করে দিচ্ছি।`;
  let psid = `sim_comment_${comment.commentId}`;
  if (!isSimulated(comment)) {
    const { page, token } = await pageToken(org, comment.pageId);
    const sent = await graph(`/${page.accountId}/messages`, { token, method: "POST", body: { recipient: { comment_id: comment.commentId }, message: { text } } });
    psid = String(sent.recipient_id || psid);
  }
  await messenger.oneAtATime(`${org}:${psid}`, async () => {
    let conv = await Conversation.findOne({ organizationId: org, psid });
    if (!conv) conv = new Conversation({ organizationId: org, psid, channel: isSimulated(comment) ? "Simulator" : comment.platform === "Instagram" ? "Instagram" : "Messenger", pageId: comment.pageId, customerName: comment.fromName });
    messenger.addMessage(conv, "customer", `(Comment on your post) ${comment.message}`);
    messenger.addMessage(conv, "ai", text);
    conv.unread = (conv.unread || 0) + 1;
    await conv.save();
  });
  comment.dmSent = true;
}

async function postPublicReply(org, comment, text) {
  if (personal(text)) throw Object.assign(new Error("A public reply can't hold a phone number, email or order number. Send it as a private message."), { status: 400 });
  if (!isSimulated(comment)) {
    const { token } = await pageToken(org, comment.pageId);
    // a mention in somebody else's Instagram post has its own address
    if (comment.kind === "mention" && comment.platform === "Instagram") await graph(`/${comment.accountId}/mentions`, { token, method: "POST", body: { media_id: comment.mediaId, ...(comment.commentId !== comment.mediaId ? { comment_id: comment.commentId } : {}), message: text } });
    // Instagram: /{comment}/replies, Facebook: /{comment}/comments
    else await graph(`/${comment.commentId}/${comment.platform === "Instagram" ? "replies" : "comments"}`, { token, method: "POST", body: { message: text } });
  }
  comment.reply = text;
  comment.replySentAt = new Date();
  comment.status = "replied";
  comment.error = "";
}

async function hideOnFacebook(org, comment, hidden = true) {
  if (isSimulated(comment)) return;
  const { token } = await pageToken(org, comment.pageId);
  await graph(`/${comment.commentId}`, { token, method: "POST", body: comment.platform === "Instagram" ? { hide: hidden } : { is_hidden: hidden } });
}

// A mention is never answered by itself: a person looks at it first
const handleMention = (org, m) => runTenant(org, async () => {
  let row;
  try { row = await Comment.create({ organizationId: org, kind: "mention", platform: m.platform, pageId: m.pageId, commentId: m.commentId, postId: m.postId || null, mediaId: m.mediaId || null, accountId: m.accountId || null, permalink: String(m.permalink || "").slice(0, 500), fromName: m.fromName || "Someone", message: String(m.message || "").slice(0, 2000), status: "needs_human", note: m.isComment ? "mentioned you in a comment" : "mentioned you in a post" }); } catch (e) { if (e.code === 11000) return null; throw e; }
  row.category = categorize(row.message).category;
  if (row.category === "spam") row.status = "spam";
  await row.save();
  if (row.status !== "spam") { await notify(org, `${row.fromName} mentioned you on ${row.platform}`, row.message.slice(0, 140), "comments"); await emit(org, "mention.received", { commentId: row._id, platform: row.platform }, { id: `mention:${row._id}` }); }
  return row;
});

// Called for every new comment (from the webhook or the simulator)
const handleNewComment = (org, input) => runTenant(org, () => newComment(org, input));
async function newComment(org, { platform = "Facebook", pageId, commentId, postId, fromName, message }) {
  const o = await Organization.findById(org).select("comments zones suspended expiresAt graceDays").lean();
  const settings = { autoReply: true, sendDm: true, delaySec: 30, needApproval: false, hideSpam: false, blockedWords: [], ...(o?.comments || {}) };
  if (blockedReason(o)) Object.assign(settings, { autoReply: false, sendDm: false, hideSpam: false }); // suspended / plan ended: comments are only saved
  let comment;
  try {
    comment = await Comment.create({ organizationId: org, platform, pageId, commentId, postId, fromName: fromName || "Someone", message: String(message || "").slice(0, 2000) });
  } catch (e) {
    if (e.code === 11000) return null; // Meta sent the same comment twice
    throw e;
  }

  const { category, note } = categorize(comment.message, settings.blockedWords);
  comment.category = category;
  comment.note = note;
  if (category !== "other") require("../ai/gateway").ruleAnswer(org, "classify.intent");

  if (category === "spam") {
    comment.status = "spam";
    if (settings.hideSpam) await hideOnFacebook(org, comment).catch((e) => (comment.error = e.message));
    return comment.save();
  }
  if (category === "complaint") {
    comment.status = "needs_human";
    comment.note = note === "asks for a person" ? "asks for a person: reply yourself" : "complaint: reply yourself";
    await notify(org, note === "asks for a person" ? `${comment.fromName} asks for a person` : `${comment.fromName} left a complaint`, comment.message.slice(0, 140), "comments");
    return comment.save();
  }

  // the private message and the product lookup at the same time
  const [, products] = await Promise.all([
    settings.sendDm && BUYING.includes(category) ? sendDm(org, comment).catch((e) => (comment.error = `DM failed: ${e.message}`)) : null,
    productsFor(org),
  ]);
  const product = productOf(comment, products);
  const text = settings.autoReply ? templateReply(category, product, o?.zones?.length ? o.zones : DEFAULT_ZONES) : "";
  if (!text) {
    comment.status = comment.dmSent ? "replied" : category === "other" ? "needs_human" : "ignored";
    if (category === "other") {
      comment.note = "question the engine doesn't understand: reply yourself";
      await comment.save();
      if (settings.autoReply || settings.sendDm) await emit(org, "comment.unclear", { commentId: comment._id }, { id: `comment:${comment._id}` }); // WF-MKT-007: the model has a look
      return comment;
    }
    return comment.save();
  }
  comment.reply = text;
  if (settings.needApproval) comment.status = "approval";
  else {
    comment.status = "waiting";
    comment.replySendAt = new Date(Date.now() + Math.max(0, Math.min(600, settings.delaySec)) * 1000);
  }
  return comment.save();
}

// The model's opinion about a comment the rules did not understand (FR-MKT-COM-02/03). Only safe intents above the
// shop's confidence are answered; everything else gets a suggestion and waits for a person.
const SAFE = { price: "price", availability: "stock", product_question: "size", order: "order", delivery: "delivery", lead: "order", praise: "praise" };
async function applyModel(org, comment, d) {
  const confidence = Math.round((d.confidence > 1 ? d.confidence / 100 : d.confidence) * 100) || 0;
  Object.assign(comment, { classifiedBy: "model", confidence, note: `model: ${d.intent} (${confidence}%)` });
  if (["spam", "abuse"].includes(d.intent)) { comment.category = "spam"; comment.status = "needs_human"; await comment.save(); return { outcome: "needs_human" }; }
  if (["complaint", "refund", "human", "handoff"].includes(d.intent) || d.sentiment === "negative" || WANTS_PERSON.test(comment.message)) { comment.category = "complaint"; comment.status = "needs_human"; await comment.save(); await notify(org, `${comment.fromName} left a complaint`, comment.message.slice(0, 140), "comments"); return { outcome: "complaint" }; }
  const category = SAFE[d.intent];
  const o = await Organization.findById(org).select("comments zones").lean();
  const products = await productsFor(org);
  const text = category ? templateReply(category, productOf(comment, products), o?.zones?.length ? o.zones : DEFAULT_ZONES) : "";
  comment.category = category || "other";
  comment.suggestion = text;
  const mode = await require("./support").replyMode(org, `${comment.platform} comment`, d.intent);
  const need = mode.threshold ?? 75;
  if (!text || confidence < need || mode.mode === "off") { comment.status = "needs_human"; await comment.save(); return { outcome: "needs_human", suggestion: text }; }
  if (o?.comments?.sendDm !== false && BUYING.includes(category)) await sendDm(org, comment).catch((e) => (comment.error = `DM failed: ${e.message}`));
  comment.reply = text;
  if (mode.mode === "suggest" || o?.comments?.needApproval) comment.status = "approval";
  else { comment.status = "waiting"; comment.replySendAt = new Date(Date.now() + Math.max(0, Math.min(600, o?.comments?.delaySec ?? 30)) * 1000); }
  await comment.save();
  return { outcome: comment.status };
}
// A public reply must not show personal or order data (FR-COM-AR-05)
const personal = (text) => /01[3-9]\d{8}|০১[৩-৯][০-৯]{8}|[\w.+-]+@[\w-]+\.\w+|ORD-?\d{4,}|#\d{5,}/.test(text) && V.maskPII(text) !== text;

async function removeOnPlatform(org, comment, by) {
  if (!isSimulated(comment)) { const { token } = await pageToken(org, comment.pageId); await graph(`/${comment.commentId}`, { token, method: "DELETE" }); }
  comment.actions.push({ action: "delete", by, at: new Date(), ref: comment.commentId });
  comment.status = "ignored";
  comment.note = "deleted";
  return comment.save();
}

// Background job: sends public replies whose delay is over
// Background job: sends public replies whose delay is over. Each comment is claimed first ("sending"), so two workers
// (or a slow run overlapping the next one) never post the same reply twice; a claim older than 10 minutes is free again.
async function sendWaitingReplies() {
  const now = new Date();
  const due = await Comment.find({ $or: [{ status: "waiting", replySendAt: { $lte: now } }, { status: "sending", updatedAt: { $lt: new Date(now - 600e3) } }] }).select("_id status").limit(50).lean();
  for (const d of due) {
    const c = await Comment.findOneAndUpdate({ _id: d._id, status: d.status }, { $set: { status: "sending" } }, { new: true });
    if (!c) continue; // another worker took it
    try { await postPublicReply(c.organizationId, c, c.reply); }
    catch (e) { c.status = "failed"; c.error = e.message; }
    await c.save();
  }
}

// Tell Facebook about a bad comment. Instagram has no such address: the person does it in the app.
async function report(org, comment, by, reason) {
  if (!isSimulated(comment) && comment.platform === "Facebook") await graph(`/${comment.commentId}`, { token: (await pageToken(org, comment.pageId)).token, method: "POST", body: { is_hidden: true } }).catch((e) => (comment.error = e.message));
  comment.actions.push({ action: "report", by, at: new Date(), ref: comment.commentId, note: String(reason || "").slice(0, 200) });
  comment.status = "spam";
  comment.note = comment.platform === "Facebook" ? "reported and hidden" : "reported: hide or block the person in the Instagram app too";
  return comment.save();
}

module.exports = { productOf, handleMention, report, applyModel, removeOnPlatform, categorize, templateReply, handleNewComment, sendWaitingReplies, postPublicReply, sendDm, hideOnFacebook, isSimulated };
