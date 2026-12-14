// Comment engine for Facebook and Instagram posts.
//
// New comment -> spam check -> category (price, stock, size, delivery, order, complaint, praise, other)
//   -> buying question: a public reply right under the comment (/{comment-id}/comments) with the product, its live
//      price and stock, from a fixed template, sent after a delay (or after you approve)
//   -> "I want to order" / "inbox / dm please" (category order): also ONE private Messenger reply, when the shop has
//      "Message buyers privately" on; it never changes an order the customer is putting together in Messenger
//   -> complaints and negative comments: nothing is sent, the comment waits for you in "Needs you"
const { Comment, Conversation, Product, Organization, SocialAccount } = require("../models");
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

// No product named and none linked to the post: the post's own text ("Kitchen Scale KS 32 …" under a re-imported
// "KS 32 Kitchen Scale"). Every word of one product's name must be in the start of the caption, the longest name wins,
// a tie names none. The price always comes from the catalogue, never from the caption (FR-COM-AR-02).
function productInCaption(caption, products) {
  const words = new Set(normalizeText(String(caption || "").slice(0, 300)).split(" ").filter(Boolean));
  const fits = products.map((p) => ({ p, n: normalizeText(p.name).split(" ").filter(Boolean) })).filter((x) => x.n.length && x.n.every((w) => words.has(w)));
  if (!fits.length) return null;
  const best = Math.max(...fits.map((x) => x.n.length)), top = fits.filter((x) => x.n.length === best);
  return top.length === 1 ? top[0].p : null;
}
const captions = new Map(); // post id -> { text, until }: one Graph call per post per 10 minutes
async function postCaption(org, comment) {
  const id = String(comment.postId || "");
  if (!id || /^sim/.test(id)) return "";
  const hit = captions.get(id);
  if (hit && hit.until > Date.now()) return hit.text;
  const { token } = await pageToken(org, comment.pageId);
  const r = await graph(`/${id}?fields=${comment.platform === "Instagram" ? "caption" : "message"}`, { token }).catch(() => ({}));
  const text = String(r.message || r.caption || "");
  if (captions.size > 500) captions.clear();
  captions.set(id, { text, until: Date.now() + 600e3 });
  return text;
}
async function findProduct(org, comment, products) {
  return productOf(comment, products) || productInCaption(await postCaption(org, comment).catch(() => ""), products);
}

// Products whose name appears in the comment
function mentionedProducts(text, products) {
  const t = normalizeText(text);
  return products.filter((p) => [p.name, p.nameBn].filter(Boolean).some((n) => normalizeText(n).split(" ").filter((w) => w.length > 2).some((w) => t.includes(` ${w} `))));
}

// The comment's own language: Bangla script, Banglish (Bangla in English letters) or English. "Price koto kore?" got an
// answer in Bangla script before.
const languageOf = (text) => require("./orderFlow").languageOf(text, require("./agent").writtenIn);

