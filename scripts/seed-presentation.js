// Presentation data for a workspace that holds REAL data (a connected Facebook Page, real chats, a real catalogue),
// plus history for the Super Admin's AI cost pages. scripts/seed-demo.js leaves such a workspace alone on purpose;
// this script only ADDS around the real data and never changes or removes a real record.
//
//   docker exec mfp-worker node scripts/seed-presentation.js                 the Super Admin's own workspace
//   docker exec mfp-worker node scripts/seed-presentation.js --org <id>      another workspace
//   docker exec mfp-worker node scripts/seed-presentation.js --clear         takes exactly these records out again
//
// What it adds: CRM leads with follow-ups, sample orders of the shop's REAL products (with today's prices), sample ad
// campaigns with 30 days of numbers, posts (drafts and past ones), approved knowledge for Nagad payment, an offer the AI
// does NOT offer by itself, and for the Super Admin: 30 days of AI usage of the sample tenants and the AI cost split.
// Safe by design:
//   - no product is added or changed, and the orders don't reserve or take stock (stockState "none")
//   - orders are written directly: no events, no workflows, no messages, never sent to a connected online store
//   - the sample ad account is in state "Demo": nothing is ever sent to Meta for it; no post is scheduled (a scheduled
//     post would be published on the real Page), no customer has marketing consent (no campaign messages them)
//   - every record has a fixed id (running it again adds nothing twice) and is listed in Setting "presentationSample"
const crypto = require("crypto");
const mongoose = require("mongoose");
const { SUPER_ADMIN_EMAILS } = require("../src/config");
const { connectDB } = require("../src/db");
const M = require("../src/models");
const { runTenant, runSystem } = require("../src/lib/tenant");
const { encrypt } = require("../src/lib/crypto");
const { findZone, DEFAULT_ZONES } = require("../src/lib/places");
const { priceOf, fullPriceOf } = require("../src/services/stock");
const { activeOffer } = require("../src/lib/offer");
const knowledge = require("../src/services/knowledge");
const crm = require("../src/services/crm");

const KEY = "presentationSample";
const DAY = 86400e3;
const ago = (days, hours = 0) => new Date(Date.now() - days * DAY - hours * 3600e3);
const ahead = (days) => new Date(Date.now() + days * DAY);
const dayOf = (d) => new Date(d).toISOString().slice(0, 10);
const sid = (key) => crypto.createHash("sha1").update(`mf-present:${key}`).digest("hex").slice(0, 24);
let ORG = null, made = 0;
const ids = {}; // model -> ids of this script (for --clear)

async function put(model, key, doc, at = null) {
  const _id = sid(`${ORG}:${model.modelName}:${key}`);
  (ids[model.modelName] ||= []).push(_id);
  if (await model.exists({ _id })) return _id;
  await model.create({ _id, ...(model.schema.path("organizationId") && !doc.organizationId ? { organizationId: ORG } : {}), ...doc });
  if (at) await model.collection.updateOne({ _id }, { $set: { createdAt: at, updatedAt: at } });
  made++;
  return _id;
}

