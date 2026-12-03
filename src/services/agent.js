// AI sales agent for Messenger and Instagram chats.
//
// How one customer message is handled (handleCustomerMessage):
//   1. If the bot is waiting for "Confirm" and the customer confirms -> place the order (no AI involved).
//   2. Complaints, refunds, "talk to a human" -> hand the chat to a person.
//   3. Otherwise ask the AI. It answers from your products + knowledge and fills the order "draft".
//   4. When the draft is complete the bot sends a summary with Confirm / Change buttons.
// Also: a returning customer's name/phone/address come from their last order (not asked again),
// sizes/options are offered as buttons, the AI can tell the customer how their orders are doing,
// a photo the customer sends is described by a vision model (services/vision.js) before the AI answers,
// a voice message is turned into text (lib/voice.js), and the AI can send product photos (services/photos.js).
// The AI never decides prices, delivery fees or totals: those come from the database (services/orders.js).
const { Product, Organization, Order, Promotion } = require("../models");
const vision = require("./vision");
const voice = require("../lib/voice");
const photos = require("./photos");
const { STATUS_LABEL } = require("./orders");
const { blockedReason } = require("./account");
const { askAI, aiReady } = require("../lib/ai");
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
const { introText, fillIntro } = require("../lib/intro");
const { priceOf, fullPriceOf } = require("./stock");
const { activeOffer, offerLabel } = require("../lib/offer");
const { createOrder, findPromotion } = require("./orders");
const messenger = require("./messenger");
const { productsIn } = require("../lib/productMatch");
const { optionLine } = require("../lib/optionGrid");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const time = require("../lib/time");
const gateway = require("../ai/gateway");
const recommend = require("./recommend");
const { sha256 } = require("../lib/crypto");

const CONFIRM_WORDS = /^(confirm(ed)?|yes|yeah|yep|ok(ay)?|done|sure|হ্যাঁ|হ্যা|হা|জি|জ্বি|ঠিক আছে|কনফার্ম|ওকে|ji|hae|ha)$/i;
const CHANGE_WORDS = /^(change|edit|বদল|পরিবর্তন)/i;
const HUMAN_WORDS = /(human|real person|agent|manush|মানুষ|complain|অভিযোগ|refund|রিফান্ড|ফেরত দিতে|damaged|broken|নষ্ট|ভাঙা|fraud|প্রতারণা|scam)/i;
const ATTACHMENT_ONLY = /^\[(image|audio|video|file|fallback|template|sticker|share|post|ig_post|story_mention|story|ig_story|media|reel|ig_reel)(, \w+)*\]$/i;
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
  const o = await Organization.findById(org).select("ai zones name suspended expiresAt graceDays support commerce returnPolicy").lean();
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
    const offer = activeOffer(p);
    const priceText = (v) => (offer ? `${taka(priceOf(p, v))} (OFFER, normal price ${taka(fullPriceOf(p, v))})` : taka(priceOf(p, v)));
    if (!full.has(p._id)) {
      const opts = p.variants.filter((v) => v.name && v.name !== "Default");
      const inStock = p.alwaysAvailable || p.variants.some((v) => v.available > 0);
      const prices = [...new Set(p.variants.map((v) => priceOf(p, v)))].sort((a, b) => a - b);
      const short = opts.length ? optionLine(opts.map((v) => ({ name: v.name, price: priceOf(p, v) }))) || opts.slice(0, 8).map((v) => v.name).join(", ") + (opts.length > 8 ? "…" : "") : "";
      const about = [...(p.info || []).filter((i) => i.value).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value)), p.description, p.storeText].filter(Boolean).join("; ").replace(/\s+/g, " ").slice(0, tight ? 0 : 70);
      return `${p._id} | ${p.name}${p.nameBn ? " / " + p.nameBn : ""} | ${prices.length > 1 ? `${taka(prices[0])}–${taka(prices.at(-1))}` : taka(prices[0])}${offer ? " (OFFER)" : ""}${short ? ` | options (summary): ${short}` : ""} | ${inStock ? "in stock" : "OUT OF STOCK"}${about ? ` | about: ${about}` : ""} | photo: ${p.imageUrl ? "yes" : "no"}`;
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
  const scored = all
    .map((p) => ({ p, score: (inDraft.has(p._id) ? 100 : 0) + words.filter((w) => normalizeText(`${p.name} ${p.nameBn} ${p.category}`).includes(w)).length }))
    .sort((a, b) => b.score - a.score)
    .slice(0, tight ? 15 : 40);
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
    settings.ai.knowledge ? `BUSINESS INFO / POLICIES / FAQ:\n${relevantKnowledge(settings.ai.knowledge, recentText, tight ? 1000 : 2500)}` : "",
    `PRODUCTS (productId | name | options as variantId=name price stock | details written by the shop). Products with "options (summary)" are shown short: once the customer picks one, its full option list comes with the next message; to order it now, ask which option they want:\n${productLines(ranked, full, tight, await time.tzOf(org)) || "(no products yet)"}`,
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

