// AI sales agent for Messenger and Instagram chats.
//
// How one customer message is handled (handleCustomerMessage):
//   1. If the bot is waiting for "Confirm" and the customer confirms -> place the order (no AI involved).
//   2. Complaints, refunds, "talk to a human" -> hand the chat to a person.
//   3. Otherwise ask the AI. It answers from your products + knowledge and fills the order "draft".
//   4. When the draft is complete the bot sends a summary with Confirm / Change buttons.
// Also: a returning customer's name/phone/address come from their last order (not asked again),
// sizes/options are offered as buttons, the AI can tell the customer how their orders are doing,
// a photo the customer sends is matched to the shop's products (services/imageMatch.js: OCR of the printed name / model
// code, the picture's perceptual hash, a vision model only when one is loaded) and answered from the database,
// a voice message is turned into text (lib/voice.js), and the AI can send product photos (services/photos.js).
// The AI never decides prices, delivery fees or totals: those come from the database (services/orders.js).
const { Product, Organization, Order, Promotion, Conversation } = require("../models");
const vision = require("./vision");
const voice = require("../lib/voice");
const photos = require("./photos");
const { STATUS_LABEL } = require("./orders");
const { blockedReason } = require("./account");
const { askAI, aiReady, aiOff } = require("../lib/ai");
const V = require("../ai/validate");
const support = require("./support");
const knowledge = require("./knowledge");
const leads = require("./leads");
const taxonomy = require("./taxonomy");
const { Cart } = require("../models");
const { runTenant } = require("../lib/tenant");
const { emit } = require("../platform/events");
const { findZone, canonicalDistrict, normalizeText, DEFAULT_ZONES } = require("../lib/places");
const { normalizePhone, isValidPhone, taka } = require("../lib/utils");
const { notify } = require("../lib/notify");
const { introText, fillIntro, isIntro } = require("../lib/intro");
const { priceOf, fullPriceOf } = require("./stock");
const { activeOffer, offerLabel } = require("../lib/offer");
const { createOrder, findPromotion } = require("./orders");
const messenger = require("./messenger");
const { productsIn } = require("../lib/productMatch");
const PM = require("../lib/productMatch");
const SW = require("../lib/stockWords");
const catalogue = require("./catalogue");
const imageMatch = require("./imageMatch");
const { optionLine } = require("../lib/optionGrid");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const time = require("../lib/time");
const gateway = require("../ai/gateway");
const recommend = require("./recommend");
const flow = require("./orderFlow");
const reorder = require("./reorder");
const restock = require("./restockNotify");
const orderAi = require("./orderAi"); // Order AI engine (src/lib/order-ai): reader, one order at a time, risk, courier, alerts
const Qty = require("../lib/quantity");
const quotes = require("./quoteEngine");
const intentSpec = require("./intentSpec");
const shortCache = require("../lib/shortCache");
const { sha256 } = require("../lib/crypto");
const { CATEGORIES: MAIN_CATEGORIES } = require("../data/productCategories");

const CONFIRM_WORDS = /^(confirm(ed)?|yes|yeah|yep|ok(ay)?|done|sure|হ্যাঁ|হ্যা|হা|জি|জ্বি|ঠিক আছে|কনফার্ম|ওকে|ji|hae|ha)$/i;
const CHANGE_WORDS = /^(change|edit|modify|বদল|পরিবর্তন)/i;
// "agent" only as a person to talk to ("when will the delivery agent come?" is a delivery question)
const HUMAN_WORDS = /(human|real person|(?:live|human|real|support|customer care|sales) agent|talk to (?:an? )?agent|manush|মানুষ|complain|অভিযোগ|refund|রিফান্ড|ফেরত দিতে|damaged|broken|নষ্ট|ভাঙা|fraud|প্রতারণা|scam)/i;
// "What is your return and refund policy?" asks about a rule the shop has approved: answered, not handed off (a person only
// as a last resort). A request ("I want a refund", "amar refund chai", "টাকা ফেরত চাই") or a complaint still goes to a person.
const POLICY_ASK = /\b(?:policy|policies|rules?|how (?:do|does|can|long)|what(?:'s| is| are)|niyom|kivabe|kibhabe)\b|নিয়ম|নীতি|কিভাবে|কীভাবে/i;
const WANTS_SOMETHING = /\b(?:i want|i need|i'd like|give (?:me|back)|my order|amar|chai|chay|den|diben|korben)\b|চাই|দিন|দেবেন|আমার/i;
const POLICY_QUESTION = (t) => POLICY_ASK.test(t) && !WANTS_SOMETHING.test(t) && !/(human|real person|agent|manush|মানুষ|complain|অভিযোগ|damaged|broken|নষ্ট|ভাঙা|fraud|প্রতারণা|scam)/i.test(t);
// "apni ki robot?", "are you a bot?", "is this AI?", "আপনি কি মানুষ?": a question about the assistant itself
const ASK_IDENTITY = /\b(?:are you|r u|is this|apni ki|tumi ki)\b[^?]{0,20}\b(?:robot|bot|chat ?bot|ai|a\.i\.?|human|real person|real human|manush)\b|(?:আপনি|তুমি|এটা)\s*(?:কি|কী)\s*(?:রোবট|বট|এআই|মানুষ|আসল মানুষ)/i;
const IDENTITY_TEXT = {
  en: "I'm this shop's AI assistant 🤖 I answer any time, from the shop's own information. To talk to a person, just write \"human\" 🙏",
  banglish: "Ami ei shop er AI assistant 🤖 shop er nijer tottho theke je kono somoy uttor dei. Manusher sathe kotha bolte chaile shudhu \"manush\" likhun 🙏",
  bn: "আমি এই দোকানের AI সহকারী 🤖 দোকানের নিজের তথ্য থেকে যেকোনো সময় উত্তর দিই। মানুষের সাথে কথা বলতে চাইলে শুধু \"মানুষ\" লিখুন 🙏",
};
// Opening hours and the shop's address (not "where is my order"), and the words a fact about them has
const STORE_ASK = /\b(?:store|shop|opening|business|office) (?:hours?|timings?|time)\b|\bwhat time (?:do|does|are) (?:you|the shop|the store) (?:open|close)|\bwhen (?:do|are|is) (?:you|the shop|the store) (?:open|closed?)\b|\bare you open\b|\bwhere (?:is|are) (?:your|the) (?:shop|store|office|showroom|outlet)|\bwhere are you (?:located|based)\b|\b(?:your|shop|store) (?:address|location)\b|\b(?:shop|dokan|store|office|showroom)\w*\s*(?:ta\s*|er\s*)?(?:kothay|kothai|thikana|address)\b|\b(?:kokhon|koytay|koita) (?:khola|khole|khulen|bondho)\b|\b(?:khola|khole) thake\b|(?:দোকান|শপ|অফিস|শোরুম)\S*\s*(?:টা\s*|এর\s*)?(?:কোথায়|ঠিকানা)|কখন খোলা|খোলা থাকে|কয়টায় খোলে|কখন বন্ধ|বন্ধ থাকে/i;
// ("48 hours" of a return rule or "home delivery" are not about the shop's hours or address)
const STORE_FACT = /\b(?:open|opens|closed|closes|[0-9]{1,2}(?::[0-9]{2})? ?(?:am|pm)|address|located|road|floor|market|showroom|outlet)\b|ঠিকানা|খোলা|বন্ধ থাকে|রোড|তলা|মার্কেট|শোরুম/i;
const ATTACHMENT_ONLY =/^\[(image|audio|video|file|fallback|template|sticker|share|post|ig_post|story_mention|story|ig_story|media|reel|ig_reel)(, \w+)*\]$/i;
const BUTTONS = ["✅ Confirm", "✏️ Change"];

// Shares, reels, stories, stickers, voice… the AI can't open these. It answers from the caption when there is one,
// otherwise it politely asks which product the customer means (no hand-over to a person for this).
const ATTACHMENT_NOTE = {
  share: "shared a post", post: "shared a post", ig_post: "shared a post", ig_reel: "shared a reel", reel: "shared a reel",
  story_mention: "mentioned the shop in a story", story: "shared a story", ig_story: "shared a story", media: "sent a photo or video",
  fallback: "shared a link", template: "shared a post", sticker: "sent a sticker (like 👍)", audio: "sent a voice message",
  video: "sent a video", file: "sent a file", image: "sent a photo",
};
function attachmentText(text, captions = [], products = []) {
  const what = [...new Set(String(text).slice(1, -1).split(/,\s*/))].map((k) => ATTACHMENT_NOTE[k.toLowerCase()] || "sent an attachment").join(" and ");
  const caption = captions.find((c) => String(c || "").trim());
  // The post / reel shows our products: answer about them (in stock? price) and show their photos
  if (products.length) return `[Customer ${what} from our shop${caption ? ` (caption: "${String(caption).slice(0, 300)}")` : ""}. It shows our product${products.length > 1 ? "s" : ""}: ${products.map((p) => `${p.name} (productId ${p._id})`).join(", ")}. Answer about ${products.length > 1 ? "them" : "it"}: say if it is in stock and the price, ask which size/option if needed, and put the productIds that have a photo in "photos"]`;
  if (caption) return `[Customer ${what}. Its caption says: "${String(caption).slice(0, 300)}". If it is about one of our products, answer about that product; if you are not sure, ask which product they want]`;
  if (what.includes("sticker")) return `[Customer ${what}]`;
  return `[Customer ${what} that you cannot open. Do not guess what it shows. Politely ask which product they want: the name, or a photo/screenshot of it${what.includes("voice") ? ". Also ask them to type their message" : ""}]`;
}

async function aiSettings(org) {
  const o = await shortCache.memo("org", org, 15000, () => Organization.findById(org).select("ai zones name suspended expiresAt graceDays support commerce returnPolicy").lean());
  return { ...o, blocked: !!blockedReason(o), ai: { enabled: true, autoConfirm: true, tone: "friendly", handoffBelow: 60, knowledge: "", deliveryTime: "", handoffMessage: "", ...(o?.ai || {}) } };
}

/* ---------- what the AI is allowed to know ---------- */
// `full` = ids of the products this chat is about: every option with its id (so the AI can order it) and the
// whole details (a shop may write a long post). The other products are one short line each, so the request
// stays small (a website's product can have 20+ options: colours × sizes × add-ons).
// dynamic fields the shop allows the AI to use (SRS 6.2 AI Usage)
const attributeLines = (p) => taxonomy.aiFacts(p.aiFields || [], p.attributes);
function productLines(products, full = new Set(), tight = false, tz = undefined) {
  return products.map((p) => {
    const stockText = (v) => (p.alwaysAvailable ? "available to order" : v.available > 0 ? `${v.available} in stock` : "OUT OF STOCK");
    const st = SW.stockState(p), stockShort = st.state === "out" ? "OUT OF STOCK" : st.state === "limited" ? `LIMITED STOCK: only ${st.available} left` : "in stock";
    const offer = activeOffer(p);
    const priceText = (v) => (offer ? `${taka(priceOf(p, v))} (OFFER, normal price ${taka(fullPriceOf(p, v))})` : taka(priceOf(p, v)));
    if (!full.has(p._id)) {
      const opts = p.variants.filter((v) => v.name && v.name !== "Default");
      const inStock = p.alwaysAvailable || p.variants.some((v) => v.available > 0);
      const prices = [...new Set(p.variants.map((v) => priceOf(p, v)))].sort((a, b) => a - b);
      const short = opts.length ? optionLine(opts.map((v) => ({ name: v.name, price: priceOf(p, v) }))) || opts.slice(0, 8).map((v) => v.name).join(", ") + (opts.length > 8 ? "…" : "") : "";
      const about = [...(p.info || []).filter((i) => i.value).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value)), p.description, p.storeText].filter(Boolean).join("; ").replace(/\s+/g, " ").slice(0, tight ? 0 : 70);
      return `${p._id} | ${p.name}${p.nameBn ? " / " + p.nameBn : ""} | ${prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0])}${offer ? " (OFFER)" : ""}${short ? ` | options (summary): ${short}` : ""} | ${inStock ? stockShort : "OUT OF STOCK"}${about ? ` | about: ${about}` : ""} | photo: ${p.imageUrl ? "yes" : "no"}`;
    }
    const variants = p.variants.map((v) => `${v._id}=${v.name} ${priceText(v)} ${stockText(v)}`).join("; ");
    const offerText = offer ? ` | OFFER: ${offerLabel(offer)}${offer.until ? ` until ${new Date(offer.until).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: tz })}` : ""}` : "";
    // the shop's own details, in its own words (warranty, fabric, RAM…)
    const details = [...attributeLines(p), ...(p.info || []).filter((i) => i.value).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value)), p.description, p.storeText].filter(Boolean).join("; ").replace(/\s+/g, " ").slice(0, tight ? 600 : 1200);
    return `${p._id} | ${p.name}${p.nameBn ? " / " + p.nameBn : ""} | ${variants}${offerText}${details ? ` | details: ${details}` : ""} | photo: ${p.imageUrl ? "yes" : "no"}`;
  }).join("\n");
}

// The shop knowledge can be long (AI Training writes it from the whole website). Sending all of it with every
// message is slow and costly, so when it is longer than `budget` we send the sections that match the chat.
// Sections are separated by an empty line (AI Training writes "## Title" + "- fact" lines).
// Customers write Bangla/Banglish, the knowledge is mostly English: these add the English topic words.
const TOPICS = [
  [/ডেলিভারি|delivery|পাঠা|কুরিয়ার|courier|চার্জ|charge|কতদিন|koto ?din|shipping/i, "delivery shipping courier charge days"],
  [/ফেরত|রিটার্ন|return|exchange|বদল|change kor|refund|রিফান্ড/i, "return exchange refund"],
  [/পেমেন্ট|payment|বিকাশ|bkash|নগদ|nagad|ক্যাশ|cash|cod|advance|অগ্রিম/i, "payment bkash nagad cash advance"],
  [/ঠিকানা|address|শোরুম|showroom|outlet|আউটলেট|দোকান|store|location|কোথায়|kothay|খোলা|open/i, "address store outlet showroom location open hours"],
  [/সাইজ|size|মাপ|map|measurement/i, "size chart measurement"],
  [/ফোন|phone|নাম্বার|number|contact|যোগাযোগ|email/i, "phone contact email"],
];

function relevantKnowledge(knowledge, recentText, budget = 3500) {
  const text = String(knowledge || "").trim();
  if (text.length <= budget) return text;
  const hints = TOPICS.filter(([test]) => test.test(recentText)).map(([, english]) => english).join(" ");
  const words = [...new Set(normalizeText(`${recentText} ${hints}`).split(" ").filter((w) => w.length > 2))];
  const sections = text.split(/\n\s*\n/).map((body, index) => {
    const plain = normalizeText(body);
    return { body, index, score: words.filter((w) => plain.includes(w)).length };
  });
  const chosen = [];
  let used = 0;
  // best matches first; with no match at all the first sections (usually "about" and delivery) are used
  for (const s of [...sections].sort((a, b) => b.score - a.score || a.index - b.index)) {
    if (used + s.body.length > budget) continue;
    chosen.push(s);
    used += s.body.length;
  }
  return chosen.sort((a, b) => a.index - b.index).map((s) => s.body).join("\n\n");
}

// The shop's policies in exact words, and the values the code may put into an answer ({{return_days}}…)
const policyLine = (s) => `POLICIES (exact): returns within ${s.commerce?.returnDays ?? 7} days of delivery if the rules are met.${s.returnPolicy ? ` ${String(s.returnPolicy).slice(0, 400)}` : ""}`;
// Live price and stock of each product for V.liveNumbers (FR-COM-AR-02)
const liveNumbersOf = (products = []) => products.map((p) => ({ names: [p.name, p.nameBn].filter(Boolean), prices: p.variants.map((v) => priceOf(p, v)), stock: p.alwaysAvailable ? "available" : p.variants.reduce((n, v) => n + Math.max(0, v.available), 0) }));
function factValues(settings, products = []) {
  const zones = settings.zones?.length ? settings.zones : DEFAULT_ZONES;
  return {
    return_days: settings.commerce?.returnDays ?? 7, delivery_time: settings.ai.deliveryTime || "", shop: settings.name || "",
    ...Object.fromEntries(zones.map((z) => [`fee:${z.name}`, taka(z.fee)])),
    ...Object.fromEntries(products.flatMap((p) => [[`price:${p._id}`, taka(Math.min(...p.variants.map((v) => priceOf(p, v))))], [`stock:${p._id}`, p.alwaysAvailable ? "available" : p.variants.reduce((n, v) => n + Math.max(0, v.available), 0)], ...p.variants.flatMap((v) => [[`price:${v._id}`, taka(priceOf(p, v))], [`stock:${v._id}`, p.alwaysAvailable ? "available" : Math.max(0, v.available)]])])),
  };
}

async function knowledgeFor(org, settings, recentText, draft, focusIds = [], tight = false) {
  const fields = new Map();
  const all = (await Product.find({ organizationId: org, archived: { $ne: true }, status: { $ne: "draft" } }).lean());
  for (const p of all) { if (!p.attributes || !Object.keys(p.attributes).length) continue; if (!fields.has(p.businessTypeKey)) fields.set(p.businessTypeKey, (await taxonomy.formFields(org, p.businessTypeKey)).fields); p.aiFields = fields.get(p.businessTypeKey); }
  // Send the 40 products that best match the chat (and everything already in the draft)
  const words = normalizeText(recentText).split(" ").filter((w) => w.length > 1);
  const inDraft = new Set([...(draft?.items || []).map((i) => i.productId), ...(focusIds || []).map(String)]); // always sent
  const limit = tight === 2 ? 6 : tight ? 15 : 40;
  // When every product fits, they keep one fixed order: the start of the request is then the same for every chat of
  // this shop, and the model server reuses what it already read (the first word comes seconds sooner)
  const scored = all
    .map((p) => ({ p, score: (inDraft.has(p._id) ? 100 : 0) + words.filter((w) => normalizeText(`${p.name} ${p.nameBn} ${p.category}`).includes(w)).length }))
    .sort((a, b) => (all.length <= limit ? String(a.p._id).localeCompare(String(b.p._id)) : b.score - a.score))
    .slice(0, limit);
  const ranked = scored.map((x) => x.p);
  // Full details for the products the chat is about: in the order / shown in a photo or ad, or named by the
  // customer ("নূর আবায়া নিব"). A shared word ("বোরকা") is not enough. A shop with only a few products: all.
  const said = normalizeText(recentText);
  const named = (p) => [p.name, p.nameBn].filter(Boolean).some((n) => { const w = normalizeText(n); return w.length > 1 && said.includes(w); });
  const full = new Set((all.length <= 3 ? scored : scored.filter((x) => x.score >= 100 || named(x.p)).slice(0, tight ? 1 : 3)).map((x) => x.p._id));
  const zones = settings.zones?.length ? settings.zones : DEFAULT_ZONES;
  const text = [
    `BUSINESS: ${settings.name || "our shop"}`,
    `DELIVERY FEES: ${zones.map((z) => `${z.name} ${taka(z.fee)}`).join(", ")}. Delivery time: ${settings.ai.deliveryTime || "ask the team"}. Payment: cash on delivery.`,
    policyLine(settings),
    `PRODUCTS (productId | name | options as variantId=name price stock | details written by the shop). Products with "options (summary)" are shown short: once the customer picks one, its full option list comes with the next message; to order it now, ask which option they want:\n${productLines(ranked, full, tight, await time.tzOf(org)) || "(no products yet)"}`,
    // after the products: the sections chosen for this question differ from chat to chat
    settings.ai.knowledge ? `BUSINESS INFO / POLICIES / FAQ:\n${relevantKnowledge(settings.ai.knowledge, recentText, tight === 2 ? 500 : tight ? 1000 : 2500)}` : "",
  ].filter(Boolean).join("\n\n");
  return { text, products: all };
}

const ANSWER_SHAPE = `{"reply":"","intent":"question|order|confirm|change|handoff|other","confidence":0,"needsHuman":false,"handoffReason":"","draft":{"items":[{"productId":"","variantId":"","qty":1}],"name":"","phone":"","address":"","district":""},"readyToConfirm":false,"photos":["productId"],"sources":[1]}`;

// The customer's recent orders (for "where is my order?") and the details of the last one (returning customer)
async function customerHistory(org, conv) {
  const orders = await Order.find({ organizationId: org, $or: [{ conversationId: conv._id }, ...(conv.psid ? [{ psid: conv.psid }] : [])] })
    .sort({ createdAt: -1 }).limit(3).lean();
  const last = orders.find((o) => o.customerName && o.phone && o.address);
  return { orders, known: last ? { name: last.customerName, phone: last.phone, address: last.address, district: last.district } : null };
}

function ordersText(orders, tz) {
  if (!orders.length) return "";
  return "CUSTOMER'S ORDERS (newest first):\n" + orders.map((o) => {
    const items = (o.items || []).map((i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""} x${i.qty}`).join(", ");
    const ship = o.trackingNo ? `, courier ${o.courierName || ""} tracking ${o.trackingNo}` : "";
    const day = new Date(o.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: tz });
    return `#${o.orderNo} | ${day} | ${STATUS_LABEL[o.status] || o.status} | ${items} | ${taka(o.total)}${ship}`;
  }).join("\n");
}

// The last line before the answer: the language the reply is checked for. The products are written in Bangla, and
// without this line a small model often answered an English or Banglish question in Bangla (refused, asked again: +10 s).
// The same rule as the check in the gateway (V.languageOk with V.detectLanguage of the message).
function replyLanguage(latestText) {
  if (/^\[/.test(String(latestText || "").trim())) return "";
  const lang = V.detectLanguage(latestText);
  const name = { bn: "Bangla, in Bangla script (বাংলা)", banglish: "Banglish: Bangla words written in English letters, like the customer (no Bangla script)", en: "English (no Bangla script)" }[lang];
  if (!name) return "";
  return lang === "banglish" ? `WRITE "reply" IN: ${name}
${BANGLISH_STYLE}` : `WRITE "reply" IN: ${name}`;
}
// How a polite Bangladeshi shop writes Roman Bangla: whole Bangla sentences (no switch to English grammar halfway),
// "apni" form, English only for words people say in English (size, color, order, delivery, bKash). A shop fact that is
// already written in Banglish is used as it is.
const BANGLISH_STYLE = `BANGLISH STYLE: write the way a polite Bangladeshi shop writes on Messenger: whole Bangla sentences in English letters, "apni/apnar" (never "tumi"; never call the customer "apu", "bhai", "sir" or "madam" unless they wrote it first), English only for words people say in English (size, color, order, delivery, payment, bKash). If a shop fact is written in Banglish, use its words. Examples of the tone:
"Ji, unused ar tag shoho thakle size change kora jabe."
"Apnar jonno kon color ta dekhabo?"
"Order confirm korte apnar nam ar phone number ta diben please."`;

// About how many tokens a text is (Bangla takes more tokens per letter than English)
// ids, prices and Banglish cost more than English prose: ~3 characters a token (4 let a 6,439-token request through)
const tokensOf = (s) => Math.ceil(String(s).replace(/[^\x00-\x7F]/g, "").length / 3 + String(s).replace(/[\x00-\x7F]/g, "").length / 1.3);
const TOO_LONG = /too large|reduce your message|context length|context size|maximum context|exceeds the available context/i;
const PROMPT_TOKENS = Number(process.env.AI_PROMPT_TOKENS) || 4200; // the model's context, minus the answer

async function askAgent(org, settings, conv, latestText, history = { orders: [], known: null }, introSent = false, tight = false) {
  const photoNote = (m) => m.from === "system" && /^📷 AI saw:/.test(m.text || "");
  const recent = conv.messages.filter((m) => m.from === "customer" || photoNote(m)).slice(-6).map((m) => m.text).join(" ");
  const k = await knowledgeFor(org, settings, `${recent} ${latestText}`, conv.draft, conv.lastProductIds, tight);
  const chat = conv.messages.slice(tight === 2 ? -4 : tight ? -8 : -16).filter((m) => (m.from !== "system" && !isIntro(m)) || photoNote(m))
    .map((m) => (photoNote(m) ? `(THE CUSTOMER'S PHOTO SHOWED: ${m.text.replace(/^📷 AI saw:\s*/, "")})` : `${m.from === "customer" ? "CUSTOMER" : m.from === "agent" ? "SHOP STAFF" : "YOU"}: ${m.text}`)).join("\n");
  const about = (conv.lastProductIds || []).map((id) => k.products.find((p) => p._id === String(id))).filter(Boolean);
  const d = conv.draft || {};
  const currentDraft = d.status === "placed" ? { items: [] } : { items: (d.items || []).map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })), name: d.name || "", phone: d.phone || "", address: d.address || "", district: d.district || "" };

  // The system text is the same for every chat of a shop (what changes per chat comes last in "user"): see knowledgeFor
  const system = `You are the sales assistant of a Bangladeshi online shop, chatting with a customer (the channel is given below).
Reply in the customer's language and script (Bangla, Banglish or English). Short and warm, max 3-4 lines. Tone: ${settings.ai.tone}.
RULES
- ORDERS (Order AI): 1) the products and quantities are the ones in CURRENT DRAFT and ORDER ENGINE, worked out in code: never count, add up or calculate yourself. 2) If ORDER ENGINE has an "ask", ask exactly that one question; never assume a quantity of 1. 3) Talk only about the active order; if ORDER ENGINE says ASK_PREVIOUS_OR_NEW, ask "previous order or new order?" before anything else. 4) Show products, quantities, delivery, any extra charge and the total, then wait for a clear yes. 5) Never tell a customer an order looks fake or like fraud: say it needs a quick check. 6) Reply in the customer's language and script; never invent a price, stock level or delivery time.
- Answer the customer's latest message directly, with the facts below. Don't start with a greeting.
- Use ONLY the business info and PRODUCTS below. Never invent prices, stock, discounts, delivery times or policies. If the facts really don't answer it, say you'll check with the team and set needsHuman=true.
- Be helpful first: questions about fabric, fit, which size, comparisons or what suits an occasion are answered from the product details and facts, in your own friendly words. A person is the last resort, not the answer to a normal question.
- Prices: write them exactly as PRODUCTS shows them (৳1,250 or ৳1,000 – ৳1,250), once per product. Never write "and so on", "etc." or "ইত্যাদি": name each product you mention with its price, or ask which one they want.
- To take an order you need: product (exact productId), the variantId when the product has several sizes/colours, quantity, name, phone (01XXXXXXXXX), full address with area, and district (one of Bangladesh's 64 districts).
- Ask only for what is missing, one or two things at a time.
- If something is OUT OF STOCK, say so and suggest an in-stock alternative.
- Stock counts, days and policies: use the exact words and numbers of the facts, or write {{stock:productId}}, {{price:productId}}, {{return_days}}, {{delivery_time}} and the system fills in the live value. Never write a count, a number of days or a promise that is not in the facts.
- When SUGGESTIONS are given and the customer asks what to buy, offer only those, with their prices.
- Never offer discounts, free delivery or gifts unless the business info says so. Products marked OFFER already show their sale price: tell the customer about the offer and quote that price. Never give any other discount. Never calculate totals: the system sends the exact total.
- When everything is collected set readyToConfirm=true and reply with one short line in the customer's language saying the summary is below (e.g. "অর্ডারের সামারি নিচে দিলাম 👇"). Never say the order is placed.
- needsHuman=true only for complaints, refunds, damaged items, angry customers, wholesale bargaining, a request for a person, or a question the facts can't answer.
- "draft" must always contain the FULL draft (keep known values, add new ones).
- confidence: 0-100, how sure you are that your reply is correct.
- When asking which size/colour/option, just ask: the system shows the options as buttons.
- A message like "[Customer sent a photo: …]" is a photo described by the system: answer about that product as if they had asked about it.
- If the customer wants to buy or asks about "this / it / eta" without naming a product, it is the product in "CHAT IS ABOUT" (or the one their photo showed). Ask which product only when that is empty.
- If the customer asks about an order they already placed (status, when it arrives), answer from CUSTOMER'S ORDERS ("To call" means the shop will call to confirm it). Never invent dates or tracking. To cancel or change a placed order set needsHuman=true.
- If RETURNING CUSTOMER details are given and the draft already has them, don't ask for name, phone or address again: say you'll send it to the same address and they can change it in the summary.
- Product "details" are written by the shop, often copied from a Facebook post. Read them fully and answer the customer's exact question from them in your own short, friendly words (don't paste the whole text back). Package/option prices there count. For delivery charges always use DELIVERY FEES above, even if the details say something else.
- PHOTOS: products marked "photo: yes" have a photo the system can send. When the customer asks to see a product (ছবি, pic, photo, দেখান) or asks about one specific product for the first time, put its productId in "photos" (max 3) and say the photo is below (e.g. "ছবি নিচে দিলাম 👇"). Leave "photos" empty when the customer asks about the shop and not a product (address, pickup, opening hours, delivery, payment, return/refund/exchange), says hello, or wants a person. Never send the same photo twice in a row. Never write that a photo is below unless you put its productId in "photos". If they ask for photos in general (a kind of product like "বোরকার পিক", "সব ছবি", "কালেকশন"), put up to 3 matching products with "photo: yes" in "photos" (read their details to know what each product is) and name them with their prices. Never say there are no photos while products with "photo: yes" exist. If they want a photo of a product with "photo: no", say a team member will send it and set needsHuman=true with handoffReason "wants a photo of <product>".
Return JSON only: ${ANSWER_SHAPE}`;
  const known = history.known ? `RETURNING CUSTOMER (from their last order): ${history.known.name}, ${history.known.phone}, ${history.known.address}, ${history.known.district || ""}` : "";
  // Approved knowledge that fits the question (9.2). Facts that contradict each other are left out; then a person answers.
  const found = await knowledge.search(org, latestText, { limit: tight ? 3 : 6 });
  const promo = conv.draft?.items?.length ? await findPromotion(org, { subtotal: draftTotal(conv.draft).subtotal, phone: conv.draft.phone, aiOnly: true }).catch(() => null) : null;
  // A shop writes the same fact in Bangla, Banglish and English: the customer's own language first, the others only for
  // a topic that has no fact in that language (the request stays short: Bangla text costs many tokens)
  const lang = writtenIn(latestText);
  const ownLang = found.facts.filter((f) => writtenIn(f.text) === lang);
  found.facts = [...ownLang, ...found.facts.filter((f) => !ownLang.includes(f) && !ownLang.some((o) => o.topic === f.topic))].slice(0, tight ? 3 : 4);
  const approved = found.facts.length ? `APPROVED FACTS (cite the numbers you use in "sources"):\n${found.facts.map((f, i) => `[${i + 1}] ${f.text.slice(0, tight ? 250 : 500)}`).join("\n")}` : "";
  const promoText = promo ? `PROMOTION the customer may use: ${promo.promotion.name}, code ${promo.promotion.code}, saves ${taka(promo.amount)}` : "";
  const wants = recommend.asksForSuggestion(latestText) || (conv.draft?.items || []).length > 0;
  const picks = wants ? await recommend.recommend(org, { text: latestText, budget: recommend.budgetIn(latestText), productId: conv.draft?.items?.[0]?.productId || conv.lastProductIds?.[0] || "", limit: 4 }).catch(() => null) : null;
  const line = (x) => `${x.name} ${taka(x.price)} (productId ${x._id})`;
  const suggestions = picks && (picks.matches.length || picks.crossSell.length || picks.upsell.length) ? `SUGGESTIONS (chosen by rules, in stock): ${[...new Set([...picks.crossSell, ...picks.matches, ...picks.upsell].map(line))].slice(0, 6).join("; ")}` : "";
  const facts = [k.text, approved, promoText, suggestions, ordersText(history.orders, await time.tzOf(org))].join("\n"); // what an answer may be based on
  const user = [k.text, approved, promoText, suggestions, ordersText(history.orders, await time.tzOf(org)), known, `CURRENT DRAFT: ${JSON.stringify(currentDraft)}`, orderAi.promptLine(conv), about.length ? `CHAT IS ABOUT: ${about.map((p) => `${p.name} (productId ${p._id})`).join(", ")}` : "", `CHANNEL: ${conv.channel === "Instagram" ? "Instagram" : conv.channel === "Website" ? "the chat on the shop's own website" : "Facebook Messenger"}${introSent ? ". This is your first answer in this chat: do not introduce yourself, answer the question directly (a short salam back is fine if they gave one)" : ""}`, `CHAT SO FAR:\n${chat || "(new chat)"}`, `CUSTOMER (latest):\n${V.untrusted(latestText, "customer message")}`, replyLanguage(latestText)].filter(Boolean).join("\n\n");
  // Too big for the model's context: the same question, shorter (fewer products, shorter chat), then shortest
  if (tight !== 2 && tokensOf(system + user) > PROMPT_TOKENS) return askAgent(org, settings, conv, latestText, history, introSent, tight ? 2 : 1);
  // 500 tokens: a 3-4 line reply plus the draft JSON. More only lets a confused answer ramble for 30 s before it is refused.
  const answer = await askAI({ task: "support.reply", org, system, user, temperature: 0.3, maxTokens: 500, language: /^\[/.test(latestText) ? "any" : V.detectLanguage(latestText), checkText: (d) => withoutNames(d.reply, k.products), cacheTags: ["products", "support", "knowledge"], noCache: !!conv.messages?.length && /^sim_/.test(conv.psid), validate: (d) => { if (typeof d?.reply === "string") { const r = V.inject(d.reply, factValues(settings, k.products)); d.reply = V.liveNumbers(r.text, liveNumbersOf(k.products)).text; if (r.missing.length) return [`unknown value: ${r.missing.join(", ")}`]; } return [...groundingProblems(d, `${user}\n${system}`), ...productPriceProblems(d?.reply, k.products), ...(typeof d?.reply === "string" ? V.unsupported(d.reply, `${facts}\n${latestText}`) : []), ...(/AI সহকারী|AI assistant/i.test(d?.reply || "") && String(d.reply).length < 160 ? ["don't greet or introduce yourself: answer the customer's question"] : []), ...(typeof d?.reply === "string" ? intentSpec.verify(d.reply, { channel: "inbox", customerText: latestText }).filter((x) => !x.startsWith("R2")) : [])]; } }).catch((e) => {
    if (tight !== 2 && TOO_LONG.test(e.message)) return null;
    throw e;
  });
  if (!answer) return askAgent(org, settings, conv, latestText, history, introSent, tight ? 2 : 1);
  // the sources of the answer, for the shop (never shown to the customer)
  answer.sourceIds = [].concat(answer.sources || []).map((n) => found.facts[Number(n) - 1]?.id).filter(Boolean);
  if (found.conflict && answer.intent === "question" && !answer.sourceIds.length) Object.assign(answer, { needsHuman: true, handoffReason: "two approved facts contradict each other" });
  // a reply that only repeats the customer's words is no answer: an approved fact or a person takes over
  if (typeof answer.reply === "string" && !answer.needsHuman && V.parrots(answer.reply, V.untrusted(latestText, "customer message"))) Object.assign(answer, { needsHuman: true, parroted: true, handoffReason: "the AI only repeated the question", reply: "" });
  return { answer, products: k.products };
}