/* ---------- CRM: leads and customers ---------- */
// [key, name, phone, district, stage, source, score, intent, what they wrote, tags]
const LEADS = [
  ["l1", "Nusrat Jahan", "01712450101", "Dhaka", "new", "facebook", 48, "warm", "AFIYA ABAYA er navy color e 54 size ache? Eid er age lagbe", []],
  ["l2", "Farhana Akter", "01812450102", "Gazipur", "new", "messenger", 42, "warm", "হিজাবের সব কালার কি স্টকে আছে?", []],
  ["l3", "Tanjila Rahman", "01912450103", "Chattogram", "contacted", "facebook", 61, "warm", "Ekshathe 3 ta abaya nile delivery charge koto?", []],
  ["l4", "Sharmin Sultana", "01612450104", "Sylhet", "contacted", "website", 55, "warm", "Pearl Line Borka er size chart diben?", []],
  ["l5", "Madrasa Store, Mirpur", "01512450105", "Dhaka", "qualified", "facebook", 84, "hot", "25 pcs Queen Abaya wholesale lagbe, ei soptahe", ["wholesale"]],
  ["l6", "Ayesha Siddika", "01713450106", "Rajshahi", "qualified", "messenger", 79, "hot", "জাফরান আবায়া কালো ৫৬ আজকে অর্ডার করব, বিকাশে দেব", []],
  ["l7", "Hijab House BD", "01813450107", "Narayanganj", "proposal", "facebook", 88, "hot", "Please send a quotation for 60 zipper ready hijabs", ["wholesale"]],
  ["l8", "Rokeya Begum", "01913450108", "Khulna", "won", "messenger", 92, "hot", "অর্ডার কনফার্ম, ধন্যবাদ আপু", []],
  ["l9", "Mim Chowdhury", "01613450109", "Barishal", "lost", "facebook", 24, "cold", "Dam beshi, pore dekhbo", []],
  ["l10", "Sadia Islam", "01513450110", "Cumilla", "new", "website", 37, "cold", "Just looking for Eid collection", []],
];

/* ---------- orders of the real products ---------- */
// [key, name, phone, address, district, [[product name, variant name, qty]], status, days ago, payment, source]
const ORDERS = [
  ["o01", "Rokeya Begum", "01913450108", "House 14, Sonadanga R/A, Khulna", "Khulna", [["জাফরান আবায়া", "কালো / 56 + ম্যাচিং হিজাব সহ", 1]], "completed", 27, "bKash", "ai_chat"],
  ["o02", "Nadia Hossain", "01714460201", "Flat 3A, House 9, Road 4, Dhanmondi, Dhaka", "Dhaka", [["Queen Abaya", "কালো / 54", 1]], "completed", 25, "COD", "ai_chat"],
  ["o03", "Umme Kulsum", "01814460202", "Kazir Dewri, Chattogram", "Chattogram", [["AFIYA ABAYA", "নেভি / 56", 1], ["জিপার রেডি হিজাব", "নেভি / ফ্রি সাইজ", 1]], "completed", 23, "COD", "ai_chat"],
  ["o04", "Shirin Akter", "01914460203", "Mirpur 2, Block C, Dhaka", "Dhaka", [["জিপার রেডি হিজাব", "কালো / ফ্রি সাইজ", 3]], "delivered", 21, "COD", "comment"],
  ["o05", "Taslima Nasreen", "01614460204", "Shibganj, Sylhet Sadar, Sylhet", "Sylhet", [["নূর আবায়া", "কফি / 54", 1]], "delivered", 19, "bKash", "ai_chat"],
  ["o06", "Nadia Hossain", "01714460201", "Flat 3A, House 9, Road 4, Dhanmondi, Dhaka", "Dhaka", [["Pearl Line Borka", "রোজ পিংক / 52", 1]], "delivered", 17, "COD", "ai_chat"],
  ["o07", "Jesmin Ara", "01514460205", "Tongi College Gate, Gazipur", "Gazipur", [["মালা আবায়া", "বেগুনি / 54 + ম্যাচিং হিজাব সহ", 1]], "delivered", 15, "COD", "manual"],
  ["o08", "Halima Khatun", "01715460206", "Upashahar, Rajshahi", "Rajshahi", [["ইকরা আবায়া-2", "অফ হোয়াইট / 52", 2]], "delivered", 13, "Nagad", "ai_chat"],
  ["o09", "Marium Begum", "01815460207", "Kandirpar, Cumilla", "Cumilla", [["Contrast Line Abaya", "মেরুন / 54", 1]], "returned", 12, "COD", "ai_chat"],
  ["o10", "Fatema Tuz Zohra", "01915460208", "Sector 11, Uttara, Dhaka", "Dhaka", [["জারা আবায়া", "কালো / 56", 1], ["জিপার রেডি হিজাব", "বেইজ / ফ্রি সাইজ", 1]], "delivered", 10, "COD", "ai_chat"],
  ["o11", "Ayesha Siddika", "01713450106", "Shaheb Bazar, Rajshahi", "Rajshahi", [["জাফরান আবায়া", "কালো / 56", 1]], "shipped", 4, "bKash", "ai_chat"],
  ["o12", "Lamia Haque", "01615460209", "Chashara, Narayanganj", "Narayanganj", [["AFIYA ABAYA", "গাড় সবুজ / 54", 1]], "shipped", 3, "COD", "ai_chat"],
  ["o13", "Sumaiya Akter", "01515460210", "Bashundhara R/A, Block D, Dhaka", "Dhaka", [["নূরী", "কালো / 52 + ম্যাচিং হিজাব সহ", 1]], "packed", 2, "COD", "ai_chat"],
  ["o14", "Rabeya Khatun", "01716460211", "Zindabazar, Sylhet", "Sylhet", [["নূর আবায়া", "নেভি / 56", 1], ["জিপার রেডি হিজাব", "নেভি / ফ্রি সাইজ", 1]], "confirmed", 1.2, "Nagad", "ai_chat"],
  ["o15", "Tanjila Rahman", "01912450103", "GEC Circle, Chattogram", "Chattogram", [["Queen Abaya", "কালো / 52 + ম্যাচিং হিজাব সহ", 2], ["ইকরা আবায়া", "কালো / 54", 1]], "confirmed", 0.8, "COD", "ai_chat"],
  ["o16", "Kohinoor Begum", "01816460212", "Mohammadpur, Dhaka", "Dhaka", [["জিপার রেডি হিজাব", "মেরুন / ফ্রি সাইজ", 2]], "pending", 0.3, "COD", "ai_chat"],
  ["o17", "Sabina Yasmin", "01916460213", "Boro Bazar, Mymensingh", "Mymensingh", [["মালা আবায়া", "কালো / 56", 1]], "pending", 0.2, "COD", "comment"],
  ["o18", "Mim Chowdhury", "01613450109", "Nathullabad, Barishal", "Barishal", [["নূরী-২", "কালো / 54", 1]], "cancelled", 6, "COD", "ai_chat"],
];
const STEPS = { pending: [], confirmed: ["confirmed"], packed: ["confirmed", "packed"], shipped: ["confirmed", "packed", "shipped"], delivered: ["confirmed", "packed", "shipped", "delivered"], completed: ["confirmed", "packed", "shipped", "delivered", "completed"], returned: ["confirmed", "packed", "shipped", "returned"], cancelled: ["cancelled"] };