// Public reply templates: only facts from your database (FR-COM-AR-02), in the comment's language. The answer itself is
// public, under the comment: the product's name, its live price and whether it is in stock. "Details are in your inbox"
// is written only when a private message really went out (dm = true); a price comment once got only that line in public
// while its answer went to Messenger. Never personal or order data (FR-COM-AR-05).
function templateReply(category, product, zones, lang = "bn", { dm = false } = {}) {
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  const tail = dm ? { bn: " বিস্তারিত ইনবক্সে পাঠিয়েছি ✅", banglish: " Details inbox e pathiyechi ✅", en: " I've sent the details in Messenger ✅" }[L]
    : { bn: " অর্ডার করতে পেজে মেসেজ দিন 🙏", banglish: " Order korte Page e message korun 🙏", en: " Message our Page to order 🙏" }[L];
  const prices = product ? [...new Set(product.variants.map((v) => priceOf(product, v)))].sort((a, b) => a - b) : [];
  const priceText = prices.length > 1 ? `${taka(prices[0])} – ${taka(prices[prices.length - 1])}` : prices.length ? taka(prices[0]) : "";
  const has = (v) => product.alwaysAvailable || v.available > 0;
  const sizes = product ? product.variants.filter((v) => has(v) && v.name !== "Default").map((v) => v.name).join(", ") : "";
  const inStock = product && product.variants.some(has);
  const inside = zones.find((z) => (z.districts || []).includes("Dhaka")) || zones[0];
  const outside = zones.find((z) => z.isDefault) || zones[zones.length - 1];
  const offer = product && activeOffer(product) ? { bn: ` (🏷️ ${offerLabel(activeOffer(product))} অফারে)`, banglish: ` (🏷️ ${offerLabel(activeOffer(product))} offer e)`, en: ` (🏷️ ${offerLabel(activeOffer(product))} offer)` }[L] : "";
  // a price is never given for something that can't be bought now without saying so
  const out = product && !inStock ? { bn: " (এখন স্টকে নেই)", banglish: " (ekhon stock e nei)", en: " (out of stock right now)" }[L] : "";
  // "KS 32 Kitchen Scale er dam ৳1,858, stock e ache ✅": price and stock in one line (the stock words only when in stock;
  // out of stock is already said by `out`)
  const has1 = { bn: ", স্টকে আছে ✅", banglish: ", stock e ache ✅", en: ", in stock ✅" }[L];
  const priceLine = product ? (inStock ? { bn: `${product.name} এর দাম ${priceText}${offer}${has1}`, banglish: `${product.name} er dam ${priceText}${offer}${has1}`, en: `${product.name}: ${priceText}${offer}${has1}` }
    : { bn: `${product.name} এর দাম ${priceText}${offer}${out}।`, banglish: `${product.name} er dam ${priceText}${offer}${out}.`, en: `${product.name}: ${priceText}${offer}${out}.` })[L] : "";
  // no product could be told from the comment or the post: ask which one, in public (never a guessed price)
  const which = { bn: "কোন পণ্যের কথা জানতে চান? নামটি কমেন্টে লিখুন, দাম জানিয়ে দেব 🙏", banglish: "Kon product er kotha jante chan? Nam ta comment e likhun, dam janiye dibo 🙏", en: "Which product would you like to know about? Write its name here and I'll tell you the price 🙏" }[L];
  const T = {
    price: product ? { [L]: `${priceLine}${inStock || dm ? tail : ""}` } : { [L]: dm ? { bn: "দাম ও বিস্তারিত ইনবক্সে পাঠিয়েছি, চেক করুন ✅", banglish: "Dam ar details inbox e pathiyechi, check korun please ✅", en: "I've sent the price and details to your inbox, please check ✅" }[L] : which },
    stock: !product
      ? { [L]: dm ? { bn: "বিস্তারিত ইনবক্সে পাঠিয়েছি ✅", banglish: "Details inbox e pathiyechi ✅", en: "I've sent the details to your inbox ✅" }[L] : which }
      : inStock
        ? { bn: `জি, ${product.name} স্টকে আছে ✅${sizes ? ` (${sizes})` : ""} দাম ${priceText}${offer}।${tail}`, banglish: `Ji, ${product.name} stock e ache ✅${sizes ? ` (${sizes})` : ""} Dam ${priceText}${offer}.${tail}`, en: `Yes, ${product.name} is in stock ✅${sizes ? ` (${sizes})` : ""} Price: ${priceText}${offer}.${tail}` }
        : { bn: `দুঃখিত, ${product.name} এখন স্টকে নেই 🙏${dm ? " ইনবক্সে অন্য অপশন জানাচ্ছি।" : " অন্য পণ্যের জন্য পেজে মেসেজ দিন।"}`, banglish: `Dukkhito, ${product.name} ekhon stock e nei 🙏${dm ? " Inbox e onno option janacchi." : " Onno product er jonno Page e message korun."}`, en: `Sorry, ${product.name} is out of stock right now 🙏${dm ? " I've sent other options to your inbox." : " Message our Page for other options."}` },
    size: product && sizes
      ? { bn: `${product.name} পাওয়া যাচ্ছে: ${sizes}। দাম ${priceText}${offer}।${tail}`, banglish: `${product.name} pawa jacche: ${sizes}. Dam ${priceText}${offer}.${tail}`, en: `${product.name} is available in: ${sizes}. Price: ${priceText}${offer}.${tail}` }
      : product ? { [L]: `${priceLine}${inStock || dm ? tail : ""}` }
        : { [L]: dm ? { bn: "সাইজ/কালারের বিস্তারিত ইনবক্সে পাঠিয়েছি ✅", banglish: "Size/color er details inbox e pathiyechi ✅", en: "I've sent the size and colour details to your inbox ✅" }[L] : which },
    delivery: { bn: `ডেলিভারি চার্জ: ${inside.name} ${taka(inside.fee)}, ${outside.name} ${taka(outside.fee)}। ক্যাশ অন ডেলিভারি ✅`, banglish: `Delivery charge: ${inside.name} ${taka(inside.fee)}, ${outside.name} ${taka(outside.fee)}. Cash on delivery ✅`, en: `Delivery charge: ${inside.name} ${taka(inside.fee)}, ${outside.name} ${taka(outside.fee)}. Cash on delivery ✅` },
    order: dm
      ? { bn: `ধন্যবাদ!${product ? ` ${priceLine}` : ""} ইনবক্সে মেসেজ পাঠিয়েছি, সেখানে অর্ডারটি কনফার্ম করুন ✅`, banglish: `Dhonnobad!${product ? ` ${priceLine}` : ""} Inbox e message pathiyechi, okhane order ta confirm korun ✅`, en: `Thank you!${product ? ` ${priceLine}` : ""} I've messaged you in your inbox, please confirm the order there ✅` }
      : { bn: `ধন্যবাদ!${product ? ` ${priceLine}` : ""} অর্ডার করতে পেজে মেসেজ দিন, সেখানেই নিয়ে নেব ✅`, banglish: `Dhonnobad!${product ? ` ${priceLine}` : ""} Order korte Page e message korun, okhanei niye nibo ✅`, en: `Thank you!${product ? ` ${priceLine}` : ""} Message our Page and we'll take your order there ✅` },
    praise: { bn: "ধন্যবাদ ❤️", banglish: "Dhonnobad ❤️", en: "Thank you ❤️" },
  };
  return T[category]?.[L] || "";
}