// The shop's own product and option names ("ইকরা আবায়া", "কালো / 54") are quoted as they are: a Banglish or English reply
// that names them is still Banglish or English for the language check
function withoutNames(reply, products = []) {
  if (typeof reply !== "string") return reply;
  const names = [...new Set(products.flatMap((p) => [p.name, p.nameBn, ...(p.variants || []).map((v) => v.name)]).filter((n) => n && /[ঀ-৿]/.test(n)))].sort((a, b) => b.length - a.length);
  return names.reduce((s, n) => s.split(n).join(" "), reply);
}

// An amount written right after a product's name must not be the price of another product. A reply said "AFIYA ৳1,000 –
// ৳1,250" (AFIYA costs ৳1,250): ৳1,000 is Queen Abaya's price, so the check of all amounts below let it pass.
function productPriceProblems(reply, products = []) {
  if (typeof reply !== "string" || products.length < 2) return [];
  const pricesOf = (p) => new Set((p.variants || []).flatMap((v) => [priceOf(p, v), fullPriceOf(p, v)]));
  const low = reply.toLowerCase(), hits = [];
  for (const p of products) for (const n of new Set([p.name, p.nameBn].filter((x) => x && x.trim().length >= 3).map((x) => x.toLowerCase()))) {
    for (let i = low.indexOf(n); i >= 0; i = low.indexOf(n, i + n.length)) hits.push({ p, at: i, end: i + n.length });
  }
  // a name inside a longer one ("ইকরা আবায়া" in "ইকরা আবায়া-2") belongs to the longer one
  const kept = hits.filter((h) => !hits.some((o) => o !== h && o.at <= h.at && o.end >= h.end && o.end - o.at > h.end - h.at)).sort((a, b) => a.at - b.at);
  const out = [];
  kept.forEach((h, k) => {
    // up to the next product name, the end of the sentence, or 40 characters
    const after = reply.slice(h.end, Math.min(kept[k + 1]?.at ?? reply.length, h.end + 40)).split(/[.!?।\n]|,\s+(?=\D)/)[0];
    const own = pricesOf(h.p), others = new Set(products.filter((x) => x !== h.p).flatMap((x) => [...pricesOf(x)]));
    for (const a of V.amountsIn(after)) if (!own.has(a) && others.has(a)) out.push(`${h.p.name} costs ${[...own].sort((x, y) => x - y).map(taka).join(" / ")}, not ${taka(a)}`);
  });
  return [...new Set(out)];
}

// The answer may only name amounts that were in what we gave the model (FR-COM-KB-04, AC 13). Total maths is done by code.
function groundingProblems(d, given, facts = null) {
  if (!d || typeof d.reply !== "string") return ["reply is missing"];
  const bad = V.ungrounded(d.reply, [...V.amountsIn(given), ...V.percentsIn(given)]);
  return [...(bad.length ? [`the reply names amounts that are not in the facts: ${bad.slice(0, 3).join(", ")}`] : []), ...(facts ? V.unsupported(d.reply, facts) : [])];
}

/* ---------- the order draft ---------- */
// AI item -> draft line with the real price and stock
function draftLine(products, item) {
  const p = products.find((x) => x._id === String(item.productId));
  if (!p || !(Number(item.qty) > 0)) return null; // no quantity = no line: the customer is asked (never a silent 1)
  const v = p.variants.find((x) => x._id === String(item.variantId || "")) || (p.variants.length === 1 ? p.variants[0] : null);
  return {
    productId: p._id, variantId: v?._id || null, name: p.name, variantName: v && v.name !== "Default" ? v.name : "",
    qty: Math.min(9999, p.unit === "kg" ? Math.round(Number(item.qty) * 1000) / 1000 : Math.round(Number(item.qty))), price: priceOf(p, v), fullPrice: activeOffer(p) ? fullPriceOf(p, v) : null, available: p.alwaysAvailable ? 999 : v ? v.available : 0, variantCount: p.variants.length,
  };
}

// Copies what the AI (or a staff member) filled in into conv.draft, then recalculates the delivery zone
function updateDraft(conv, settings, products, input) {
  const d = { items: [], status: "collecting", version: 0, ...(conv.draft || {}) };
  if (input.name && String(input.name).trim().length > 1) {
    d.name = String(input.name).trim().slice(0, 100);
    if (!conv.customerName || conv.customerName === "Customer") conv.customerName = d.name; // Facebook gave no name: use theirs
  }
  if (input.address && String(input.address).trim().length > 3) d.address = String(input.address).trim().slice(0, 300);
  if (input.phone) { const p = normalizePhone(input.phone); if (p.length >= 11) d.phone = p; }
  if (input.district && canonicalDistrict(input.district)) d.district = canonicalDistrict(input.district);
  if (Array.isArray(input.items) && input.items.length) {
    const lines = input.items.map((i) => draftLine(products, i)).filter(Boolean);
    if (lines.length) d.items = lines;
  }
  if (d.address || d.district) {
    const zone = findZone(settings.zones, { address: d.address, district: d.district });
    d.zone = { name: zone.zone, fee: zone.fee, baseFee: zone.fee, freeOver: zone.freeOver || 0 };
    if (!d.district && zone.district) d.district = zone.district;
  }
  // the shop's own tiers / coupons / advance (Organization.commerce.quote), kept with the draft so the sidebar, the cart
  // and the summary card all work out the same quote; none set = none (quoteEngine.js)
  const pricing = quotes.pricingOf(settings);
  if (pricing.bulkTiers.length || Object.keys(pricing.coupons).length || pricing.advanceOver[1] || pricing.freeDeliveryMin) d.pricing = pricing; else delete d.pricing;
  priceUrgency(d, settings);
  d.version = (d.version || 0) + 1;
  conv.draft = d;
  conv.markModified("draft");
  return d;
}

// Fast / urgent delivery the customer asked for ("ajkei lagbe", "আজকেই লাগবে", "same day"…): the shop's surcharge for the
// draft's zone class (Setup → Policies), and the zone fee shown = standard + surcharge (quoteEngine.evaluateOrderPriority)
function priceUrgency(d, settings) {
  if (d.urgency?.asked) {
    const u = quotes.evaluateOrderPriority({ asked: true, zone: d.zone?.name, district: d.district, address: d.address, total: 0 }, settings);
    d.urgency = { ...d.urgency, tier: u.tier, priority: "urgent", surcharge: d.zone ? u.surcharge : 0, zoneClass: u.zoneClass };
  }
  if (d.zone) d.zone.fee = quotes.quoteDraft(d, { quote: d.pricing }).delivery;
  return d;
}
// The customer's words this turn -> "added" (asked for speed), "removed" ("urgent na"), or null
function noteUrgency(conv, settings, text) {
  const cur = conv.draft || {};
  if (cur.status === "placed" || !String(text || "").trim()) return null;
  const signals = quotes.urgencySignals(text);
  if (signals.length) {
    if (cur.urgency?.asked || cur.urgency?.offered) return null;
    if (quotes.expressOf(settings).enabled === false) return null; // the shop offers no fast delivery
    // Order AI spec section 7: urgency is detected, the extra charge is OFFERED; only the customer's yes sets express
    conv.draft = { items: [], status: "collecting", version: 0, ...cur, urgency: { offered: true, signals, at: new Date() } };
    conv.markModified?.("draft");
    return "offered";
  }
  if ((cur.urgency?.asked || cur.urgency?.offered) && quotes.notUrgent(text)) {
    const { urgency, ...rest } = cur;
    conv.draft = priceUrgency(rest, settings);
    conv.markModified?.("draft");
    return "removed";
  }
  return null;
}

// The fast-delivery offer (Order AI spec section 7): the zone's extra charge and the new total, then "Fast delivery?".
// The zone not known yet: the shop's charge for each kind of area. Nothing is charged until the customer says yes.
const EXPRESS_BUTTONS = { bn: ["⚡ দ্রুত ডেলিভারি", "স্ট্যান্ডার্ড"], banglish: ["⚡ Fast delivery", "Standard"], en: ["⚡ Fast delivery", "Standard"] };
function expressOfferText(d, settings, lang) {
  const tk = (n) => taka(n);
  const trial = priceUrgency({ ...JSON.parse(JSON.stringify(d)), urgency: { asked: true } }, settings);
  const extra = trial.zone ? trial.urgency.surcharge : 0;
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  if (trial.zone && extra > 0) {
    const total = draftTotal(trial).total;
    return { bn: `⚡ দ্রুত ডেলিভারি নিতে চাইলে অতিরিক্ত ${tk(extra)} লাগবে। মোট হবে ${tk(total)}। দ্রুত ডেলিভারি দেব?`, banglish: `⚡ Fast delivery nite chaile extra ${tk(extra)} lagbe. Total hobe ${tk(total)}. Fast delivery dibo?`, en: `⚡ Fast delivery costs ${tk(extra)} extra. The total would be ${tk(total)}. Would you like fast delivery?` }[L];
  }
  const c = quotes.expressOf(settings);
  const list = [[c.inside_dhaka, { bn: "ঢাকার ভিতরে", banglish: "Dhaka r vitore", en: "inside Dhaka" }], [c.sub_dhaka, { bn: "ঢাকার আশেপাশে", banglish: "Dhaka r ashepashe", en: "near Dhaka" }], [c.outside_dhaka, { bn: "ঢাকার বাইরে", banglish: "Dhaka r baire", en: "outside Dhaka" }]].filter(([n]) => n > 0).map(([n, w]) => `${tk(n)} (${w[L]})`).join(", ");
  if (!list) return null;
  return { bn: `⚡ দ্রুত ডেলিভারি নিতে চাইলে অতিরিক্ত চার্জ: ${list}। দ্রুত ডেলিভারি দেব?`, banglish: `⚡ Fast delivery nite chaile extra charge: ${list}. Fast delivery dibo?`, en: `⚡ Fast delivery costs extra: ${list}. Would you like fast delivery?` }[L];
}
const EXPRESS_YES = /^(?:yes|y|ji|jee|jii|ha|haa|hae|hya|hmm|ok|okay|sure|thik ache|thik ase|dibo|din|den|dao|chai|nibo|please|fast|express|⚡.*)$|^(?:হ্যাঁ|হা|জি|জ্বি|হুম|ঠিক আছে|দিন|দেন|চাই|নিব|নেব|দ্রুত.*|ফাস্ট.*)$|fast delivery (?:dibo|din|den|chai|please|nibo)|fast (?:delivery|e) (?:den|din|chai)/i;
const EXPRESS_NO = /^(?:no|na|nah|nope|lagbe na|dorkar nai|dorkar nei|standard|normal|thak|thaak)$|^(?:না|লাগবে না|দরকার নেই|স্ট্যান্ডার্ড|নরমাল|থাক)$|standard (?:e|delivery)|no fast|fast (?:delivery )?lagbe na/i;
// "ji" / "no" after the offer: express set (with the charge) or the order stays standard; then the card again
async function expressTurn(org, settings, conv, d, yes, lang) {
  if (yes) conv.draft = priceUrgency({ ...d, urgency: { ...d.urgency, offered: true, asked: true, acceptedAt: new Date() } }, settings);
  else conv.draft = priceUrgency({ ...d, urgency: { ...d.urgency, offered: true, declined: true } }, settings);
  conv.markModified("draft");
  messenger.addMessage(conv, "system", yes ? `⚡ The customer accepted fast delivery (+${taka(conv.draft.urgency.surcharge || 0)})` : "The customer kept standard delivery");
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  await sendOrderText(org, conv, yes ? { bn: "ঠিক আছে, দ্রুত ডেলিভারি সেট করলাম।", banglish: "Thik ache, fast delivery set korlam.", en: "Done, fast delivery is set." }[L] : { bn: "ঠিক আছে, স্ট্যান্ডার্ড ডেলিভারিই থাকল।", banglish: "Thik ache, standard delivery thaklo.", en: "OK, standard delivery it is." }[L], { intent: "order" });
  if (!(conv.draft.items || []).length) return true;
  return askNext(org, conv, settings, (await catalogue.onSale(org)).map(flow.plain), conv.draft, L, { review: true });
}

// The draft's quote (services/quoteEngine.js): the chat reply, the summary card, the cart and the inbox sidebar all read
// this one, so "Order in this chat" can never show other amounts than the chat
function draftTotal(d) {
  const r = quotes.quoteDraft(d || {}, { quote: d?.pricing });
  const discount = r.tierDisc + r.couponDisc;
  return { gross: r.grossTotal, discount, subtotal: r.grossTotal, net: r.subtotal, fee: r.delivery, standardFee: r.standardDelivery, surcharge: r.expressSurcharge, total: r.total, advance: r.advance, codDue: r.codDue, pcs: r.pcs, coupon: r.coupon, lines: r.lines.map((l) => ({ productId: l.key, qty: l.qty, gross: l.gross, tierPct: l.tierPct, net: l.net, effectiveUnit: l.effectiveUnit })) };
}

// What is still missing before the order can be placed
function draftMissing(d) {
  const missing = [];
  if (!d.items?.length) missing.push("product");
  for (const i of d.items || []) {
    if (!i.variantId && i.variantCount > 1) missing.push(`size/colour for ${i.name}`);
    else if ((i.available ?? 0) < i.qty) missing.push(`stock for ${i.name}${i.variantName ? " " + i.variantName : ""}`);
  }
  if (!d.name) missing.push("name");
  if (!isValidPhone(d.phone)) missing.push("phone");
  if (!d.address || d.address.length < 6) missing.push("address");
  if (!d.district) missing.push("district");
  return missing;
}

/* ---------- actions ---------- */
// No model may answer (benchmark gate closed, or the AI is down): an APPROVED fact that clearly matches the question is sent
// word for word as the shop wrote it: nothing is generated, so nothing can be invented (FR-COM-KB-03, AI-BENCH-04 rules).
// Up to two facts for a two-part question; among near-equal matches the customer's own language wins. Unsure -> a person.
const KB_RULE_SCORE = 0.55;
async function knowledgeAnswer(org, question) {
  const found = await knowledge.search(org, question, { limit: 6, minScore: KB_RULE_SCORE }).catch(() => null);
  if (!found || found.conflict || !found.facts.length) return null;
  const lang = V.detectLanguage(question);
  const fits = (f) => { const l = V.detectLanguage(f.text); return lang === "bn" ? l === "bn" : lang === "banglish" ? l === "banglish" || l === "en" : l === "en"; };
  const facts = found.facts, first = facts.find((f) => fits(f) && f.score >= facts[0].score - 0.08) || facts[0];
  // a second fact in the same language when it is almost as strong (a question with two parts: charge and days, pay and exchange)
  const second = facts.find((f) => f !== first && fits(f) && f.score >= Math.max(KB_RULE_SCORE, first.score - 0.1));
  const picks = second ? [first, second] : [first];
  return { text: picks.map((f) => f.text).join("\n\n"), ids: picks.map((f) => f.id), score: first.score };
}
async function answerFromKnowledge(org, conv, question) {
  const k = await knowledgeAnswer(org, question);
  if (!k) return false;
  gateway.ruleAnswer(org, "support.reply");
  const m = await messenger.reply(org, conv, "ai", k.text);
  m.meta = { via: "knowledge", intent: "question", confidence: Math.round(k.score * 100), sources: k.ids };
  return true;
}

// What the customer reads when the shop wrote no handoff message of its own: in their language, never silence (FR-COM-HO-01)
const HANDOFF_TEXT = {
  bn: "ধন্যবাদ 🙏 আপনার বিষয়টি আমাদের টিমের একজন সদস্যের কাছে পাঠিয়েছি। তিনি খুব শিগগিরই এখানেই আপনাকে উত্তর দেবেন।",
  banglish: "Dhonnobad 🙏 Apnar bishoyta amader team er ekjon member er kache pathiye diyechi. Uni khub shigroi ekhanei apnake uttor diben.",
  en: "Thank you 🙏 I've passed this to a member of our team. They will reply to you here very soon.",
};
// The shop's own message is used unless the customer writes English and that message is in Bangla script
const handoffText = (conv, own) => {
  const last = [...(conv.messages || [])].reverse().find((m) => m.from === "customer")?.text || "";
  const lang = V.detectLanguage(last), text = String(own || "").trim();
  if (text && !(lang === "en" && V.detectLanguage(text) === "bn")) return text;
  return HANDOFF_TEXT[lang] || HANDOFF_TEXT.bn;
};

async function handToHuman(org, conv, reason, message) {
  // FR-M17-02: handoff = generation + 1 (atomic); this copy takes the new number so its own handoff message still goes out
  if (conv._id && !conv.isNew) { const g = await require("../aisa/generation").bump(org, conv._id, "HUMAN_PENDING").catch(() => null); if (g !== null) { conv.generation = g; conv.mode = "HUMAN_PENDING"; } }
  require("../aisa/followups").cancelForConversation(org, conv._id, "handed to a person").catch(() => {});
  conv.aiPaused = true;
  conv.status = "needs_human";
  conv.handoffReason = reason;
  messenger.addMessage(conv, "system", `Handed to a person: ${reason}`);
  await support.handoff(org, conv, reason).catch((e) => console.warn("handoff:", e.message));
  await messenger.reply(org, conv, "ai", handoffText(conv, message));
  await notify(org, `${conv.customerName} needs a person`, reason, "inbox");
}

// Creates the order from the draft. Used by the bot (after "Confirm") and by staff ("Place order" button).
async function placeOrderFromDraft(org, conv, settings, by) {
  const d = conv.draft || {};
  if (d.status === "placed") throw new Error(`Order #${d.orderNo} was already placed from this chat`);
  const missing = draftMissing(d);
  if (missing.length) throw new Error("Still missing: " + missing.join(", "));
  // AC-M17-01: the AI commits nothing when a person took over while it was working
  if (by === "AI" && conv._id && !conv.isNew) {
    const gen = require("../aisa/generation");
    if (!(await gen.stillCurrent(org, conv._id, gen.genOf(conv)))) throw Object.assign(new Error("A person took over this chat"), { code: "STALE_GENERATION" });
  }
  const order = await createOrder(org, {
    customerName: d.name, phone: d.phone, address: d.address, district: d.district,
    items: d.items.map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })),
    paymentMethod: "COD", source: "ai_chat", confirmed: by !== "AI", // AI orders wait until the shop calls the customer
    ...(d.urgency?.asked ? { deliverySpeed: "express", urgencyText: (d.urgency.signals || []).join(" ") } : {}), // the fast delivery the summary showed
    ...(draftTotal(d).discount > 0 ? { discount: draftTotal(d).discount } : {}), // the shop's own tier / coupon, as quoted
    conversationId: conv._id, psid: conv.psid, idemKey: `chat:${conv._id}:v${d.version}`,
  }, by);
  conv.draft = { ...d, status: "placed", orderNo: order.orderNo };
  conv.markModified("draft");
  conv.lastOrderNo = order.orderNo;
  await Cart.updateMany({ organizationId: org, conversationId: conv._id, status: "open" }, { status: "ordered", orderId: order._id });
  messenger.addMessage(conv, "system", `Order #${order.orderNo} created by ${by} · ${taka(order.total)}${order.duplicateOf ? ` · ⚠️ maybe the same as #${order.duplicateOf}` : ""}`);
  // a chat that got the "you left an order" reminder: recovered revenue (cartRecovery.js)
  await require("./cartRecovery").markRecovered(org, conv._id, order).catch((e) => console.warn("recovery:", e.message));
  // a bKash / Nagad / Rocket TrxID the customer sent before the order existed: checked against this order now
  if (d.trxClaim?.trxId) {
    const r = await require("./payments").claimTrx(org, { orderId: order._id, ...d.trxClaim, by: "customer" }).catch((e) => ({ status: e.message }));
    messenger.addMessage(conv, "system", `💳 TrxID ${d.trxClaim.trxId}: ${r.status}${r.amountMatches === false ? " (amount differs)" : ""}`);
    delete conv.draft.trxClaim; // used: never carried to a next order
  }
  return order;
}