// About how many tokens a text is (Bangla takes more tokens per letter than English)
const tokensOf = (s) => Math.ceil(String(s).replace(/[^\x00-\x7F]/g, "").length / 4 + String(s).replace(/[\x00-\x7F]/g, "").length / 1.6);
const PROMPT_TOKENS = Number(process.env.AI_PROMPT_TOKENS) || 4200; // the model's context, minus the answer

async function askAgent(org, settings, conv, latestText, history = { orders: [], known: null }, introSent = false, tight = false) {
  const isIntro = (m) => m.from === "ai" && /AI সহকারী/.test(m.text || ""); // the greeting is not part of the conversation
  const photoNote = (m) => m.from === "system" && /^📷 AI saw:/.test(m.text || "");
  const recent = conv.messages.filter((m) => m.from === "customer" || photoNote(m)).slice(-6).map((m) => m.text).join(" ");
  const k = await knowledgeFor(org, settings, `${recent} ${latestText}`, conv.draft, conv.lastProductIds, tight);
  const chat = conv.messages.slice(tight ? -8 : -16).filter((m) => (m.from !== "system" && !isIntro(m)) || photoNote(m))
    .map((m) => (photoNote(m) ? `(THE CUSTOMER'S PHOTO SHOWED: ${m.text.replace(/^📷 AI saw:\s*/, "")})` : `${m.from === "customer" ? "CUSTOMER" : m.from === "agent" ? "SHOP STAFF" : "YOU"}: ${m.text}`)).join("\n");
  const about = (conv.lastProductIds || []).map((id) => k.products.find((p) => p._id === String(id))).filter(Boolean);
  const d = conv.draft || {};
  const currentDraft = d.status === "placed" ? { items: [] } : { items: (d.items || []).map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })), name: d.name || "", phone: d.phone || "", address: d.address || "", district: d.district || "" };

  const system = `You are the sales assistant of a Bangladeshi online shop, chatting on ${conv.channel === "Instagram" ? "Instagram" : conv.channel === "Website" ? "the chat on the shop's own website" : "Facebook Messenger"}.
Reply in the customer's language and script (Bangla, Banglish or English). Short and warm, max 3-4 lines. Tone: ${settings.ai.tone}.${introSent ? "\nA greeting that says you are the shop's AI assistant was just sent. Do not greet or introduce yourself again: answer the message directly." : ""}
RULES
- Answer the customer's latest message directly, with the facts below. Don't start with a greeting.
- Use ONLY the business info and PRODUCTS below. Never invent prices, stock, discounts, delivery times or policies. If you don't know, say you'll check with the team and set needsHuman=true.
- To take an order you need: product (exact productId), the variantId when the product has several sizes/colours, quantity, name, phone (01XXXXXXXXX), full address with area, and district (one of Bangladesh's 64 districts).
- Ask only for what is missing, one or two things at a time.
- If something is OUT OF STOCK, say so and suggest an in-stock alternative.
- Stock counts, days and policies: use the exact words and numbers of the facts, or write {{stock:productId}}, {{price:productId}}, {{return_days}}, {{delivery_time}} and the system fills in the live value. Never write a count, a number of days or a promise that is not in the facts.
- When SUGGESTIONS are given and the customer asks what to buy, offer only those, with their prices.
- Never offer discounts, free delivery or gifts unless the business info says so. Products marked OFFER already show their sale price: tell the customer about the offer and quote that price. Never give any other discount. Never calculate totals: the system sends the exact total.
- When everything is collected set readyToConfirm=true and reply with one short line in the customer's language saying the summary is below (e.g. "অর্ডারের সামারি নিচে দিলাম 👇"). Never say the order is placed.
- needsHuman=true for complaints, refunds, damaged items, angry customers, wholesale bargaining, or when unsure.
- "draft" must always contain the FULL draft (keep known values, add new ones).
- confidence: 0-100, how sure you are that your reply is correct.
- When asking which size/colour/option, just ask: the system shows the options as buttons.
- A message like "[Customer sent a photo: …]" is a photo described by the system: answer about that product as if they had asked about it.
- If the customer wants to buy or asks about "this / it / eta" without naming a product, it is the product in "CHAT IS ABOUT" (or the one their photo showed). Ask which product only when that is empty.
- If the customer asks about an order they already placed (status, when it arrives), answer from CUSTOMER'S ORDERS ("To call" means the shop will call to confirm it). Never invent dates or tracking. To cancel or change a placed order set needsHuman=true.
- If RETURNING CUSTOMER details are given and the draft already has them, don't ask for name, phone or address again: say you'll send it to the same address and they can change it in the summary.
- Product "details" are written by the shop, often copied from a Facebook post. Read them fully and answer the customer's exact question from them in your own short, friendly words (don't paste the whole text back). Package/option prices there count. For delivery charges always use DELIVERY FEES above, even if the details say something else.
- PHOTOS: products marked "photo: yes" have a photo the system can send. When the customer asks to see a product (ছবি, pic, photo, দেখান) or asks about one specific product for the first time, put its productId in "photos" (max 3) and say the photo is below (e.g. "ছবি নিচে দিলাম 👇"). Never send the same photo twice in a row. Never write that a photo is below unless you put its productId in "photos". If they ask for photos in general (a kind of product like "বোরকার পিক", "সব ছবি", "কালেকশন"), put up to 3 matching products with "photo: yes" in "photos" (read their details to know what each product is) and name them with their prices. Never say there are no photos while products with "photo: yes" exist. If they want a photo of a product with "photo: no", say a team member will send it and set needsHuman=true with handoffReason "wants a photo of <product>".
Return JSON only: ${ANSWER_SHAPE}`;
  const known = history.known ? `RETURNING CUSTOMER (from their last order): ${history.known.name}, ${history.known.phone}, ${history.known.address}, ${history.known.district || ""}` : "";
  // Approved knowledge that fits the question (9.2). Facts that contradict each other are left out; then a person answers.
  const found = await knowledge.search(org, latestText, { limit: tight ? 3 : 6 });
  const promo = conv.draft?.items?.length ? await findPromotion(org, { subtotal: draftTotal(conv.draft).subtotal, phone: conv.draft.phone, aiOnly: true }).catch(() => null) : null;
  const approved = found.facts.length ? `APPROVED FACTS (cite the numbers you use in "sources"):\n${found.facts.map((f, i) => `[${i + 1}] ${f.text.slice(0, tight ? 250 : 500)}`).join("\n")}` : "";
  const promoText = promo ? `PROMOTION the customer may use: ${promo.promotion.name}, code ${promo.promotion.code}, saves ${taka(promo.amount)}` : "";
  const wants = recommend.asksForSuggestion(latestText) || (conv.draft?.items || []).length > 0;
  const picks = wants ? await recommend.recommend(org, { text: latestText, budget: recommend.budgetIn(latestText), productId: conv.draft?.items?.[0]?.productId || conv.lastProductIds?.[0] || "", limit: 4 }).catch(() => null) : null;
  const line = (x) => `${x.name} ${taka(x.price)} (productId ${x._id})`;
  const suggestions = picks && (picks.matches.length || picks.crossSell.length || picks.upsell.length) ? `SUGGESTIONS (chosen by rules, in stock): ${[...new Set([...picks.crossSell, ...picks.matches, ...picks.upsell].map(line))].slice(0, 6).join("; ")}` : "";
  const facts = [k.text, approved, promoText, suggestions, ordersText(history.orders, await time.tzOf(org))].join("\n"); // what an answer may be based on
  const user = [k.text, approved, promoText, suggestions, ordersText(history.orders, await time.tzOf(org)), known, `CURRENT DRAFT: ${JSON.stringify(currentDraft)}`, about.length ? `CHAT IS ABOUT: ${about.map((p) => `${p.name} (productId ${p._id})`).join(", ")}` : "", `CHAT SO FAR:\n${chat || "(new chat)"}`, `CUSTOMER (latest):\n${V.untrusted(latestText, "customer message")}`].filter(Boolean).join("\n\n");
  // Too big for the AI plan's limit: the same question, shorter (fewer products, shorter chat)
  if (!tight && tokensOf(system + user) > PROMPT_TOKENS) return askAgent(org, settings, conv, latestText, history, introSent, true);
  const answer = await askAI({ task: "support.reply", org, system, user, temperature: 0.3, maxTokens: 800, language: /^\[/.test(latestText) ? "any" : V.detectLanguage(latestText), checkText: (d) => d.reply, cacheTags: ["products", "support", "knowledge"], noCache: !!conv.messages?.length && /^sim_/.test(conv.psid), validate: (d) => { if (typeof d?.reply === "string") { const r = V.inject(d.reply, factValues(settings, k.products)); d.reply = V.liveNumbers(r.text, liveNumbersOf(k.products)).text; if (r.missing.length) return [`unknown value: ${r.missing.join(", ")}`]; } return [...groundingProblems(d, `${user}\n${system}`), ...(typeof d?.reply === "string" ? V.unsupported(d.reply, `${facts}\n${latestText}`) : []), ...(/AI সহকারী|AI assistant/i.test(d?.reply || "") && String(d.reply).length < 160 ? ["don't greet or introduce yourself: answer the customer's question"] : [])]; } }).catch((e) => {
    if (!tight && /too large|reduce your message|context length|maximum context/i.test(e.message)) return null;
    throw e;
  });
  if (!answer) return askAgent(org, settings, conv, latestText, history, introSent, true);
  // the sources of the answer, for the shop (never shown to the customer)
  answer.sourceIds = [].concat(answer.sources || []).map((n) => found.facts[Number(n) - 1]?.id).filter(Boolean);
  if (found.conflict && answer.intent === "question" && !answer.sourceIds.length) Object.assign(answer, { needsHuman: true, handoffReason: "two approved facts contradict each other" });
  // a reply that only repeats the customer's words is no answer: an approved fact or a person takes over
  if (typeof answer.reply === "string" && !answer.needsHuman && V.parrots(answer.reply, V.untrusted(latestText, "customer message"))) Object.assign(answer, { needsHuman: true, parroted: true, handoffReason: "the AI only repeated the question", reply: "" });
  return { answer, products: k.products };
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
  if (!p) return null;
  const v = p.variants.find((x) => x._id === String(item.variantId || "")) || (p.variants.length === 1 ? p.variants[0] : null);
  return {
    productId: p._id, variantId: v?._id || null, name: p.name, variantName: v && v.name !== "Default" ? v.name : "",
    qty: Math.max(1, Math.min(99, parseInt(item.qty, 10) || 1)), price: priceOf(p, v), fullPrice: activeOffer(p) ? fullPriceOf(p, v) : null, available: p.alwaysAvailable ? 999 : v ? v.available : 0, variantCount: p.variants.length,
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
    const subtotal = d.items.reduce((s, i) => s + i.price * i.qty, 0);
    d.zone = { name: zone.zone, fee: zone.freeOver && subtotal >= zone.freeOver ? 0 : zone.fee };
    if (!d.district && zone.district) d.district = zone.district;
  }
  d.version = (d.version || 0) + 1;
  conv.draft = d;
  conv.markModified("draft");
  return d;
}

