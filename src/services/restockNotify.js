// Back-in-stock waitlist (21 Dec). A customer asks about a product that has nothing left (available 0): the answer
// already offers "I can let you know when it's back" (lib/stockWords.restockOffer). "ha janaben" / "notify me" /
// "স্টকে এলে জানাবেন" puts them on the product's waitlist (one entry per chat and product while it waits). The n8n AI Agent
// does the same with its notify_when_available tool (/internal/n8n/notify-me).
//
// When the product has stock again (a stock change in #inventory, a bulk import, a website / catalogue sync: services/
// stock.afterChange, plus the 15-minute sweep for anything that changed the numbers another way), everyone waiting gets
// ONE message in their language with the price, the stock and the shop's order link, inside Meta's 24-hour window and
// never after "stop". A chat outside the window stays waiting (it is told as soon as the customer writes again, or a
// person can tell them); after 30 days the entry ends. Fulfilled entries are marked "notified" and leave the counts.
const { RestockWaitlist, Product, Conversation, Organization } = require("../models");
const { PUBLIC_BASE_URL } = require("../config");
const { runTenant, runSystem } = require("../lib/tenant");

const KEEP_DAYS = 30;
const NOTIFY_WORDS = /\bnotify me\b|\blet me know\b|\b(?:inform|tell|message|knock|nok) me\b|\bjana(?:ben|iyen|iben|ien|y den|ye diyen|iye diyen|iye diben|ie diben|ben plz|ben please)\b|\bjaniye (?:diyen|diben|den|deben|dien)\b|\b(?:stock|stok) e? ?(?:ashle|asle|aile|elei?) (?:janaben|bolben|janaiyen|knock|message|msg)|জানাবেন|জানিয়ে (?:দিবেন|দেবেন|দিয়েন|দিও|দেন)|জানাইয়েন|জানাইও|স্টকে (?:এলে|আসলে|আসলেই) (?:জানাবেন|বলবেন|নক)/i;
const YES = /^(?:yes|yeah|yep|ok|okay|sure|please|ha+|hya+|hm+|ji+|jee|thik ache|accha|acha|হ্যাঁ|হ্যা|হুম|জি|জ্বি|ঠিক আছে|আচ্ছা|অবশ্যই)(?=$|[\s,.!?।])/i; // \b does not work after Bangla letters
const OFFER = /স্টকে এলে আপনাকে জানাতে পারি|Stock e ashle apnake janate pari|let you know when it's back in stock/i;
const L = (lang) => (["bn", "banglish", "en"].includes(lang) ? lang : "bn");
const availableOf = (p) => (p.alwaysAvailable ? 999 : (p.variants || []).reduce((s, v) => s + Math.max(0, v.available || 0), 0));

// Does this message ask to be told? A plain "yes" only right after the offer was made
function wantsNotify(text, lastAiText = "") {
  const t = String(text || "").trim();
  if (!t || t.length > 200) return false;
  return NOTIFY_WORDS.test(t) || (YES.test(t) && OFFER.test(String(lastAiText || "")));
}

// The out-of-stock product the chat is about: the last products asked about, read live (one with 0 available)
async function outOfStockProduct(org, conv) {
  const ids = (conv.lastProductIds || []).map(String).slice(0, 5);
  if (!ids.length) return null;
  const rows = await Product.find({ organizationId: org, _id: { $in: ids }, archived: { $ne: true } }).select("name variants alwaysAvailable").lean();
  return rows.find((p) => availableOf(p) === 0) || null;
}

async function join(org, { product, conv, variantId = null, source = "chat" }) {
  const entry = {
    organizationId: org, productId: String(product._id), variantId: variantId ? String(variantId) : null, productName: product.name,
    conversationId: String(conv._id), customerId: conv.customerId || null, customerName: conv.customerName || "", phone: conv.draft?.phone || "", channel: conv.channel || "", source, status: "waiting",
  };
  const was = await RestockWaitlist.findOne({ organizationId: org, productId: entry.productId, conversationId: entry.conversationId, status: "waiting" }).lean();
  if (was) return { joined: false, already: true, entry: was };
  try { return { joined: true, entry: await RestockWaitlist.create(entry) }; } catch (e) {
    if (e.code === 11000) return { joined: false, already: true };
    throw e;
  }
}
const joinedText = (name, lang, already = false) => ({
  bn: already ? `আপনি ${name} এর তালিকায় আছেন 😊 স্টকে এলেই জানাব।` : `✅ ঠিক আছে! ${name} স্টকে এলেই আপনাকে মেসেজ করে জানাব 😊`,
  banglish: already ? `Apni ${name} er list e achen 😊 Stock e ashlei janabo.` : `✅ Thik ache! ${name} stock e ashlei apnake message kore janabo 😊`,
  en: already ? `You're already on the list for ${name} 😊 I'll message you as soon as it's back.` : `✅ Done! I'll message you as soon as ${name} is back in stock 😊`,
})[L(lang)];