// In the chat's own language (a Banglish chat got the confirmation in Bangla script)
function orderPlacedText(order, settings, lang = "bn") {
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn", no = order.orderNo, total = taka(order.total), time = settings.ai.deliveryTime || "";
  const twice = !order.duplicateOf ? "" : `\n${{ bn: `(আপনার আগের অর্ডার #${order.duplicateOf} টাও আছে। কল করার সময় আমরা মিলিয়ে নেব, দুবার পাঠানো হবে না।)`, banglish: `(Apnar ager order #${order.duplicateOf} o ache. Call korar shomoy amra miliye nibo, duibar pathano hobe na.)`, en: `(Your earlier order #${order.duplicateOf} is there too. We'll check both when we call: nothing is sent twice.)` }[L]}`;
  if (["pending", "on_hold"].includes(order.status)) return `${{ bn: `✅ আপনার অর্ডার #${no} (${total}) পেয়েছি। কনফার্ম করতে আমাদের টিম আপনাকে কল করবে। ধন্যবাদ 🙏`, banglish: `✅ Apnar order #${no} (${total}) peyechi. Confirm korte amader team apnake call korbe. Dhonnobad 🙏`, en: `✅ We've got your order #${no} (${total}). Our team will call you to confirm it. Thank you 🙏` }[L]}${twice}`;
  return { bn: `✅ আপনার অর্ডার #${no} কনফার্ম হয়েছে! মোট ${total}, ক্যাশ অন ডেলিভারি।${time ? ` ডেলিভারি: ${time}।` : ""} ধন্যবাদ 🙏`, banglish: `✅ Apnar order #${no} confirm hoyeche! Mot ${total}, cash on delivery.${time ? ` Delivery: ${time}.` : ""} Dhonnobad 🙏`, en: `✅ Your order #${no} is confirmed! Total ${total}, cash on delivery.${time ? ` Delivery: ${time}.` : ""} Thank you 🙏` }[L];
}

// An order a person has to look at: above the shop's limit, or a High / Critical risk
function handoffReasonFor(order, settings) {
  if (order.suspected_fake) return `Suspected fake order #${order.orderNo} (score ${order.fraud?.score}): ${(order.reasonFactors || []).slice(0, 2).join("; ")}`;
  const limit = settings.commerce?.vipThreshold ?? settings.commerce?.highValueOver ?? 10000;
  if (limit && order.total >= limit) return `High-value order #${order.orderNo} (${taka(order.total)}): a person approves it`;
  if (["High", "Critical"].includes(order.risk?.level)) return `${order.risk.level}-risk order #${order.orderNo} (score ${order.risk.score})`;
  return null;
}

async function confirmOrder(org, conv, settings) {
  try {
    const kept = conv.draft?.waiting || [];
    const order = await placeOrderFromDraft(org, conv, settings, "AI");
    // Order AI steps 5 + 6: the session's order is placed; the items kept aside open as the next order
    const resumed = orderAi.placed(conv, order.orderNo);
    const lang = flow.chatLanguage(conv, "", writtenIn);
    await messenger.reply(org, conv, "ai", orderPlacedText(order, settings, lang));
    const why = handoffReasonFor(order, settings); // the customer sees the neutral text above, a person takes the chat (FR-COM-HO-01)
    if (why) await handToHuman(org, conv, why);
    if (conv.draft?.waiting) { conv.draft = { ...conv.draft }; delete conv.draft.waiting; conv.markModified("draft"); }
    const next = (kept.length ? kept : resumed).filter((i) => Number(i.qty) > 0);
    if (!why && next.length) {
      const all = (await catalogue.onSale(org)).map(flow.plain);
      const d = conv.draft;
      conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: (d.version || 0) + 1, items: [], status: "collecting" };
      const draft = updateDraft(conv, settings, all, { items: next.map((i) => ({ productId: String(i.productId), variantId: i.variantId || null, qty: i.qty })) });
      if ((draft.items || []).length) {
        messenger.addMessage(conv, "system", "The items kept aside open as the next order");
        await saveCart(org, conv, draft);
        await sendOrderText(org, conv, { bn: "এবার আপনার অন্য অর্ডারটি:", banglish: "Ebar apnar onno order ta:", en: "Now your other order:" }[lang] || "এবার আপনার অন্য অর্ডারটি:", { intent: "order" });
        await askNext(org, conv, settings, all, draft, lang, { started: true });
      }
    }
  } catch (e) {
    if (e.code === "STALE_GENERATION") return; // the person in the chat decides; the AI says nothing more
    await handToHuman(org, conv, `Couldn't place the order: ${e.message}`, "দুঃখিত, অর্ডারটি এখনই নিতে পারিনি। আমাদের টিম শীঘ্রই আপনাকে সাহায্য করবে 🙏");
  }
}

/* ---------- the order, by rules (services/orderFlow.js) ---------- */
// Sends one AI text (never the same text twice in a row) and marks how it was made
async function sendOrderText(org, conv, text, meta, buttons = []) {
  if (meta.via !== "model") gateway.ruleAnswer(org, "support.reply"); // the model's turn was counted when it answered
  const m = await messenger.reply(org, conv, "ai", text, buttons);
  m.meta = { via: "rules", confidence: 100, ...meta };
  conv.slaDueAt = null;
  return m;
}
// The draft is complete: Confirm / Change. An item that needs an option or more stock is asked about first.
// Returns true when it sent something.
// via "model": the item and the details came from the model's draft this turn (the words still come from the rules)
async function askNext(org, conv, settings, products, draft, lang, { started = false, got = false, remind = false, via = "rules", review = false } = {}) {
  // an open fast-delivery offer (Order AI spec section 7): asked once, before the summary; the answer is read by expressTurn
  const u = draft.urgency;
  if (u?.offered && !u.asked && !u.declined && !u.shownAt && (draft.items || []).length) {
    const offer = expressOfferText(draft, settings, lang);
    if (offer) {
      conv.draft = { ...conv.draft, urgency: { ...u, shownAt: new Date() } }; conv.markModified("draft");
      await sendOrderText(org, conv, offer, { intent: "express_offer", via }, EXPRESS_BUTTONS[lang] || EXPRESS_BUTTONS.bn);
      return true;
    }
  }
  const missing = draftMissing(draft);
  const option = (draft.items || []).find((i) => !i.variantId && i.variantCount > 1);
  // anything still open (an option, more stock, a detail): the order is not waiting for Confirm any more. Another product
  // chosen while one waited for Confirm kept "waiting for Confirm" in the sidebar while its option was still asked.
  if (conv.draft?.status === "awaiting_confirm" && (missing.length || option || (draft.items || []).some((i) => (i.available ?? 0) < i.qty))) {
    conv.draft = { ...conv.draft, status: "collecting" }; conv.markModified("draft");
  }
  // details that just came in are thanked for first ("Dhonnobad, peyechi ✅"), then the option is asked
  if (option) { await sendOrderText(org, conv, flow.unrepeat(conv, [got ? flow.progressText([], lang, true) : "", flow.optionText(option, lang)].filter(Boolean).join(" "), { lang }), { intent: "order", via }, optionButtons(draft, products)); return true; }
  const short = (draft.items || []).find((i) => (i.available ?? 0) < i.qty);
  if (short) { await sendOrderText(org, conv, flow.unrepeat(conv, flow.stockText(short, lang), { lang }), { intent: "order", via }); return true; }
  if (!missing.length) {
    conv.draft = { ...draft, status: "awaiting_confirm" }; conv.markModified("draft");
    const card = flow.summaryText(draft, draftTotal(draft), lang);
    // the same card as the last one sent (nothing changed since): one line instead, with the buttons (a chat once got the
    // same summary card three times for three different questions)
    const lastCard = [...(conv.messages || [])].reverse().find((m) => m.from === "ai" && /^🧾/u.test(String(m.text || "")));
    if (!review && lastCard && lastCard.text === card) {
      await sendOrderText(org, conv, flow.unrepeat(conv, flow.pendingText(conv.draft, [], lang), { lang }), { intent: "order", via }, BUTTONS);
      return true;
    }
    await sendOrderText(org, conv, flow.summaryLead(lang), { intent: "order", via });
    await messenger.reply(org, conv, "ai", card, BUTTONS);
    return true;
  }
  const text = started ? flow.startedText(draft, settings.zones, missing, lang) : remind ? flow.reminderText(draft, missing, lang) : flow.progressText(missing, lang, got);
  await sendOrderText(org, conv, flow.unrepeat(conv, text, { draft, missing, lang }), { intent: "order", via });
  return true;
}

// An order turn the rules can answer without a model (fast, and nothing can be invented):
//   - "Ami 10 ta product order dbo?" names no product -> which product, with the real prices (none is picked for them)
//   - "Ami 10 ta Medical Face Shield order korte chai" -> that item, its price × quantity, the delivery fees, the details
//   - "Ami 10 ta product order korte chai" again while the draft has it -> what is still missing, in other words
// Anything else (an address, a question in the middle of an order) goes to the model, and its answer is checked below.
// The products this chat was about, newest first: the one it is about now, then the ones before (kept by the
// Conversation model each time the chat turns to one product)
function recentProductIds(conv) {
  const now = (conv.lastProductIds || []).length === 1 ? conv.lastProductIds : [];
  return [...new Set([...now, ...(conv.recentProductIds || [])].map(String))];
}
// Several products in one message, with a quantity for each, or null:
//   - two or more named ("2 ta BS 55 ar 3 ta KS 59", "both the KS 59 Domestic Scale and the BS 55 Mirror")
//   - "both of them" / "duitai" / "all of them": the products the chat was just about (both = exactly the last two)
// Quantities: per product when written next to it, else "10 each" / "5 ta kore" for all, else one quantity for all
const BOTH_TWO = /\b(?:both|duita(?:i|e)?|duitai|dutoi|duto ?i|duitoi)\b|দুটোই|দুইটাই|দুটিই|দুইটিই/i;
// The one product a part of a message names: by name, else by its model code; a code on two listings (an old copy out
// of stock) is the one that can be sold
// A model code names one product before any word of a name does (spec v3 E20: "KS 32 Domestic Scale" is the KS 32,
// a Kitchen Scale, even though "Domestic" is a word of the KS 59's name)
function productByCode(all, text) {
  const codes = PM.codesInText(Qty.banglaCodes(text));
  if (!codes.size) return null;
  const hits = all.filter((p) => [...PM.codesOf(p.name)].some((c) => codes.has(c)));
  return hits.length === 1 ? hits[0] : null;
}
function productInPart(all, part) {
  const byCode = productByCode(all, part);
  if (byCode) return byCode;
  const whole = PM.exact(part, all);
  if (whole) return whole;
  const said = normalizeText(part);
  const h = namedProducts(all, said);
  if (h.length === 1) return h[0];
  if (h.length) return null;
  const r = PM.resolve(said, all, { max: 5 });
  const coded = (r.candidates || []).filter((c) => c.code && c.score >= (r.candidates[0]?.score || 0) - 0.01);
  const sellable = coded.filter((c) => c.p.alwaysAvailable || (c.p.variants || []).some((v) => (v.available ?? 0) > 0));
  return coded.length === 1 ? coded[0].p : sellable.length === 1 ? sellable[0].p : null;
}
const SPLIT_ITEMS = /[,;\n]|\.\s|\s(?:and|ar|aar|r|o|plus|with|&|\+|এবং|আর|ও)\s/i;
// The words that name a product in a message: its name, its Bangla name, the name without the brand ("KS 32 Kitchen
// Scale" for "Beurer KS 32 Kitchen Scale"), so the quantity reader never takes "59" of "KS 59" for 59 pieces
const productWords = (p) => { const n = String(p?.name || "").trim(), w = n.split(/\s+/); return [n, p?.nameBn, w.length > 2 ? w.slice(1).join(" ") : ""].filter(Boolean); };
// How many of THIS product the text asks for ("10 Beurer KS 59", "10 of …", "10 x …", "KS 59 দশটা", "a dozen KS32"), or null.
// Every product named in the text is taken out first, not only this one.
function qtyFor(text, p, others = []) {
  return Qty.quantityFor(text, { strip: [...productWords(p), ...others.flatMap(productWords)], unit: p?.unit === "kg" ? "kg" : "piece", pack: Number(p?.packSize) || 0 });
}
// The parts of a message that ask for a counted item no single product fits ("1 unit breast pump"): { said, qty, options }.
// A part that fits something already in the cart is about that item. An address or a phone number is no item.
function unclearItems(all, text, cart = []) {
  const out = [];
  for (const part of Qty.banglaCodes(String(text || "")).split(SPLIT_ITEMS)) {
    if (!part.trim() || flow.eachQuantityIn(part) || productInPart(all, part)) continue;
    const qty = Qty.quantityFor(part, { bare: false }).qty;
    if (!qty) continue;
    const found = PM.resolve(normalizeText(part), all, { max: 30 }).candidates.map((c) => c.p);
    if (found.some((p) => cart.some((i) => String(i.productId) === p._id))) continue;
    const ofX = part.match(/\d\s*(?:units?|pcs?|pieces?|items?|sets?|packs?)\s+of\s+(?:the\s+)?(\p{L}[^?!.]{2,60})/iu);
    if (!found.length && !ofX && !PM.notCarried(part, all)) continue;
    const said = (ofX?.[1] || part).replace(/^.*?(?:\d{1,5}|[০-৯]{1,5})\s*(?:(?:units?|pcs?|pieces?|items?|sets?|packs?|ta|ti|টা|টি|পিস)(?![\p{L}\p{M}]))?\s*(?:of\s+)?/iu, "").replace(/\s+(?:to|in) (?:the|my) (?:order|cart).*$/i, "").trim().slice(0, 60) || part.trim().slice(0, 60);
    const left = (p) => p.alwaysAvailable || (p.variants || []).some((v) => (v.available ?? 0) > 0);
    // every product with all the words they used ("breast pump": the Swing Breastpump and the Harmony too), closest first
    const want = PM.tokens(said).filter(PM._test.significant);
    const wide = want.length && found.length ? all.filter((p) => { const n = PM.tokens(p.name).join(""); return want.every((w) => n.includes(w)); }) : [];
    out.push({ said, qty, options: [...new Set([...found, ...wide])].filter(left).slice(0, 5) });
  }
  return out;
}
function severalProducts(all, conv, t, named, byReader = () => undefined) {
  t = Qty.banglaCodes(t);
  const byId = new Map(all.map((p) => [String(p._id), p]));
  let list = named.length >= 2 ? named : [];
  // each part of the message names its own product by its code ("2 ta BS 55 ar 3 ta KS 59"): the whole message found one
  const parts = t.split(SPLIT_ITEMS).filter((x) => x.trim());
  if (parts.length > 1) {
    const hits = parts.map((x) => productInPart(all, x)).filter(Boolean);
    // two named in full and a third by its usual name: all three
    if (list.length || new Set(hits.map((h) => String(h._id))).size >= 2) list = [...list, ...hits];
  }
  if (!list.length && flow.BOTH.test(t)) {
    const recent = recentProductIds(conv).map((id) => byId.get(id)).filter(Boolean);
    list = BOTH_TWO.test(t) ? (recent.length >= 2 ? recent.slice(0, 2) : []) : recent.slice(0, 5);
  }
  list = [...new Map(list.map((p) => [String(p._id), p])).values()];
  if (list.length < 2) return null;
  const each = flow.eachQuantityIn(t);
  const per = new Map();
  // each product with the quantity written next to it: "10 Beurer KS 59 Domestic Scale and 15 KS 32 Kitchen Scale" is 10
  // and 15 (a number without "ta / pcs" was no quantity, and both became 1 — the screenshot of 16 Dec)
  for (const part of parts) {
    if (!part.trim() || flow.eachQuantityIn(part)) continue;
    const hit = productInPart(list, part);
    const n = hit ? qtyFor(part, hit, list).qty : null;
    if (hit && n) per.set(String(hit._id), n);
  }
  if (!(flow.wantsToOrder(t) || each || per.size)) return null;
  const one = !per.size ? flow.quantityIn(t) : null;
  // no "|| 1": a number we could not place is asked for (Order AI spec section 3)
  return { list, qtyOf: (p) => per.get(String(p._id)) || each || one || byReader(p) };
}
// Order AI spec section 3 ("12 became 1"): the quantity of one product when the platform's own reader found none. The
// order-ai reader's number, or 1 when the message has no number at all ("এই শাড়িটা নিব": shown in the summary and
// confirmed), or null = ask ("polo 10 or 12?", "কয়েকটা মগ লাগবে"). Never a silent 1 for a number it could not place.
function readerQty(all, text, p, discussed = []) {
  const r = orderAi.read(text, all, discussed);
  const q = orderAi.readQty(r, p._id);
  if (q) return q.qty;
  const noNumber = !/[\d০-৯]/.test(Qty.banglaCodes(String(text || "")).replace(/(?<![\p{L}\d])[A-Za-z]{1,4}[\s-]?\d{1,5}(?!\d)/gu, " ")) && flow.quantityIn(text) === null && !Qty.vague(text);
  return noNumber ? 1 : null;
}
// Which items and how many a message asks for, by rules only (spec v3 Section 16 "Extraction", E01-E25). Used by the
// tests and by n8n's calculate step; orderTurn does the same work step by step with the chat's state.
//   -> { items: [{ productId, qty }], remove: [ids], invalid, vague, unknownCode, ref }
function extractItems(all, text, { recent = [], cart = [], lastOrder = null } = {}) {
  const t = Qty.banglaCodes(String(text || ""));
  const out = { items: [], remove: [] };
  if (/আগেরটা|আগেরটাই|ager ?ta|same as (?:last|before)|last order/i.test(t)) { out.ref = "last_order"; out.items = (lastOrder?.items || []).map((i) => ({ productId: String(i.productId), qty: i.qty })); return out; }
  const named = (() => { const coded = productByCode(all, t); const n = namedProducts(all, normalizeText(t)); return coded && n.length <= 1 ? [coded] : n; })();
  const change = Qty.cartChange(t, named.flatMap(productWords));
  if (cart.length && change) {
    const inCart = cart.filter((i) => named.some((p) => p._id === String(i.productId)));
    const targets = inCart.length ? inCart : cart;
    for (const i of cart) {
      const q = targets.includes(i) ? Qty.applyChange(i.qty, change) : i.qty;
      if (q > 0) out.items.push({ productId: String(i.productId), qty: q }); else out.remove.push(String(i.productId));
    }
    return out;
  }
  // "KS 32 ১০টা … না না ১২টা": the last value counts
  if (change?.op === "set" && named.length === 1 && /না|নয়|\b(?:na|noy|not|no)\b/i.test(t)) { out.items.push({ productId: named[0]._id, qty: change.n }); return out; }
  const each = flow.eachQuantityIn(t);
  if (each && recent.length >= 2 && named.length < 2) { out.items = recent.map((id) => ({ productId: String(id), qty: each })); return out; }
  const parts = t.split(SPLIT_ITEMS).filter((x) => x.trim());
  for (const part of parts) {
    const p = productInPart(all, part);
    if (!p) { const code = [...PM.codesInText(part)][0]; if (code && !out.unknownCode) out.unknownCode = code; continue; }
    const r = qtyFor(part, p, all);
    if (r.invalid) { out.invalid = r.invalid; continue; }
    if (Qty.vague(part)) { out.vague = true; out.items.push({ productId: p._id, qty: null }); continue; }
    const same = out.items.find((i) => i.productId === p._id);
    const q = r.qty ?? each ?? readerQty(all, part, p);
    if (q == null) { out.vague = true; if (!same) out.items.push({ productId: p._id, qty: null }); continue; }
    if (same) same.qty = (same.qty || 0) + q; else out.items.push({ productId: p._id, qty: q }); // the same item twice: added up (E16)
  }
  const unclear = unclearItems(all, t, cart);
  if (unclear.length) out.unclear = unclear.map((u) => ({ said: u.said, qty: u.qty, options: u.options.map((p) => p.name) }));
  if (!out.items.length && named.length === 1 && !out.invalid) { const r = qtyFor(t, named[0], all); if (r.invalid) out.invalid = r.invalid; else { const q = Qty.vague(t) ? null : r.qty ?? readerQty(all, t, named[0]); if (q == null) out.vague = true; out.items.push({ productId: named[0]._id, qty: q }); } }
  return out;
}
async function orderTurn(org, settings, conv, words, d, history) {
  const t = String(words || "").trim();
  if (d.pendingPick) { if (await pickTurn(org, settings, conv, t, d)) return true; d = conv.draft; }
  if (!t || t.length > 300) return false;
  const placed = d.status === "placed", items = placed ? [] : d.items || [];
  const want = flow.wantsToOrder(t);
  const all = (await catalogue.onSale(org)).map(flow.plain);
  // Order AI step 1: the engine reads the whole message on the chat's own session (saved with the chat)
  orderAi.step(conv, t, all, settings);
  // the answer to "how many …?" (step 3): that product with the number they wrote
  if (d.pendingHowMany) {
    const { pendingHowMany, ...rest } = d;
    conv.draft = rest; conv.markModified("draft"); d = rest;
    const p = all.find((x) => x._id === String(pendingHowMany.productId));
    const n = p && (orderAi.readQty(orderAi.read(t, all, [p._id]), p._id)?.qty ?? flow.quantityIn(t));
    if (p && n > 0 && !/[?？]/.test(t)) {
      const lang = flow.chatLanguage(conv, t, writtenIn);
      const keep = pendingHowMany.add ? (rest.items || []).map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })) : [];
      const draft = updateDraft(conv, settings, all, { items: [...keep.filter((i) => String(i.productId) !== p._id), { productId: p._id, variantId: pendingHowMany.variantId || (p.variants.length === 1 ? p.variants[0]._id : null), qty: n }] });
      conv.lastProductIds = [p._id];
      await saveCart(org, conv, draft);
      return askNext(org, conv, settings, all, draft, lang, { started: true });
    }
  }
  let named = namedProducts(all, normalizeText(Qty.banglaCodes(t)));
  const coded = productByCode(all, t);
  if (coded && named.length <= 1 && named[0]?._id !== coded._id) named = [coded];
  if (!named.length && THIS_ONE.test(t) && (conv.lastProductIds || []).length === 1) named = all.filter((p) => p._id === String(conv.lastProductIds[0]));
  // only a quantity right after a question about one product ("KS 32 er dam koto?" → "12 units"): that product, that number
  // (Order AI Book 1 section 11, live check 1); with a cart open the change rules below decide instead
  if (!named.length && !items.length && BARE_QTY.test(t) && (conv.lastProductIds || []).length === 1) named = all.filter((p) => p._id === String(conv.lastProductIds[0]));
  const qty = flow.quantityIn(t);
  const unclear = unclearItems(all, t, items);
  // the option they tapped or wrote after "which option?" ("Blue", "M / Black"): exactly one option of that item
  const open = items.find((i) => !i.variantId && i.variantCount > 1);
  const openProduct = open && all.find((p) => p._id === String(open.productId));
  if (openProduct && !named.length) {
    const said = ` ${normalizeText(t).trim()} `;
    const hits = openProduct.variants.filter((v) => v.name !== "Default" && said.includes(` ${normalizeText(v.name).trim()} `));
    const exact = hits.filter((v) => normalizeText(v.name).trim() === normalizeText(t).trim());
    const pick = exact.length === 1 ? exact[0] : hits.length === 1 ? hits[0] : null;
    if (pick) {
      const lang = flow.chatLanguage(conv, t, writtenIn);
      const draft = updateDraft(conv, settings, all, { items: items.map((i) => (i === open ? { productId: i.productId, variantId: pick._id, qty: qty || i.qty } : { productId: i.productId, variantId: i.variantId, qty: i.qty })) });
      await saveCart(org, conv, draft);
      return askNext(org, conv, settings, all, draft, lang, { started: true });
    }
  }
  // several products in one message: "I want both of them. 10 each." (the products the chat was just about), "2 ta BS 55
  // ar 3 ta KS 59", "I want both the KS 59 Domestic Scale and the BS 55 Mirror. 10 each."
  const several = severalProducts(all, conv, t, named, (p) => readerQty(all, t, p, recentProductIds(conv)));
  // the quantity written next to the one product named ("10 Beurer KS 59 Domestic Scale", "KS 59 x10", "KS 59 দশটা")
  // "3 units of Storage Bags and 2 units of breast pump" with the pump unclear: the bags' own part says 3
  const ownPart = named.length === 1 && unclear.length ? t.split(SPLIT_ITEMS).find((x) => productInPart(all, x)?._id === named[0]._id) || t : t;
  const qtyNamed = named.length === 1 ? qtyFor(ownPart, named[0], all.filter((p) => p._id !== named[0]._id && namedProducts([p], normalizeText(t)).length)).qty : null;
  const qtyOne = qtyNamed ?? qty;
  // A change to the cart already open (spec v3 16 + E15-E18): "আরও ৫টা যোগ করেন" adds 5, "৩টা কমিয়ে দেন" takes 3 off,
  // "না না, ১০টা না ১২টা" sets 12, "দুইটাই ডাবল করে দেন" doubles both, "KS 59 বাদ দেন" takes that line out. The quote is
  // worked out again in code.
  // never for an item we could not place: "Add the 1 unit of Swing Breastpump" made 3 storage bags 4 (20 Dec)
  const change = items.length && !placed && !several && !(unclear.length && !named.length) ? Qty.cartChange(t, named.flatMap(productWords)) : null;
  if (change) {
    const inCartNamed = items.filter((i) => named.some((p) => p._id === String(i.productId)));
    const all2 = flow.BOTH.test(t) || /\b(?:all|sob|shob)\b|সব/i.test(t);
    const targets = named.length ? inCartNamed : items.length === 1 || all2 ? items : [];
    if (targets.length && (named.length === inCartNamed.length || !named.length)) {
      const lang = flow.chatLanguage(conv, t, writtenIn);
      const next = items.map((i) => (targets.includes(i) ? { productId: i.productId, variantId: i.variantId, qty: Qty.applyChange(i.qty, change) } : { productId: i.productId, variantId: i.variantId, qty: i.qty })).filter((i) => i.qty > 0);
      if (!next.length) { await dropDraft(org, conv, d); await sendOrderText(org, conv, flow.cancelledText(d, lang), { intent: "cancel" }); return true; }
      if (next.length < items.length) messenger.addMessage(conv, "system", `Removed from the order by the customer: ${targets.filter((x) => !next.some((n) => n.productId === x.productId)).map((x) => x.name).join(", ")}`);
      const draft = updateDraft(conv, settings, all, { items: next });
      if (next.length < items.length) { draft.items = draft.items.filter((i) => next.some((n) => n.productId === i.productId)); conv.markModified("draft"); }
      await saveCart(org, conv, draft);
      return askNext(org, conv, settings, all, draft, lang, { started: true });
    }
  }
  // the product they name after "which product?" (its quantity was kept)
  const picking = !items.length && d.pendingQty && named.length === 1;
  // one product with a counted quantity and no order word: "12 units of KS 32 Kitchen Scale" right after "forget the
  // previous ones" went to the model, which asked for the name and phone and never said 12 × ৳1,858 (Youth Extract, 17 Dec).
  // A price question ("10 ta KS 32 er dam koto?") stays a question.
  const counted = named.length === 1 && !!qtyOne && flow.quantityIn(t) !== null && !/[?？]/.test(t) && !PRICE_ASK.test(t);
  if (!want && !picking && !several && !counted && !(items.length && named.length === 1 && qtyOne) && !(unclear.length && !/[?？]/.test(t) && !PRICE_ASK.test(t))) return false;
  const lang = flow.chatLanguage(conv, t, writtenIn);

  if (unclear.length && !named.length && !several) return askUnclear(org, conv, { ...d, ...(placed ? { items: [], status: "collecting" } : {}) }, unclear, lang, flow.ADDS.test(t));
  if (!items.length && named.length !== 1 && !several) {
    const choices = named.length > 1 ? named : all;
    conv.draft = { ...(placed ? { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: d.version } : d), items: [], status: "collecting", pendingQty: qty || d.pendingQty || null };
    conv.markModified("draft");
    await sendOrderText(org, conv, flow.unrepeat(conv, flow.whichProductText(choices, lang, qty, conv.lastProductIds || []), { lang }), { intent: "order" });
    if (named.length > 1) conv.lastProductIds = named.map((p) => p._id);
    return true;
  }
  if (items.length && !named.length && !several) {
    // the quantity of the one item changes ("na, 5 ta dibo"), or they only said again that they want to order
    if (qty && items.length === 1 && qty !== items[0].qty) {
      const draft = updateDraft(conv, settings, all, { items: [{ productId: items[0].productId, variantId: items[0].variantId, qty }] });
      await saveCart(org, conv, draft);
      return askNext(org, conv, settings, all, draft, lang, { started: true });
    }
    return askNext(org, conv, settings, all, conv.draft, lang, { remind: true });
  }

  // one product named: that item (another one when they say "aro / also / sathe"), the quantity they wrote or kept.
  // Several: every one of them, each with its own quantity ("10 each" for all). Prices × quantities and the total are
  // worked out in code from the database (FR-COM-PAY-02), never by the model.
  const colour = askedColour(normalizeText(t)), size = askedSize(t);
  const lineOf = (p, n) => {
    const fits = p.variants.filter((v) => (!colour || colour.words.some((w) => normalizeText(v.name).includes(w))) && (!size || ` ${normalizeText(v.name)} `.includes(` ${String(size).toLowerCase()} `)));
    const variant = p.variants.length === 1 ? p.variants[0] : fits.length === 1 && (colour || size) ? fits[0] : null;
    const same = items.find((i) => i.productId === p._id);
    // no "|| 1" (spec section 3): their number, the cart's, 1 only when the message has no number at all, else ask
    return { productId: p._id, variantId: variant?._id || same?.variantId || null, qty: n || same?.qty || readerQty(all, t, p, recentProductIds(conv)) };
  };
  const chosen = several ? several.list : [named[0]];
  const lines = several ? several.list.map((p) => lineOf(p, several.qtyOf(p))) : [lineOf(named[0], qtyOne || d.pendingQty)];
  // a number we could not place ("polo 10 or 12?", "কয়েকটা মগ লাগবে"): "How many?", never a silent 1
  const unsure = lines.find((l) => l.qty == null);
  if (unsure) return askHowMany(org, conv, placed ? { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: d.version, items: [], status: "collecting" } : d, all.find((p) => p._id === unsure.productId), unsure, lang, !!items.length && !placed);
  // the others stay when they add one ("aro", "also") or change one already in the cart ("KS 59 20 ta"): a cart of two
  // products lost the other one when the quantity of one changed
  const inCart = lines.every((l) => items.some((i) => i.productId === l.productId));
  const keep = items.length && (flow.ADDS.test(t) || inCart) ? items.filter((i) => !lines.some((l) => l.productId === i.productId)).map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })) : [];
  const merged = inCart && !flow.ADDS.test(t) ? items.map((i) => lines.find((l) => l.productId === i.productId) || keep.find((k) => k.productId === i.productId)).filter(Boolean) : [...keep, ...lines];
  // PREVIOUS_ORDER_GUARD: another product while an unconfirmed order is open, without "aro / also / add": the customer
  // chooses (previous / new / both), the old items never leak into the new quote silently
  const fresh = lines.filter((l) => !items.some((i) => i.productId === l.productId));
  // the new message names everything in the cart too: the order said again in full, not a second one
  const restated = items.every((i) => lines.some((l) => l.productId === i.productId));
  if (items.length && !placed && fresh.length && !restated && !flow.ADDS.test(t)) return askPrevious(org, conv, all, d, lines, lang, flow.detailsIn(t, all.flatMap((x) => [x.name, x.nameBn])));
  if (placed) conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: d.version, items: [], status: "collecting" };
  const names = all.flatMap((x) => [x.name, x.nameBn]);
  let draft = updateDraft(conv, settings, all, { items: merged, ...flow.detailsIn(t, names) });
  delete draft.pendingQty;
  history = history || (await customerHistory(org, conv));
  if (history.known &&(!draft.name || !draft.phone || !draft.address)) {
    const k = history.known;
    draft = updateDraft(conv, settings, all, { name: draft.name || k.name, phone: draft.phone || k.phone, address: draft.address || k.address, district: draft.district || k.district });
  }
  conv.lastProductIds = chosen.map((p) => p._id);
  await saveCart(org, conv, draft);
  const regulated = await taxonomy.orderBlocks(org, draft.items.map((i) => i.productId), draft.phone || "").catch(() => []);
  if (regulated.length) { await handToHuman(org, conv, `Regulated product: ${regulated.map((r) => r.name).join(", ")}`, settings.ai.handoffMessage); return true; }
  if (unclear.length) return askUnclear(org, conv, draft, unclear, lang, true);
  return askNext(org, conv, settings, all, draft, lang, { started: true });
}
// "How many …?" (Order AI spec section 3): the product waits in draft.pendingHowMany; orderTurn reads the number
const HOW_MANY = { bn: (n) => `কয়টা ${n} লাগবে? সংখ্যাটা লিখুন (যেমন ২ বা ১০)।`, banglish: (n) => `Koyta ${n} lagbe? Sonkhata likhun (jemon 2 ba 10).`, en: (n) => `How many ${n} would you like? Please write the number (for example 2 or 10).` };
async function askHowMany(org, conv, d, p, line, lang, add) {
  conv.draft = { items: [], ...d, status: "collecting", pendingHowMany: { productId: p._id, variantId: line.variantId || null, add, at: new Date() } };
  conv.markModified("draft");
  conv.lastProductIds = [p._id];
  await sendOrderText(org, conv, (HOW_MANY[lang] || HOW_MANY.bn)(p.name), { intent: "ask_quantity" });
  return true;
}
// "Which one do you mean by …?" under the lines already in the order. The answer (a number or a name) is read by pickTurn.
async function askUnclear(org, conv, d, unclear, lang, add) {
  const u = unclear.find((x) => x.options.length) || unclear[0];
  conv.draft = { items: [], ...d, status: "collecting", pendingPick: u.options.length ? { options: u.options.map((p) => p._id), qty: u.qty, add } : undefined };
  if (!conv.draft.pendingPick) delete conv.draft.pendingPick;
  conv.markModified("draft");
  const texts = unclear.filter((x) => x === u || !x.options.length).map((x) => flow.unclearItemText(x, lang));
  await sendOrderText(org, conv, [flow.itemsText(conv.draft, lang), ...texts].filter(Boolean).join("\n\n"), { intent: "order" });
  return true;
}
// The answer to it: that product joins the order with the quantity said before. Any other message and the question lapses.
async function pickTurn(org, settings, conv, t, d) {
  const { pendingPick, ...rest } = d;
  conv.draft = rest; conv.markModified("draft");
  if (!t || t.length > 120 || flow.cancelsDraft(t)) return false;
  const all = (await catalogue.onSale(org)).map(flow.plain);
  const options = pendingPick.options.map((id) => all.find((p) => p._id === String(id)));
  const digit = t.match(/^\s*([1-5১-৫])\s*[.)]?\s*$/);
  const p = digit ? options["12345১২৩৪৫".indexOf(digit[1]) % 5] : productInPart(options.filter(Boolean), t) || (/[?？]/.test(t) || PRICE_ASK.test(t) ? null : productByCode(all, t) || PM.exact(t, all));
  if (!p) return false;
  const lang = flow.chatLanguage(conv, t, writtenIn);
  const line = { productId: p._id, variantId: p.variants.length === 1 ? p.variants[0]._id : null, qty: (!digit && qtyFor(t, p).qty) || pendingPick.qty };
  const items = rest.items || [];
  if (items.length && !pendingPick.add) return askPrevious(org, conv, all, rest, [line], lang);
  const draft = updateDraft(conv, settings, all, { items: [...items.map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })), line] });
  conv.lastProductIds = [p._id];
  await saveCart(org, conv, draft);
  const regulated = await taxonomy.orderBlocks(org, draft.items.map((i) => i.productId), draft.phone || "").catch(() => []);
  if (regulated.length) { await handToHuman(org, conv, `Regulated product: ${regulated.map((r) => r.name).join(", ")}`, settings.ai.handoffMessage); return true; }
  return askNext(org, conv, settings, all, draft, lang, { started: true });
}