function draftTotal(d) {
  const subtotal = (d.items || []).reduce((s, i) => s + i.price * i.qty, 0);
  const fee = d.zone?.fee || 0;
  return { subtotal, fee, total: subtotal + fee };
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

function summary(d) {
  const t = draftTotal(d);
  return [
    "🧾 অর্ডার সামারি",
    ...d.items.map((i) => `• ${i.name}${i.variantName ? ` (${i.variantName})` : ""} × ${i.qty} = ${taka(i.price * i.qty)}${i.fullPrice > i.price ? ` 🏷️ (অফার, আগে ${taka(i.fullPrice * i.qty)})` : ""}`),
    "",
    `পণ্যের দাম: ${taka(t.subtotal)}`,
    `ডেলিভারি (${d.zone?.name || "-"}): ${taka(t.fee)}`,
    `মোট (ক্যাশ অন ডেলিভারি): ${taka(t.total)}`,
    "",
    `👤 ${d.name}`, `📞 ${d.phone}`, `📍 ${d.address}, ${d.district}`,
    "",
    'সব ঠিক থাকলে "Confirm" লিখুন বা নিচের বাটনে চাপুন।',
  ].join("\n");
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
  const order = await createOrder(org, {
    customerName: d.name, phone: d.phone, address: d.address, district: d.district,
    items: d.items.map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })),
    paymentMethod: "COD", source: "ai_chat", confirmed: by !== "AI", // AI orders wait until the shop calls the customer
    conversationId: conv._id, psid: conv.psid, idemKey: `chat:${conv._id}:v${d.version}`,
  }, by);
  conv.draft = { ...d, status: "placed", orderNo: order.orderNo };
  conv.markModified("draft");
  conv.lastOrderNo = order.orderNo;
  await Cart.updateMany({ organizationId: org, conversationId: conv._id, status: "open" }, { status: "ordered", orderId: order._id });
  messenger.addMessage(conv, "system", `Order #${order.orderNo} created by ${by} · ${taka(order.total)}${order.duplicateOf ? ` · ⚠️ maybe the same as #${order.duplicateOf}` : ""}`);
  return order;
}