async function orderLink(org) {
  const o = await Organization.findById(org).select("widgetKey widgetOn").lean();
  return o?.widgetKey && PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/shop/${o.widgetKey}` : "";
}
function backText(p, lang, link) {
  const { taka } = require("../lib/utils"), { priceOf } = require("./stock");
  const prices = (p.variants || []).filter((v) => (v.available || 0) > 0 || p.alwaysAvailable).map((v) => priceOf(p, v)).filter(Number.isFinite);
  const price = prices.length ? taka(Math.min(...prices)) : "";
  const l = L(lang);
  const head = { bn: `🎉 সুখবর! ${p.name} আবার স্টকে এসেছে${price ? ` (${price})` : ""}।`, banglish: `🎉 Shukhobor! ${p.name} abar stock e eseche${price ? ` (${price})` : ""}.`, en: `🎉 Good news! ${p.name} is back in stock${price ? ` (${price})` : ""}.` }[l];
  const ask = { bn: "অর্ডার করতে কয়টি লাগবে এখানে লিখুন", banglish: "Order korte koyta lagbe ekhane likhun", en: "Reply here with how many you'd like" }[l];
  const web = link ? { bn: ` অথবা এখান থেকে দেখুন: ${link}`, banglish: ` othoba ekhan theke dekhun: ${link}`, en: ` or see it here: ${link}` }[l] : "";
  return `${head}\n${ask}${web} 😊`;
}

// One waiting entry -> "notified" | "waiting" (outside the window / opted out) | "cancelled"
async function notifyOne(org, entry, product, link) {
  const messenger = require("./messenger"), cartRecovery = require("./cartRecovery");
  const conv = await Conversation.findOne({ _id: entry.conversationId, organizationId: org });
  const now = new Date();
  if (!conv) { await RestockWaitlist.updateOne({ _id: entry._id }, { status: "cancelled", note: "chat deleted" }); return "cancelled"; }
  if (await cartRecovery.optedOut(org, conv)) { await RestockWaitlist.updateOne({ _id: entry._id }, { status: "cancelled", note: "customer wrote stop" }); return "cancelled"; }
  if (!messenger.canReply(conv)) { await RestockWaitlist.updateOne({ _id: entry._id }, { lastTriedAt: now, $inc: { tries: 1 }, note: "outside Meta's 24-hour window: told when they write again" }); return "waiting"; }
  // claimed first: two timers never send it twice
  const claimed = await RestockWaitlist.updateOne({ _id: entry._id, status: "waiting" }, { status: "notified", notifiedAt: now, lastTriedAt: now, $inc: { tries: 1 } });
  if (!claimed.modifiedCount) return "claimed";
  const lang = ["bn", "en", "banglish"].includes(conv.language) ? conv.language : "bn";
  await messenger.reply(org, conv, "ai", backText(product, lang, link));
  conv.lastProductIds = [String(product._id)];
  await conv.save();
  return "notified";
}

// Products that have stock again: everyone waiting for them is told. -> { notified, waiting, cancelled }
async function onRestock(org, productIds = null) {
  const q = { organizationId: org, status: "waiting", ...(productIds ? { productId: { $in: productIds.map(String) } } : {}) };
  const ids = await RestockWaitlist.distinct("productId", q);
  const out = { notified: 0, waiting: 0, cancelled: 0, products: 0 };
  if (!ids.length) return out;
  const products = await Product.find({ organizationId: org, _id: { $in: ids }, archived: { $ne: true } }).lean();
  const back = products.filter((p) => availableOf(p) > 0);
  if (!back.length) return out;
  const link = await orderLink(org);
  for (const p of back) {
    out.products++;
    const rows = await RestockWaitlist.find({ organizationId: org, productId: String(p._id), status: "waiting" }).limit(500).lean();
    for (const e of rows) {
      const r = await notifyOne(org, e, p, link).catch((err) => { console.warn("restock notify:", err.message); return "waiting"; });
      if (out[r] !== undefined) out[r]++;
    }
  }
  return out;
}

// After a stock change: products with stock again that someone waits for -> the "stock.back_in_stock" event (WF-COM-023)
async function announce(org, productIds) {
  const ids = await RestockWaitlist.distinct("productId", { organizationId: org, status: "waiting", productId: { $in: (productIds || []).map(String) } });
  if (!ids.length) return null;
  const back = (await Product.find({ organizationId: org, _id: { $in: ids } }).select("variants alwaysAvailable").lean()).filter((p) => availableOf(p) > 0).map((p) => String(p._id));
  if (!back.length) return null;
  return require("../platform/events").emit(org, "stock.back_in_stock", { productIds: back }, { id: `back:${back.sort().join(",")}:${Math.floor(Date.now() / 60e3)}` });
}

// The 15-minute sweep: stock changed another way (imports, website / catalogue sync); old entries end
async function sweep(org) {
  await RestockWaitlist.updateMany({ organizationId: org, status: "waiting", createdAt: { $lt: new Date(Date.now() - KEEP_DAYS * 86400e3) } }, { status: "cancelled", note: `no stock in ${KEEP_DAYS} days` });
  return onRestock(org);
}
async function sweepAll() {
  const orgs = await runSystem(() => RestockWaitlist.distinct("organizationId", { status: "waiting" }));
  let notified = 0;
  for (const org of orgs) notified += (await runTenant(org, () => sweep(org)).catch((e) => { console.warn("restock sweep:", e.message); return { notified: 0 }; })).notified;
  return notified;
}

// The dashboard: who waits for what (Inventory) and the count (Overview)
async function stats(org, { days = 30 } = {}) {
  const since = new Date(Date.now() - days * 86400e3);
  const [byProduct, notified] = await Promise.all([
    RestockWaitlist.aggregate([{ $match: { organizationId: org, status: "waiting" } }, { $group: { _id: "$productId", name: { $last: "$productName" }, waiting: { $sum: 1 }, since: { $min: "$createdAt" } } }, { $sort: { waiting: -1 } }, { $limit: 50 }]),
    RestockWaitlist.countDocuments({ organizationId: org, status: "notified", notifiedAt: { $gte: since } }),
  ]);
  return { waiting: byProduct.reduce((s, r) => s + r.waiting, 0), products: byProduct.length, notified, rows: byProduct.map((r) => ({ productId: r._id, name: r.name, waiting: r.waiting, since: r.since })) };
}

module.exports = { wantsNotify, outOfStockProduct, join, joinedText, backText, notifyOne, onRestock, announce, sweep, sweepAll, stats, availableOf, NOTIFY_WORDS, KEEP_DAYS };