const PRICE_ASK = /\b(?:price|prices|dam|daam|koto|how much|cost|rate)\b|দাম|কত/i;
// The question of the guard: both orders line by line, and three buttons. The new items wait in draft.pendingNew (not in
// draft.items, so the sidebar, the cart and the quote still show only the order that is really open).
async function askPrevious(org, conv, all, d, lines, lang, details = {}) {
  const shown = (list) => list.map((l) => draftLine(all, l) || l).filter((l) => l && l.name);
  conv.draft = { ...d, status: "collecting", pendingNew: { items: lines.map((l) => ({ productId: l.productId, variantId: l.variantId || null, qty: l.qty })), details, at: new Date() } };
  conv.markModified("draft");
  messenger.addMessage(conv, "system", `Customer asked for another product while an order is open (${flow.itemsShort(d)}): asked previous / new / both`);
  await sendOrderText(org, conv, flow.previousOrderText(d.items, shown(lines), lang), { intent: "order" }, flow.PREVIOUS_BUTTONS[lang] || flow.PREVIOUS_BUTTONS.bn);
  return true;
}
// Their choice: "new" = the old draft is gone completely (items, cart, quote) and the new items are the order; "previous"
// = the new items are dropped; "combine" = both, the same product's quantities added up
async function choosePrevious(org, settings, conv, d, pick, lang) {
  const all = (await catalogue.onSale(org)).map(flow.plain);
  const { pendingNew, ...rest } = d;
  const old = (d.items || []).map((i) => ({ productId: String(i.productId), variantId: i.variantId || null, qty: i.qty }));
  const add = pendingNew.items.map((i) => ({ ...i, productId: String(i.productId) }));
  let items;
  if (pick === "new") {
    messenger.addMessage(conv, "system", `Previous unconfirmed order discarded by the customer (${flow.itemsShort(d)}); new order started`);
    await Cart.updateMany({ organizationId: org, conversationId: conv._id, status: "open" }, { status: "cancelled", lastActiveAt: new Date() }).catch(() => {});
    conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, urgency: d.urgency, version: (d.version || 0) + 1, items: [], status: "collecting" };
    items = add;
  } else if (pick === "combine") {
    conv.draft = { ...rest, items: [], status: "collecting" };
    items = old.map((i) => ({ ...i }));
    for (const n of add) {
      const same = items.find((i) => i.productId === n.productId && String(i.variantId || "") === String(n.variantId || ""));
      if (same) same.qty += n.qty; else items.push(n);
    }
  } else {
    // Order AI spec section 5: the earlier order first; the new items are kept aside, offered when it is placed
    conv.draft = { ...rest, status: "collecting", waiting: add };
    orderAi.keepAside(conv, add);
    messenger.addMessage(conv, "system", `The customer finishes the previous order first; kept aside for later: ${add.map((i) => `${i.qty} × ${(all.find((p) => p._id === i.productId) || {}).name || i.productId}`).join(", ")}`);
    items = old;
  }
  conv.markModified("draft");
  const draft = updateDraft(conv, settings, all, { items, ...(pick === "previous" ? {} : pendingNew.details || {}) });
  delete draft.pendingNew;
  if (pick !== "previous") conv.lastProductIds = add.map((i) => i.productId);
  await saveCart(org, conv, draft);
  return askNext(org, conv, settings, all, draft, lang, { started: true });
}
// "What am I ordering now?": the open order line by line with the quote, from rules
async function currentOrderAnswer(org, settings, conv, d, lang) {
  const all = d.pendingNew?.items?.length ? (await catalogue.onSale(org)).map(flow.plain) : [];
  const text = d.pendingNew?.items?.length
    ? flow.previousOrderText(d.items, d.pendingNew.items.map((l) => draftLine(all, l)).filter(Boolean), lang)
    : flow.currentOrderText(d, draftTotal(d), (d.items || []).length ? draftMissing(d) : [], lang, settings.zones);
  gateway.ruleAnswer(org, "support.reply");
  const buttons = d.pendingNew?.items?.length ? flow.PREVIOUS_BUTTONS[lang] || flow.PREVIOUS_BUTTONS.bn : d.status === "awaiting_confirm" ? BUTTONS : [];
  const m = await messenger.reply(org, conv, "ai", text, buttons);
  if (m) m.meta = { via: "rules", intent: "order_status", confidence: 100 };
  conv.slaDueAt = null;
  return true;
}

// The order being put together is dropped: the items go, the customer's details stay (for a next order), its cart is
// closed so no "you left something in your cart" message follows, and the inbox sidebar shows no order any more
async function dropDraft(org, conv, d) {
  conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: (d.version || 0) + 1, items: [], status: "collecting" };
  conv.markModified("draft");
  messenger.addMessage(conv, "system", `Order draft cancelled by the customer (${flow.itemsShort(d)})`);
  await Cart.updateMany({ organizationId: org, conversationId: conv._id, status: "open" }, { status: "cancelled", lastActiveAt: new Date() });
}

// A message while an order is being put together (collecting, or waiting for Confirm). Returns true when it answered.
//   - "cancel" / "bad din" / "order ta lagbe na" -> the draft is dropped; "notun kore order korbo" / "batil, KS 25 2 ta
//     nibo" -> dropped, and the new order starts at once
//   - waiting for Confirm and "Ami 10 ta KS 32 Kitchen Scale order korte chai" -> the order by rules (that item instead)
//   - a question about products, a category, a price or stock ("R o kiki product ase? Gaming product ase ki na?") -> the
//     answer from the database first, then ONE line about the open order (never the whole summary card again)
// Anything else goes on as before (the details they send, a question the rules can't answer: the model).
// "delivery charge koto?": the shop's own delivery fees (Settings → zones), never a model's guess. With an open order whose
// zone is known, that zone's fee is said too. Delivery TIME questions stay with the approved facts / the model.
const ASK_FEE = /\b(?:delivery|shipping|courier)\s*(?:charge|fee|cost|khoroch|koto)|\bcharge\s*koto|ডেলিভারি\s*(?:চার্জ|খরচ|ফি)|চার্জ\s*কত/i;
function deliveryFeeAnswer(settings, words, d = null) {
  const t = String(words || "").trim();
  if (!t || t.length > 80 || !ASK_FEE.test(t) || /kobe|koto ?din|koy ?din|kotodin|কবে|কত দিন|কয় দিন|how long|when/i.test(t)) return null;
  const lang = writtenIn(t), zones = settings.zones?.length ? settings.zones : DEFAULT_ZONES;
  const all = flow.feeLine(zones, lang);
  const mine = d?.zone?.name && (d.items || []).length ? flow.feeLine(zones, lang, d.zone).replace(/^[^:]+:\s*/, "") : "";
  const yours = mine ? `\n${{ en: `For your order: ${mine}`, banglish: `Apnar order e: ${mine}`, bn: `আপনার অর্ডারে: ${mine}` }[lang]}` : "";
  return { text: `${all}${yours}`, intent: "delivery_fee" };
}
async function draftTurn(org, settings, conv, words, d, adFresh) {
  const t = String(words || "").trim();
  if (!t) return false;
  const lang = flow.chatLanguage(conv, t, writtenIn);
  if (d.pendingPick) { if (await pickTurn(org, settings, conv, t, d)) return true; d = conv.draft; }
  // the answer to "previous order, new order, or both?" (PREVIOUS_ORDER_GUARD); anything else and the question lapses
  if (d.pendingNew?.items?.length) {
    const pick = flow.previousChoice(t);
    if (pick) return choosePrevious(org, settings, conv, d, pick, lang);
    // Order AI spec section 5: an unclear reply ("hmm", "ok") is asked again; unclear twice -> a person takes over.
    // Anything else (a question, an order, details) lets the question lapse as before.
    const unclear = t.length <= 30 && !/[?？]/.test(t) && !flow.asksCurrentOrder(t) && !flow.wantsToOrder(t) && flow.quantityIn(t) === null && !flow.detailsIn(t).phone && !flow.cancelsDraft(t);
    if (unclear) {
      const tries = (d.pendingNew.unclear || 0) + 1;
      if (tries >= 2) { conv.draft = { ...d, pendingNew: { ...d.pendingNew, unclear: tries } }; conv.markModified("draft"); return handToHuman(org, conv, "The customer's answer to 'previous order or new order?' was unclear twice", settings.ai.handoffMessage); }
      conv.draft = { ...d, pendingNew: { ...d.pendingNew, unclear: tries } }; conv.markModified("draft");
      const all = (await catalogue.onSale(org)).map(flow.plain);
      await sendOrderText(org, conv, flow.previousOrderText(d.items, d.pendingNew.items.map((l) => draftLine(all, l)).filter(Boolean), lang), { intent: "order" }, flow.PREVIOUS_BUTTONS[lang] || flow.PREVIOUS_BUTTONS.bn);
      return true;
    }
    if (!flow.asksCurrentOrder(t)) { const { pendingNew, ...rest } = d; conv.draft = rest; conv.markModified("draft"); d = rest; }
  }
  if (flow.asksCurrentOrder(t)) return currentOrderAnswer(org, settings, conv, d, lang);
  // "KS 59 বাদ দেন" / "KS 59 bad din" with more in the cart: only that line goes, not the whole order (spec v3 E17)
  if ((d.items || []).length > 1 && /বাদ|\bbaa?d d|\bremove\b|\bdelete\b|lagbe na|লাগবে না|chai na|চাই না/i.test(t)) {
    const inCart = namedProducts((await catalogue.onSale(org)).map(flow.plain), normalizeText(t)).filter((p) => d.items.some((i) => String(i.productId) === p._id));
    if (inCart.length && inCart.length < d.items.length && (await orderTurn(org, settings, conv, t, d, null))) return true;
  }
  if (flow.cancelsDraft(t)) {
    const again = flow.restarts(t) || flow.wantsToOrder(flow.afterCancel(t));
    await dropDraft(org, conv, d);
    await sendOrderText(org, conv, flow.cancelledText(d, lang, again), { intent: "cancel" });
    if (again) {
      const rest = flow.afterCancel(t);
      if (!(await orderTurn(org, settings, conv, flow.wantsToOrder(rest) ? rest : `${rest} order`, conv.draft, null))) await sendOrderText(org, conv, flow.whichProductText((await catalogue.onSale(org)).map(flow.plain), lang, null, []), { intent: "order" });
    }
    return true;
  }
  // a new order while one waits for Confirm: the rules take it (that product instead, or the same one again)
  if (d.status === "awaiting_confirm" && !adFresh && (flow.wantsToOrder(t) || flow.quantityIn(t) !== null || flow.BOTH.test(t)) && !flow.detailsIn(t).phone && (await orderTurn(org, settings, conv, t, d, null))) return true;
  // the details for the order ("Amar nam …, phone 017…, thikana: …"): kept by rules, then what comes next. The model took
  // 18 s for this and then asked the open option again without a word about the details.
  if (d.status === "collecting" && !/[?？]/.test(t) && !flow.wantsToOrder(t)) {
    const all = (await catalogue.onSale(org)).map(flow.plain);
    const got = flow.detailsIn(t, all.flatMap((x) => [x.name, x.nameBn]));
    if (got.phone || (got.name && got.address)) {
      const draft = updateDraft(conv, settings, all, got);
      await saveCart(org, conv, draft);
      return askNext(org, conv, settings, all, draft, lang, { got: true });
    }
  }
  // an order, a quantity, details or a yes/no: not a question for the rules below
  if (flow.wantsToOrder(t) || flow.quantityIn(t) !== null || /^\s*[\d০-৯]{1,3}\s*$/.test(t) || flow.detailsIn(t).phone) return false;
  const q = deliveryFeeAnswer(settings, t, d) || (await detailsAnswer(org, conv, t)) || (await priceListAnswer(org, conv, t)) || (await mainCategoryAnswer(org, t)) || (await catalogAnswer(org, t)) || (await directAnswer(org, settings, t, { items: [] }));
  if (!q || q.partial) return false;
  // a product question that also asks about delivery / payment / returns: the model answers the whole of it
  if (q.named && FAQ_TOPICS.some((x) => x.topic !== "products" && x.ask.test(t))) return false;
  gateway.ruleAnswer(org, "support.reply");
  // a question about ONE other product ("IH 21 er dam koto?" while the IH 60 waits for Confirm): that is what they want
  // now, the old cart is put aside and its summary is not repeated under the answer
  const named = namedProducts((await catalogue.onSale(org)).map(flow.plain), normalizeText(t));
  if (named.length === 1 && (await switchProduct(org, conv, named[0], "question"))) {
    conv.lastProductIds = [String(named[0]._id)];
    const m = await messenger.reply(org, conv, "ai", q.text);
    m.meta = { via: "database", intent: q.intent, confidence: 100 };
    conv.slaDueAt = null;
    return true;
  }
  const pending = flow.pendingText(d, draftMissing(d), lang);
  const m = await messenger.reply(org, conv, "ai", pending ? `${q.text}\n\n${pending}` : q.text, d.status === "awaiting_confirm" ? BUTTONS : []);
  m.meta = { via: "database", intent: q.intent, confidence: 100 };
  conv.slaDueAt = null;
  return true;
}