// The private message after a buying comment: the product's real price and stock when the post or the comment names
// one, then how to order, in the comment's language
function dmText(comment, product, lang = "bn") {
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  const first = String(comment.fromName || "").replace(/^@/, "").split(" ")[0];
  const hello = { bn: `আসসালামু আলাইকুম${first ? ` ${first}` : ""}! 👋 আপনার কমেন্টের জন্য ধন্যবাদ।`, banglish: `Assalamu alaikum${first ? ` ${first}` : ""}! 👋 Comment er jonno dhonnobad.`, en: `Hi${first ? ` ${first}` : ""}! 👋 Thank you for your comment.` }[L];
  if (!product) return `${hello} ${{ bn: "কোন পণ্য, সাইজ/কালার আর কয়টা লাগবে জানালে এখানেই অর্ডার রেডি করে দিচ্ছি।", banglish: "Kon product, size/color ar koyta lagbe janale ekhanei order ready kore dicchi.", en: "Tell me which product, size/colour and how many you'd like, and I'll get your order ready right here." }[L]}`;
  const prices = [...new Set(product.variants.map((v) => priceOf(product, v)))].sort((a, b) => a - b);
  const price = prices.length > 1 ? `${taka(prices[0])} – ${taka(prices[prices.length - 1])}` : taka(prices[0] || 0);
  const open = product.alwaysAvailable || product.variants.some((v) => v.available > 0);
  if (!open) return `${hello} ${{ bn: `দুঃখিত, ${product.name} (${price}) এখন স্টকে নেই। অন্য কোনো পণ্য দেখাব?`, banglish: `Dukkhito, ${product.name} (${price}) ekhon stock e nei. Onno kono product dekhabo?`, en: `Sorry, ${product.name} (${price}) is out of stock right now. Shall I show you something else?` }[L]}`;
  return `${hello} ${{ bn: `${product.name} এর দাম ${price}, স্টকে আছে ✅ কয়টি লাগবে জানালে এখানেই অর্ডার নিয়ে নিচ্ছি।`, banglish: `${product.name} er dam ${price}, stock e ache ✅ Koyta lagbe janale ekhanei order niye nicchi.`, en: `${product.name} is ${price} and in stock ✅ Tell me how many you'd like and I'll take your order right here.` }[L]}`;
}

const isSimulated = (c) => String(c.commentId).startsWith("sim_");

async function pageToken(org, pageId) {
  const page = await messenger.pageOf(org, pageId);
  return { page, token: decrypt(page.accessToken) };
}

