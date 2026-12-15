// The fast lane of the workflow engine (n8n "Fast Grounded Lookup", and the BullMQ runner the same way): an AI step whose
// answer is already in the shop's live data needs no model. Asked before an AI lane; null = the model lane as before.
//   WF-COM-016 agent.chat  - the customer's question names ONE product by its model code ("IH 21 er dam koto?"), or points
//                            at the product a photo just matched ("And this one?" after "📷 Photo matched: IH 21 …"), and
//                            asks its price / stock / whether it is there: the reply is that product's live price and stock
//                            (the same words as the chat rules), checked by support.answer like any reply.
//   WF-MKT-007 classify    - the comment names ONE product by its model code: it is a product question (no model needed
//                            to see that). An already answered comment never comes here (comment.prepare stops it).
// -> { aiText, why } or null
const { Conversation, Comment } = require("../models");
const PM = require("../lib/productMatch");
const SW = require("../lib/stockWords");

const ASKS = /\b(?:price|prize|dam|daam|koto|how much|rate|cost|stock|ache|ase|available|availability|ki ache|this one|eta|eita|etar|ota)\b|দাম|কত|স্টক|আছে|এটা|এটার|এটি/i;
const PHOTO_RECENT_MS = 10 * 60e3;

async function grounded(org, task, state = {}) {
  if (task === "agent.chat") return chatAnswer(org, state);
  if (task === "classify.intent") return commentIntent(org, state);
  return null;
}

async function chatAnswer(org, state) {
  const conv = state.conversationId ? await Conversation.findOne({ _id: state.conversationId, organizationId: org }).select("messages lastProductIds language draft").lean() : null;
  if (!conv) return null;
  const last = [...conv.messages].reverse().find((m) => m.from === "customer");
  const q = String(state.question || last?.text || "").trim();
  if (!q || q.length > 120 || !ASKS.test(q)) return null;
  const all = await require("./catalogue").onSale(org);
  let product = null, why = "";
  const r = PM.resolve(q, all);
  if (r.best && r.candidates.find((c) => c.p === r.best)?.code) { product = r.best; why = "model code"; }
  if (!product && !r.candidates.length) { // "And this one?": the product a photo matched a moment ago
    const photo = [...conv.messages].reverse().find((m) => m.from === "system" && /^📷 Photo matched: /.test(m.text || ""));
    const fresh = photo && Date.now() - new Date(photo.at) < PHOTO_RECENT_MS && (conv.lastProductIds || []).length === 1;
    if (fresh) { product = all.find((p) => String(p._id) === String(conv.lastProductIds[0])) || null; why = "photo match"; }
  }
  if (!product) return null;
  const lang = require("./agent").writtenIn(q);
  const ask = SW.stockState(product).state === "out" ? "" : { en: "Would you like to order? Tell me how many.", banglish: "Order korte chaile koyta lagbe janan 😊", bn: "অর্ডার করতে চাইলে কয়টি লাগবে জানান 😊" }[lang];
  return { aiText: [SW.productFacts(product, lang, { all, count: true }), ask].filter(Boolean).join("\n"), why, productId: String(product._id) };
}

async function commentIntent(org, state) {
  const c = state.commentId ? await Comment.findOne({ _id: state.commentId, organizationId: org }).select("message status dmSent").lean() : null;
  if (!c || c.status !== "needs_human" || c.dmSent) return null;
  const all = await require("./catalogue").onSale(org);
  const r = PM.resolve(c.message, all);
  const hit = r.best && r.candidates.find((x) => x.p === r.best)?.code;
  if (!hit) return null;
  const language = /[ঀ-৿]/.test(c.message) ? "bn" : /\b(?:koto|dam|ache|ase|nibo|lagbe|eta|ki)\b/i.test(c.message) ? "banglish" : "en";
  return { aiText: JSON.stringify({ intent: "product_question", sentiment: "neutral", language, confidence: 0.9 }), why: "model code" };
}

module.exports = { grounded };