// Main entry: the customer's message is already added to conv.messages. Caller saves conv.
// options = { images: [photo links / data URLs] } when the customer sent photos
async function handleCustomerMessage(org, conv, text, options = {}) {
  return runTenant(org, async () => {
    // A new person becomes a customer/lead (about five database writes) while the answer is made, not before it: the
    // first message of a chat answered 0.3-0.7 s later only because of this. It is done before the caller saves the chat.
    const lead = options.attempt ? null : leads.fromConversation(org, conv).catch((e) => console.warn("lead:", e.message));
    try { return await handleInShop(org, conv, text, { ...options, lead }); } finally { await lead; }
  });
}
// An unfinished cart from more than 3 days ago is put aside when the customer writes again: an old "yes" must not place
// it (prices and stock change) and its items must not steer a new question. Name, phone and address stay; a note in the
// chat keeps what was in it, so a person (or the customer) can pick it up again.
const OLD_CART_MS = 3 * 86400e3;
const openCart = (conv) => !!conv?.draft && ["collecting", "awaiting_confirm"].includes(conv.draft.status) && (conv.draft.items || []).length > 0;
// The unconfirmed cart is put aside: a note in the chat keeps what was in it, the items go, name / phone / address stay
function setCartAside(conv, note) {
  const d = conv.draft;
  const what = d.items.map((i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""} × ${i.qty}`).join(", ");
  messenger.addMessage(conv, "system", `${note}: ${what}`.slice(0, 500));
  conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: (d.version || 0) + 1, items: [], status: "collecting" };
  conv.markModified?.("draft");
  return true;
}
function putAsideOldCart(conv, now = Date.now()) {
  if (!openCart(conv)) return false;
  if (!conv.lastCustomerAt || now - new Date(conv.lastCustomerAt) < OLD_CART_MS) return false;
  return setCartAside(conv, `🕓 Unfinished cart from ${new Date(conv.lastCustomerAt).toISOString().slice(0, 10)} put aside after 3 days`);
}
// The customer moved on to ANOTHER product (a photo of it, or a question about it) while a cart waits: that product is
// what they want now. The old cart is put aside, so its summary card is never sent again for "And this one?" (an IH 60
// card came back for a photo of the IH 21). An order word keeps the cart ("IH 21 o nibo"): the order rules add to it.
async function switchProduct(org, conv, product, how) {
  if (!product || !openCart(conv) || conv.draft.items.some((i) => String(i.productId) === String(product._id))) return false;
  setCartAside(conv, `🛒 Customer asked about another product (${product.name}, ${how}); unconfirmed cart put aside`);
  await Cart.updateMany({ organizationId: org, conversationId: conv._id, status: "open" }, { status: "cancelled", lastActiveAt: new Date() }).catch(() => {});
  return true;
}
async function handleInShop(org, conv, text, { images = [], captions = [], audios = [], shared = [], attempt = 0, lead = null } = {}) {
  const settings = await aiSettings(org);
  if (!attempt) { // a retry (see retryLater) answers the same message again: it was counted the first time
    putAsideOldCart(conv);
    conv.language = V.detectLanguage(text) === "en" && /[\u0980-\u09FF]/.test(conv.lastMessage || "") ? conv.language || "bn" : V.detectLanguage(text);
    conv.lastCustomerAt = new Date();
    conv.unread = (conv.unread || 0) + 1;
  }
  if (conv.status === "closed") conv.status = "open";
  // Intent Spec v3: what the message is, by rules (no model, no tokens: works when the paid model is limited or off)
  const spec = intentSpec.classify(ATTACHMENT_ONLY.test(String(text || "").trim()) ? "" : String(text || ""), { channel: "inbox" });
  const lane = intentSpec.decide(spec);
  if (require("./crm").OPT_OUT.test(String(text || "").trim()) || lane === "opt_out") {
    await lead; // the consent belongs to the customer record
    const address = conv.channel === "WhatsApp" ? conv.psid.replace(/^wa_/, "+") : conv.draft?.phone || conv.psid;
    await require("./crm").setConsent(org, { customerId: conv.customerId, address, channel: "all", granted: false, source: conv.channel, basis: "customer wrote stop" });
    return messenger.reply(org, conv, "ai", "ঠিক আছে, আপনাকে আর প্রচারণামূলক মেসেজ পাঠানো হবে না। অর্ডার বা প্রশ্ন থাকলে লিখতে পারেন 🙏");
  }
  if (!settings.ai.enabled || conv.aiPaused || settings.blocked) return support.watchUnanswered(org, conv); // blocked = suspended / plan ended

  // A placed order keeps its items in conv.draft for the record, but nothing is in progress any more: its items counted as
  // "an order in progress", so "kiki product ase?" skipped every rule answer and the model re-sent the old summary card
  // (three times, in a real chat). Only a draft that is still collecting or waiting for Confirm is an order in progress.
  const kept = conv.draft || { items: [], status: "collecting" };
  let d = kept.status === "placed" ? { ...kept, items: [] } : kept;
  const plain = String(text || "").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim(); // drop emoji and dots
  let ownWords = ATTACHMENT_ONLY.test(String(text || "").trim()) ? "" : String(text || ""); // what the customer said (not our note about an attachment)
  // "ajkei lagbe, khub urgent": the draft keeps the ask; waiting for Confirm, the card comes again with the surcharge line
  const urgentNow = noteUrgency(conv, settings, ownWords);
  if (urgentNow) {
    d = conv.draft;
    // an order already in the chat: the offer now (askNext asks it before anything else); with no order yet the offer
    // comes after the order rules have read the items
    if ((d.items || []).length && !flow.detailsIn(ownWords).phone && flow.quantityIn(ownWords) === null && !orderAi.read(ownWords, (await catalogue.onSale(org)).map(flow.plain)).lines.length) {
      return askNext(org, conv, settings, (await catalogue.onSale(org)).map(flow.plain), d, flow.chatLanguage(conv, ownWords, writtenIn), { review: true });
    }
  }

  // A bKash / Nagad / Rocket TrxID ("bKash TrxID 9JK3ABCD1E, 1500 tk pathiyechi"): format, used before, amount (payments.js)
  const trx = ownWords.trim() ? require("./payments").parseTrxClaim(ownWords) : null;
  if (trx && (await trxTurn(org, conv, trx, d, flow.chatLanguage(conv, ownWords, writtenIn)))) return;
  // "আগেরটা আবার দেন" / "reorder my last order": the last order again at today's price and stock (reorder.js)
  if (ownWords.trim() && !d.pendingNew && !d.pendingPick && reorder.asksReorder(ownWords) && (await reorderTurn(org, settings, conv, ownWords, d))) return;
  // "stock e ashle janaben" / "notify me" (or "ha" after the offer) about a product with nothing left: its waitlist
  if (ownWords.trim() && !(d.items || []).length && restock.wantsNotify(ownWords, [...(conv.messages || [])].reverse().find((m) => m.from === "ai")?.text)) {
    const p = await restock.outOfStockProduct(org, conv);
    if (p) {
      const r = await restock.join(org, { product: p, conv });
      messenger.addMessage(conv, "system", `🔔 ${r.already ? "Already waiting" : "Added to the back-in-stock list"}: ${p.name}`);
      gateway.ruleAnswer(org, "support.reply");
      const m = await messenger.reply(org, conv, "ai", restock.joinedText(p.name, flow.chatLanguage(conv, ownWords, writtenIn), r.already));
      if (m) m.meta = { via: "rules", intent: "notify_me", confidence: 100 };
      conv.slaDueAt = null;
      return;
    }
  }
  // the reminder's buttons (cartRecovery.js) on an order still missing details: what is missing is asked
  if (d.status === "collecting" && (d.items || []).length && !d.pendingNew && !d.pendingPick && [BUTTONS[0], "✅ Confirm", "✏️ Modify"].includes(String(text || "").trim())) {
    const lang = flow.chatLanguage(conv, ownWords, writtenIn);
    if (String(text).includes("Modify")) return messenger.reply(org, conv, "ai", { bn: "অবশ্যই! কী পরিবর্তন করতে চান? পণ্য, সাইজ, পরিমাণ, নাম, ফোন নাকি ঠিকানা?", banglish: "Obosshoi! Ki change korte chan? Product, size, poriman, nam, phone naki thikana?", en: "Of course! What would you like to change? Product, size, quantity, name, phone or address?" }[lang] || "অবশ্যই! কী পরিবর্তন করতে চান?");
    return askNext(org, conv, settings, (await catalogue.onSale(org)).map(flow.plain), d, lang, { remind: true });
  }
  // the answer to the fast-delivery offer: "ji" / "⚡ Fast delivery" = express with the charge, "no" / "Standard" = standard
  if (d.urgency?.offered && d.urgency.shownAt && !d.urgency.asked && !d.urgency.declined && plain.length <= 40) {
    const lang = flow.chatLanguage(conv, ownWords, writtenIn);
    const t = String(text || "").trim();
    if (Object.values(EXPRESS_BUTTONS).some((b) => b[0] === t) || EXPRESS_YES.test(plain)) return expressTurn(org, settings, conv, d, true, lang);
    if (Object.values(EXPRESS_BUTTONS).some((b) => b[1] === t) || EXPRESS_NO.test(plain)) return expressTurn(org, settings, conv, d, false, lang);
  }
  if (d.status === "awaiting_confirm" && (CONFIRM_WORDS.test(plain) || text === BUTTONS[0])) return confirmOrder(org, conv, settings);
  if (d.status === "awaiting_confirm" && (CHANGE_WORDS.test(plain) || text === BUTTONS[1])) {
    conv.draft = { ...d, status: "collecting" }; conv.markModified("draft");
    return messenger.reply(org, conv, "ai", "অবশ্যই! কী পরিবর্তন করতে চান? পণ্য, সাইজ, পরিমাণ, নাম, ফোন নাকি ঠিকানা?");
  }
  // A like (👍) or sticker: nothing to answer, except while an order waits for Confirm (the AI decides if it means yes)
  if (/^\[sticker\]$/i.test(String(text || "").trim()) && d.status !== "awaiting_confirm") return;
  // A photo WITH words: Messenger sends "And this one?" and the pasted picture as two events a moment apart, and
  // routes/webhooks.js joins them into this one turn. The picture says which product: it is matched first, and its answer
  // (name, live price, stock) answers "And this one?" / "eta koto?" / "price please". Words that order ("2 ta nibo") go
  // on to the order rules, now about that product.
  if (images.length && !audios.length && ownWords.trim()) {
    const seen = await photoTurn(org, conv, images[0]).catch((e) => { console.warn("photo:", e.message); return null; });
    if (seen?.handled && !flow.wantsToOrder(ownWords) && flow.quantityIn(ownWords) === null) return;
    if (seen?.text) text = `${text}\n${seen.text}`;
    d = conv.draft || d; // a cart put aside for the photo's product
  }
  // A photo: services/imageMatch.js tells which of our products it shows (printed code / name, the picture itself), then
  // the database answers (photoTurn). A photo of writing goes to the AI as text.
  // A shared post / reel / story, a sticker or a voice message: see attachmentText() above.
  if (ATTACHMENT_ONLY.test(String(text || "").trim())) {
    // A voice message: turned into text, then answered like a typed message (the chat shows "🎤 what they said")
    const names = audios.length ? (await Product.find({ organizationId: org, archived: { $ne: true } }).select("name").limit(40).lean()).map((p) => p.name).join(", ") : "";
    const heard = audios.length ? await voice.transcribe(audios[0], names).catch((e) => { console.warn("voice:", e.message); return null; }) : null;
    // a photo: which of our products it shows, answered from the database (photoTurn); a photo of writing (a name,
    // an address) or one a vision model described goes on to the AI as text
    const seen = !heard && images.length ? await photoTurn(org, conv, images[0]).catch((e) => { console.warn("photo:", e.message); return { text: "[Customer sent a photo that could not be opened. Do NOT ask them to send it again. Say you got it and ask for the product name or code, or what they want to know]" }; }) : null;
    if (heard) {
      const said = [...conv.messages].reverse().find((m) => m.from === "customer");
      if (said) said.text = `🎤 ${heard}`;
      conv.lastMessage = `🎤 ${heard}`.slice(0, 200);
      text = ownWords = heard;
    } else if (seen?.handled) {
      return;
    } else if (seen?.text) {
      text = seen.text;
    } else {
      const post = await sharedPost(org, conv, shared, captions).catch((e) => { console.warn("shared post:", e.message); return null; });
      if (post?.products?.length) conv.lastProductIds = post.products.map((p) => p._id);
      text = attachmentText(String(text).trim(), post?.caption ? [post.caption] : captions, post?.products || []);
    }
  }
  if (V.INJECTION_SIGNS.test(text)) { messenger.addMessage(conv, "system", "⚠️ This message tries to change the AI's rules. It was treated as plain text."); }
  // "apni ki robot?" / "are you human?": always the truth, at once (the model once wrote "No, I'm not a robot"). Before the
  // hand-off words, so "are you human?" is a question about the assistant, not a request for a person.
  if (ASK_IDENTITY.test(ownWords)) {
    gateway.ruleAnswer(org, "support.reply");
    const m = await messenger.reply(org, conv, "ai", IDENTITY_TEXT[writtenIn(ownWords)]);
    m.meta = { via: "rules", intent: "identity", confidence: 100 };
    conv.slaDueAt = null;
    return;
  }
  if (HUMAN_WORDS.test(text) && !POLICY_QUESTION(text)) return handToHuman(org, conv, `Customer said: "${text.slice(0, 80)}"`, settings.ai.handoffMessage);
  // The lanes the spec decides without a model (§8 mandatory hand-off, R5, §15 out of scope): a legal threat or a health /
  // safety problem goes to a person as urgent; a refund, a double charge, a wrong / damaged item to a person; an "OTP" call
  // gets the safety warning; "today's match score?" a polite redirect. A policy QUESTION ("refund policy ki?") is answered.
  if (lane && ownWords.trim() && !POLICY_QUESTION(ownWords)) {
    const lang = flow.chatLanguage(conv, ownWords, writtenIn);
    const own = (key) => intentSpec.LANE_TEXT[key][lang] || intentSpec.LANE_TEXT[key].bn;
    const why = `${spec.intents.map((i) => i.id).join(" + ")}${spec.sentiment !== "neutral" ? ` (${spec.sentiment})` : ""}: "${ownWords.slice(0, 80)}"`;
    if (lane === "handoff_urgent") { conv.priority = "urgent"; return handToHuman(org, conv, `URGENT ${why}`, settings.ai.handoffMessage || own("handoff_urgent")); }
    if (lane === "handoff") return handToHuman(org, conv, why, settings.ai.handoffMessage || own("handoff"));
    if (lane === "safety") { messenger.addMessage(conv, "system", "⚠️ Possible OTP / PIN scam reported by the customer."); return handToHuman(org, conv, `Security ${why}`, own("safety")); }
    if (lane === "out_of_scope" && !(d.items || []).length) {
      gateway.ruleAnswer(org, "support.reply");
      const m = await messenger.reply(org, conv, "ai", own("out_of_scope"));
      m.meta = { via: "rules", intent: "out_of_scope", confidence: 90 };
      conv.slaDueAt = null;
      return;
    }
  }
  // The customer came from an ad (in the last day): find the product it shows, so "Price?" gets a real answer
  const ad = conv.adContext;
  const adFresh = ad && !ad.used && Date.now() - new Date(ad.at).getTime() < 24 * 3600e3;
  // An order being put together (collecting, or waiting for Confirm): the customer's own question comes first
  if ((d.items || []).length && ["collecting", "awaiting_confirm"].includes(d.status) && (await draftTurn(org, settings, conv, ownWords, d, adFresh))) return;
  // Only a greeting ("hi", "Assalamu Alaikum", "হাই"): answered at once, without a model (a shop's own quick answer wins)
  if (!adFresh && d.status !== "awaiting_confirm" && isGreeting(ownWords) && !(await support.cannedAnswer(org, ownWords))) {
    gateway.ruleAnswer(org, "support.reply");
    const intro = !conv.messages.some((m) => m.from === "ai" || m.from === "agent") && settings.ai.introOn !== false;
    const example = intro ? await shortCache.memo("example", org, 60000, () => Product.findOne({ organizationId: org, archived: { $ne: true } }).select("name").sort({ updatedAt: -1 }).lean()) : null;
    const lang = greetingLanguage(ownWords);
    let introLine = intro ? fillIntro(introText(settings.ai, lang, SALAM.test(ownWords)), settings.name, example?.name) : "";
    if (intro && smallTalk(ownWords)) introLine = introLine.replace(/^([^!।.]*[!।.])\s*/, (all, a) => `${a} ${WELL[lang] || WELL.en}`);
    const m = await messenger.reply(org, conv, "ai", intro ? introLine : greetingReply(ownWords));
    m.meta = { via: "greeting", intent: "greeting", confidence: 100 };
    conv.slaDueAt = null;
    return;
  }
  if (adFresh) {
    const fromAd = await productFromAd(org, conv, ad).catch((e) => { console.warn("ad:", e.message); return { products: [] }; });
    conv.adContext = { ...ad, used: true }; conv.markModified?.("adContext");
    if (fromAd.products.length) conv.lastProductIds = fromAd.products.map((p) => p._id);
    text = `${text}\n[The customer came from your ad${ad.title ? ` "${ad.title}"` : ""}${fromAd.caption ? ` (ad text: "${fromAd.caption.slice(0, 300)}")` : ""}. ${fromAd.products.length ? `It shows our product${fromAd.products.length > 1 ? "s" : ""}: ${fromAd.products.map((p) => `${p.name} (productId ${p._id})`).join(", ")}. Answer about ${fromAd.products.length > 1 ? "them" : "it"} directly (price, stock), don't ask which product` : "If you can't tell which product the ad shows, ask politely which one they liked"}]`;
  }
  // Rules first (FR-COM-AR-01): an approved quick answer, then price / stock straight from the database
  if (d.status !== "awaiting_confirm") {
    const canned = await support.cannedAnswer(org, ownWords);
    if (canned) { gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", canned.answer); m.meta = { via: "quick answer", id: canned._id }; return; }
    if (flow.asksCurrentOrder(ownWords)) return currentOrderAnswer(org, settings, conv, d, flow.chatLanguage(conv, ownWords, writtenIn));
    // "10 ta order korbo" / "Medical Face Shield nibo": the order by rules (which product, price × quantity, details)
    if (!adFresh && (await orderTurn(org, settings, conv, ownWords, d, null))) return;
    const empty = !(d.items || []).length;
    if (empty && (await photoAnswer(org, conv, ownWords))) return;
    const direct = (await detailsAnswer(org, conv, ownWords)) || (empty && (await priceListAnswer(org, conv, ownWords))) || (empty && (await mainCategoryAnswer(org, ownWords))) || (await directAnswer(org, settings, ownWords, d)) || (empty && (await catalogAnswer(org, ownWords))) || (await suggestAnswer(org, conv, ownWords, d)) || (await objectionAnswer(org, settings, conv, ownWords, d));
    // "Queen Abaya er size ki ki ache ar Dhaka er baire delivery charge koto?": the product part from the database, the
    // delivery / payment / returns part from the shop's approved fact. No fact for that part: the model answers it all.
    if (direct?.named && FAQ_TOPICS.some((x) => x.topic !== "products" && x.ask.test(ownWords))) {
      const rest = direct.named.reduce((s, n) => s.split(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join(" "), ownWords);
      const faq = await faqAnswer(org, rest.replace(/\b(size|saiz|colou?r|stock)\b|সাইজ|কালার|স্টক/gi, " "), { only: ["delivery", "payment", "returns"] });
      if (faq) direct.text = `${direct.text}\n\n${faq.text}`;
      else direct.partial = true;
    }
    if (direct?.partial) { /* half an answer is no answer: the model answers the whole question */ }
    else if (direct) {
      // one soft cross-sell line after a single product's answer (a combo with it, or what others bought with it): R13
      const extra = direct.productId ? await recommend.crossSell(org, { productId: direct.productId, conv, lang: flow.chatLanguage(conv, ownWords, writtenIn), busy: !!(d.items || []).length }).catch(() => null) : null;
      if (extra) { direct.text = `${direct.text}\n\n${extra.text}`; conv.crossSold = [...(conv.crossSold || []), String(direct.productId)]; messenger.addMessage(conv, "system", `💡 Cross-sell (${extra.kind}) added`); }
      gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", direct.text); m.meta = { via: "database", intent: direct.intent, confidence: 100 }; if (direct.productId) conv.lastProductIds = [direct.productId]; else if (direct.productIds) conv.lastProductIds = direct.productIds; if (direct.photo) await sendProductPhotos(org, conv, [direct.photo], { reply: "" }, "chobi", { items: [] }); return; }
    // A usual question (delivery, payment, exchange, size) that an approved fact answers fully: the shop's own words
    const faq = !adFresh && !(d.items || []).length ? await faqAnswer(org, ownWords) : null;
    if (faq) {
      gateway.ruleAnswer(org, "support.reply");
      const m = await messenger.reply(org, conv, "ai", faq.text);
      m.meta = { via: "knowledge", intent: "question", confidence: Math.round(faq.score * 100), sources: faq.ids };
      conv.slaDueAt = null;
      return;
    }
    // no approved fact about the delivery fee: the fees of the shop's own delivery zones (never the model's guess)
    const fee = !adFresh ? deliveryFeeAnswer(settings, ownWords, d) : null;
    if (fee) { gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", fee.text); m.meta = { via: "database", intent: fee.intent, confidence: 100 }; conv.slaDueAt = null; return; }
  }
  // Opening hours or the shop's address that no approved fact gives: the model wrote "open daily 9 AM to 6 PM" and "our
  // shop is in Dhaka" from nothing (AI-00: approved data only). Such a question goes to the team, with a polite message.
  if (STORE_ASK.test(ownWords) && !(d.items || []).length) {
    const found = await knowledge.search(org, ownWords, { limit: 8, minScore: 0.3 }).catch(() => null);
    if (!(found?.facts || []).some((f) => STORE_FACT.test(f.text))) return handToHuman(org, conv, "Opening hours / address asked: no approved fact (add it in AI Training)", settings.ai.handoffMessage);
  }
  const cacheKey = canCache(d, ownWords, conv) ? replyKey(org, conv, ownWords) : null;
  if (cacheKey) {
    const known = await gateway.cacheGet(cacheKey);
    // prices and stock may have moved meanwhile: the text is checked against today's facts again
    if (known) {
      const k = await knowledgeFor(org, settings, ownWords, d, conv.lastProductIds, true), found = await knowledge.search(org, ownWords);
      const given = [k.text, ...found.facts.map((f) => f.text)].join("\n");
      if (!groundingProblems(known, given, `${given}\n${ownWords}`).length && !V.parrots(known.reply, V.untrusted(ownWords, "customer message"))) {
        gateway.ruleAnswer(org, "support.reply", "hit");
        const m = await messenger.reply(org, conv, "ai", known.reply);
        m.meta = { via: "cache", intent: known.intent, confidence: known.confidence, sources: known.sources || [] };
        conv.slaDueAt = null;
        return;
      }
    }
  }
  if (settings.ai.viaN8n && d.status !== "awaiting_confirm" && !(d.items || []).length) { // the n8n AI Agent answers (it uses our gateway)
    support.watchUnanswered(org, conv).catch(() => {});
    setImmediate(() => Promise.resolve(runTenant(org, () => emit(org, "message.needs_reply", { conversationId: conv._id }))).catch((e) => console.warn("n8n reply event:", e.message)));
    return;
  }
  if (!aiReady()) {
    if (d.status !== "awaiting_confirm" && !(d.items || []).length && (await answerFromKnowledge(org, conv, ownWords))) return;
    // the model server may only be restarting: try again in a moment, the chat stays with the AI. Switched off on
    // purpose: no waiting, the customer hears at once that the team answers this one (prices, stock, orders and approved
    // answers keep coming from the rules)
    if (aiOff()) return notAnsweredYet(org, conv, text, RETRY_MS.length, "the AI model is switched off", settings);
    return notAnsweredYet(org, conv, text, attempt, "No AI model is running", settings);
  }

  // A first message with a real question gets its answer only. The introduction ("I'm the shop's AI assistant…") is the
  // answer to a first message that is only a greeting (above), never a second message in front of an answer.
  const firstAnswer = !conv.messages.some((m) => m.from === "ai" || m.from === "agent");
  messenger.showTyping(org, conv);
  let result;
  const history = await customerHistory(org, conv);
  try { result = await askAgent(org, settings, conv, text, history, firstAnswer); }
  catch (e) {
    if (d.status !== "awaiting_confirm" && !(d.items || []).length && (await answerFromKnowledge(org, conv, ownWords).catch(() => false))) return;
    // A slow database or model (timeout, busy, unreachable) is no reason to give the chat to a person: try again
    if (isTransient(e)) return notAnsweredYet(org, conv, text, attempt, e.message, settings);
    // the model may not write chat answers on this server yet (AI-BENCH-04) and no approved fact fits: no fault, a person answers
    if (e.code === "AI_NOT_LIVE") return handToHuman(org, conv, "No approved answer, and the AI may not write one yet (benchmark not passed)", settings.ai.handoffMessage);
    return handToHuman(org, conv, `AI error: ${e.message}`, settings.ai.handoffMessage);
  }
  const { answer, products } = result;

  if (d.status === "awaiting_confirm" && answer.intent === "confirm" && !draftMissing(d).length) return confirmOrder(org, conv, settings);

  // A new order after one was already placed starts from an empty item list (customer details are kept)
  const wasWaiting = d.status === "awaiting_confirm";
  if (d.status === "placed") conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: d.version, items: [], status: "collecting" };
  else if (wasWaiting) conv.draft = { ...d, status: "collecting" };
  const before = { ...(conv.draft || {}) }, keptItems = (before.items || []).map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty }));
  // the details the customer wrote count even when the model missed them (a valid phone, a district, "nam: …")
  let draft = updateDraft(conv, settings, products, { ...(answer.draft || {}), ...flow.detailsIn(ownWords, products.flatMap((x) => [x.name, x.nameBn])) });
  // The model may only change the items when the customer asked for something this turn: a product name, a quantity
  // ("10 ta", or only "2" after "koyta?"), or order words. After an order was placed the model re-created it from the chat
  // history for "kiki product ase? Gaming product ase?" (its summary card came three times).
  const asksItems = namedProducts(products.map(flow.plain), normalizeText(ownWords)).length > 0 || flow.wantsToOrder(ownWords) || flow.quantityIn(ownWords) !== null || /^\s*[\d০-৯]{1,3}\s*$/.test(ownWords);
  if (!asksItems) {
    if (keptItems.length) draft = updateDraft(conv, settings, products, { items: keptItems });
    else if ((draft.items || []).length) { draft = { ...draft, items: [] }; conv.draft = draft; conv.markModified("draft"); }
  }
  const gotDetails = flow.CUSTOMER_FIELDS.some((f) => draft[f] && draft[f] !== before[f]);
  // Waiting for Confirm and nothing changed this turn: it stays waiting, the answer gets one line about it (the same
  // summary card is never sent again, unless the customer asks to see it)
  const sameItems = (x) => JSON.stringify((x.items || []).map((i) => [String(i.productId), String(i.variantId || ""), i.qty]));
  const stillWaiting = wasWaiting && sameItems(draft) === sameItems(before) && flow.CUSTOMER_FIELDS.every((f) => (draft[f] || "") === (before[f] || "")) && !flow.wantsReview(ownWords);
  // Returning customer: once they want something, fill in the details from their last order
  if (history.known && draft.items?.length && (!draft.name || !draft.phone || !draft.address)) {
    const k = history.known;
    draft = updateDraft(conv, settings, products, { name: draft.name || k.name, phone: draft.phone || k.phone, address: draft.address || k.address, district: draft.district || k.district });
  }

  await saveCart(org, conv, draft);
  const regulated = await taxonomy.orderBlocks(org, (draft.items || []).map((i) => i.productId), draft.phone || "").catch(() => []);
  if (regulated.length && answer.intent !== "order") return handToHuman(org, conv, `Regulated product: ${regulated.map((r) => r.name).join(", ")}`, settings.ai.handoffMessage);
  const mode = await support.replyMode(org, conv.channel, answer.intent);
  const below = mode.threshold ?? settings.ai.handoffBelow;
  if (mode.mode !== "auto" && answer.intent !== "confirm") { // off: a person answers; suggest: the text waits in the inbox
    if (mode.mode === "suggest") { conv.suggestion = { text: answer.reply, intent: answer.intent, confidence: answer.confidence, at: new Date() }; conv.markModified("suggestion"); }
    return support.watchUnanswered(org, conv);
  }
  const weak = (Number(answer.confidence) || 0) < below;
  if (weak && !answer.needsHuman && /\?|কোন|কত/.test(answer.reply || "") && (conv.failedAnswers || 0) < (settings.support?.failedAnswers ?? 2) - 1) conv.failedAnswers = (conv.failedAnswers || 0) + 1; // one clarifying question first
  else if (!weak) conv.failedAnswers = 0;
  if (answer.parroted && (await answerFromKnowledge(org, conv, ownWords))) return;
  if (answer.needsHuman || (weak && (conv.failedAnswers || 0) === 0) || (conv.failedAnswers || 0) >= (settings.support?.failedAnswers ?? 2)) {
    conv.failedAnswers = 0;
    return handToHuman(org, conv, answer.handoffReason || `AI was not sure (${answer.confidence ?? 0}%)`, flow.politeAddress(answer.reply, conv, ownWords) || settings.ai.handoffMessage);
  }
  // An order in progress: the rules say what comes next, in the customer's language (the model once wrote "10 ta Medical
  // Face Shield order kore dekha?" four times and never asked for the name, phone and address). Complete -> the summary
  // with Confirm / Change. A real question in the middle of an order keeps the model's answer, then the ask.
  const lang = flow.chatLanguage(conv, ownWords, writtenIn);
  if (stillWaiting) {
    conv.draft = { ...draft, status: "awaiting_confirm" }; conv.markModified("draft");
    const pending = flow.pendingText(conv.draft, [], lang);
    // the model's "here is your summary 👇" without a card would be wrong: then only the line about the order
    answer.reply = ["order", "confirm", "change"].includes(answer.intent) || /summary|summery|সামারি|niche dilam|নিচে দিলাম|below/i.test(answer.reply || "") ? pending : `${answer.reply}\n\n${pending}`;
  } else if ((draft.items || []).length && conv.draft.status === "collecting") {
    const missing = draftMissing(draft);
    const customerOnly = missing.every((m) => flow.CUSTOMER_FIELDS.includes(m));
    const question = !gotDetails && answer.intent === "question" && /\?|কি|কী|কত|কবে|কোথায়|\b(?:koto|ki|kobe|kothay|keno|how|what|when|where|which|why|can|do you|is it|are)\b/i.test(ownWords);
    if (!missing.length || !customerOnly || !question) {
      if (await askNext(org, conv, settings, products.map(flow.plain), draft, lang, { got: gotDetails, via: "model", review: flow.wantsReview(ownWords) })) return;
    }
    const ask = flow.askFor(missing, lang);
    if (ask && answer.reply && !answer.reply.includes(ask)) answer.reply = `${answer.reply}\n\n${ask}`;
  }
  answer.reply = flow.unrepeat(conv, flow.politeAddress(namePrice(answer.reply, ownWords, products), conv, ownWords), { draft, missing: draftMissing(draft), lang });
  const sent = await messenger.reply(org, conv, "ai", answer.reply || settings.ai.handoffMessage, stillWaiting ? BUTTONS : optionButtons(draft, products));
  sent.meta = { intent: answer.intent, confidence: answer.confidence, sources: answer.sourceIds || [], via: "model" };
  conv.slaDueAt = null;
  if (cacheKey && answer.intent === "question" && Number(answer.confidence) >= 80 && !draft.items?.length && !history.orders.length && !history.known && !(answer.photos || []).length && answer.reply && !PHOTO_PROMISE.test(answer.reply)) await gateway.cacheSet(org, cacheKey, { reply: answer.reply, intent: answer.intent, confidence: answer.confidence, sources: answer.sourceIds || [] }, 6 * 3600, ["support", "products", "knowledge"]);
  await sendProductPhotos(org, conv, products, answer, ownWords, draft);
}

/* ---------- answers without a model: greetings and usual questions ---------- */
// A message made only of greeting words (any order, with "apu" / "bhai" / emoji): "hi", "Assalamu Alaikum", "হাই আপু"
const GREETING_WORDS = new Set(("hi hii hiii hy hey heyy hello helo hellow hlw hallo salam slm salaam assalam assalamu asalamu " +
  "assalamualaikum asalamualaikum assalamu'alaikum aslamualaikum alaikum alaykum alaikom walaikum wa alaikumussalam rahmatullah " +
  "good morning afternoon evening there dear apu apa bhai vai bhaiya vaiya sir madam maam mam " +
  "হাই হ্যালো হেলো হেই সালাম আসসালামু আস্সালামু আসসালামুয়ালাইকুম আসসালামু আলাইকুম আলাইকুম ওয়ালাইকুম " +
  "শুভ সকাল সন্ধ্যা বিকাল আপু আপা ভাই ভাইয়া স্যার ম্যাডাম").split(/\s+/));
const SALAM = /salam|slm|alaikum|alaykum|সালাম|আলাইকুম/i;
// "how are you" after (or instead of) a greeting is small talk, not a question for the model: "assalamu alaikum apni ki obostha"
// waited 10 s for the model before this
const SMALL_TALK = /(?:^|\s)(?:apni\s+|apnar\s+)?(?:ki\s+obostha|kemon\s+(?:achen|asen|acen|aso|acho)|kmn\s+(?:achen|asen|acen)|valo\s+achen|bhalo\s+achen|how\s+are\s+(?:you|u)(?:\s+doing)?|how\s+r\s+u|hope\s+you\s+are\s+(?:well|fine)|(?:আপনি\s+)?কেমন\s+আছেন|(?:আপনার\s+)?কি\s+অবস্থা|ভালো\s+আছেন)(?=\s|$)/u;
const smallTalk = (words) => SMALL_TALK.test(String(words || "").toLowerCase().replace(/[^\p{L}\p{M}\s']/gu, " ").replace(/\s+/g, " "));
function isGreeting(words) {
  let t = String(words || "").toLowerCase().replace(/[^\p{L}\p{M}\s']/gu, " ").replace(/\s+/g, " ").trim();
  if (SMALL_TALK.test(t)) { t = t.replace(new RegExp(SMALL_TALK.source, "gu"), " ").replace(/\s+/g, " ").trim(); if (!t) return true; }
  if (!t || t.length > 60) return false;
  const parts = t.split(" ");
  return parts.every((w) => GREETING_WORDS.has(w)) && parts.some((w) => !/^(apu|apa|bhai|vai|bhaiya|vaiya|sir|madam|maam|mam|dear|there|আপু|আপা|ভাই|ভাইয়া|স্যার|ম্যাডাম)$/.test(w));
}
// "হাই" -> Bangla, "Assalamu alaikum" / "hi apu" -> Banglish, "hi" / "hello" -> English
const greetingLanguage = (words) => (V.detectLanguage(words) === "bn" ? "bn" : SALAM.test(words) || /\b(apu|apa|bhai|vai|bhaiya|vaiya|apni|obostha|kemon|achen)\b/i.test(words) ? "banglish" : "en");
// a greeting that also asked "how are you" gets a short answer to it first
const WELL = { bn: "আলহামদুলিল্লাহ, ভালো আছি। ", banglish: "Alhamdulillah, bhalo achi. ", en: "I'm doing well, thank you! " };
function greetingReply(words) {
  const salam = SALAM.test(words), lang = greetingLanguage(words);
  const plainWords = String(words || "").toLowerCase().replace(/[^\p{L}\p{M}\s']/gu, " ").replace(/\s+/g, " ");
  if (smallTalk(words)) return greetingReply(plainWords.replace(new RegExp(SMALL_TALK.source, "gu"), " ").trim() || { bn: "হাই", banglish: "hello bhai" }[lang] || "hi").replace(/^([^!]*!)\s*/, (m, a) => `${a} ${WELL[lang] || WELL.en}`);
  if (lang === "bn") return `${salam ? "ওয়ালাইকুম আসসালাম" : "হ্যালো"}! 😊 কীভাবে সাহায্য করতে পারি? দাম, সাইজ, ডেলিভারি বা অর্ডার, যা জানতে চান লিখুন।`;
  if (lang === "banglish" || salam) return `${salam ? "Walaikum assalam" : "Hello"}! 😊 Ki jante chan? Dam, size, delivery ba order, je kono kichu jiggesh korun.`;
  return "Hello! 😊 How can I help you? Ask me about prices, sizes, delivery or ordering.";
}

// Usual questions answered word for word by the shop's approved facts (no model, nothing generated, FR-COM-KB-03).
// Strict, so a wrong fact is never sent: the question's topic must be found by words AND the fact must be about it, the
// fact must come up in the search, and every specific word of the question must be in the fact ("Canada", "PayPal",
// "Nagad" not in the payment fact -> the model answers). Two topics in one question -> up to two facts.
const FAQ_TOPICS = [
  { topic: "delivery", ask: /deliver|shipping|courier|kobe pab|koto din|koy din|kotodin|ডেলিভারি|কুরিয়ার|কত দিন|কয় দিন|কবে পাব|চার্জ/i, fact: /deliver|ডেলিভারি/i },
  { topic: "payment", ask: /\bpay|bkash|bikash|cash on|\bcod\b|payment|পেমেন্ট|বিকাশ|ক্যাশ অন|টাকা (?:দেব|দিব|দেওয়া|দেয়া)/i, fact: /cash on|ক্যাশ অন|bkash|বিকাশ/i },
  { topic: "returns", also: ["refund"], ask: /exchange|return|refund|ferot|change kor|bodla|bodol|এক্সচেঞ্জ|রিটার্ন|রিফান্ড|ফেরত|বদল|পাল্টা/i, fact: /exchange|refund|এক্সচেঞ্জ|রিফান্ড|বদলা|change kora/i },
  // the shop's approved hours and address facts, word for word (the model wrote them clumsily in Banglish)
  { topic: "hours", ask: /\bopen\b|opening|\bclos(?:e|ed|ing)\b|\bhours\b|khola|khole|bondho|খোলা|খোলে|বন্ধ থাকে/i, fact: /\bopen|খোলা|\bkhola\b|\bkhole\b/i }, // a Banglish fact says "khola"
  { topic: "location", ask: /address|thikana|pick ?up|showroom|outlet|\blocated\b|\b(?:shop|dokan|store|office)\w*\s*(?:ta\s*|er\s*)?(?:kothay|kothai)|\bwhere (?:is|are) (?:your|the) (?:shop|store)|ঠিকানা|পিকআপ|শোরুম|(?:দোকান|শপ)\S*\s*(?:টা\s*)?কোথায়/i, fact: /address|ঠিকানা|thikana|\boutlet\b|\broad\b|আউটলেট|রোড/i },
  { topic: "products", ask: /\bsize|chart|height|lomba|সাইজ|মাপ|উচ্চতা|লম্বা/i, fact: /\bsize|সাইজ/i },
];
// Bangla script, or English vs Banglish by their small everyday words (the shop has a fact in each; send the matching one)
const EN_SMALL = new Set("the is are was a an and or of to in on at for with can do does you your we our how what which when after before if within inside outside days take takes it be by please there".split(" "));
const BANGLISH_SMALL = new Set("ki koto ache achhe ase jabe jay korte kora kori parbo er e te din diner moddhe baire shoho holo hole hoy amader apnar apnader chaile dite dibo por sob ar kobe pabo kivabe kemon na hobe dewa deya theke jonno koytay koita khole khola bondho thake kothay kothai niyom".split(" "));
function writtenIn(text) {
  if (V.detectLanguage(text) === "bn") return "bn";
  const words = String(text).toLowerCase().split(/[^a-z']+/);
  const en = words.filter((w) => EN_SMALL.has(w)).length, bl = words.filter((w) => BANGLISH_SMALL.has(w)).length;
  return bl > en ? "banglish" : "en";
}
const FAQ_SKIP =/\b(order|track|parcel|wholesale|paikari)\b|অর্ডার|পার্সেল|পাইকারি/i;
// words that say nothing specific (question words, fillers, topic words): the others must appear in the chosen fact
const FAQ_FILLER = new Set(("a an the is are am be do does did can could would should will shall may i you we they it its my your our " +
  "me us what which when where who why how much many long take takes taking there here have has had any some about for to of in on at by with " +
  "from and or if please plz pls tell know want need get give is it charge charges cost costs fee fees price policy policies days day time " +
  "delivery deliver shipping ship courier pay payment paying cash return returns exchange change size sizes chart height feet foot inch tall " +
  "inside outside within city dhaka dhakar baire bahire moddhe vitore koto kotodin din diner dine kobe pabo pab pabe kemon ki kii kivabe " +
  "ache achhe ase ache? jabe jay jai korte kora kori korbo korben parbo parben dite dibo diben dewa deya chai chaile hobe hoy amar amake " +
  "apnar apnader apnara ekta ar r o na ki? policy? taka tk abaya abayas borka burka hijab product products item order lage lagbe lagey lagay pathan pathaben " +
  // "size na mille exchange kora jabe?": the question's own small words, not a topic the fact must name
  "mille milbe mile jodi fit thik hole kintu tahole ki? ta te er je kono " +
  // refund, hours and address questions: their topic words
  "refund refunds ferot niyom rule rules open opening close closing closed hours khola khole bondho kokhon koytay koita porjonto theke " +
  "shop store dokan address located location where kothay kothai thikana pickup pick up showroom outlet physical taka ferot " +
  // "Which payment methods do you accept?", "apnader dokan kokhon khola thake?": how the question is put, not a new topic
  "method methods mode modes way ways option options accept accepted accepting take taken thake thaken thakbe thako somoy somoi timing timings schedule usually normally generally").split(/\s+/));
async function faqAnswer(org, words, { only } = {}) {
  const t = String(words || "").trim();
  if (t.length < 4 || t.length > 140 || FAQ_SKIP.test(t) || V.INJECTION_SIGNS.test(t)) return null;
  const asked = FAQ_TOPICS.filter((x) => (!only || only.includes(x.topic)) && x.ask.test(x.topic === "delivery" ? t.replace(/cash on delivery|ক্যাশ অন ডেলিভারি/gi, " ") : t)).slice(0, 2);
  if (!asked.length) return null;
  const found = await knowledge.search(org, t, { limit: 10, minScore: 0.3 }).catch(() => null);
  if (!found?.facts.length || found.conflict) return null;
  const lang = writtenIn(t);
  const fits = (f) => writtenIn(f.text) === lang;
  const picks = [];
  for (const x of asked) {
    const about = found.facts.filter((f) => (f.topic === x.topic || (x.also || []).includes(f.topic)) && x.fact.test(f.text) && f.score >= 0.4);
    const pick = about.find(fits) || (lang === "banglish" ? about.find((f) => writtenIn(f.text) === "en") : null);
    if (!pick) return null; // one part has no fact: the model answers the whole question
    if (!picks.includes(pick)) picks.push(pick);
    // a second fact of the same topic in the same language (charge + days)
    // "return ar refund er niyom?": the exchange fact and the refund fact, whatever their scores
    const both = x.topic === "returns" && REFUND_WORDS.test(t) && EXCHANGE_WORDS.test(t);
    const more = both ? about.find((f) => f !== pick && fits(f) && REFUND_WORDS.test(f.text) !== REFUND_WORDS.test(pick.text))
      : about.find((f) => f !== pick && fits(f) && f.score >= pick.score - 0.1);
    if (more && asked.length === 1 && !picks.includes(more)) picks.push(more);
    if (both) picks.sort((a, b) => REFUND_WORDS.test(a.text) - REFUND_WORDS.test(b.text)); // exchange first, then the refund
  }
  const given = normalizeText(picks.map((f) => f.text).join(" "));
  const specific = normalizeText(t).split(" ").filter((w) => w.length > 2 && !/^\d+$/.test(w) && !FAQ_FILLER.has(w) && !/^[ঀ-৿]/.test(w));
  const bnNames = t.match(/নগদ|রকেট|কার্ড|পেপাল|উপায়|বিদেশ|দেশের বাইরে/g) || []; // Bangla names of things the facts may not cover
  const missing = [...specific.filter((w) => !given.includes(w)), ...bnNames.filter((w) => !given.includes(normalizeText(w)))];
  const text = picks.map((f) => f.text).join("\n\n"), out = { text, ids: picks.map((f) => f.id), score: Math.min(...picks.map((f) => f.score)) };
  if (!missing.length) return out;
  // "Nagad e payment kora jay?" when the shop's payment fact doesn't name Nagad: the shop's own ways to pay, at once, with
  // no claim about Nagad (it is simply not in the list). Any other unknown word still goes to the model.
  if (asked.length === 1 && asked[0].topic === "payment" && missing.every((w) => PAY_METHOD.test(w))) return { ...out, text: `${PAY_LEAD[lang]}\n${text}` };
  return null;
}
const REFUND_WORDS = /refund|রিফান্ড/i, EXCHANGE_WORDS = /exchange|return|change|bodl|এক্সচেঞ্জ|রিটার্ন|বদল/i;
const PAY_METHOD = /^(?:nagad|nogod|rocket|roket|upay|paypal|payoneer|visa|master(?:card)?|card|নগদ|রকেট|উপায়|পেপাল|কার্ড)$/i;
const PAY_LEAD = { en: "These are the ways to pay at our shop:", banglish: "Amader shop e payment er upay gulo:", bn: "আমাদের দোকানে পেমেন্টের উপায়গুলো:" };

/* ---------- a slow database or model: try again instead of handing over ---------- */
// The database or the model did not answer in time (a busy computer, a restart): nothing is wrong with the question.
// A closed benchmark gate (AI_NOT_LIVE, also a 503) is no delay: it stays closed, so it is not tried again.
const isTransient = (e) => !!(e && e.code !== "AI_NOT_LIVE" && (e.aiDown || e.overload || e.status >= 500 || /Mongo|timed? ?out|ECONN|ETIMEDOUT|EAI_AGAIN|socket|network|fetch failed|took too long|very busy|not running|pool/i.test(`${e.name} ${e.message}`)));
const RETRY_MS = [8e3, 30e3, 90e3];
const WAIT_TEXT = {
  bn: "দুঃখিত, উত্তর দিতে একটু দেরি হচ্ছে 🙏 একটু পরেই এখানে জানাচ্ছি।",
  banglish: "Sorry, uttor dite ektu deri hocche 🙏 ektu porei ekhane janacchi.",
  en: "Sorry, it is taking a little longer to answer 🙏 We'll reply here shortly.",
};
// The AI model is switched off and no rule fits: said at once (the chat stays with the rules: prices, stock, orders)
const TEAM_TEXT = {
  bn: "এই বিষয়টা আমাদের টিম দেখে এখানেই জানাবে 🙏 এর মধ্যে যেকোনো পণ্যের দাম, স্টক জানতে বা অর্ডার করতে এখানে লিখুন।",
  banglish: "Ei bishoy ta amader team dekhe ekhanei janabe 🙏 Er moddhe je kono product er dam, stock janate ba order korte ekhane likhun.",
  en: "Our team will check this and reply here 🙏 Meanwhile, ask me any product's price or stock, or place an order right here.",
};
// The chat stays with the AI (not paused, no "passed to the team"): the same message is tried again after 8 s, 30 s, 90 s.
// Still nothing: the customer gets a short "a moment please" and the team sees the chat as unanswered (SLA alert).
async function notAnsweredYet(org, conv, text, attempt, reason, settings) {
  const why = String(reason || "").slice(0, 160);
  if (attempt < RETRY_MS.length) {
    messenger.addMessage(conv, "system", `AI could not answer yet (${why}). Trying again in ${RETRY_MS[attempt] / 1000} s.`);
    retryLater(org, conv, text, attempt + 1, RETRY_MS[attempt]);
    return;
  }
  const off = /switched off/.test(why), texts = off ? TEAM_TEXT : WAIT_TEXT;
  messenger.addMessage(conv, "system", off ? `No rule or approved answer fits and the AI model is switched off. Please answer this chat.` : `AI could not answer after ${RETRY_MS.length + 1} tries (${why}). Please answer this chat.`);
  await support.watchUnanswered(org, conv);
  await messenger.reply(org, conv, "ai", texts[conv.language] || texts[V.detectLanguage(text)] || texts.bn).catch((e) => console.warn("wait text:", e.message));
  await notify(org, `${conv.customerName} is waiting for an answer`, `The AI could not answer: ${why}`, `inbox?open=${conv._id}`).catch(() => {});
}
function retryLater(org, conv, text, attempt, ms) {
  const { _id: id, psid } = conv;
  const asked = [...(conv.messages || [])].reverse().find((m) => m.from === "customer");
  const askedAt = asked?.at ? new Date(asked.at).getTime() : Date.now() - 1000;
  setTimeout(() => runTenant(org, () => messenger.oneAtATime(`${org}:${psid}`, async () => {
    const fresh = await Conversation.findOne({ _id: id, organizationId: org });
    if (!fresh || fresh.aiPaused || fresh.status === "needs_human") return;
    // answered meanwhile (a person, the AI), or the customer wrote again (that message is answered on its own)
    const later = fresh.messages.filter((m) => new Date(m.at).getTime() > askedAt && m.from !== "system" && !isIntro(m));
    if (later.length) return;
    await handleInShop(org, fresh, text, { attempt });
    await fresh.save();
  })).catch((e) => {
    // the database itself was not reachable for the retry: try once more later, as long as tries are left
    console.warn("AI retry:", e.message);
    if (attempt < RETRY_MS.length) retryLater(org, conv, text, attempt + 1, RETRY_MS[attempt]);
  }), ms).unref?.();
}

// A general question in a chat without an order can have the same answer for everybody in this shop (FR-COM-AR-01).
// Words that make it personal ("my order", "this one", a phone number) keep it out of the cache.
const PERSONAL = /\b(my|mine|this|that|it|me)\b|আমার|আমাকে|এটা|এটি|ওটা|সেটা|\b(amar|amake|eta|ota|seta)\b|\d{5,}|[০-৯]{5,}/i;
const canCache = (d, words, conv) => { const t = String(words || "").trim(); return t.length > 8 && t.length < 160 && !(d.items || []).length && !(conv.lastProductIds || []).length && !PERSONAL.test(t) && !V.INJECTION_SIGNS.test(t); };
const replyKey = (org, conv, words) => `ai:${org}:support.answer:${V.detectLanguage(words)}:${conv.channel === "Instagram" ? "ig" : "chat"}:${sha256(normalizeText(words)).slice(0, 32)}`;

// The chat's order draft as a cart (abandoned-cart follow-up, sales numbers)
async function saveCart(org, conv, draft) {
  if (!draft.items?.length || String(conv.psid).startsWith("sim_")) return;
  await Cart.findOneAndUpdate({ organizationId: org, conversationId: conv._id, status: "open" }, { customerId: conv.customerId, customerName: draft.name || conv.customerName, phone: draft.phone || "", items: draft.items, subtotal: draftTotal(draft).subtotal, lastActiveAt: new Date() }, { upsert: true }).catch((e) => console.warn("cart:", e.message));
}

// Which products a message names. The whole name first ("Cotton Panjabi"); otherwise a word that only one product of
// the shop has, also when written in Bangla ("জামদানি শাড়ির দাম কত?" -> Dhakai Jamdani Saree; it waited 4 s for the model)
const BN_ROMAN_WORDS = { জামদানি: "jamdani", জামদানী: "jamdani", ঢাকাই: "dhakai", টাঙ্গাইল: "tangail", টাংগাইল: "tangail", শাড়ি: "saree", শাড়ী: "saree",
  পাঞ্জাবি: "panjabi", পাঞ্জাবী: "panjabi", কটন: "cotton", সুতি: "cotton", এমব্রয়ডারি: "embroidered", ঈদ: "eid", লন: "lawn", থ্রি: "three", পিস: "piece",
  ড্রপ: "drop", শোল্ডার: "shoulder", টিশার্ট: "t shirt", "টি-শার্ট": "t shirt", শার্ট: "shirt", ফরমাল: "formal", ফুল: "full", স্লিভ: "sleeve",
  কিডস: "kids", বাচ্চাদের: "kids", ফ্রক: "frock", ফ্যামিলি: "family", কম্বো: "combo", ক্রিম: "cream", বেবি: "baby", আবায়া: "abaya",
  হিজাব: "hijab", বোরকা: "borka", কুর্তি: "kurti", জুতা: "shoes", জুতো: "shoes", ব্যাগ: "bag", ঘড়ি: "watch", ওয়ালেট: "wallet", বেল্ট: "belt" };
// keys and endings in the same Unicode form as normalizeText's (NFC writes "য়" as two code points)
const BN_ROMAN = Object.fromEntries(Object.entries(BN_ROMAN_WORDS).map(([k, v]) => [k.normalize("NFC"), v]));
const BN_ENDINGS = new RegExp("(গুলোর|গুলো|গুলি|টার|টির|টা|টি|দের|য়ের|ের|এর|র|ে|য়)$".normalize("NFC"), "u");
function romanOf(said) {
  const out = [];
  for (const w of said.trim().split(" ")) { const r = BN_ROMAN[w] || BN_ROMAN[w.replace(BN_ENDINGS, "")]; if (r) out.push(r); }
  return out.length ? ` ${out.join(" ")} ` : "";
}
const NAME_FILLER = new Set("set new pcs piece pieces the and with for of in by men women kids baby full half".split(" "));
// three-letter words that never tell one product from another ("mug", "cap", "bag" do)
const SHORT_FILLER = new Set("the and for set new pcs box kit top one two big men man kid all any pro max usb led oil red tan".split(" "));
function namedProducts(all, said) {
  // a short Bangla name ("মগ", "ডিম") counts as a whole word; a short English one ("TV") would match too much
  const names = (p) => [p.name, p.nameBn].filter(Boolean).map(normalizeText).filter((n) => n.trim().length > 2 || (/[\u0980-\u09FF]/.test(n) && n.trim().length > 1));
  const full = all.filter((p) => names(p).some((n) => said.includes(n)));
  // the whole name said beats a shorter name inside it: "40 Electric Breast Pump Basic" is the BY 40 Basic (in stock), not
  // the listing called only "Electric Breast Pump" (out of stock)
  const whole = PM.exact(said, all);
  if (whole && full.every((p) => p === whole || PM.tokens(p.name).every((w) => PM.tokens(whole.name).includes(w)))) return [whole];
  if (full.length) return full;
  const both = said + romanOf(said);
  const roman = all.filter((p) => names(p).some((n) => both.includes(n)));
  if (roman.length) return roman;
  // a word of a name that no other product's name has ("jamdani", "tangail", "frock")
  const owners = new Map();
  for (const p of all) for (const w of new Set(names(p).join(" ").trim().split(/\s+/))) if ((w.length > 3 || (/[\u0980-\u09FF]/.test(w) && w.length > 2) || (/^[a-z]{3}$/.test(w) && !SHORT_FILLER.has(w))) && !NAME_FILLER.has(w)) owners.set(w, (owners.get(w) || 0) + 1);
  const hit = all.filter((p) => names(p).join(" ").trim().split(/\s+/).some((w) => owners.get(w) === 1 && both.includes(` ${w} `)));
  if (hit.length === 1) return hit;
  // a model code written another way ("BY40", "by-40", "hs30" for "HS 30 Hair Straightener"): that product, when only it
  const coded = PM.resolve(said, all);
  return coded.best && coded.candidates[0]?.code ? [coded.best] : [];
}
// "X er dam koto?" / "X ache?" with one clear product: answered from the database, without any model
const ASK_PRICE = /(দাম|কত টাকা|প্রাইস|\bdam\b|\bprices?\b|koto taka|how much)/i;
const ASK_STOCK = /(স্টক|আছে কি|পাওয়া যাবে|\bstock\b|available|\bache\b|\bachhe\b|\bdo you have\b|\bhave you got\b|\bgot any\b|\bis there\b|\bare there\b|\bpawa jabe\b|\bpaowa jabe\b)/i;
async function directAnswer(org, settings, words, draft) {
  const t = String(words || "").trim();
  if (!t || t.length > 80 || (draft.items || []).length) return null;
  const price = ASK_PRICE.test(t), stockAsk = ASK_STOCK.test(t);
  if (!price && !stockAsk) return null;
  const all = await catalogue.onSale(org);
  const said = normalizeText(t);
  let hits = namedProducts(all, said);
  const named = hits.length > 0;
  // no product named: a kind of product ("hijab er dam koto?", "আবায়ার দাম?") -> the products of that category
  if (!named) {
    const kinds = categoryWords(said);
    hits = all.filter((p) => p.category && (kinds.has(categoryKey(p.category)) || (categoryKey(p.category).length > 3 && !/^(other|others|general|misc)$/.test(categoryKey(p.category)) && said.includes(` ${normalizeText(p.category).trim()}`))));
  }
  // a colour and/or a size was asked ("black abaya in size 54?", "Queen Abaya kalo 52 ache?"): only the variants that fit
  const colour = askedColour(said), size = askedSize(t);
  if ((colour || size) && hits.length) { const fit = variantAnswer(hits, colour, size, t); if (fit) return fit; }
  if (!named && hits.length > 1) return categoryAnswer(hits, t, price);
  // nothing of ours fits: the kind of product, or the model code, asked for is not in the shop. Said honestly, with the
  // shop's real categories and a few products (never an invented item)
  if (!hits.length) { const what = PM.notCarried(t, all); return what ? { text: SW.notCarriedText(what, all, flow.languageOf(t, writtenIn)), intent: "not_carried" } : null; }
  if (hits.length !== 1) return null;
  return { ...productAnswer(hits[0], t, price, all), named: hits.map((p) => [p.name, p.nameBn]).flat().filter(Boolean) };
}
// "Queen Abaya er chobi dekhan" / "show me Queen Abaya photo": one named product, its photos straight from the database
// (the model once answered with nearly the same words, the parrot guard handed the chat to a person). Sends the messages
// itself and returns true; null when it is not this kind of question.
async function photoAnswer(org, conv, words) {
  const t = String(words || "").trim();
  if (!t || t.length > 80 || !PHOTO_WORDS.test(t)) return null;
  const all = await catalogue.onSale(org);
  const said = normalizeText(t);
  const hits = namedProducts(all, said);
  if (hits.length !== 1) return null;
  const p = hits[0];
  const prices = [...new Set((p.variants || []).map((v) => priceOf(p, v)))].sort((a, b) => a - b);
  const money = !prices.length ? "" : prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0]);
  const lead = { en: `Here is ${p.name}${money ? ` (${money})` : ""} 👇`, banglish: `${p.name} er chobi 👇${money ? ` Dam ${money}.` : ""}`, bn: `${p.name}-এর ছবি 👇${money ? ` দাম ${money}।` : ""}` }[writtenIn(t)];
  gateway.ruleAnswer(org, "support.reply");
  const m = await messenger.reply(org, conv, "ai", p.imageUrl ? lead : lead.replace(/ 👇/, ""));
  m.meta = { via: "database", intent: "photo", confidence: 100 };
  conv.lastProductIds = [p._id];
  await sendProductPhotos(org, conv, [p], { reply: "" }, t, { items: [] });
  conv.slaDueAt = null;
  return true;
}
// One product: its price (range, offer) and the variants in stock, in the customer's language
function productAnswer(p, t, price, all = []) {
  const prices = [...new Set(p.variants.map((v) => priceOf(p, v)))].sort((a, b) => a - b);
  const offer = activeOffer(p);
  const open = p.variants.filter((v) => p.alwaysAvailable || v.available > 0);
  // "size ki ki ache?": the sizes in stock ("50, 52, 54"), not every variant name ("কালো / 50 + ম্যাচিং হিজাব সহ")
  const sizes = /\bsizes?\b|\bsaiz\b|সাইজ|মাপ/i.test(t) ? [...new Set(open.flatMap((v) => (` ${normalizeText(v.name)} `.match(new RegExp(` (\\d{2}|${LETTER_SIZE}) `, "g")) || []).map((s) => s.trim().toUpperCase())))] : [];
  // "ki ki color ache?": the colours in stock ("কালো, নেভি"), from variant names like "কালো / 54 + ম্যাচিং হিজাব সহ" or "M / Black"
  const isSize = (s) => new RegExp(`^(?:\\d{2}|${LETTER_SIZE})$`, "i").test(normalizeText(s).trim());
  const colours = !sizes.length && /colou?rs?|\brong\b|\brang\b|রং|রঙ|কালার/i.test(t) ? [...new Set(open.flatMap((v) => String(v.name).split("/").map((s) => s.replace(/\+.*$/, "").trim()).filter((s) => s && s !== "Default" && !isSize(s))))] : [];
  const names = sizes.length ? sizes.join(", ") : colours.length ? colours.join(", ") : open.filter((v) => v.name !== "Default").map((v) => v.name).slice(0, 8).join(", ");
  const money = prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0]);
  const who = price ? "" : `${p.name}: `; // without the price line, the answer still says which product it is about
  const st = SW.stockState(p), lg = writtenIn(t);
  // a stock question gets the price too ("Stock e ache ✅ … dam ৳1,858"): the exact price from the database
  const priceTail = price ? "" : { en: ` Price: ${money}.`, banglish: ` Dam ${money}.`, bn: ` দাম ${money}।` }[lg];
  if (st.state === "limited" && !sizes.length && !colours.length) {
    const line = SW.stockLine(p, lg).replace(/:/, names ? ` (${names}):` : ":"); // which variants are left
    const lim = { en: [price && `${p.name}: ${money}${offer ? ` (${offerLabel(offer)})` : ""}.`, `${who}${line.replace(/^./, (c) => c.toUpperCase())}.${priceTail} Would you like to order?`], banglish: [price && `${p.name} er dam ${money}${offer ? ` (🏷️ ${offerLabel(offer)})` : ""}.`, `${who}${line.replace(/^./, (c) => c.toUpperCase())}.${priceTail} Order korte chaile janaben 😊`], bn: [price && `${p.name} এর দাম ${money}${offer ? ` (🏷️ ${offerLabel(offer)})` : ""}।`, `${who}${line}।${priceTail} অর্ডার করতে চাইলে জানাবেন 😊`] }[lg];
    return { text: lim.filter(Boolean).join("\n"), intent: price ? "price" : "availability", productId: p._id };
  }
  const bits = {
    en: [price && `${p.name}: ${money}${offer ? ` (${offerLabel(offer)})` : ""}.`, open.length ? `${who}${sizes.length ? `sizes in stock: ${names}` : colours.length ? `colours in stock: ${names}` : `In stock${names ? `: ${names}` : ""}`}.${priceTail} Would you like to order?` : `${who}Sorry, it is out of stock right now.`],
    banglish: [price && `${p.name} er dam ${money}${offer ? ` (🏷️ ${offerLabel(offer)})` : ""}.`, open.length ? `${who}${sizes.length ? `size ${names} stock e ache ✅` : colours.length ? `color ${names} stock e ache ✅` : `Stock e ache ✅${names ? ` (${names})` : ""}`}${priceTail} Order korte chaile janaben 😊` : `${who}Dukkhito, eta ekhon stock e nei 🙏`],
    bn: [price && `${p.name} এর দাম ${money}${offer ? ` (🏷️ ${offerLabel(offer)})` : ""}।`, open.length ? `${who}${sizes.length ? `সাইজ ${names} স্টকে আছে ✅` : colours.length ? `কালার ${names} স্টকে আছে ✅` : `স্টকে আছে ✅${names ? ` (${names})` : ""}`}${priceTail} অর্ডার করতে চাইলে জানাবেন 😊` : `${who}দুঃখিত, এটি এখন স্টকে নেই 🙏`],
  }[lg];
  // out of stock: a restock offer and up to three products of the same kind that are in stock
  if (!open.length) { const alt = SW.similarText(SW.similarInStock(p, all), lg); bits.push(SW.restockOffer(lg), alt); }
  return { text: bits.filter(Boolean).join("\n"), intent: price ? "price" : "availability", productId: p._id };
}

// "Price koto?", "dam koto?", "price list?": a price question that names nothing. The product the chat is about when there
// is exactly one, else the price list of everything in stock (never a model guess, never "and so on").
const PRICE_ONLY_WORDS = new Set(("price prices pricing priced dam daam damm koto kot taka tk how much what whats is are the your all list rate rates " +
  "ki kii er r bolen bolun bolben janan janaben please plz pls bhai vai bhaiya apu apa dear sir maam madam hi hello assalamu alaikum salam " +
  "gulo gula gulor product products item items er? eta etar eitar eita ota otar oitar this that it its এটা এটার এটির এইটা ওটা ওটার " +
  "দাম কত টাকা প্রাইস লিস্ট রেট গুলো গুলোর গুলির সব বলুন বলবেন জানান জানাবেন ভাই আপু কি কী প্লিজ " +
  "পণ্য প্রোডাক্ট প্রোডাক্টের পণ্যের আসসালামু আলাইকুম সালাম").split(/\s+/));
const priceOnly = (t) => ASK_PRICE.test(t) && normalizeText(t).trim().split(" ").every((w) => PRICE_ONLY_WORDS.has(w));
async function priceListAnswer(org, conv, words) {
  const t = String(words || "").trim();
  if (!t || t.length > 60 || !priceOnly(t)) return null;
  const ids = conv?.lastProductIds || [];
  if (ids.length === 1) {
    const p = await Product.findOne({ _id: ids[0], organizationId: org, archived: { $ne: true } }).lean();
    if (p?.variants?.length) return productAnswer(p, t, true, await catalogue.onSale(org));
  }
  // "etar dam koto?" with no product in view: which one (never the whole price list for "this")
  if (THIS_ONE.test(t)) return null;
  return catalogAnswer(org, t, true);
}

// The names customers use for a category, in English, Banglish and Bangla (the shop's own category name always counts)
const CATEGORY_NAMES = {
  hijab: ["hijab", "hijaab", "hijabs", "হিজাব"], abaya: ["abaya", "abayas", "abaiya", "আবায়া", "আবায়া", "আবাইয়া"],
  borka: ["borka", "borkha", "burka", "burqa", "borkas", "বোরকা", "বোরখা"], saree: ["saree", "sari", "shari", "শাড়ি", "শাড়ী"],
  panjabi: ["panjabi", "punjabi", "পাঞ্জাবি"], kurti: ["kurti", "kurta", "কুর্তি"], three_piece: ["three piece", "3 piece", "থ্রি পিস"],
};
const categoryKey = (c) => normalizeText(c).trim().replace(/\s+/g, "_");
function categoryWords(said) {
  const found = new Set();
  for (const [key, names] of Object.entries(CATEGORY_NAMES)) if (names.some((n) => said.includes(` ${normalizeText(n).trim()}`))) found.add(key);
  return found;
}
// How many products a list shows. Long answers are sent in parts (messenger.splitText), so a whole small shop fits:
// a cut list ("…and 3 more") left customers asking again.
const LIST_MAX = 40;
// Several products of the asked kind: each with its lowest price today (offers included) and if it is in stock
function categoryAnswer(list, t, price) {
  const lang = writtenIn(t);
  const W = {
    en: { from: (x) => `from ${x}`, out: " (out of stock)", head: price ? "Our prices:" : "We have:", more: (n) => `…and ${n} more.`, ask: "Which one would you like to see?" },
    banglish: { from: (x) => `${x} theke`, out: " (stock e nei)", head: price ? "Amader dam:" : "Amader ache:", more: (n) => `…aro ${n} ta ache.`, ask: "Kon ta dekhte chan? 😊" },
    bn: { from: (x) => `${x} থেকে`, out: " (স্টকে নেই)", head: price ? "আমাদের দাম:" : "আমাদের আছে:", more: (n) => `…আরও ${n}টি আছে।`, ask: "কোনটা দেখতে চান? 😊" },
  }[lang];
  const rows = list.slice(0, LIST_MAX).map((p) => {
    const low = Math.min(...p.variants.map((v) => priceOf(p, v)));
    const st = SW.stockState(p);
    return `• ${p.name}: ${W.from(taka(low))}${st.state === "out" ? W.out : st.state === "limited" ? { en: ` (only ${st.available} left)`, banglish: ` (matro ${st.available} ti baki)`, bn: ` (মাত্র ${st.available}টি বাকি)` }[lang] : ""}`;
  });
  const more = list.length > LIST_MAX ? `\n${W.more(list.length - LIST_MAX)}` : "";
  return { text: `${W.head}\n${rows.join("\n")}${more}\n${W.ask}`, intent: price ? "price" : "availability", productIds: list.slice(0, LIST_MAX).map((p) => p._id) };
}

/* ---------- colours and sizes of the variants ---------- */
// The names customers use for a colour (English, Banglish, Bangla); variant names are written either way ("কালো / 54", "M / Black")
const COLOURS = [
  ["black", "kalo", "কালো", ["black", "kalo", "kala", "কালো"]], ["white", "sada", "সাদা", ["white", "sada", "shada", "সাদা"]],
  ["navy", "navy", "নেভি", ["navy", "নেভি"]], ["maroon", "maroon", "মেরুন", ["maroon", "meroon", "merun", "মেরুন"]],
  ["chocolate", "chocolate", "চকলেট", ["chocolate", "choklet", "brown", "chocolate brown", "চকলেট", "বাদামি", "খয়েরি"]],
  ["beige", "beige", "বেইজ", ["beige", "beij", "বেইজ"]], ["sand", "sand", "স্যান্ড", ["sand", "স্যান্ড"]],
  ["ash", "ash", "অ্যাশ", ["ash", "grey", "gray", "অ্যাশ", "ছাই", "ধূসর"]], ["olive", "olive", "অলিভ", ["olive", "অলিভ"]],
  ["red", "lal", "লাল", ["red", "lal", "লাল"]], ["blue", "nil", "নীল", ["blue", "nil", "neel", "নীল"]],
  ["green", "sobuj", "সবুজ", ["green", "sobuj", "shobuj", "সবুজ"]], ["pink", "golapi", "গোলাপি", ["pink", "golapi", "গোলাপি"]],
  ["purple", "beguni", "বেগুনি", ["purple", "beguni", "বেগুনি"]], ["yellow", "holud", "হলুদ", ["yellow", "holud", "হলুদ"]],
  ["cream", "cream", "ক্রিম", ["cream", "ক্রিম"]],
].map(([en, bl, bn, words]) => ({ en, bl, bn, words: words.map((w) => normalizeText(w).trim()) }));
const has = (text, word) => text.includes(` ${word} `);
const askedColour = (said) => COLOURS.find((c) => c.words.some((w) => has(said, w))) || null;
const LETTER_SIZE = "xxxl|xxl|xl|xs|2xl|3xl|s|m|l|free";
// "size 54", "54 size", "সাইজ ৫২", "size M": a number from 28 to 62 or a letter size, only next to the word size
function askedSize(text) {
  const s = String(text || "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d)).toLowerCase();
  const m = s.match(new RegExp(`(?:size|saiz|সাইজ|মাপ)\\s*(?:no\\.?|number|নং)?\\s*[:#-]?\\s*(\\d{2}|${LETTER_SIZE})(?![a-z0-9])`)) || s.match(/(?:^|[^a-z0-9])(\d{2}|xxxl|xxl|xl|2xl|3xl)\s*(?:size|saiz|সাইজ|no\b)/);
  if (!m) return null;
  return /^\d+$/.test(m[1]) && (Number(m[1]) < 28 || Number(m[1]) > 62) ? null : m[1];
}
// Products of the question with the variants that fit the colour and size; in stock first. Null when the variants don't say
// colours or sizes at all (then the model or a person answers, nothing is guessed).
function variantAnswer(list, colour, size, t) {
  const lang = writtenIn(t);
  const words = (v) => ` ${normalizeText(v.name)} `;
  const anyColour = (v) => COLOURS.some((c) => c.words.some((w) => has(words(v), w)));
  const anySize = (v) => new RegExp(` (\\d{2}|${LETTER_SIZE}) `).test(words(v));
  const fits = (v) => (!colour || colour.words.some((w) => has(words(v), w))) && (!size || has(words(v), size));
  const told = list.filter((p) => (p.variants || []).some((v) => (!colour || anyColour(v)) && (!size || anySize(v))));
  if (!told.length) return null;
  const open = (p, v) => p.alwaysAvailable || v.available > 0;
  const found = told.map((p) => ({ p, vs: p.variants.filter((v) => fits(v) && open(p, v)) })).filter((x) => x.vs.length);
  const label = { en: colour?.en, banglish: colour?.bl, bn: colour?.bn }[lang];
  const what = [label, size && (lang === "bn" ? `সাইজ ${size.toUpperCase()}` : `size ${size.toUpperCase()}`)].filter(Boolean).join(", ");
  if (found.length) {
    const rows = found.slice(0, 6).map(({ p, vs }) => `• ${p.name}: ${taka(Math.min(...vs.map((v) => priceOf(p, v))))} (${vs.slice(0, 3).map((v) => v.name).join(", ")})`).join("\n");
    const text = { en: `Yes! ${what} is in stock:\n${rows}\nWould you like to order?`, banglish: `Ji, ${what} stock e ache ✅\n${rows}\nOrder korte chaile janaben 😊`, bn: `জি, ${what} স্টকে আছে ✅\n${rows}\nঅর্ডার করতে চাইলে জানাবেন 😊` }[lang];
    return { text, intent: "availability", productIds: found.slice(0, 6).map((x) => x.p._id) };
  }
  // not in stock in that colour / size: what there is instead (of the same products)
  const others = [...new Set(told.flatMap((p) => p.variants.filter((v) => open(p, v)).map((v) => v.name)))].slice(0, 8).join(", ");
  const text = {
    en: `Sorry, ${what} is not in stock right now.${others ? `\nIn stock: ${others}` : ""}`,
    banglish: `Dukkhito, ${what} ekhon stock e nei.${others ? `\nStock e ache: ${others}` : ""}`,
    bn: `দুঃখিত, ${what} এখন স্টকে নেই।${others ? `\nস্টকে আছে: ${others}` : ""}`,
  }[lang];
  return { text, intent: "availability", productIds: told.slice(0, 6).map((p) => p._id) };
}

/* ---------- "what do you sell?": the catalogue ---------- */
const CATALOG_ASK = new RegExp([
  String.raw`\b(?:ki ?ki|kon ?kon)\b[^?]{0,30}\b(?:product|prodakt|item|jinis|collection|dress|pawa|paowa|sell|bikri|bech|bec|ache|achhe|ase)`,
  String.raw`\b(?:product|item|jinis)\s*(?:gula|gulo|gulu|list)\b`, String.raw`\bki (?:sell|bikri|bechen|becen) ?(?:koren|koro|hoy)?\b`,
  String.raw`\b(?:collection|catalog(?:ue)?|products?)\s*(?:ta|gula|gulo)?\s*(?:dekhan|dekhao|dekhaben|dekhte chai|pathan)\b`,
  String.raw`\bwhat\s+(?:products?|items?|types?|kinds?|sort of|categories|collections?|do you (?:sell|have|offer)|you (?:sell|have))`,
  String.raw`\b(?:show|send|see|share)(?: me)?(?: your| all| the)? (?:products?|items?|collection|catalog(?:ue)?)\b`,
  String.raw`\b(?:catalog(?:ue)?|product list|all products)\b`,
  "(?:কি কি|কী কী|কোন কোন)[^?]{0,30}(?:পণ্য|প্রোডাক্ট|আছে|পাওয়া|বিক্রি|কালেকশন|জিনিস)", "(?:পণ্যের|প্রোডাক্টের) (?:তালিকা|লিস্ট)", "ক্যাটালগ", "(?:কি|কী) (?:বিক্রি|বিক্রয়) (?:কর|হয়)",
].join("|"), "i");
// a colour, a size or a price of something already shown is not a catalogue question
const CATALOG_NOT = /colou?r|\brong\b|রং|রঙ|\bsize\b|সাইজ|\bmaap\b|মাপ|\bdam\b|দাম|price|\bkoto\b/i;
const categoryLabel = (c, lang) => {
  const k = categoryKey(c), names = CATEGORY_NAMES[k];
  if (lang === "bn" && names) return names.find((n) => /[ঀ-৿]/.test(n)) || c;
  return String(c).replace(/_/g, " ").replace(/^\p{L}/u, (x) => x.toUpperCase());
};
async function catalogAnswer(org, words, prices = false) {
  const t = String(words || "").trim();
  if (!t || t.length > 120 || (!prices && (!CATALOG_ASK.test(t) || CATALOG_NOT.test(t)))) return null;
  const all = await catalogue.onSale(org); // newest change first
  const open = all.filter((p) => p.alwaysAvailable || (p.variants || []).some((v) => v.available > 0));
  if (!open.length) return null; // nothing to show: the model or a person answers
  const lang = writtenIn(t), salam = SALAM.test(t);
  const groups = new Map();
  for (const p of open) { const c = p.category || ""; if (!groups.has(c)) groups.set(c, []); groups.get(c).push(p); }
  const from = (p) => {
    const ps = p.variants.filter((v) => p.alwaysAvailable || v.available > 0).map((v) => priceOf(p, v)), lo = Math.min(...ps), hi = Math.max(...ps);
    if (prices) return lo === hi ? taka(lo) : `${taka(lo)} – ${taka(hi)}`; // the price list: exact prices of what is in stock
    return { en: `from ${taka(lo)}`, banglish: `${taka(lo)} theke`, bn: `${taka(lo)} থেকে` }[lang];
  };
  const shown = [], lines = [];
  for (const [c, ps] of groups) {
    if (shown.length >= LIST_MAX) break;
    if (groups.size > 1 && c) lines.push(`${categoryLabel(c, lang)}:`);
    for (const p of ps.slice(0, LIST_MAX - shown.length)) { lines.push(`• ${p.name}: ${from(p)}`); shown.push(p); }
  }
  const rest = open.length - shown.length;
  const head = prices
    ? { en: "Our prices (products in stock now):", banglish: "Amader product er dam (ekhon stock e ache):", bn: "আমাদের প্রোডাক্টের দাম (এখন স্টকে আছে):" }
    : { en: "This is what we have in stock now:", banglish: "Ekhon amader stock e ache:", bn: "এখন আমাদের স্টকে আছে:" };
  const ask = prices
    ? { en: "Which one would you like? Write its name and I'll send the sizes, colours and photos.", banglish: "Kon ta nite chan? Nam likhlei size, color ar chobi pathiye dibo 😊", bn: "কোনটা নিতে চান? নাম লিখলেই সাইজ, কালার আর ছবি পাঠিয়ে দেব 😊" }
    : { en: "Which one do you like? Write its name and I'll tell you the sizes, colours and price.", banglish: "Kon ta pochondo? Nam likhlei size, color ar dam janiye dibo 😊", bn: "কোনটা পছন্দ? নাম লিখলেই সাইজ, কালার আর দাম জানিয়ে দেব 😊" };
  const hello = salam ? { en: "Wa alaikumus salam! ", banglish: "Walaikum assalam! ", bn: "ওয়ালাইকুমুস সালাম! " }[lang] : "";
  const more = rest > 0 ? `\n${{ en: `…and ${rest} more.`, banglish: `…aro ${rest} ta ache.`, bn: `…আরও ${rest}টি আছে।` }[lang]}` : "";
  const text = `${hello}${head[lang]}\n${lines.join("\n")}${more}\n${ask[lang]}`;
  return { text, intent: prices ? "price" : "catalogue", productIds: shown.map((p) => p._id) };
}

/* ---------- "Gaming product ase ki na?": one of the 20 main categories ---------- */
// The words customers use for a main category (src/data/productCategories.js), besides its own name. Only clear words:
// "phone" or "bag" alone would also be "phone number" or a part of a product name.
const MAIN_CATEGORY_WORDS = {
  electronics: ["electronics", "electronic", "gadget", "gadgets", "ইলেকট্রনিক্স", "গ্যাজেট"],
  fashion: ["fashion", "clothing", "clothes", "dress", "dresses", "kapor", "jama", "পোশাক", "জামা", "কাপড়"],
  home: ["furniture", "home decor", "ফার্নিচার"],
  kitchen: ["kitchen", "kichen", "রান্নাঘর", "কিচেন"],
  beauty: ["beauty", "cosmetics", "cosmetic", "makeup", "skincare", "বিউটি", "কসমেটিক্স"],
  health: ["health", "medical", "healthcare", "হেলথ", "মেডিকেল", "স্বাস্থ্য"],
  groceries: ["grocery", "groceries", "food", "খাবার", "মুদি"],
  baby: ["baby", "kids", "children", "বেবি", "শিশু", "বাচ্চা", "বাচ্চাদের"],
  sports: ["sports", "sport", "fitness", "gym", "স্পোর্টস", "খেলাধুলা"],
  automotive: ["automotive", "car accessories", "bike accessories", "hardware"],
  gaming: ["gaming", "game", "games", "gamer", "console", "consoles", "playstation", "ps5", "ps4", "xbox", "nintendo", "গেমিং", "গেম"],
  books: ["book", "books", "boi", "বই"],
  office: ["stationery", "stationary", "office", "স্টেশনারি"],
  pets: ["pet", "pets", "পোষা প্রাণী"],
  jewelry: ["jewelry", "jewellery", "gohona", "watch", "watches", "গহনা", "ঘড়ি"],
  luggage: ["luggage", "travel", "লাগেজ"],
  crafts: ["craft", "crafts", "art supplies"],
  music: ["music", "musical", "instrument", "instruments", "guitar", "মিউজিক"],
  digital: ["software", "digital", "online course"],
  b2b: ["b2b", "industrial", "laboratory", "lab supplies", "ল্যাব"],
};
// "ase / ache / available / kono / any / ki na / do you have": asks if they have some
const HAVE_ASK = /\b(?:ase|ashe|ache|achhe|available|have|has|sell|sells|pawa|paowa|kono|any|kina|ki ki|kiki|kon kon)\b|\bki na\b|আছে|পাওয়া|পাওয়া|কোনো|কোন|কি কি|কী কী|বিক্রি/i;
const pad = (s) => ` ${normalizeText(s).trim()} `;
function askedMainCategories(t) {
  const said = pad(t);
  return MAIN_CATEGORIES.filter((c) => [c.name, ...(MAIN_CATEGORY_WORDS[c.key] || [])].some((w) => { const n = normalizeText(w).trim(); return n.length > 1 && said.includes(` ${n} `); }));
}
const inStockNow = (p) => p.alwaysAvailable || (p.variants || []).some((v) => (v.available ?? 0) > 0);
async function mainCategoryAnswer(org, words) {
  const t = String(words || "").trim();
  if (!t || t.length > 160) return null;
  const asked = askedMainCategories(t), browse = CATALOG_ASK.test(t);
  if (!asked.length && !browse) return null;
  if (asked.length && !HAVE_ASK.test(t) && !browse) return null; // "kitchen scale er dam?" is about a product
  const all = await catalogue.onSale(org);
  const open = all.filter((p) => inStockNow(p) && flow.priceText(p));
  // nothing to show, or a product's full name is written ("KS 32 Kitchen Scale ase?"): that product's own answer. Only the
  // full name: in a small shop "kitchen" alone is a word of one product's name, yet "Kitchen er ki ki product?" asks the category
  if (!open.length || all.some((p) => [p.name, p.nameBn].filter(Boolean).some((n) => normalizeText(n).trim().length > 2 && pad(t).includes(pad(n))))) return null;
  const lang = flow.languageOf(t, writtenIn);
  const L = ["en", "banglish", "bn"].includes(lang) ? lang : "bn";
  const counts = new Map();
  for (const p of open) if (p.mainCategory) counts.set(p.mainCategory, (counts.get(p.mainCategory) || 0) + 1);
  const unsorted = open.filter((p) => !p.mainCategory).length;
  const row = (p) => `• ${p.name}: ${flow.priceText(p)}`;
  const ask = { en: "Which category or product would you like? Write its name and I'll send the price and details 😊", banglish: "Kon category ba product dekhte chan? Nam likhlei dam ar details janiye dibo 😊", bn: "কোন ক্যাটাগরি বা পণ্য দেখতে চান? নাম লিখলেই দাম আর বিস্তারিত জানিয়ে দেব 😊" }[L];
  // the shop's own categories with how many products are in stock, and one product of each of the biggest (real prices)
  const overview = () => {
    const cats = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const n = (k) => ({ en: `${k} product${k === 1 ? "" : "s"}`, banglish: `${k} ta product`, bn: `${k}টি পণ্য` }[L]);
    const picks = cats.slice(0, 5).map(([c]) => open.find((p) => p.mainCategory === c)).filter(Boolean);
    const text = [{ en: "What we do have in stock:", banglish: "Amader kache ja ache (stock e):", bn: "আমাদের কাছে যা আছে (স্টকে):" }[L], ...cats.map(([c, k]) => `• ${c}: ${n(k)}`),
      picks.length ? `\n${{ en: "A few of them:", banglish: "Kichu product:", bn: "কিছু পণ্য:" }[L]}` : "", ...picks.map(row)].filter(Boolean).join("\n");
    return { text, ids: picks.map((p) => String(p._id)) };
  };
  if (asked.length) {
    const label = asked.map((c) => c.name).join(" / ");
    const words = asked.flatMap((c) => [c.name, ...(MAIN_CATEGORY_WORDS[c.key] || [])]).map((w) => normalizeText(w).trim()).filter((w) => w.length > 2);
    // sorted into that category, or not sorted yet and named like it ("Gaming Mouse")
    const hits = open.filter((p) => asked.some((c) => c.name === p.mainCategory) || (!p.mainCategory && words.some((w) => pad(p.name).includes(` ${w} `))));
    if (hits.length) {
      const head = { en: `Yes, we have ${hits.length} ${label} product${hits.length === 1 ? "" : "s"} in stock:`, banglish: `Ji, amader ${label} e ${hits.length} ta product stock e ache:`, bn: `জি, আমাদের ${label} ক্যাটাগরিতে ${hits.length}টি পণ্য স্টকে আছে:` }[L];
      const more = hits.length > 8 ? { en: `…and ${hits.length - 8} more.`, banglish: `…aro ${hits.length - 8} ta ache.`, bn: `…আরও ${hits.length - 8}টি আছে।` }[L] : "";
      return { text: [head, ...hits.slice(0, 8).map(row), more, ask].filter(Boolean).join("\n"), intent: "catalogue", productIds: hits.slice(0, 8).map((p) => String(p._id)) };
    }
    // "none" only when we can be sure: products not sorted into categories yet might be of that kind
    if (unsorted > open.length * 0.1) return null;
    const none = { en: `Sorry, we don't have any ${label} products right now 🙏`, banglish: `Dukkhito, amader kache ekhon kono ${label} product nei 🙏`, bn: `দুঃখিত, আমাদের কাছে এখন কোনো ${label} পণ্য নেই 🙏` }[L];
    const o = overview();
    return { text: [none, "", o.text, "", ask].join("\n"), intent: "catalogue", productIds: o.ids };
  }
  // "kiki product ase?" in a big shop (more than a list holds, in several categories): the categories, not 40 rows
  if (open.length <= LIST_MAX || counts.size < 2 || CATALOG_NOT.test(t)) return null; // a small shop: catalogAnswer lists them all
  const o = overview();
  return { text: [o.text, "", ask].join("\n"), intent: "catalogue", productIds: o.ids };
}

// "৩০০০ টাকার মধ্যে কী আছে?": the rule-based recommendations, word for word from the catalogue (FR-COM-SA-01)
async function suggestAnswer(org, conv, words, draft) {
  const t = String(words || "").trim();
  if (!t || t.length > 140 || (draft.items || []).length || !recommend.asksForSuggestion(t)) return null;
  const budget = recommend.budgetIn(t);
  const base = conv.lastProductIds?.length === 1 ? conv.lastProductIds[0] : "";
  if (!budget && !base) return null; // no rule fits: the model answers with SUGGESTIONS
  const r = await recommend.recommend(org, { text: t.replace(/[\d০-৯,]+/g, " "), budget, productId: base, limit: 3 });
  const list = r.matches.slice(0, 3);
  if (!list.length) return null;
  // the customer's own language: English, Banglish (in English letters) or Bangla
  const lang = writtenIn(t);
  const rows = list.map((p) => `• ${p.name}: ${taka(p.price)}`).join("\n");
  const text = {
    en: `You may like these${budget ? ` (up to ${taka(budget)})` : ""}:\n${rows}\nWhich one would you like to see?`,
    banglish: `Egulo dekhte paren${budget ? ` (${taka(budget)} er moddhe)` : ""}:\n${rows}\nKon ta dekhte chan? 😊`,
    bn: `এগুলো দেখতে পারেন${budget ? ` (${taka(budget)} এর মধ্যে)` : ""}:\n${rows}\nকোনটা দেখতে চান? 😊`,
  }[lang];
  return { text, intent: "suggestion", productIds: list.map((p) => p._id) };
}

// Objections and the budget (SRS 9.4): answered by rules from approved data only. Price -> active promotions the AI may
// offer, else cheaper products in stock; trust -> return days, cash on delivery, warranty of the product; delivery -> fees.
// Nothing is promised that the shop has not written down. A budget the customer names is kept on the chat (draft.budget).
const OBJECTIONS = [
  ["price", /\b(too (?:expensive|costly|much)|expensive|costly|dam beshi|beshi dam|kom (?:hobe|koren|korun|den)|discount|less(?:er)? price|cheaper)\b|দাম বেশি|দাম কম|কম হবে|ছাড় হবে|ডিসকাউন্ট/i],
  ["trust", /\b(original|real|fake|authentic|trust|quality (?:kemon|bhalo|good)|guarantee|asol|nokol)\b|আসল|নকল|বিশ্বাস|কোয়ালিটি কেমন|গ্যারান্টি/i],
  ["delivery", /\b(delivery charge (?:beshi|high|too)|shipping (?:cost|fee) (?:high|too)|late delivery|deri hobe)\b|ডেলিভারি চার্জ বেশি|দেরি হবে/i],
];
async function objectionAnswer(org, settings, conv, words, draft) {
  const t = String(words || "").trim();
  if (!t || t.length > 200) return null;
  const budget = recommend.budgetIn(t);
  if (budget) { conv.draft = { ...(conv.draft || {}), budget }; conv.markModified?.("draft"); }
  const kind = OBJECTIONS.find(([, re]) => re.test(t))?.[0];
  if (!kind) return null;
  const en = V.detectLanguage(t) === "en", productId = draft.items?.[0]?.productId || conv.lastProductIds?.[0] || "";
  const p = productId ? await Product.findOne({ _id: productId, organizationId: org, archived: { $ne: true } }).lean() : null;
  const lines = [];
  if (kind === "price") {
    const now = new Date();
    const promos = await Promotion.find({ organizationId: org, aiMayOffer: true, status: "active", $and: [{ $or: [{ startsAt: null }, { startsAt: { $lte: now } }] }, { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] }] }).limit(2).lean();
    for (const x of promos) lines.push(en ? `Offer: ${x.name}${x.code ? ` (code ${x.code})` : ""}.` : `অফার: ${x.name}${x.code ? ` (কোড ${x.code})` : ""}।`);
    // "Any discount or offer running now?" with no product in view: the products that have an offer price right now (it
    // said "no discount" while a product was on offer)
    if (!p) {
      const offers = (await catalogue.onSale(org)).filter((x) => activeOffer(x)).slice(0, 3);
      if (offers.length) lines.push((en ? "On offer now:\n" : "এখন অফারে আছে:\n") + offers.map((x) => `• ${x.name}: ${taka(Math.min(...x.variants.map((v) => priceOf(x, v))))} (🏷️ ${offerLabel(activeOffer(x))})`).join("\n"));
    }
    const price = p ? Math.min(...p.variants.map((v) => priceOf(p, v))) : 0, limit = budget || (price ? Math.floor(price * 0.85) : 0);
    if (limit) {
      const r = await recommend.recommend(org, { budget: limit, text: p?.category || "", limit: 3 });
      const cheaper = r.matches.filter((x) => x._id !== productId && x.price < (price || Infinity)).slice(0, 3);
      if (cheaper.length) lines.push((en ? "Within a lower budget:\n" : "কম বাজেটে:\n") + cheaper.map((x) => `• ${x.name}: ${taka(x.price)}`).join("\n"));
    }
    if (!lines.length) lines.push(p ? (en ? "This is our fixed price; we don't have a discount on it right now." : "এটি আমাদের নির্ধারিত দাম, এই মুহূর্তে এতে ছাড় নেই।") : (en ? "We don't have a discount running right now." : "এই মুহূর্তে কোনো ছাড় চলছে না।"));
    if (!budget) lines.push(en ? "What is your budget? I can show you what fits." : "আপনার বাজেট কত? সেই অনুযায়ী দেখাতে পারি 😊");
  } else if (kind === "trust") {
    const days = settings.commerce?.returnDays;
    if (days) lines.push(en ? `You can return it within ${days} days.` : `${days} দিনের মধ্যে রিটার্ন করতে পারবেন।`);
    if (settings.commerce?.cod !== false) lines.push(en ? "You can pay cash on delivery, after you see the product." : "প্রোডাক্ট হাতে পেয়ে ক্যাশ অন ডেলিভারিতে টাকা দিতে পারবেন।");
    const warranty = p?.attributes?.warranty || p?.attributes?.warrantyDuration;
    if (warranty) lines.push(en ? `Warranty: ${warranty}.` : `ওয়ারেন্টি: ${warranty}।`);
    if (!lines.length) return null; // nothing written down: the model or a person answers
  } else {
    const zones = (settings.zones?.length ? settings.zones : DEFAULT_ZONES).slice(0, 4);
    lines.push((en ? "Delivery charges:\n" : "ডেলিভারি চার্জ:\n") + zones.map((z) => `• ${z.name}: ${taka(z.fee)}`).join("\n"));
    if (settings.ai.deliveryTime) lines.push(en ? `Delivery time: ${settings.ai.deliveryTime}.` : `ডেলিভারি সময়: ${settings.ai.deliveryTime}।`);
  }
  return { text: lines.join("\n"), intent: `objection:${kind}`, ...(p ? { productId: p._id } : {}) };
}

// Live prices and stock as text (for the n8n agent): never from a model
async function liveFacts(org, text) {
  const settings = await aiSettings(org);
  const k = await knowledgeFor(org, settings, text, null, [], true);
  return { text: k.text };
}
// The n8n agent's text: the same checks as our own answers, then sent, or handed to a person
async function checkAndSend(org, conv, aiText, question) {
  const settings = await aiSettings(org);
  const facts = await liveFacts(org, question);
  const found = await knowledge.search(org, question);
  const d = V.parseJSON(aiText);
  // Only the agreed JSON is an answer. Anything else (a model thinking aloud, an error text) is never shown to a customer:
  // our own pipeline answers instead.
  if (!d || typeof d !== "object" || (typeof d.reply !== "string" && !d.needsHuman)) { await answerNow(org, conv, question); return { sent: true, by: "backend", reason: "the agent's text was not in the agreed format" }; }
  const reply = String(d.reply || "").trim().slice(0, 1500);
  const given = `${facts.text}\n${found.facts.map((f) => f.text).join("\n")}`;
  const bad = !reply ? (d.needsHuman ? [] : ["empty"]) : [...groundingProblems({ reply }, given, `${given}\n${question}`), ...intentSpec.verify(reply, { channel: "inbox", customerText: question }).filter((x) => !x.startsWith("R2"))];
  if (d?.needsHuman || bad.length) { await handToHuman(org, conv, bad.length ? `Answer rejected: ${bad.join("; ")}` : "The AI asked for a person", settings.ai.handoffMessage); return { sent: false, reason: bad.join("; ") || "handoff" }; }
  const m = await messenger.reply(org, conv, "ai", reply);
  m.meta = { via: "n8n agent", sources: found.facts.slice(0, 3).map((f) => f.id) };
  conv.slaDueAt = null;
  return { sent: !m.error };
}
async function answerNow(org, conv, question) {
  const settings = await aiSettings(org);
  let error = null;
  const r = await askAgent(org, settings, conv, question, await customerHistory(org, conv)).catch((e) => { error = e; return { answer: { needsHuman: true, handoffReason: e.code === "AI_NOT_LIVE" ? "No approved answer, and the AI may not write one yet (benchmark not passed)" : e.message } }; });
  if (error && isTransient(error)) return notAnsweredYet(org, conv, question, aiOff() ? RETRY_MS.length : 0, aiOff() ? "the AI model is switched off" : error.message, settings); // slow, not wrong: try again
  if (r.answer.needsHuman) return handToHuman(org, conv, r.answer.handoffReason || "not sure", settings.ai.handoffMessage);
  const m = await messenger.reply(org, conv, "ai", r.answer.reply);
  m.meta = { via: "model", confidence: r.answer.confidence };
}

// Product photos after the reply: the ones the AI chose (by id or name), or, when the customer asked for a photo
// or the reply says one is below, the products this chat is about (order draft, shared post, customer's photo).
// Max 3, and not a photo sent in the last hour unless the customer asks again.
// No photo to send? The customer is told honestly and the shop gets an alert to add the photo.
// "\bpic" alone also matched "pick up" (a pickup question got three product photos)
const PHOTO_WORDS = /ছবি|ফটো|দেখান|দেখাও|chobi|chobe|\bpics?\b|\bpik\b|picture|photo|dekhan|dekhao/i;
const PHOTO_PROMISE = /ছবি নিচে|নিচে দিলাম|নিচে দিচ্ছি|👇/;
// A turn about the shop, not a product: "where is your shop? pickup?" got three unrelated product photos the model chose
const INFO_WORDS = /deliver|shipping|courier|charge|\bpay|payment|bkash|nagad|cash on|\bcod\b|return|exchange|refund|ferot|bodla|change kor|policy|policies|niyom|\bopen|opening|hours|\bclose|closing|khola|bondho|address|located|location|kothay|kothai|pick ?up|showroom|outlet|ডেলিভারি|চার্জ|পেমেন্ট|বিকাশ|নগদ|রিটার্ন|এক্সচেঞ্জ|ফেরত|রিফান্ড|বদল|নিয়ম|খোলা|বন্ধ|ঠিকানা|কোথায়|পিকআপ|শোরুম/i;
const namesIn = (text, p) => { const t = String(text || "").toLowerCase(); return [p.name, p.nameBn].filter((n) => n && n.trim().length >= 3).some((n) => t.includes(n.toLowerCase())); };
const infoTurn = (words, products = []) => INFO_WORDS.test(String(words || "")) && !products.some((p) => namesIn(words, p));
// a message that is only a quantity: "12 units", "12", "১২টা", "10 ta lagbe" (no product, no question)
const BARE_QTY = /^\s*(?:[0-9]+|[০-৯]+)\s*(?:units?|pcs?|pieces?|nos?|ta|ti|to|khana|টা|টি|খানা|ইউনিট|পিস)?\s*(?:lagbe|nibo|nebo|chai|dao|din|den|দিন|দেন|লাগবে|নিব|নেব|চাই)?\s*[.!।]?\s*$/i;
const THIS_ONE = /\b(?:eta|eita|eitar|etar|ota|oita|this|it|that)\b|এটা|এটি|এইটা|ওটা/i;
// The photos the model chose are sent only for a product this turn is about: named by the customer, "eta / this" for the
// product of the chat, or named in the reply when the customer asked what there is or what to buy
function photosForTurn(words, answer, chosen, contextIds = []) {
  const t = String(words || "");
  const browse = CATALOG_ASK.test(t) || recommend.asksForSuggestion(t);
  const kindAsked = (p) => p.category && p.category.trim().length >= 3 && t.toLowerCase().includes(p.category.toLowerCase().trim()); // "black abaya ache?"
  return chosen.filter((p) => namesIn(t, p) || (THIS_ONE.test(t) && contextIds.includes(p._id)) || ((browse || kindAsked(p)) && namesIn(answer.reply, p)));
}
// Only the best match counts: "Eid Panjabi er chobi" matched "Embroidered Eid Panjabi" with two words and also sent
// "Cotton Panjabi" and "Eid Family Combo" for one word each. Equal best matches ("borkar pic") are all kept, at most 3;
// a turn that matches nothing gets no photo (the customer is asked which product).
function bestPhotoMatches(ownWords, products) {
  const words = normalizeText(ownWords || "").split(" ").filter((w) => w.length > 2 && !PHOTO_WORDS.test(w));
  const about = (p) => normalizeText(`${p.name} ${p.nameBn || ""} ${p.category || ""} ${(p.info || []).map((i) => `${i.label} ${i.value}`).join(" ")} ${p.description || ""}`);
  const named = (p) => normalizeText(`${p.name} ${p.nameBn || ""}`);
  // a word of the product's own name counts twice: "Eid Panjabi" is the Eid Panjabi, not the combo whose text mentions one
  const score = (p) => { const a = about(p), n = named(p); return words.reduce((s, w) => s + (n.includes(w) ? 2 : a.includes(w) ? 1 : 0), 0); };
  const scored = products.filter((p) => p.imageUrl).map((p) => ({ p, s: score(p) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  return scored.filter((x) => x.s === scored[0].s).slice(0, 3).map((x) => x.p);
}
// A reply that is only an amount ("৳6,800") says which product it is about, when exactly one product has that price
const ONLY_AMOUNT = /^(?:৳|tk\.?|taka)?\s*[\d০-৯][\d০-৯,.]*\s*(?:৳|tk\.?|taka|টাকা)?$/i;
function namePrice(reply, words, products) {
  const r = String(reply || "").trim().replace(/[.।!\s]+$/, "");
  if (!ONLY_AMOUNT.test(r)) return reply;
  const n = Number(r.replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d)).replace(/[^\d.]/g, ""));
  const hits = products.filter((p) => (p.variants || []).some((v) => priceOf(p, v) === n));
  if (hits.length !== 1) return reply;
  const name = hits[0].name, lang = V.detectLanguage(words);
  return lang === "bn" ? `${name}-এর দাম ${r}।` : lang === "banglish" ? `${name} er dam ${r}.` : `${name}: ${r}.`;
}
async function sendProductPhotos(org, conv, products, answer, ownWords, draft) {
  const asked = PHOTO_WORDS.test(ownWords || "");
  if (!asked && infoTurn(ownWords, products)) return; // address, hours, delivery, payment, returns: no product photos
  const promised = PHOTO_PROMISE.test(answer.reply || "");
  const find = (x) => products.find((p) => p._id === String(x)) || products.find((p) => p.name.toLowerCase() === String(x).toLowerCase().trim());
  let wanted = photosForTurn(ownWords, answer, (Array.isArray(answer.photos) ? answer.photos : []).map(find).filter(Boolean), [...(draft.items || []).map((i) => i.productId), ...(conv.lastProductIds || [])]);
  if (!wanted.length && (asked || promised)) wanted = [...(draft.items || []).map((i) => i.productId), ...(conv.lastProductIds || [])].map(find).filter(Boolean);
  // "বোরকার পিক দেন" without a product name: the products with a photo that best match their words (at most 3)
  if (!wanted.length && (asked || promised)) wanted = bestPhotoMatches(ownWords, products);
  wanted = [...new Map(wanted.map((p) => [p._id, p])).values()].slice(0, 3);
  if (wanted.length) conv.lastProductIds = wanted.map((p) => p._id);

  const recent = new Set(conv.messages.filter((m) => m.image && m.from !== "customer" && Date.now() - new Date(m.at || 0) < 3600e3).map((m) => m.image));
  const toSend = wanted.filter((p) => p.imageUrl && (asked || !recent.has(p.imageUrl)));
  // one product and the customer wants to see it: all its pictures (at most 3)
  const pictures = toSend.length === 1 && asked ? photos.picturesOf(toSend[0]).slice(0, 3).map((image) => [toSend[0], image]) : toSend.map((p) => [p, p.imageUrl]);
  for (const [p, image] of pictures) await messenger.replyPhoto(org, conv, "ai", { image, publicUrl: photos.publicPhotoUrl(image), caption: `📷 ${p.name}` });
  if (toSend.length || !(asked || promised)) return;

  const noPhoto = wanted.filter((p) => !p.imageUrl);
  if (noPhoto.length) {
    const names = noPhoto.map((p) => p.name).join(", ");
    await messenger.reply(org, conv, "ai", `দুঃখিত, ${names}-এর ছবি এই মুহূর্তে আমার কাছে নেই। আমাদের টিম শিগগিরই ছবি পাঠিয়ে দেবে 🙏`);
    await notify(org, `${conv.customerName} wants a photo of ${names}`, "Send one from Chats now (📷). Add a photo in Products and the AI sends it by itself next time.", `inbox?open=${conv._id}`);
  } else if (!wanted.length) {
    await messenger.reply(org, conv, "ai", "কোন প্রোডাক্টের ছবি দেখতে চান? নামটা লিখুন, এখনই পাঠিয়ে দিচ্ছি 🙏");
  }
}

// The AI is asking which size/colour/option: offer the options that can be ordered as buttons (max 11)
function optionButtons(draft, products) {
  const item = (draft.items || []).find((i) => !i.variantId && i.variantCount > 1);
  const p = item && products.find((x) => x._id === item.productId);
  if (!p) return [];
  return p.variants.filter((v) => v.name !== "Default" && (p.alwaysAvailable || v.available > 0)).map((v) => v.name).slice(0, 11);
}

// A shared post or reel: its caption (from the message, or asked from Facebook / Instagram when it is the shop's own post)
// and the shop's products named in it
async function sharedPost(org, conv, shared, captions) {
  const s = shared.find((x) => x.title || x.id);
  let caption = s?.title || captions.find(Boolean) || "";
  if (!caption && s?.id && !messenger.offFacebook(conv)) {
    const page = await messenger.pageOf(org, conv.pageId);
    const field = /^ig_/.test(s.type) || conv.channel === "Instagram" ? "caption" : s.type === "reel" ? "description" : "message";
    const r = await graph(`/${s.id}`, { token: decrypt(page.accessToken), params: { fields: field } }).catch(() => ({})); // works for the shop's own posts
    caption = r[field] || "";
  }
  if (!caption) return null;
  const products = await Product.find({ organizationId: org, archived: { $ne: true } }).select("name nameBn").lean();
  return { caption, products: productsIn(caption, products, 3) };
}

// The product an ad shows: from its title, then the post text, then its photo compared with the shop's photos
async function productFromAd(org, conv, ad) {
  const products = await Product.find({ organizationId: org, archived: { $ne: true } }).select("name nameBn info imageUrl").sort({ updatedAt: -1 }).limit(150).lean();
  let found = ad.title ? productsIn(ad.title, products, 3) : [];
  let caption = "";
  if (!found.length && ad.postId && !messenger.offFacebook(conv)) {
    const page = await messenger.pageOf(org, conv.pageId);
    const r = await graph(`/${ad.postId}`, { token: decrypt(page.accessToken), params: { fields: "message" } }).catch(() => ({}));
    caption = r.message || "";
    if (caption) found = productsIn(caption, products, 3);
  }
  if (!found.length && ad.photoUrl && vision.visionReady()) {
    const seen = await vision.describePhoto(ad.photoUrl, products).catch(() => null);
    const p = seen?.productId && products.find((x) => x._id === seen.productId);
    if (p) found = [p];
    if (!caption && seen?.text) caption = seen.text;
  }
  return { products: found, caption };
}

// "Oi product somporke details jante chai" / "বিস্তারিত" / the card's "Details" button: everything the shop wrote about the
// product of the chat (or the one named), with its live price and stock, from the database
const DETAILS_ASK = /\b(?:details?|detail|specs?|specifications?|features?|bistarito|bistarit|somporke|shomporke|about it|tell me more|more info)\b|বিস্তারিত|সম্পর্কে|ফিচার|স্পেসিফিকেশন/i;
async function detailsAnswer(org, conv, words) {
  const t = String(words || "").trim();
  if (!t || t.length > 120 || !DETAILS_ASK.test(t)) return null;
  const all = await catalogue.onSale(org);
  let p = namedProducts(all, normalizeText(t));
  if (p.length !== 1) p = (conv?.lastProductIds || []).length === 1 ? all.filter((x) => String(x._id) === String(conv.lastProductIds[0])) : [];
  if (p.length !== 1) return null;
  const x = p[0], lg = flow.languageOf(t, writtenIn);
  const info = [...attributeLines(x), ...(x.info || []).filter((i) => i.value && !/remarks|discount tp|cost/i.test(i.label || "")).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value))].slice(0, 8);
  const about = String(x.description || "").replace(/\s+/g, " ").trim().slice(0, 400);
  const ask = SW.stockState(x).state === "out" ? "" : { en: "Would you like to order? Tell me how many.", banglish: "Order korte chaile koyta lagbe janan 😊", bn: "অর্ডার করতে চাইলে কয়টি লাগবে জানান 😊" }[lg];
  const text = [SW.productFacts(x, lg, { all }), ...info.map((l) => `• ${l}`), about, ask].filter(Boolean).join("\n");
  return { text, intent: "product_details", productId: x._id, photo: x.imageUrl ? x : null };
}