function orderPlacedText(order, settings) {
  const twice = order.duplicateOf ? `\n(আপনার আগের অর্ডার #${order.duplicateOf} টাও আছে। কল করার সময় আমরা মিলিয়ে নেব, দুবার পাঠানো হবে না।)` : "";
  if (["pending", "on_hold"].includes(order.status)) return `✅ আপনার অর্ডার #${order.orderNo} (${taka(order.total)}) পেয়েছি। কনফার্ম করতে আমাদের টিম আপনাকে কল করবে। ধন্যবাদ 🙏${twice}`;
  return `✅ আপনার অর্ডার #${order.orderNo} কনফার্ম হয়েছে! মোট ${taka(order.total)}, ক্যাশ অন ডেলিভারি।${settings.ai.deliveryTime ? ` ডেলিভারি: ${settings.ai.deliveryTime}।` : ""} ধন্যবাদ 🙏`;
}

// An order a person has to look at: above the shop's limit, or a High / Critical risk
function handoffReasonFor(order, settings) {
  const limit = settings.commerce?.highValueOver ?? 20000;
  if (limit && order.total > limit) return `High-value order #${order.orderNo} (${taka(order.total)})`;
  if (["High", "Critical"].includes(order.risk?.level)) return `${order.risk.level}-risk order #${order.orderNo} (score ${order.risk.score})`;
  return null;
}