// Private reply: Meta allows exactly one Messenger message per comment. It opens a chat in the inbox.
async function sendDm(org, comment, product) {
  if (comment.dmSent) return;
  if (product === undefined) product = await findProduct(org, comment, await productsFor(org));
  // Meta allows ONE private reply per comment: a saved comment is claimed first, so a retried workflow step or a second
  // worker never sends it twice (released again when sending fails)
  const saved = comment._id && !comment.isNew;
  if (saved && !(await Comment.updateOne({ _id: comment._id, organizationId: org, dmSent: { $ne: true } }, { $set: { dmSent: true } })).modifiedCount) { comment.dmSent = true; return; }
  try { await sendDmNow(org, comment, product); }
  catch (e) { if (saved) await Comment.updateOne({ _id: comment._id, organizationId: org }, { $set: { dmSent: false } }).catch(() => {}); throw e; }
}
async function sendDmNow(org, comment, product) {
  const text = dmText(comment, product, languageOf(comment.message));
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
    // "10 ta nibo" next is about this product, unless an order is being put together in this chat: a comment never
    // changes that order (the chat's draft and the inbox sidebar stay as the customer left them)
    if (product && !openDraft(conv)) conv.lastProductIds = [String(product._id)];
    conv.unread = (conv.unread || 0) + 1;
    await conv.save();
  });
  comment.dmSent = true;
}

// An order the customer is putting together in Messenger (not yet placed)
const openDraft = (conv) => (conv?.draft?.items || []).length > 0 && ["collecting", "awaiting_confirm"].includes(conv.draft.status);