// A photo the customer sent: which of our products it shows (services/imageMatch.js: the printed name / model code read
// by OCR, the picture's hash against our product photos, a vision model when one is loaded). One product: its name,
// live price and stock at once, from the database; up to three close ones: "which one?"; none: said honestly, with how
// to tell us. Never "no photo model is running": OCR and the picture hash need no AI model.
// -> { handled: true } when it answered, or { text } for the AI (a photo of writing: a name, an address, a receipt)
async function photoTurn(org, conv, image) {
  const all = await catalogue.onSale(org);
  const seen = await imageMatch.identify(org, image, all);
  const lang = flow.chatLanguage(conv, "", writtenIn);
  const how = seen.stages.length ? seen.stages.map((x) => ({ ocr: "printed text", hash: "picture", vision: "vision model" }[x] || x)).join(" + ") : seen.note || "nothing";
  const answer = async (text, intent, ids) => {
    gateway.ruleAnswer(org, "support.reply");
    const m = await messenger.reply(org, conv, "ai", text);
    m.meta = { via: "photo", intent, confidence: 100 };
    if (ids?.length) conv.lastProductIds = ids.map(String);
    conv.slaDueAt = null;
    return { handled: true };
  };
  if (seen.best) {
    messenger.addMessage(conv, "system", `📷 Photo matched: ${seen.best.name}${seen.code ? ` (code ${seen.code})` : ""} · by ${how}`);
    await switchProduct(org, conv, seen.best, "photo");
    const ask = SW.stockState(seen.best).state === "out" ? "" : { en: "Would you like to order? Tell me how many.", banglish: "Order korte chaile koyta lagbe janan 😊", bn: "অর্ডার করতে চাইলে কয়টি লাগবে জানান 😊" }[lang];
    return answer([SW.productFacts(seen.best, lang, { all, count: true }), ask].filter(Boolean).join("\n"), "photo_product", [seen.best._id]);
  }
  if (seen.candidates.length) { // unsure: the close ones (a look-alike banner too), and the customer says which
    const list = seen.candidates.slice(0, 3).map((c) => c.p);
    messenger.addMessage(conv, "system", `📷 Photo: ${list.length} close product${list.length > 1 ? "s" : ""} (${list.map((p) => p.name).join(", ")}) · by ${how}${seen.code ? ` · code read: ${seen.code}` : ""}`);
    const one = list.length === 1;
    const head = one ? { en: "Is it this one?", banglish: "Eta ki ei product ta?", bn: "এটি কি এই পণ্যটি?" }[lang] : { en: "This looks like one of these:", banglish: "Eta ei product gulor moddhe ekta mone hocche:", bn: "এটি এই পণ্যগুলোর একটি মনে হচ্ছে:" }[lang];
    const ask = one ? { en: "If not, write the product name or code and I'll tell you the price and stock 😊", banglish: "Na hole product er nam ba code likhe din, dam ar stock janiye dibo 😊", bn: "না হলে পণ্যের নাম বা কোড লিখুন, দাম আর স্টক জানিয়ে দেব 😊" }[lang] : { en: "Which one is it?", banglish: "Kon ta? Nam likhe dile dam ar stock janiye dibo 😊", bn: "কোনটি? নাম লিখলেই দাম আর স্টক জানিয়ে দেব 😊" }[lang];
    return answer(`${head}\n${list.map((p) => SW.listLine(p, lang)).join("\n")}\n${ask}`, "photo_choice", list.map((p) => p._id));
  }
  messenger.addMessage(conv, "system", `📷 Photo read (${how}): no product of the shop in it${seen.text ? ` · written: "${seen.text.slice(0, 160)}"` : ""}`);
  // a payment screenshot (bKash / Nagad / Rocket): its TrxID and amount are checked like typed ones (trxTurn)
  const shotClaim = seen.text ? require("./payments").parseTrxClaim(seen.text) : null;
  if (shotClaim && (await trxTurn(org, conv, shotClaim, conv.draft || {}, lang))) return { handled: true };
  // a photo of writing (a name, phone, address or a payment receipt): its words go to the AI like typed text
  if (seen.text && (/(\+?88)?0?1[3-9]\d{8}|[০-৯]{11}|road|house|village|thana|district|রোড|বাসা|গ্রাম|থানা|জেলা|trx|transaction|bkash|nagad|বিকাশ|নগদ/i.test(seen.text) || /[ঀ-৿]{3,}.*[ঀ-৿]{3,}/.test(seen.text))) {
    return { text: `[Customer sent a photo. Written in it: "${seen.text.slice(0, 500)}". If this is their name, phone or address, use it for the order exactly like typed text. Do not ask for another photo]` };
  }
  if (seen.description) return { text: `[Customer sent a photo: ${seen.description}. It is not clearly one of our products: say what you see and suggest our closest products (same type / colour). Do not ask for another photo]` };
  const example = all.map((p) => [...PM.codesOf(p.name)][0] && p.name.match(/\b[A-Z]{1,4}[- ]?\d{2,5}\b/)?.[0]).find(Boolean) || "";
  const eg = example ? { en: ` (e.g. "${example}")`, banglish: ` (jemon "${example}")`, bn: ` (যেমন "${example}")` }[lang] : "";
  return answer({ en: `Got your photo 🙏 but I can't tell which of our products it is. Write the product name or its code${eg} and I'll tell you the price and stock right away.`, banglish: `Chobi ta peyechi 🙏 Tobe eta amader kon product seta nishchit hote parchi na. Product er nam ba code${eg} likhe dile ekhuni dam ar stock janiye dibo.`, bn: `ছবিটি পেয়েছি 🙏 তবে এটি আমাদের কোন পণ্য, তা নিশ্চিত হতে পারছি না। পণ্যের নাম বা কোড${eg} লিখে দিলে এখনই দাম আর স্টক জানিয়ে দেব।` }[lang], "photo_unknown");
}