async function confirmOrder(org, conv, settings) {
  try {
    const order = await placeOrderFromDraft(org, conv, settings, "AI");
    await messenger.reply(org, conv, "ai", orderPlacedText(order, settings));
    const why = handoffReasonFor(order, settings); // the customer sees the neutral text above, a person takes the chat (FR-COM-HO-01)
    if (why) await handToHuman(org, conv, why);
  } catch (e) {
    await handToHuman(org, conv, `Couldn't place the order: ${e.message}`, "দুঃখিত, অর্ডারটি এখনই নিতে পারিনি। আমাদের টিম শীঘ্রই আপনাকে সাহায্য করবে 🙏");
  }
}

// Main entry: the customer's message is already added to conv.messages. Caller saves conv.
// options = { images: [photo links / data URLs] } when the customer sent photos
async function handleCustomerMessage(org, conv, text, options = {}) {
  return runTenant(org, () => handleInShop(org, conv, text, options));
}
async function handleInShop(org, conv, text, { images = [], captions = [], audios = [], shared = [] } = {}) {
  const settings = await aiSettings(org);
  conv.language = V.detectLanguage(text) === "en" && /[\u0980-\u09FF]/.test(conv.lastMessage || "") ? conv.language || "bn" : V.detectLanguage(text);
  await leads.fromConversation(org, conv).catch((e) => console.warn("lead:", e.message));
  conv.lastCustomerAt = new Date();
  conv.unread = (conv.unread || 0) + 1;
  if (conv.status === "closed") conv.status = "open";
  if (require("./crm").OPT_OUT.test(String(text || "").trim())) {
    const address = conv.channel === "WhatsApp" ? conv.psid.replace(/^wa_/, "+") : conv.draft?.phone || conv.psid;
    await require("./crm").setConsent(org, { customerId: conv.customerId, address, channel: "all", granted: false, source: conv.channel, basis: "customer wrote stop" });
    return messenger.reply(org, conv, "ai", "ঠিক আছে, আপনাকে আর প্রচারণামূলক মেসেজ পাঠানো হবে না। অর্ডার বা প্রশ্ন থাকলে লিখতে পারেন 🙏");
  }
  if (!settings.ai.enabled || conv.aiPaused || settings.blocked) return support.watchUnanswered(org, conv); // blocked = suspended / plan ended

  const d = conv.draft || { items: [], status: "collecting" };
  const plain = String(text || "").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim(); // drop emoji and dots
  let ownWords = ATTACHMENT_ONLY.test(String(text || "").trim()) ? "" : String(text || ""); // what the customer said (not our note about an attachment)

  if (d.status === "awaiting_confirm" && (CONFIRM_WORDS.test(plain) || text === BUTTONS[0])) return confirmOrder(org, conv, settings);
  if (d.status === "awaiting_confirm" && (CHANGE_WORDS.test(plain) || text === BUTTONS[1])) {
    conv.draft = { ...d, status: "collecting" }; conv.markModified("draft");
    return messenger.reply(org, conv, "ai", "অবশ্যই! কী পরিবর্তন করতে চান? পণ্য, সাইজ, পরিমাণ, নাম, ফোন নাকি ঠিকানা?");
  }
  // A like (👍) or sticker: nothing to answer, except while an order waits for Confirm (the AI decides if it means yes)
  if (/^\[sticker\]$/i.test(String(text || "").trim()) && d.status !== "awaiting_confirm") return;
  // A photo: a vision model says what it shows, then the AI answers as if the customer had typed it.
  // A shared post / reel / story, a sticker or a voice message: see attachmentText() above.
  if (ATTACHMENT_ONLY.test(String(text || "").trim())) {
    // A voice message: turned into text, then answered like a typed message (the chat shows "🎤 what they said")
    const names = audios.length ? (await Product.find({ organizationId: org, archived: { $ne: true } }).select("name").limit(40).lean()).map((p) => p.name).join(", ") : "";
    const heard = audios.length ? await voice.transcribe(audios[0], names).catch((e) => { console.warn("voice:", e.message); return null; }) : null;
    let photoError = "";
    const seen = !heard && images.length ? await lookAtPhoto(org, images[0]).catch((e) => { console.warn("photo:", e.message); photoError = e.message; return null; }) : null;
    if (heard) {
      const said = [...conv.messages].reverse().find((m) => m.from === "customer");
      if (said) said.text = `🎤 ${heard}`;
      conv.lastMessage = `🎤 ${heard}`.slice(0, 200);
      text = ownWords = heard;
    } else if (seen) {
      if (seen.productId) conv.lastProductIds = [seen.productId];
      messenger.addMessage(conv, "system", `📷 AI saw: ${seen.text}${seen.writing ? ` · written: "${seen.writing}"` : ""}${seen.productName ? ` (looks like ${seen.productName})` : ""}`);
      text = `[Customer sent a photo: ${seen.text}${seen.writing ? `. Written in it: "${seen.writing}". If this is their name, phone or address, use it for the order exactly like typed text` : ""}${seen.productName ? `. It is our product "${seen.productName}"` : ". If it is not clearly one of our products, say what you see and suggest our closest products (same type / colour). Do not ask for another photo"}]`;
    } else if (images.length) {
      // the photo could not be looked at: never ask for "a photo" right after they sent one
      messenger.addMessage(conv, "system", `📷 AI could not look at this photo: ${photoError || "unknown reason"}${/limit reached/.test(photoError) ? ". Photo AI: use a model with a higher free daily limit (AI_VISION_MODEL) or add billing" : ""}`);
      notify(org, `${conv.customerName} sent a photo the AI could not see`, "Open the chat and answer it.", `inbox?open=${conv._id}`, { push: false }).catch(() => {});
      text = "[Customer sent a photo, but you cannot see it right now. Do NOT ask them to send a photo again. Say you got the photo and ask them to write the product name, or what they want to know]";
    } else {
      const post = await sharedPost(org, conv, shared, captions).catch((e) => { console.warn("shared post:", e.message); return null; });
      if (post?.products?.length) conv.lastProductIds = post.products.map((p) => p._id);
      text = attachmentText(String(text).trim(), post?.caption ? [post.caption] : captions, post?.products || []);
    }
  }
  if (V.INJECTION_SIGNS.test(text)) { messenger.addMessage(conv, "system", "⚠️ This message tries to change the AI's rules. It was treated as plain text."); }
  if (HUMAN_WORDS.test(text)) return handToHuman(org, conv, `Customer said: "${text.slice(0, 80)}"`, settings.ai.handoffMessage);
  // The customer came from an ad (in the last day): find the product it shows, so "Price?" gets a real answer
  const ad = conv.adContext;
  if (ad && !ad.used && Date.now() - new Date(ad.at).getTime() < 24 * 3600e3) {
    const fromAd = await productFromAd(org, conv, ad).catch((e) => { console.warn("ad:", e.message); return { products: [] }; });
    conv.adContext = { ...ad, used: true }; conv.markModified?.("adContext");
    if (fromAd.products.length) conv.lastProductIds = fromAd.products.map((p) => p._id);
    text = `${text}\n[The customer came from your ad${ad.title ? ` "${ad.title}"` : ""}${fromAd.caption ? ` (ad text: "${fromAd.caption.slice(0, 300)}")` : ""}. ${fromAd.products.length ? `It shows our product${fromAd.products.length > 1 ? "s" : ""}: ${fromAd.products.map((p) => `${p.name} (productId ${p._id})`).join(", ")}. Answer about ${fromAd.products.length > 1 ? "them" : "it"} directly (price, stock), don't ask which product` : "If you can't tell which product the ad shows, ask politely which one they liked"}]`;
  }
  // Rules first (FR-COM-AR-01): an approved quick answer, then price / stock straight from the database
  if (d.status !== "awaiting_confirm") {
    const canned = await support.cannedAnswer(org, ownWords);
    if (canned) { gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", canned.answer); m.meta = { via: "quick answer", id: canned._id }; return; }
    const direct = (await directAnswer(org, settings, ownWords, d)) || (await suggestAnswer(org, conv, ownWords, d)) || (await objectionAnswer(org, settings, conv, ownWords, d));
    if (direct) { gateway.ruleAnswer(org, "support.reply"); const m = await messenger.reply(org, conv, "ai", direct.text); m.meta = { via: "database", intent: direct.intent, confidence: 100 }; if (direct.productId) conv.lastProductIds = [direct.productId]; else if (direct.productIds) conv.lastProductIds = direct.productIds; return; }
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
    setImmediate(() => runTenant(org, () => emit(org, "message.needs_reply", { conversationId: conv._id })));
    return;
  }
  if (!aiReady()) {
    if (d.status !== "awaiting_confirm" && !(d.items || []).length && (await answerFromKnowledge(org, conv, ownWords))) return;
    return handToHuman(org, conv, "No AI model is running", settings.ai.handoffMessage);
  }

  // New chat: once, the AI says it is the shop's AI assistant (and how to reach a person), then answers
  const firstAnswer = !conv.messages.some((m) => m.from === "ai" || m.from === "agent");
  if (firstAnswer && settings.ai.introOn !== false) {
    // a real product of this shop for the examples (one in stock, newest first)
    const example = await Product.findOne({ organizationId: org, archived: { $ne: true } }).select("name").sort({ updatedAt: -1 }).lean();
    await messenger.reply(org, conv, "ai", fillIntro(introText(settings.ai), settings.name, example?.name));
  }
  messenger.showTyping(org, conv);
  let result;
  const history = await customerHistory(org, conv);
  try { result = await askAgent(org, settings, conv, text, history, firstAnswer && settings.ai.introOn !== false); }
  catch (e) {
    if (d.status !== "awaiting_confirm" && !(d.items || []).length && (await answerFromKnowledge(org, conv, ownWords))) return;
    return handToHuman(org, conv, `AI error: ${e.message}`, settings.ai.handoffMessage);
  }
  const { answer, products } = result;

  if (d.status === "awaiting_confirm" && answer.intent === "confirm" && !draftMissing(d).length) return confirmOrder(org, conv, settings);

  // A new order after one was already placed starts from an empty item list (customer details are kept)
  if (d.status === "placed") conv.draft = { name: d.name, phone: d.phone, address: d.address, district: d.district, zone: d.zone, version: d.version, items: [], status: "collecting" };
  else if (d.status === "awaiting_confirm") conv.draft = { ...d, status: "collecting" };
  let draft = updateDraft(conv, settings, products, answer.draft || {});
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
    return handToHuman(org, conv, answer.handoffReason || `AI was not sure (${answer.confidence ?? 0}%)`, answer.reply || settings.ai.handoffMessage);
  }
  if (answer.readyToConfirm) {
    const missing = draftMissing(draft);
    if (!missing.length) {
      conv.draft = { ...draft, status: "awaiting_confirm" }; conv.markModified("draft");
      if (answer.reply) await messenger.reply(org, conv, "ai", answer.reply);
      return messenger.reply(org, conv, "ai", summary(draft), BUTTONS);
    }
    const noStock = missing.find((m) => m.startsWith("stock for "));
    if (noStock) return messenger.reply(org, conv, "ai", `দুঃখিত, ${noStock.replace("stock for ", "")} এখন যথেষ্ট স্টকে নেই। অন্য কোনোটা দেখাব?`);
  }
  const sent = await messenger.reply(org, conv, "ai", answer.reply || settings.ai.handoffMessage, optionButtons(draft, products));
  sent.meta = { intent: answer.intent, confidence: answer.confidence, sources: answer.sourceIds || [], via: "model" };
  conv.slaDueAt = null;
  if (cacheKey && answer.intent === "question" && Number(answer.confidence) >= 80 && !draft.items?.length && !history.orders.length && !history.known && !(answer.photos || []).length && answer.reply && !PHOTO_PROMISE.test(answer.reply)) await gateway.cacheSet(org, cacheKey, { reply: answer.reply, intent: answer.intent, confidence: answer.confidence, sources: answer.sourceIds || [] }, 6 * 3600, ["support", "products", "knowledge"]);
  await sendProductPhotos(org, conv, products, answer, ownWords, draft);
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

// "X er dam koto?" / "X ache?" with one clear product: answered from the database, without any model
const ASK_PRICE = /(দাম|কত টাকা|প্রাইস|\bdam\b|\bprice\b|koto taka|how much)/i;
const ASK_STOCK = /(স্টক|আছে কি|পাওয়া যাবে|\bstock\b|available|\bache\b|\bachhe\b)/i;
async function directAnswer(org, settings, words, draft) {
  const t = String(words || "").trim();
  if (!t || t.length > 80 || (draft.items || []).length) return null;
  const price = ASK_PRICE.test(t), stockAsk = ASK_STOCK.test(t);
  if (!price && !stockAsk) return null;
  const all = await Product.find({ organizationId: org, archived: { $ne: true } }).lean();
  const said = normalizeText(t);
  const hits = all.filter((p) => [p.name, p.nameBn].filter(Boolean).some((n) => said.includes(normalizeText(n)) && normalizeText(n).trim().length > 2));
  if (hits.length !== 1) return null;
  const p = hits[0];
  const prices = [...new Set(p.variants.map((v) => priceOf(p, v)))].sort((a, b) => a - b);
  const offer = activeOffer(p);
  const open = p.variants.filter((v) => p.alwaysAvailable || v.available > 0);
  const names = open.filter((v) => v.name !== "Default").map((v) => v.name).slice(0, 8).join(", ");
  const en = V.detectLanguage(t) === "en";
  const money = prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0]);
  const bits = en
    ? [price && `${p.name}: ${money}${offer ? ` (${offerLabel(offer)})` : ""}.`, open.length ? `In stock${names ? `: ${names}` : ""}. Would you like to order?` : "Sorry, it is out of stock right now."]
    : [price && `${p.name} এর দাম ${money}${offer ? ` (🏷️ ${offerLabel(offer)})` : ""}।`, open.length ? `স্টকে আছে ✅${names ? ` (${names})` : ""} অর্ডার করতে চাইলে জানাবেন 😊` : "দুঃখিত, এটি এখন স্টকে নেই 🙏"];
  return { text: bits.filter(Boolean).join("\n"), intent: price ? "price" : "availability", productId: p._id };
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
  const en = V.detectLanguage(t) === "en";
  const rows = list.map((p) => `• ${p.name}: ${taka(p.price)}`).join("\n");
  return { text: en ? `You may like these${budget ? ` (up to ${taka(budget)})` : ""}:\n${rows}\nWhich one would you like to see?` : `এগুলো দেখতে পারেন${budget ? ` (${taka(budget)} এর মধ্যে)` : ""}:\n${rows}\nকোনটা দেখতে চান? 😊`, intent: "suggestion", productIds: list.map((p) => p._id) };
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
    const price = p ? Math.min(...p.variants.map((v) => priceOf(p, v))) : 0, limit = budget || (price ? Math.floor(price * 0.85) : 0);
    if (limit) {
      const r = await recommend.recommend(org, { budget: limit, text: p?.category || "", limit: 3 });
      const cheaper = r.matches.filter((x) => x._id !== productId && x.price < (price || Infinity)).slice(0, 3);
      if (cheaper.length) lines.push((en ? "Within a lower budget:\n" : "কম বাজেটে:\n") + cheaper.map((x) => `• ${x.name}: ${taka(x.price)}`).join("\n"));
    }
    if (!lines.length) lines.push(en ? "This is our fixed price; we don't have a discount on it right now." : "এটি আমাদের নির্ধারিত দাম, এই মুহূর্তে এতে ছাড় নেই।");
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
  const bad = !reply ? (d.needsHuman ? [] : ["empty"]) : groundingProblems({ reply }, given, `${given}\n${question}`);
  if (d?.needsHuman || bad.length) { await handToHuman(org, conv, bad.length ? `Answer rejected: ${bad.join("; ")}` : "The AI asked for a person", settings.ai.handoffMessage); return { sent: false, reason: bad.join("; ") || "handoff" }; }
  const m = await messenger.reply(org, conv, "ai", reply);
  m.meta = { via: "n8n agent", sources: found.facts.slice(0, 3).map((f) => f.id) };
  conv.slaDueAt = null;
  return { sent: !m.error };
}
async function answerNow(org, conv, question) {
  const settings = await aiSettings(org);
  const r = await askAgent(org, settings, conv, question, await customerHistory(org, conv)).catch((e) => ({ answer: { needsHuman: true, handoffReason: e.message } }));
  if (r.answer.needsHuman) return handToHuman(org, conv, r.answer.handoffReason || "not sure", settings.ai.handoffMessage);
  const m = await messenger.reply(org, conv, "ai", r.answer.reply);
  m.meta = { via: "model", confidence: r.answer.confidence };
}

