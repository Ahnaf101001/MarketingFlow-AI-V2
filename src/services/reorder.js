// One-click reorder (21 Dec): "আগেরটা আবার দেন" / "ager order ta abar din" / "reorder my last order". The customer's last
// order (from this chat, this Messenger id or this phone) is put together again as a NEW draft at TODAY's price and stock
// (agent.updateDraft -> draftLine reads the database, the quote is worked out in code), with the last delivered order's
// name, phone and address, then the normal summary card and Confirm. Nothing is ordered before the customer confirms.
// A product that is no longer sold is left out and said so; less stock than before is asked like any other order.
const { Order } = require("../models");

// strong words only: a bare "আগেরটা" also answers "previous or new order?" (orderFlow.CHOOSE_OLD), so it is not a reorder
const REORDER = new RegExp([
  "\\bre-?order\\b", "\\border (?:it |that |the same )?again\\b", "\\bsame (?:as|order as) (?:last|before|previous)",
  "\\b(?:my )?(?:last|previous) order (?:again|abar|ta abar|aber)\\b", "\\brepeat (?:my |the )?(?:last |previous )?order\\b",
  "\\bager (?:order ?(?:ta|ti|er)?|ta|tai|gula|gulo) (?:abar|abr|aber)\\b", "\\babar (?:ager|ager ta|agerta|ager order)\\b",
  "আগের(?:টা|টাই|টি|গুলো|গুলা)? ?(?:অর্ডার(?:টা|টি)?)? ?আবার", "আবার (?:আগের|আগেরটা|আগেরটাই|সেইম|সেম)", "আগের মতো(?:ই)? (?:অর্ডার|দেন|দিন|পাঠান)",
].join("|"), "i");
const asksReorder = (text) => REORDER.test(String(text || "").trim());

const DONE = ["cancelled", "returned", "draft"];
// The customer's orders, newest first: this chat, the same Messenger / Instagram id, or the draft's phone
async function lastOrderFor(org, conv) {
  const or = [{ conversationId: String(conv._id) }];
  if (conv.psid) or.push({ psid: conv.psid });
  if (conv.draft?.phone) or.push({ phone: conv.draft.phone });
  const rows = await Order.find({ organizationId: org, $or: or, status: { $nin: DONE } }).sort({ createdAt: -1 }).limit(10).lean();
  if (!rows.length) return null;
  const delivered = rows.find((o) => ["delivered", "completed"].includes(o.status));
  // the items of the newest order; the address of the newest one that arrived (verified by a delivery), else the newest
  return { order: rows[0], address: delivered || rows[0] };
}

// The last order's lines against today's catalogue -> { items: [{productId, variantId, qty}], gone: [names], details }
function plan(found, products) {
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const items = [], gone = [];
  for (const i of found.order.items || []) {
    const p = byId.get(String(i.productId));
    if (!p) { gone.push(i.name); continue; }
    const v = (p.variants || []).find((x) => String(x._id) === String(i.variantId)) || (p.variants || []).find((x) => x.name === i.variantName);
    const same = items.find((x) => x.productId === String(p._id) && String(x.variantId || "") === String(v?._id || ""));
    if (same) same.qty += i.qty; else items.push({ productId: String(p._id), variantId: v ? String(v._id) : null, qty: i.qty });
  }
  const a = found.address;
  return { items, gone, orderNo: found.order.orderNo, details: { name: a.customerName, phone: a.phone, address: a.address, district: a.district || undefined } };
}

const L = (lang) => (["bn", "banglish", "en"].includes(lang) ? lang : "bn");
function introText(p, lang) {
  const l = L(lang);
  const head = { bn: `আপনার আগের অর্ডার #${p.orderNo} আবার সাজিয়ে দিলাম, আজকের দাম আর স্টক অনুযায়ী 😊`, banglish: `Apnar ager order #${p.orderNo} abar sajiye dilam, ajker dam ar stock onujayi 😊`, en: `I've put your last order #${p.orderNo} together again, at today's prices and stock 😊` }[l];
  const gone = p.gone.length ? { bn: `(${p.gone.join(", ")} এখন আর বিক্রি হচ্ছে না, তাই বাদ দিলাম।)`, banglish: `(${p.gone.join(", ")} ekhon ar bikri hocche na, tai bad dilam.)`, en: `(${p.gone.join(", ")} ${p.gone.length > 1 ? "are" : "is"} no longer sold, so I left ${p.gone.length > 1 ? "them" : "it"} out.)` }[l] : "";
  return [head, gone].filter(Boolean).join("\n");
}
const noOrderText = (lang) => ({ bn: "আপনার আগের কোনো অর্ডার খুঁজে পাইনি 🙏 কোন পণ্যটি নিতে চান, নাম বা কোড লিখুন।", banglish: "Apnar ager kono order khuje paini 🙏 Kon product ta nite chan, nam ba code likhun.", en: "I couldn't find an earlier order of yours 🙏 Which product would you like? Write its name or code." })[L(lang)];
const nothingLeftText = (p, lang) => ({ bn: `আপনার আগের অর্ডার #${p.orderNo} এর পণ্যগুলো (${p.gone.join(", ")}) এখন আর বিক্রি হচ্ছে না 🙏 অন্য কিছু দেখতে চাইলে বলুন।`, banglish: `Apnar ager order #${p.orderNo} er product gulo (${p.gone.join(", ")}) ekhon ar bikri hocche na 🙏 Onno kichu dekhte chaile bolun.`, en: `The items of your last order #${p.orderNo} (${p.gone.join(", ")}) are no longer sold 🙏 Tell me if you'd like something else.` })[L(lang)];

module.exports = { REORDER, asksReorder, lastOrderFor, plan, introText, noOrderText, nothingLeftText };