// "আগেরটা আবার দেন": the last order as a new draft at today's price and stock, then the usual card and Confirm
async function reorderTurn(org, settings, conv, words, d) {
  const lang = flow.chatLanguage(conv, words, writtenIn);
  const found = await reorder.lastOrderFor(org, conv);
  gateway.ruleAnswer(org, "support.reply");
  if (!found) { await sendOrderText(org, conv, reorder.noOrderText(lang), { intent: "reorder" }); return true; }
  const all = (await catalogue.onSale(org)).map(flow.plain);
  const p = reorder.plan(found, all);
  if (!p.items.length) { await sendOrderText(org, conv, reorder.nothingLeftText(p, lang), { intent: "reorder" }); return true; }
  messenger.addMessage(conv, "system", `🔁 Reorder of #${p.orderNo} asked: ${p.items.length} item(s) at today's prices${p.gone.length ? ` · no longer sold: ${p.gone.join(", ")}` : ""}`);
  // an order already being put together: previous / new / both, like any other new product (askPrevious)
  if ((d.items || []).length && d.status !== "placed") return askPrevious(org, conv, all, d, p.items, lang, p.details);
  if (d.status === "placed" || conv.draft?.status === "placed") { conv.draft = { items: [], status: "collecting", version: (conv.draft?.version || 0) + 1 }; conv.markModified("draft"); }
  const draft = updateDraft(conv, settings, all, { items: p.items, ...p.details });
  conv.lastProductIds = p.items.map((i) => i.productId);
  await saveCart(org, conv, draft);
  await sendOrderText(org, conv, reorder.introText(p, lang), { intent: "reorder" });
  return askNext(org, conv, settings, all, draft, lang, { started: true });
}