// Meta's answer in words a shop can act on, kept on the comment (#comments shows it)
function metaProblem(e) {
  const m = String(e?.message || e || "");
  const hint = /\(#200\)|\(#10\)|permission|pages_manage_engagement|pages_read_engagement/i.test(m) ? " → the Page's connection may not post comments: reconnect the Page in Connections and allow \"Manage and publish comments\" (pages_manage_engagement)."
    : /\(#190\)|access token|session has expired|Error validating/i.test(m) ? " → the Page's login has expired: reconnect the Page in Connections."
      : /\(#100\)|does not exist|Unsupported post request/i.test(m) ? " → the comment was deleted or can no longer be answered on Facebook."
        : /\(#368\)|blocked|spam/i.test(m) ? " → Facebook blocked this action for now (spam protection); try again later or reply by hand." : "";
  return `${m}${hint}`.slice(0, 500);
}

async function postPublicReply(org, comment, text) {
  if (personal(text)) throw Object.assign(new Error("A public reply can't hold a phone number, email or order number. Send it as a private message."), { status: 400 });
  if (!isSimulated(comment)) {
    const { token } = await pageToken(org, comment.pageId);
    // a mention in somebody else's Instagram post has its own address
    if (comment.kind === "mention" && comment.platform === "Instagram") await graph(`/${comment.accountId}/mentions`, { token, method: "POST", body: { media_id: comment.mediaId, ...(comment.commentId !== comment.mediaId ? { comment_id: comment.commentId } : {}), message: text } });
    // Instagram: /{comment}/replies, Facebook: /{comment}/comments
    else {
      const r = await graph(`/${comment.commentId}/${comment.platform === "Instagram" ? "replies" : "comments"}`, { token, method: "POST", body: { message: text } });
      comment.replyId = String(r?.id || ""); // the reply under the comment (#comments links to it)
    }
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

// A private Messenger reply only when the shop has "Message buyers privately" on AND the commenter wants to order or
// talk in private ("order korbo", "inbox please", "dm"). A price, stock, size or delivery question is answered in public,
// under the comment: its private reply once landed in the customer's Messenger chat instead.
const dmWanted = (settings, category) => settings.sendDm === true && category === "order";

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

  // the product first (the reply names its price), then the post's text for #comments, then the private message
  const product = await findProduct(org, comment, await productsFor(org));
  comment.productName = product?.name || "";
  if (!isSimulated(comment)) comment.postText = (await postCaption(org, comment).catch(() => "")).slice(0, 300);
  if (dmWanted(settings, category)) await sendDm(org, comment, product).catch((e) => (comment.error = `Private message failed: ${metaProblem(e)}`));
  const text = settings.autoReply ? templateReply(category, product, o?.zones?.length ? o.zones : DEFAULT_ZONES, languageOf(comment.message), { dm: comment.dmSent }) : "";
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
  const product = await findProduct(org, comment, products);
  comment.productName = product?.name || comment.productName || "";
  const dm = (o?.comments?.sendDm ?? true) === true && category === "order";
  const text = category ? templateReply(category, product, o?.zones?.length ? o.zones : DEFAULT_ZONES, languageOf(comment.message), { dm }) : "";
  comment.category = category || "other";
  comment.suggestion = text;
  const mode = await require("./support").replyMode(org, `${comment.platform} comment`, d.intent);
  const need = mode.threshold ?? 75;
  if (!text || confidence < need || mode.mode === "off") { comment.status = "needs_human"; await comment.save(); return { outcome: "needs_human", suggestion: text }; }
  if (dm) await sendDm(org, comment, product).catch((e) => (comment.error = `Private message failed: ${metaProblem(e)}`));
  comment.reply = dm && !comment.dmSent ? templateReply(category, product, o?.zones?.length ? o.zones : DEFAULT_ZONES, languageOf(comment.message), { dm: false }) : text;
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
    catch (e) { c.status = "failed"; c.error = `Reply under the comment failed: ${metaProblem(e)}`; }
    await c.save();
  }
}

// "Sync recent comments": a comment Meta's webhook did not deliver (the app was off, the Page was not subscribed yet)
// is fetched from the Page's recent posts. The Page is subscribed to its webhooks again on the way (messages, feed,
// mention). A comment of the last `hours` that the Page has not answered goes through the engine like a new one;
// one the Page already answered is saved as replied; older ones are left alone (no reply to a year-old comment).
const SYNC_FIELDS = "messages,messaging_postbacks,message_echoes,messaging_referrals,feed,mention";
const syncRecent = (org, options) => runTenant(org, () => syncRecentNow(org, options));
async function syncRecentNow(org, { posts = 10, hours = 48 } = {}) {
  const pages = await SocialAccount.find({ organizationId: org, platform: "Facebook" }).select("+accessToken").lean();
  const out = { pages: 0, posts: 0, seen: 0, added: 0, answered: 0, alreadyAnswered: 0, tooOld: 0, known: 0, errors: [] };
  for (const page of pages) {
    if (!page.accessToken) continue;
    const token = decrypt(page.accessToken);
    out.pages++;
    await graph(`/${page.accountId}/subscribed_apps`, { token, method: "POST", body: { subscribed_fields: SYNC_FIELDS } }).catch((e) => out.errors.push(`${page.accountName}: webhooks: ${e.message}`));
    let list;
    try { list = await graph(`/${page.accountId}/posts?fields=id&limit=${Math.min(25, posts)}`, { token }); }
    catch (e) { out.errors.push(`${page.accountName}: ${e.message}`); continue; }
    for (const post of list.data || []) {
      out.posts++;
      let rows;
      try { rows = await graph(`/${post.id}/comments?filter=toplevel&order=reverse_chronological&limit=25&fields=id,message,from{id,name},created_time,comments.limit(25){from{id}}`, { token }); }
      catch (e) { out.errors.push(`post ${post.id}: ${e.message}`); continue; }
      for (const c of rows.data || []) {
        if (!c.message || String(c.from?.id) === String(page.accountId)) continue; // the Page's own comment
        out.seen++;
        if (await Comment.exists({ organizationId: org, commentId: c.id })) { out.known++; continue; }
        if (Date.now() - new Date(c.created_time).getTime() > hours * 3600e3) { out.tooOld++; continue; }
        const input = { pageId: page.accountId, commentId: c.id, postId: post.id, fromName: c.from?.name, message: c.message };
        if ((c.comments?.data || []).some((r) => String(r.from?.id) === String(page.accountId))) {
          await Comment.create({ organizationId: org, platform: "Facebook", ...input, fromName: input.fromName || "Someone", message: String(c.message).slice(0, 2000), category: categorize(c.message).category, status: "replied", note: "already answered on Facebook (found by sync)" })
            .then(() => { out.added++; out.alreadyAnswered++; }).catch((e) => { if (e.code !== 11000) throw e; });
          continue;
        }
        const row = await newComment(org, input);
        if (row) { out.added++; if (["waiting", "replied", "approval"].includes(row.status)) out.answered++; }
      }
    }
  }
  return out;
}

// Tell Facebook about a bad comment. Instagram has no such address: the person does it in the app.
async function report(org, comment, by, reason) {
  if (!isSimulated(comment) && comment.platform === "Facebook") await graph(`/${comment.commentId}`, { token: (await pageToken(org, comment.pageId)).token, method: "POST", body: { is_hidden: true } }).catch((e) => (comment.error = e.message));
  comment.actions.push({ action: "report", by, at: new Date(), ref: comment.commentId, note: String(reason || "").slice(0, 200) });
  comment.status = "spam";
  comment.note = comment.platform === "Facebook" ? "reported and hidden" : "reported: hide or block the person in the Instagram app too";
  return comment.save();
}

module.exports = { metaProblem, dmWanted, openDraft, productInCaption, syncRecent, dmText, languageOf, productOf, handleMention, report, applyModel, removeOnPlatform, categorize, templateReply, handleNewComment, sendWaitingReplies, postPublicReply, sendDm, hideOnFacebook, isSimulated };