async function nextOrderNo() {
  const c = await M.Counter.findOneAndUpdate({ _id: `order:${ORG}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const o = await M.Organization.findById(ORG).select("orderPrefix").lean();
  return `${o?.orderPrefix || "ORD-"}${100000 + c.seq}`;
}

async function sales(owner) {
  const products = await M.Product.find({ organizationId: ORG, archived: { $ne: true } }).lean();
  const org = await M.Organization.findById(ORG).select("zones").lean();
  const zones = org?.zones?.length ? org.zones : DEFAULT_ZONES;
  const missing = [];
  for (const [key, customerName, phone, address, district, lines, status, days, paymentMethod, source] of ORDERS) {
    const _id = sid(`${ORG}:Order:${key}`);
    (ids.Order ||= []).push(_id);
    if (await M.Order.exists({ _id })) continue;
    const items = [];
    for (const [name, variant, qty] of lines) {
      const same = (a, b) => String(a).normalize("NFC") === String(b).normalize("NFC"); // য় can be saved in two ways
      const p = products.find((x) => same(x.name, name));
      const v = p?.variants.find((x) => same(x.name, variant)) || p?.variants[0];
      if (!p || !v) { missing.push(name); continue; }
      const price = priceOf(p, v), full = activeOffer(p) ? fullPriceOf(p, v) : null;
      items.push({ productId: p._id, variantId: v._id, name: p.name, variantName: v.name === "Default" ? "" : v.name, qty, price, fullPrice: full });
    }
    if (!items.length) continue;
    // the buyer in the CRM (a lead of this script with the same phone, else a new sample customer)
    const known = await M.Customer.findOne({ organizationId: ORG, phone }).select("_id").lean();
    const customerId = known?._id || await put(M.Customer, `buyer:${phone}`, { name: customerName, phone, district, address, language: "bn", stage: "customer", source: source === "comment" ? "comment" : source === "ai_chat" ? "messenger" : "manual", pipelineStage: "won", score: 70, notes: "Sample customer (presentation data)" }, ago(days + 0.1));
    const zone = findZone(zones, { address, district });
    const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0), fee = zone.fee ?? 130, total = subtotal + fee;
    const at = ago(days), done = ["delivered", "completed"].includes(status);
    const paid = done || (paymentMethod !== "COD" && !["pending", "cancelled"].includes(status));
    const history = [{ status: "pending", note: "Order created", by: source === "ai_chat" ? "AI" : owner.name, at }, ...STEPS[status].map((s, i) => ({ status: s, note: s === "cancelled" ? "Customer changed her mind" : s === "returned" ? "Size did not fit, came back" : "", by: owner.name, at: new Date(Math.min(Date.now() - 60e3, at.getTime() + (i + 1) * (days > 2 ? 0.45 * DAY : 1800e3))) }))];
    await M.Order.collection.insertOne({
      _id, organizationId: ORG, orderNo: await nextOrderNo(), status, customerName, phone, address, district, zone: zone.zone,
      items: items.map((i) => ({ ...i, price: mongoose.Types.Decimal128.fromString(i.price.toFixed(2)), fullPrice: i.fullPrice == null ? null : mongoose.Types.Decimal128.fromString(i.fullPrice.toFixed(2)) })),
      subtotal: mongoose.Types.Decimal128.fromString(subtotal.toFixed(2)), deliveryFee: mongoose.Types.Decimal128.fromString(fee.toFixed(2)), discount: mongoose.Types.Decimal128.fromString("0.00"), promoCode: "", tax: mongoose.Types.Decimal128.fromString("0.00"), taxLines: [], currency: "BDT",
      total: mongoose.Types.Decimal128.fromString(total.toFixed(2)), fulfilment: { mode: "delivery" }, paymentMethod,
      paid, paidAmount: mongoose.Types.Decimal128.fromString((paid ? total : 0).toFixed(2)), refundedAmount: mongoose.Types.Decimal128.fromString(status === "returned" && paid ? total.toFixed(2) : "0.00"),
      paymentStatus: status === "returned" && paid ? "refunded" : paid ? "paid" : "unpaid", invoiceNo: "", customerId,
      stockState: "none", // a sample order never holds or takes real stock
      risk: { score: 0, level: "Low", factors: [] }, attribution: source === "ai_chat" && days > 2 ? { source: "facebook_ad", campaignId: sid(`${ORG}:Campaign:eid`) } : null,
      weightKg: 0.6, deliveredAt: done ? history.find((h) => h.status === "delivered")?.at || null : null, completedAt: status === "completed" ? history.at(-1).at : null,
      source, idemKey: `demo:present:${key}`, courierName: ["shipped", "delivered", "completed", "returned"].includes(status) ? "Steadfast" : "", trackingNo: ["shipped", "delivered", "completed", "returned"].includes(status) ? `SF${String(4810230 + key.slice(1) * 7)}` : "",
      notes: "Sample order (presentation data)", storeOrderId: null, storeTries: 5, // never sent to a connected online store
      history, createdAt: at, updatedAt: history.at(-1).at,
    });
    made++;
  }
  for (const phone of new Set(ORDERS.map((o) => o[2]))) await crm.recount(ORG, phone).catch((e) => console.warn("recount:", e.message));
  if (missing.length) console.warn(`  products not found (lines left out): ${[...new Set(missing)].join(", ")}`);
}

async function leads(owner) {
  for (const [i, [key, name, phone, district, pipelineStage, source, score, intent, message, tags]] of LEADS.entries()) {
    const at = ago(20 - i * 2, i);
    const customerId = await put(M.Customer, key, { name, phone, district, language: /[ঀ-৿]/.test(message) ? "bn" : "en", stage: pipelineStage === "won" ? "customer" : "lead", source: source === "facebook" ? "lead_ad" : source, pipelineStage, score, scoreReasons: ["+25 valid phone", "+5 name", `+15 source: ${source}`], assignedTo: ["new", "lost"].includes(pipelineStage) ? null : owner._id, tags, notes: "Sample lead (presentation data)" }, at);
    await put(M.LeadSubmission, key, { leadId: `present-${key}`, formId: "present-form-1", pageId: "present-page", source, createdTime: at, data: encrypt(JSON.stringify({ full_name: name, phone_number: phone, city: district, message })), customerId, campaignId: source === "facebook" ? sid(`${ORG}:Campaign:lead`) : "", status: "scored", score, intent, summary: message, confidence: 80, assignedTo: ["new", "lost"].includes(pipelineStage) ? null : owner._id, consent: "form" }, at);
    await put(M.Activity, key, { customerId, kind: "lead", text: `Lead from ${source}: ${message}`, by: "Sample data" }, at);
  }
  await put(M.FollowUp, "l5", { customerId: sid(`${ORG}:Customer:l5`), channel: "task", dueAt: ahead(1), text: "Call Madrasa Store about the wholesale price for 25 Queen Abaya", assignedTo: owner._id });
  await put(M.FollowUp, "l7", { customerId: sid(`${ORG}:Customer:l7`), channel: "task", dueAt: ahead(2), text: "Send the quotation for 60 zipper ready hijabs", assignedTo: owner._id });
  await put(M.FollowUp, "l3", { customerId: sid(`${ORG}:Customer:l3`), channel: "task", dueAt: ahead(0.3), text: "Tell Tanjila the delivery charge for 3 abayas to Chattogram", assignedTo: owner._id });
}

/* ---------- marketing: sample campaigns, posts, organic numbers ---------- */
async function marketing(owner) {
  const brand = await M.Brand.findOne({ organizationId: ORG, isDefault: true }).lean() || await M.Brand.findOne({ organizationId: ORG }).lean();
  // "Demo" is not a usable state: nothing is ever sent to Meta for this account (also not by a person by mistake)
  const account = await put(M.AdAccount, "sample", { accountId: "demo-present-1", name: "Sample ads (presentation, not connected)", currency: "BDT", timezone: "Asia/Dhaka", state: "Demo", selected: false });
  const CAMPAIGNS = [
    ["eid", "Eid Abaya Collection | Sales", "OUTCOME_SALES", "active", 1200, { spend: 1150, impressions: 13800, ctr: 0.021, buy: 0.012, value: 1350 }],
    ["lead", "Wholesale abaya & hijab | Leads", "OUTCOME_LEADS", "active", 600, { spend: 580, impressions: 8200, ctr: 0.015, lead: 0.09 }],
    ["hijab", "Zipper Ready Hijab | Messages", "OUTCOME_ENGAGEMENT", "paused", 400, { spend: 390, impressions: 6900, ctr: 0.012, buy: 0.018, value: 450 }],
    ["winter", "Winter Abaya preview | Awareness", "OUTCOME_AWARENESS", "draft", 800, null],
  ];
  for (const [key, name, objective, status, budget, r] of CAMPAIGNS) {
    const c = await put(M.Campaign, key, { adAccountId: account, brandId: brand?._id || null, name, objective, status, effectiveStatus: status.toUpperCase(), budget, outcome: "Sample numbers (presentation)", startAt: ago(30), utm: { source: "facebook", campaign: key } }, ago(31));
    const set = await put(M.AdSet, key, { campaignId: c, name: `${name} | BD women 18-45`, status, budget, audience: { countries: ["BD"], ageMin: 18, ageMax: 45, genders: [2] } }, ago(31));
    for (const [v, share] of [["A", 0.55], ["B", 0.45]]) {
      const ad = await put(M.Ad, `${key}${v}`, { adSetId: set, campaignId: c, name: `${name} | ${v}`, status, primaryText: v === "A" ? "ঈদের নতুন আবায়া কালেকশন, সারা দেশে ক্যাশ অন ডেলিভারি।" : "দুবাই চেরি ফেব্রিকের আরামদায়ক আবায়া, ৫০ থেকে ৫৮ সাইজ।", headline: v === "A" ? "Order in inbox" : "See the collection", variantLabel: v }, ago(31));
      if (r) for (let d = 30; d >= 1; d--) {
        const wave = (0.8 + ((d * 37) % 40) / 100) * share; // the same numbers every time
        const impressions = Math.round(r.impressions * wave), clicks = Math.round(impressions * r.ctr * (v === "A" ? 1.1 : 0.9));
        const purchases = Math.round(clicks * (r.buy || 0)), leadsN = Math.round(clicks * (r.lead || 0));
        await put(M.InsightSnapshot, `${ad}:${dayOf(ago(d))}`, { level: "ad", metaId: `present-${key}-${v}`, campaignId: c, adSetId: set, adId: `present-${key}-${v}`, adAccountId: "demo-present-1", day: dayOf(ago(d)), spend: Math.round(r.spend * wave), impressions, reach: Math.round(impressions * 0.7), clicks, linkClicks: Math.round(clicks * 0.85), landingViews: Math.round(clicks * 0.7), leads: leadsN, purchases, conversionValue: purchases * (r.value || 0), currency: "BDT", source: "demo", attribution: "sample numbers", syncedAt: new Date() });
      }
    }
  }
  for (let d = 30; d >= 1; d--) await put(M.InsightSnapshot, `organic:${dayOf(ago(d))}`, { level: "account", kind: "organic", metaId: "present-page", accountId: "present-page", day: dayOf(ago(d)), impressions: 3100 + ((d * 53) % 1100), reach: 2200 + ((d * 41) % 800), engagement: { reactions: 70 + ((d * 7) % 45), comments: 14 + (d % 11), shares: 6 + (d % 7), saves: 5 + (d % 6) }, source: "demo", syncedAt: new Date() });
  // posts: drafts and past ones only (a scheduled post would really be published on the connected Page)
  const post = (key, doc, at) => put(M.ContentItem, key, { brandId: brand?._id || null, ownerId: owner._id, format: "text", hashtags: [], ...doc }, at);
  await post("p1", { title: "Eid abaya teaser", text: "ঈদের নতুন আবায়া কালেকশন আসছে 🌙 দুবাই চেরি ফেব্রিক, ৫০ থেকে ৫৮ সাইজ। পছন্দের কালার কমেন্টে লিখুন!", hashtags: ["#EidCollection", "#Abaya"], status: "Draft" }, ago(1));
  await post("p2", { title: "Size guide post", text: "সঠিক সাইজ বাছাই করুন: উচ্চতা ৪'১০\"-৫'০\" হলে ৫০, ৫'১\"-৫'২\" হলে ৫২, ৫'৩\"-৫'৪\" হলে ৫৪। আরও জানতে ইনবক্স করুন।", hashtags: ["#SizeGuide"], status: "Draft" }, ago(1));
  await post("p3", { title: "Zipper hijab in 12 colours", text: "মাত্র ১০ সেকেন্ডেই রেডি! জিপার রেডি হিজাব এখন ১২টি কালারে, অফারে মাত্র ৳450।", hashtags: ["#Hijab", "#ReadyHijab"], status: "Published", publishedAt: ago(9), scheduledAt: ago(9), manualReason: "Sample: published by hand" }, ago(10));
  await post("p4", { title: "Customer review", text: "“ছবিতে যেমন দেখেছি, ঠিক তেমনই পেয়েছি। কাপড় খুব আরামদায়ক।” ধন্যবাদ আপু ❤️", status: "Published", publishedAt: ago(16), scheduledAt: ago(16), manualReason: "Sample: published by hand" }, ago(17));
  await post("p5", { title: "Exchange made easy", text: "সাইজ মিলল না? ডেলিভারির ৭ দিনের মধ্যে বদলে নিন, ট্যাগ থাকলেই হবে।", status: "Draft" }, ago(0.5));
}

/* ---------- knowledge and offers ---------- */
async function shopFacts(owner) {
  const FACTS = [
    ["payment", "Nagad payment", "Nagad: after the order is confirmed we send our Nagad number. Send the total (Send Money) and reply with the transaction ID; the order is shipped after the payment is checked. Cash on delivery and bKash are also available."],
    ["payment", "নগদ পেমেন্ট", "নগদ: অর্ডার কনফার্মের পর আমাদের নগদ নম্বর পাঠানো হয়। মোট টাকা সেন্ড মানি করে ট্রানজেকশন আইডি জানাবেন, পেমেন্ট মিলিয়ে পণ্য পাঠানো হয়। ক্যাশ অন ডেলিভারি ও বিকাশেও দিতে পারেন।"],
    ["payment", "Nagad (Banglish)", "Nagad e dite chaile order confirm er por amader Nagad number pathano hoy. Send Money kore transaction ID janaben, payment check kore product pathano hoy. Cash on delivery ar bKash o ache."],
  ];
  for (const [i, [topic, title, text]] of FACTS.entries()) {
    const _id = await put(M.KnowledgeItem, `fact${i}`, { topic, title, text, language: /[ঀ-৿]/.test(text) ? "bn" : "en", status: "pending", extractedAt: ago(1), hash: sid(`fact:${text}`), createdBy: "presentation data" }, ago(1));
    const item = await M.KnowledgeItem.findOne({ _id, organizationId: ORG }).lean();
    if (item.status === "pending") await knowledge.approve(ORG, _id, { name: owner.name }).catch((e) => console.warn(`  ${title}: ${e.message}`));
  }
  // an offer the shop can show; the AI never offers it by itself (aiMayOffer false)
  await put(M.Promotion, "eid", { name: "Eid abaya offer", code: "EID10", kind: "percent", value: 10, minSubtotal: 2500, maxDiscount: 300, startsAt: ago(2), endsAt: ahead(40), segment: "", usageLimit: 200, perCustomer: 1, uses: 7, aiMayOffer: false, status: "active", terms: "10% off orders of ৳2,500 or more, at most ৳300, once per customer" }, ago(2));
}

/* ---------- Super Admin: AI usage history of the sample tenants, and the AI cost split ---------- */
async function platform() {
  const tenants = await M.Organization.find({ _id: { $ne: ORG } }).select("name").lean();
  const TASKS = [["support.reply", 0.55, 1800, 140, 4200], ["agent.chat", 0.15, 1500, 120, 3800], ["content.caption", 0.1, 900, 220, 9000], ["lead.qualify", 0.1, 500, 60, 1600], ["report.narrative", 0.05, 1400, 300, 11000], ["support.summary", 0.05, 400, 40, 1500]];
  const rows = [];
  for (let d = 30; d >= 1; d--) for (const [ti, t] of tenants.entries()) {
    const n = 3 + ((d * 7 + ti * 5) % 9); // 3-11 requests per tenant and day
    for (let k = 0; k < n; k++) {
      const r = ((d * 31 + ti * 17 + k * 13) % 100) / 100;
      let acc = 0; const [task, , inTok, outTok, ms] = TASKS.find(([, share]) => (acc += share) >= r) || TASKS[0];
      const rule = task === "support.reply" && k % 3 === 0; // a part of the chat answers comes from rules and the cache
      const when = ago(d, (k * 2.3 + ti) % 20);
      rows.push({
        _id: sid(`${ORG}:AiUsageRecord:${t._id}:${d}:${k}`), organizationId: t._id, createdBy: null, userId: null, task, providerKey: rule ? "" : "ollama", model: rule ? "" : "qwen3:4b", modelVersion: rule ? "" : "qwen3-4b-q4_K_M",
        costType: rule ? "rules" : "self_hosted", inputTokens: rule ? 0 : inTok + ((k * 97) % 400), outputTokens: rule ? 0 : outTok + ((k * 31) % 80), ms: rule ? 3 : ms + ((k * 211) % 2500), firstTokenMs: rule ? 0 : 250 + ((k * 37) % 300),
        cache: rule ? (k % 2 ? "rule" : "hit") : "miss", success: (d + k) % 29 !== 0, error: (d + k) % 29 === 0 ? "validation: write in Banglish (Latin letters)" : "", credits: rule ? 0 : 1,
        estimatedCost: rule ? 0 : Math.round((ms / 1000) * 0.0185 * 1000) / 1000, actualCost: 0, month: when.toISOString().slice(0, 7), refId: "sample:presentation", createdAt: when, updatedAt: when,
      });
    }
  }
  const have = new Set((await M.AiUsageRecord.find({ _id: { $in: rows.map((r) => r._id) } }).select("_id").lean()).map((r) => r._id));
  const fresh = rows.filter((r) => !have.has(r._id));
  if (fresh.length) await M.AiUsageRecord.collection.insertMany(fresh, { ordered: false });
  ids.AiUsageRecord = rows.map((r) => r._id);
  made += fresh.length;
  // the monthly cost of the AI server, split over the tenants by their use (Super Admin → AI → Costs)
  for (const month of [ago(31).toISOString().slice(0, 7), new Date().toISOString().slice(0, 7)]) {
    const _id = sid(`${ORG}:AiCostAllocation:${month}`);
    (ids.AiCostAllocation ||= []).push(_id);
    if (!(await M.AiCostAllocation.exists({ month }))) { await M.AiCostAllocation.create({ _id, month, servers: 9500, storage: 1200, bandwidth: 1800, engineering: 15000 }); made++; }
  }
}

/* ---------- taking it out again ---------- */
async function clear() {
  const saved = (await M.Setting.findById(KEY).lean())?.value;
  if (!saved) return console.log("There is no presentation data");
  let n = 0;
  for (const [name, list] of Object.entries(saved.ids || {})) {
    const model = M[name];
    if (!model) continue;
    n += (await model.collection.deleteMany({ _id: { $in: list } })).deletedCount;
    if (name === "KnowledgeItem") await M.KnowledgeChunk.collection.deleteMany({ itemId: { $in: list } });
  }
  await M.Setting.deleteOne({ _id: KEY });
  for (const phone of new Set([...ORDERS.map((o) => o[2]), ...LEADS.map((l) => l[2])])) await runTenant(saved.org, () => crm.recount(saved.org, phone)).catch(() => {});
  console.log(`Removed ${n} presentation records from ${saved.org} and the Super Admin pages`);
}

async function main() {
  await connectDB();
  if (process.argv.includes("--clear")) return runSystem(clear);
  const i = process.argv.indexOf("--org");
  const owner = await runSystem(() => (i > 0 ? M.User.findOne({ organizationId: process.argv[i + 1] }) : M.User.findOne({ email: { $in: SUPER_ADMIN_EMAILS } })).lean());
  if (!owner) throw new Error("No such workspace / no Super Admin yet");
  ORG = i > 0 ? process.argv[i + 1] : owner.organizationId;
  await runTenant(ORG, async () => { await leads(owner); await sales(owner); await marketing(owner); await shopFacts(owner); await crm.refreshSegments(ORG).catch(() => {}); });
  await runSystem(platform);
  await runSystem(() => M.Setting.updateOne({ _id: KEY }, { $set: { value: { org: ORG, at: new Date(), ids } } }, { upsert: true }));
  const name = (await runSystem(() => M.Organization.findById(ORG).select("name").lean()))?.name;
  console.log(`Presentation data for "${name}" (${ORG}): ${made} new records`);
  console.log(Object.entries(ids).map(([k, v]) => `  ${k}: ${v.length}`).join("\n"));
}
main().then(() => mongoose.disconnect()).then(() => process.exit(0)).catch((e) => { console.error("Presentation data:", e.message); process.exit(1); });