// Product photos after the reply: the ones the AI chose (by id or name), or, when the customer asked for a photo
// or the reply says one is below, the products this chat is about (order draft, shared post, customer's photo).
// Max 3, and not a photo sent in the last hour unless the customer asks again.
// No photo to send? The customer is told honestly and the shop gets an alert to add the photo.
const PHOTO_WORDS = /ছবি|ফটো|দেখান|দেখাও|chobi|chobe|\bpic|picture|photo|dekhan|dekhao/i;
const PHOTO_PROMISE = /ছবি নিচে|নিচে দিলাম|নিচে দিচ্ছি|👇/;
async function sendProductPhotos(org, conv, products, answer, ownWords, draft) {
  const asked = PHOTO_WORDS.test(ownWords || "");
  const promised = PHOTO_PROMISE.test(answer.reply || "");
  const find = (x) => products.find((p) => p._id === String(x)) || products.find((p) => p.name.toLowerCase() === String(x).toLowerCase().trim());
  let wanted = (Array.isArray(answer.photos) ? answer.photos : []).map(find).filter(Boolean);
  if (!wanted.length && (asked || promised)) wanted = [...(draft.items || []).map((i) => i.productId), ...(conv.lastProductIds || [])].map(find).filter(Boolean);
  // "বোরকার পিক দেন" without a product name: up to 3 products with a photo that best match their words
  if (!wanted.length && (asked || promised)) {
    const words = normalizeText(ownWords || "").split(" ").filter((w) => w.length > 2);
    const about = (p) => normalizeText(`${p.name} ${p.nameBn || ""} ${p.category || ""} ${(p.info || []).map((i) => `${i.label} ${i.value}`).join(" ")} ${p.description || ""}`);
    wanted = products.filter((p) => p.imageUrl).map((p) => ({ p, s: words.filter((w) => about(p).includes(w)).length })).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.p);
  }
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

async function lookAtPhoto(org, image) {
  const products = await Product.find({ organizationId: org, archived: { $ne: true } }).select("name info imageUrl").sort({ updatedAt: -1 }).limit(150).lean();
  const seen = await vision.describePhoto(image, products);
  if (!seen?.text && !seen?.writing) throw new Error("the photo AI gave no answer");
  return { ...seen, productName: seen.productId ? products.find((p) => p._id === seen.productId)?.name : null };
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

module.exports = { handoffText, handoffReasonFor, suggestAnswer, objectionAnswer, OBJECTIONS, factValues, canCache, liveFacts, checkAndSend, answerNow, directAnswer, groundingProblems, aiSettings, updateDraft, draftTotal, draftMissing, placeOrderFromDraft, orderPlacedText, handleCustomerMessage, suggestReply, attachmentText };