// A wallet payment's TrxID in the chat (or read from a screenshot): checked in code, a person verifies the statement
const TRX_TEXT = {
  submitted: { bn: (r) => `✅ আপনার ${r.walletName} TrxID ${r.trxId} পেয়েছি${r.amount ? ` (${taka(r.amount)})` : ""}। অর্ডার #${r.orderNo} এর মোট ${taka(r.expected)} এর সাথে মিলিয়ে আমাদের টিম কনফার্ম করবে 🙏`, banglish: (r) => `✅ Apnar ${r.walletName} TrxID ${r.trxId} peyechi${r.amount ? ` (${taka(r.amount)})` : ""}. Order #${r.orderNo} er mot ${taka(r.expected)} er sathe miliye amader team confirm korbe 🙏`, en: (r) => `✅ Got your ${r.walletName} TrxID ${r.trxId}${r.amount ? ` (${taka(r.amount)})` : ""}. Our team will match it with order #${r.orderNo} (${taka(r.expected)}) and confirm 🙏` },
  mismatch: { bn: (r) => `আপনার TrxID ${r.trxId} পেয়েছি। তবে আপনি ${taka(r.amount)} বলেছেন, অর্ডার #${r.orderNo} এর মোট ${taka(r.expected)}। আমাদের টিম মিলিয়ে দেখে জানাবে 🙏`, banglish: (r) => `Apnar TrxID ${r.trxId} peyechi. Tobe apni ${taka(r.amount)} bolechen, order #${r.orderNo} er mot ${taka(r.expected)}. Amader team miliye dekhe janabe 🙏`, en: (r) => `Got TrxID ${r.trxId}. You said ${taka(r.amount)}, but order #${r.orderNo} comes to ${taka(r.expected)}. Our team will check it and let you know 🙏` },
  duplicate: { bn: (r) => `TrxID ${r.trxId} আগেই জমা দেওয়া হয়েছে 🙏 নতুন পেমেন্ট করলে সেটির TrxID লিখুন।`, banglish: (r) => `TrxID ${r.trxId} age i joma deya hoyeche 🙏 Notun payment korle setar TrxID likhun.`, en: (r) => `TrxID ${r.trxId} was already submitted 🙏 For a new payment, send its own TrxID.` },
  bad_format: { bn: (r) => `TrxID ${r.trxId} ঠিক মনে হচ্ছে না 🙏 ${r.walletName} এর SMS থেকে TrxID টি আবার দেখে লিখুন।`, banglish: (r) => `TrxID ${r.trxId} thik mone hocche na 🙏 ${r.walletName} er SMS theke TrxID ta abar dekhe likhun.`, en: (r) => `TrxID ${r.trxId} doesn't look right 🙏 Please check it in the ${r.walletName} SMS and send it again.` },
  noted: { bn: (r) => `✅ TrxID ${r.trxId} নোট করলাম। অর্ডারটি কনফার্ম হলে আমাদের টিম পেমেন্ট মিলিয়ে দেখবে 🙏`, banglish: (r) => `✅ TrxID ${r.trxId} note korlam. Order ta confirm hole amader team payment miliye dekhbe 🙏`, en: (r) => `✅ Noted TrxID ${r.trxId}. Our team will match the payment once the order is confirmed 🙏` },
};
async function trxTurn(org, conv, claim, d, lang) {
  const payments = require("./payments");
  const L = ["bn", "banglish", "en"].includes(lang) ? lang : "bn";
  const walletName = payments.WALLETS[claim.wallet]?.name || "bKash / Nagad / Rocket";
  const say = async (key, r) => { gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", TRX_TEXT[key][L]({ walletName, ...claim, ...r })); if (m) m.meta = { via: "rules", intent: "payment_trx", confidence: 100 }; conv.slaDueAt = null; return true; };
  const order = await Order.findOne({ organizationId: org, $or: [{ conversationId: String(conv._id) }, ...(conv.psid ? [{ psid: conv.psid }] : [])], status: { $nin: ["cancelled", "returned", "delivered", "completed"] }, paid: { $ne: true } }).sort({ createdAt: -1 }).select("_id").lean();
  if (!order) {
    if (!(d.items || []).length || d.status === "placed") return false; // nothing to pay for: the usual answer
    const fmt = await payments.claimTrx(org, { trxId: claim.trxId, wallet: claim.wallet, amount: claim.amount }); // format / used-before only (no order yet)
    if (fmt.status === "bad_format" || fmt.status === "duplicate") return say(fmt.status, {});
    conv.draft = { ...d, trxClaim: { trxId: claim.trxId, wallet: claim.wallet, amount: claim.amount } }; conv.markModified("draft");
    messenger.addMessage(conv, "system", `💳 TrxID ${claim.trxId} noted on the open order (checked when it is placed)`);
    return say("noted", {});
  }
  const r = await payments.claimTrx(org, { orderId: order._id, trxId: claim.trxId, wallet: claim.wallet, amount: claim.amount });
  messenger.addMessage(conv, "system", `💳 TrxID ${claim.trxId}: ${r.status}${r.amountMatches === false ? ` (৳${claim.amount} said, ৳${r.expected} due)` : ""}`);
  if (r.status === "submitted") return say(r.amountMatches === false ? "mismatch" : "submitted", r);
  return say(r.status === "no_order" ? "noted" : r.status, r);
}

// "Suggest reply" button for staff
async function suggestReply(org, conv) {
  const settings = await aiSettings(org);
  const k = await knowledgeFor(org, settings, conv.messages.slice(-6).map((m) => m.text).join(" "), conv.draft);
  const chat = conv.messages.slice(-20).map((m) => `${m.from.toUpperCase()}: ${m.text}`).join("\n");
  return askAI({
    task: "support.suggest", org,
    system: `You help a shop's staff member reply to a customer. Use ONLY the business info. Return JSON: {"summary":"1-2 sentences: what the customer wants","reply":"a reply in the customer's language"}`,
    user: `${k.text}\n\nCHAT:\n${chat}`,
    temperature: 0.4, maxTokens: 600,
  });
}

module.exports = { _test: { orderTurn, draftTurn, severalProducts, recentProductIds, reorderTurn, trxTurn, readerQty, expressOfferText, expressTurn, EXPRESS_YES, EXPRESS_NO, handoffReasonFor, extractItems }, putAsideOldCart, deliveryFeeAnswer, noteUrgency, priceUrgency,
  photoTurn, severalProducts, qtyFor, productWords, extractItems, productByCode, detailsAnswer, namedProducts, smallTalk, handoffText, handoffReasonFor, suggestAnswer, objectionAnswer, OBJECTIONS, factValues, canCache, liveFacts, checkAndSend, answerNow, directAnswer, groundingProblems, aiSettings, updateDraft, draftTotal, draftMissing, placeOrderFromDraft, orderPlacedText, handleCustomerMessage, suggestReply, attachmentText, isGreeting, greetingReply, faqAnswer, isTransient, categoryWords, withoutNames, askedColour, askedSize, variantAnswer, catalogAnswer, CATALOG_ASK, priceListAnswer, productAnswer, priceOnly, greetingLanguage, categoryAnswer, ASK_IDENTITY, IDENTITY_TEXT, STORE_ASK, STORE_FACT, productPriceProblems, LIST_MAX, HUMAN_WORDS, POLICY_QUESTION, photosForTurn, infoTurn, FAQ_TOPICS, FAQ_FILLER, replyLanguage, PHOTO_WORDS, writtenIn, bestPhotoMatches, namePrice };
