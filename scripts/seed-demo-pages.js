// Second part of the demo shop (called by seed-demo.js): something on every page and tab.
// Accounts are "demo-…": they look connected, and nothing is ever sent to Meta for them (refuseDemo in src/lib/graph.js).
const M = require("../src/models");
const { encrypt } = require("../src/lib/crypto");
const { runTenant } = require("../src/lib/tenant");
const { nextNumber } = require("../src/lib/tx");
const orders = require("../src/services/orders");
const payments = require("../src/services/payments");
const returns = require("../src/services/returns");
const risk = require("../src/services/risk");
const stock = require("../src/services/stock");
const ads = require("../src/services/ads");
const social = require("../src/services/social");
const flow = require("../src/services/contentFlow");
const reports = require("../src/services/reports");
const experiments = require("../src/services/experiments");
const governance = require("../src/services/governance");
const approvals = require("../src/platform/approvals");
const storage = require("../src/platform/storage");
const crm = require("../src/services/crm");
const credits = require("../src/ai/credits");

module.exports = async function pages({ ORG, SHOP, put, id, ago, ahead, day, users, products, campaigns, brand, w, startShop }) {
  const startedAt = SHOP.startedAt;
  const P = (sku) => products[sku];
  const line = (sku, v = 0) => ({ productId: P(sku)._id, variantId: P(sku).variants[v]._id, name: P(sku).name });
  const refresh = (model, key, set, only = {}) => model.updateOne({ _id: id(`${model.modelName}:${key}`), organizationId: ORG, ...only }, set);
  const tasks = []; // what could not be made, printed at the end
  const attempt = async (what, fn) => { try { await fn(); } catch (e) { tasks.push(`${what}: ${e.message}`); } };

  /* ---------- account hub ---------- */
  const SCOPES = ["pages_show_list", "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement", "pages_manage_metadata", "pages_messaging", "pages_read_user_content", "read_insights", "instagram_basic", "instagram_content_publish", "instagram_manage_comments", "instagram_manage_messages", "instagram_manage_insights", "ads_read", "ads_management", "business_management", "leads_retrieval", "whatsapp_business_messaging", "whatsapp_business_management"];
  const token = encrypt("demo-token");
  const account = async (key, platform, accountId, accountName, extra = {}) => put(M.SocialAccount, key, { platform, accountId, accountName, accessToken: token, status: "active", health: "Connected", category: "Clothing (Brand)", connectedBy: users.owner.name, scopes: SCOPES, capabilities: await social.capabilitiesFor(ORG, platform, SCOPES), webhooksOn: true, lastSyncAt: ago(0, 1), lastWebhookAt: ago(0, 1), ...extra }, ago(40));
  const fb = await account("fb", "Facebook", SHOP.page, `${SHOP.name} (demo)`);
  const ig = await account("ig", "Instagram", `${SHOP.page}-ig`, `${SHOP.handle} (demo)`, { pageId: SHOP.page });
  await put(M.WhatsAppNumber, "wa", { phoneNumberId: `${SHOP.page}-wa`, wabaId: "demo-waba", display: "+880 1711-000100", name: `${SHOP.name} (demo)`, token, status: "Connected", lastWebhookAt: ago(0, 2) }, ago(40));
  await put(M.MetaConnection, "main", { metaUserId: "demo-user", name: `${users.owner.name} (demo)`, userId: users.owner.id, token, scopes: SCOPES, status: "Connected", expiresAt: ahead(50), lastCheckAt: ago(0, 1) }, ago(40));
  await put(M.BusinessPortfolio, "main", { businessId: "demo-business", name: `${SHOP.short} Ltd. (demo)`, verification: "verified" });
  await M.AdAccount.updateOne({ _id: id("AdAccount:demo"), organizationId: ORG }, { state: "Connected", accountStatus: 1, access: ["ADVERTISE", "ANALYZE"], connectionId: id("MetaConnection:main"), businessId: "demo-business", lastSyncAt: ago(0, 1), name: `${SHOP.short} Ads (demo)` });
  const ctgBranch = await put(M.Branch, "ctg", { name: "Chattogram outlet", address: "GEC Circle, Chattogram", district: "Chattogram", phone: "01711000102", hours: "10:00-20:30" });
  await M.Warehouse.updateOne({ _id: w.ctg, organizationId: ORG }, { branchId: ctgBranch });
  const kids = await put(M.Brand, "kids", { name: `${SHOP.short} Kids`, description: "Soft, safe clothes for children.", location: "Dhaka", colors: { primary: "#00897b", secondary: "#004d40", text: "#ffffff" }, voice: { tone: "playful", language: "bn", vocabulary: ["নরম", "আরাম"], emoji: "many", ctaStyle: "soft", forbidden: [] } });

  /* ---------- brand, studio ---------- */
  await put(M.HashtagSet, "eid", { name: "Eid", tags: ["#EidCollection", "#ঈদ", "#Panjabi", `#${SHOP.name.replace(/\s/g, "")}`], pillar: "promotional" });
  await put(M.HashtagSet, "deshi", { name: "Deshi craft", tags: ["#Jamdani", "#Tangail", "#DeshiPonno"], pillar: "educational" });
  await put(M.CopyTemplate, "bn", { kind: "caption", name: "Product arrival (Bangla)", text: "{product} এখন {brand}-এ। দাম মাত্র {price}। {cta}", language: "bn" });
  await put(M.CopyTemplate, "ad", { kind: "ad", name: "Offer ad (English)", text: "{product} at {price}. {offer}. Cash on delivery all over Bangladesh. {cta}", language: "en" });
  await put(M.Persona, "bride", { brandId: brand._id, name: "Bride's family", needs: "Jamdani and matching panjabi", problems: "Wants to see the real colour", ageRange: "24-50", location: "Dhaka, Chattogram", language: "bn" });
  await put(M.Offer, "kids", { brandId: kids, name: "Two frocks, ৳100 off", details: "৳100 off when buying two frocks", terms: "Not with other offers", startsAt: ago(2), endsAt: ahead(30), status: "draft" });
  await put(M.ContentBrief, "winter", { brandId: brand._id, title: "Winter preview", goal: "Awareness", platforms: ["Facebook", "Instagram"], audience: "Existing customers", productIds: [P("SH-402")._id], cta: "Follow for updates", language: "banglish", status: "draft", from: ahead(10), to: ahead(40) });
  await put(M.StrategyDoc, "v1", { brandId: brand._id, title: "Eid quarter strategy", version: 1, source: "ai", status: "replaced", body: { goal: "Grow Eid sales", audience: "Families in Dhaka and Chattogram", channels: "Facebook, Instagram" } }, ago(30));
  await put(M.StrategyDoc, "v2", { brandId: brand._id, title: "Eid quarter strategy", version: 2, source: "edited", status: "adopted", adoptedBy: users.owner.name, parentId: id("StrategyDoc:v1"), body: { goal: "Grow Eid sales by 30%", audience: "Families, students, wholesale buyers", channels: "Facebook 60%, Instagram 25%, WhatsApp 15%", pillars: "Product 40%, offers 30%, craft stories 30%", budget: "৳90,000 a month", measure: "ROAS above 3, cost per lead under ৳60" } }, ago(25));
  const IDEAS = [["Panjabi size guide", "সাইজ নিয়ে চিন্তা?", "carousel", "consideration", "educational", 2], ["Weaver's morning in Tangail", "একটা শাড়ির পেছনে কত ঘণ্টা?", "reel", "awareness", "educational", 4], ["Eid countdown offer", "আর মাত্র ১০ দিন!", "image", "conversion", "promotional", 6], ["Customer photo of the week", "আপনাদের ভালোবাসা ❤️", "image", "retention", "community", 8], ["T-shirt colour poll", "Kon colour ta best?", "story", "awareness", "product", 9], ["Kids frock video", "ছোট্ট রাজকন্যার জন্য", "reel", "consideration", "product", 11]];
  for (const [i, [topic, hook, format, funnel, pillar, d]] of IDEAS.entries()) await put(M.ContentIdea, `i${i}`, { briefId: id("ContentBrief:eid"), brandId: brand._id, date: ahead(d, 18), topic, hook, message: "ইনবক্সে লিখুন, আমরা সাহায্য করব।", cta: "ইনবক্স করুন", funnel, format, pillar, direction: "Bright daylight, real customers", status: i === 0 ? "drafted" : "idea", ...(i === 0 ? { contentId: id("ContentItem:p4") } : {}) });
  const V = (key, kind, platform, language, text, extra = {}) => put(M.ContentVariant, key, { kind, platform, language, text, sources: ["Product: Embroidered Eid Panjabi", "Brand voice"], model: "qwen3:4b", briefId: id("ContentBrief:eid"), reviewedBy: users.manager.name, ...extra }, ago(3));
  await V("cap-bn", "caption", "Facebook", "bn", { headline: "ঈদের পাঞ্জাবি", caption: "গলায় সূক্ষ্ম এমব্রয়ডারি, সারা দিনের আরাম। দাম ৳2,450।", shortCopy: "ঈদের পাঞ্জাবি ৳2,450", cta: "ইনবক্স করুন", hashtags: ["#Panjabi"], missing: [] });
  await V("cap-en", "caption", "Instagram", "en", { headline: "Eid, hand finished", caption: "Cotton silk with fine neck embroidery. ৳2,450. Message us your size.", shortCopy: "Eid panjabi ৳2,450", cta: "Message us", hashtags: ["#EidCollection"], missing: [] });
  await V("cap-bl", "caption", "Facebook", "banglish", { headline: "Eid er panjabi", caption: "Eid er jonno notun panjabi eshe geche! Dam 2450 taka. Inbox e size likhun.", shortCopy: "Notun panjabi", cta: "Inbox korun", hashtags: ["#Eid"], missing: [] });
  await V("ad", "ad", "Facebook", "en", { variants: [{ label: "Price", primaryText: "Embroidered Eid panjabi for ৳2,450. Cash on delivery.", headline: "Eid Panjabi ৳2,450", description: "Order today", cta: "SHOP_NOW" }, { label: "Comfort", primaryText: "Soft cotton silk that stays comfortable all day.", headline: "Made for Eid", description: "All sizes", cta: "MESSAGE_PAGE" }], landingCopy: "Order your Eid panjabi", missing: [] });
  await V("reel", "script", "Instagram", "bn", { hook: "৩ সেকেন্ডে ঈদের লুক!", scenes: [{ seconds: 3, shot: "Close-up of embroidery", onScreen: "হাতের কাজ", voiceOver: "দেখুন গলার কাজ" }, { seconds: 5, shot: "Model walking", onScreen: "৳2,450", voiceOver: "সারা দিনের আরাম" }, { seconds: 3, shot: "Parcel", onScreen: "ক্যাশ অন ডেলিভারি", voiceOver: "এখনই ইনবক্স করুন" }], cta: "ইনবক্স করুন", missing: [] });
  await V("claim", "caption", "Facebook", "en", { headline: "Long lasting colour", caption: "Colour that is guaranteed for years.", shortCopy: "", cta: "Message us", hashtags: [], missing: [] }, { needsReview: true, reviewedBy: null, flags: [{ level: "review", check: "guarantee claim", detail: "guaranteed for years" }] });

  const combo = await put(M.Product, "CB-601", { name: "Eid Family Combo", nameBn: "ঈদ ফ্যামিলি কম্বো", sku: "CB-601", category: "Combo", price: 3700, costPrice: 2280, description: "One embroidered panjabi and one kids frock... a bundle of two products.", alwaysAvailable: true, variants: [{ _id: id("variant:CB-601"), name: "Default", sku: "CB-601", onHand: 0, reserved: 0, available: 0 }] }, ago(20));
  const cream = await put(M.Product, "BC-701", { name: "Baby Skin Cream (prescription)", sku: "BC-701", category: "Kids", price: 420, costPrice: 300, description: "Sold only with a verified prescription.", regulated: { prescription: true }, variants: [{ _id: id("variant:BC-701"), name: "Default", sku: "BC-701", onHand: 12, reserved: 0, available: 12 }] }, ago(20));

  /* ---------- pictures: products, logos, portraits, banners (drawn by demo-art.js) ---------- */
  const art = await require("./seed-demo-media")({ ORG, SHOP, put, id, ago, users, products, campaigns, brand, kids, fb, ig, attempt });
  const files = await M.CreativeAsset.find({ organizationId: ORG, archived: false }).sort({ createdAt: 1 }).lean();

  /* ---------- posts in every state ---------- */
  const target = (a, platform, name, extra = {}) => ({ accountId: a, platform, accountName: name, status: "pending", ...extra });
  const FB = (x) => target(fb, "Facebook", `${SHOP.name} (demo)`, x), IG = (x) => target(ig, "Instagram", `${SHOP.handle} (demo)`, x);
  for (const key of ["p1", "p2", "p3", "p4"]) await refresh(M.ContentItem, key, { targets: key === "p2" ? [FB(), IG()] : [FB()] }, { "targets.0": { $exists: false } });
  for (const [key, n] of [["p5", 1], ["p6", 2]]) await refresh(M.ContentItem, key, { targets: [FB({ status: "published", postId: `${SHOP.page}_${n}` })] }, { "targets.0": { $exists: false } });
  const post = (key, doc, at) => put(M.ContentItem, key, { brandId: brand._id, ownerId: users.manager.id, format: "text", ...doc }, at);
  await post("p7", { title: "Flash sale (failed)", text: "আজ রাত ১০টা পর্যন্ত টি-শার্টে ছাড়!", status: "Failed", scheduledAt: ago(2), targets: [FB({ status: "failed", attempts: 3, error: "This is a demo account: nothing is sent to Meta" })], lastError: "Facebook (demo): This is a demo account: nothing is sent to Meta" }, ago(3));
  await post("p8", { title: "Jamdani reel", text: "জামদানির জমিনে গল্প।", format: "reel", status: "Partly published", scheduledAt: ago(4), publishedAt: ago(4), targets: [FB({ status: "published", postId: `${SHOP.page}_3` }), IG({ status: "failed", attempts: 3, error: "Demo: the video format was refused" })], lastError: "Instagram (demo): Demo: the video format was refused" }, ago(5));
  await post("p9", { title: "Kids frock launch", brandId: kids, text: "নরম সুতির ফ্রক, ৩-৮ বছর।", status: "Draft", targets: [FB(), IG()] }, ago(1));
  await post("p10", { title: "Friday story", text: "শুক্রবারের শুভেচ্ছা 🌼", format: "story", status: "Scheduled", scheduledAt: ahead(1, 10), targets: [IG()], assetIds: art.of("eid", "story") }, ago(1));
  await post("p11", { title: "Winter teaser", text: "শীত আসছে, নতুন কিছু আসছে।", status: "Scheduled", scheduledAt: ahead(9, 19), targets: [FB(), IG()] }, ago(1));
  for (let i = 0; i < 6; i++) await post(`old${i}`, { title: ["Size help", "Store hours", "Fabric care", "Panjabi reel", "Saree styling", "Thank you"][i], text: "আমাদের সাথে থাকার জন্য ধন্যবাদ।", status: "Published", scheduledAt: ago(15 + i * 4), publishedAt: ago(15 + i * 4), targets: [FB({ status: "published", postId: `${SHOP.page}_${10 + i}` })] }, ago(16 + i * 4));
  // still waiting posts never lie in the past
  for (const [key, d] of [["p1", ahead(3, 19)], ["p2", ahead(5, 20)], ["p10", ahead(1, 10)], ["p11", ahead(9, 19)]]) {
    const row = await M.ContentItem.findOne({ _id: id(`ContentItem:${key}`), organizationId: ORG });
    if (row && ["Scheduled", "Failed", "Publishing"].includes(row.status) && row.scheduledAt < new Date(Date.now() + 43200e3)) { Object.assign(row, { status: "Scheduled", scheduledAt: d, lastError: null, nextTryAt: null, lockedUntil: null }); row.targets.forEach((t) => Object.assign(t, { status: "pending", attempts: 0, error: null })); await row.save(); }
  }
  // every post has its picture; p12 waits for approval and keeps what was sent
  for (const [key, name, size] of [["p1", "eid", "square"], ["p2", "jamdani", "portrait"], ["p3", "tee", "square"], ["p4", "winter", "square"], ["p5", "kids", "portrait"], ["p6", "jamdani", "square"], ["p7", "tee", "portrait"], ["p8", "jamdani", "story"], ["p9", "kids", "square"], ["p10", "eid", "story"], ["p11", "winter", "portrait"], ["old0", "eid", "portrait"], ["old1", "winter", "square"], ["old2", "jamdani", "square"], ["old3", "eid", "story"], ["old4", "jamdani", "portrait"], ["old5", "kids", "square"]])
    if (art.of(name, size).length) await refresh(M.ContentItem, key, { assetIds: art.of(name, size), format: size === "story" ? (key === "p8" || key === "old3" ? "reel" : "story") : "image" });
  const review = await post("p12", { assetIds: art.of("jamdani", "square"), title: "Wedding collection", text: "বিয়ের কেনাকাটায় আমাদের জামদানি।", status: "Draft", targets: [FB()] }, ago(1));
  if (!(await M.Approval.exists({ organizationId: ORG, refId: review }))) {
    await flow.submit(ORG, await M.ContentItem.findOne({ _id: review, organizationId: ORG }), users.manager);
    const a = await M.Approval.findOne({ organizationId: ORG, refId: review }).lean();
    await M.ApprovalComment.create({ organizationId: ORG, approvalId: a._id, by: users.manager.name, text: "Photo is from the last shoot, the bride's family agreed." });
    await M.ApprovalComment.create({ organizationId: ORG, approvalId: a._id, by: users.owner.name, text: "Please add the price before I approve." });
  }
  await put(M.Approval, "done1", { kind: "content", refId: id("ContentItem:p5"), title: "Post: Three piece arrival", summary: "নতুন লন থ্রি পিস এসেছে।", requestedBy: users.manager.id, requestedByName: users.manager.name, status: "approved", decisions: [{ by: users.owner.name, userId: users.owner.id, decision: "approve", note: "", at: ago(7), step: 0 }] }, ago(8));
  await put(M.Approval, "done2", { kind: "content", refId: id("ContentItem:p3"), title: "Post: Weekend t-shirt", summary: "আরামের টি-শার্ট", requestedBy: users.manager.id, requestedByName: users.manager.name, status: "changes_requested", decisions: [{ by: users.owner.name, userId: users.owner.id, decision: "changes", note: "Use a shorter text", at: ago(1), step: 0 }] }, ago(2));

  /* ---------- community and inbox ---------- */
  const chat = (key, channel, customerName, rows, extra = {}, days = 0.3) => {
    const start = Date.now() - days * 86400e3, messages = rows.map((m, i) => ({ ...m, at: new Date(start + i * 90e3) })), last = messages[messages.length - 1];
    return put(M.Conversation, key, { psid: `${{ WhatsApp: "wa_", Website: "web_" }[channel] || ""}demo_${key}`, channel, pageId: channel === "WhatsApp" || channel === "Website" ? null : SHOP.page, customerName, messages, lastMessage: last.text, lastCustomerAt: [...messages].reverse().find((m) => m.from === "customer").at, firstReplyAt: messages[1]?.at || null, ...extra }, new Date(start));
  };
  const c = (text) => ({ from: "customer", text }), ai = (text, confidence = 92) => ({ from: "ai", text, meta: { intent: "question", confidence, sources: ["Delivery time"] } }), a = (text) => ({ from: "agent", text }), sys = (text) => ({ from: "system", text });
  await chat("x1", "Website", "Website visitor", [c("Do you deliver to Cox's Bazar?"), ai("Yes. Outside Dhaka it takes 3 to 5 days.")], { language: "en" }, 0.1);
  await chat("x2", "Instagram", "moumita.ray", [c("Saree ta ki original Tangail?"), sys("Handed to a person: Not sure about the answer"), a("Ji, amra Tangail er tat theke sorasori ani. Chobi pathacchi.")], { status: "open", aiPaused: true, assignedTo: users.owner.id, language: "banglish", department: "Sales" }, 0.4);
  await chat("x3", "Messenger", "Golam Mostafa", [c("৫০ পিস পাঞ্জাবির দাম কত হবে?"), sys("Handed to a person: Wholesale price"), a("পাইকারি দাম আলাদা। আমাদের প্রতিনিধি আজই কল করবেন।")], { aiPaused: true, assignedTo: users.sales.id, department: "Sales", priority: "high", language: "bn" }, 0.6);
  await chat("x4", "Messenger", "Ritu Saha", [c("Is the frock okay for a 2 year old?"), ai("The Kids Frock is made for 3 to 8 years.", 58)], { status: "needs_human", handoffReason: "The AI is not sure (58%)", suggestion: { text: "The frock is sized for 3 to 8 years. For a 2 year old it will be a little loose.", intent: "size", confidence: 58 }, assignedTo: users.support.id, unread: 1, priority: "normal" }, 0.15);
  await chat("x5", "WhatsApp", "Tanjila Haque", [c("Ami 2 ta t-shirt nite chai, black M"), ai("Drop Shoulder T-Shirt (M / Black) × 2 = ৳1,100. Please send your name, address and phone."), c("Tanjila, House 5 Road 2 Uttara")], { language: "banglish", draft: { items: [{ ...line("TS-401"), qty: 2, price: 550 }], status: "collecting", customerName: "Tanjila Haque", address: "House 5, Road 2, Uttara" } }, 0.12);
  await put(M.Cart, "x5", { conversationId: id("Conversation:x5"), customerName: "Tanjila Haque", items: [{ ...line("TS-401"), qty: 2, price: 550 }], subtotal: 1100, status: "open", lastActiveAt: ago(0.12) });
  await art.portraits();
  await put(M.Comment, "c7", { platform: "Facebook", pageId: SHOP.page, commentId: "demo_c7", postId: `${SHOP.page}_1`, fromName: "Polash Roy", message: "Delivery charge koto?", category: "delivery", status: "waiting", reply: "ঢাকায় ৮০, বাইরে ১৩০ টাকা।", suggestion: "ঢাকায় ৮০, বাইরে ১৩০ টাকা।", replySendAt: ahead(10), classifiedBy: "rules", confidence: 95 }, ago(0.05));
  await refresh(M.Comment, "c7", { status: "waiting", replySendAt: ahead(10), error: "" });
  await put(M.Comment, "c8", { platform: "Instagram", pageId: SHOP.page, commentId: "demo_c8", postId: `${SHOP.page}_3`, fromName: "sneha.k", message: "How much for the red one?", category: "price", status: "failed", reply: "The red jamdani is ৳6,800.", error: "This is a demo account: nothing is sent to Meta", classifiedBy: "model", confidence: 88 }, ago(0.9));
  for (const [key, title, keywords, answer] of [["cod", "Cash on delivery", ["cash", "delivery"], "জি, সারা দেশে ক্যাশ অন ডেলিভারি আছে।"], ["hours", "Opening hours", ["open", "time"], "আমাদের আউটলেট প্রতিদিন সকাল ১০টা থেকে রাত ৯টা পর্যন্ত খোলা।"]]) await put(M.CannedReply, key, { title, keywords, answer, uses: 12 });
  await put(M.AutoReplyRule, "complaint", { channel: "*", intent: "complaint", mode: "off", threshold: 60 });
  await put(M.AutoReplyRule, "ig", { channel: "Instagram", intent: "size", mode: "suggest", threshold: 75 });
  await put(M.AutoReplyRule, "price", { channel: "Messenger", intent: "price", mode: "auto", threshold: 60 });
  for (const [key, subject, kind, priority, department, status, d] of [["t1", "Invoice with company name", "request", "normal", "Accounts", "in_progress", 1], ["t2", "Parcel opened by courier", "complaint", "high", "Delivery", "open", 2], ["t3", "Change of delivery address", "request", "low", "Delivery", "resolved", -1]])
    await put(M.SupportTicket, key, { subject, body: "Demo ticket", kind, priority, department, status, assignedTo: users.support.id, dueAt: ahead(d), firstResponseAt: ago(0, 5), resolvedAt: status === "resolved" ? ago(0, 2) : null, csat: status === "resolved" ? 5 : null, notes: [{ by: users.support.name, text: "Called the customer", at: ago(0, 5) }] }, ago(1));
  for (const key of ["m2", "w2"]) await M.SupportTicket.updateOne({ _id: id(`SupportTicket:${key}`), organizationId: ORG, status: "open" }, { dueAt: ahead(1), escalated: false });
  for (const [i, u] of [users.support, users.support, users.sales, users.support].entries()) await put(M.AgentAssignment, `done${i}`, { conversationId: id(`Conversation:${["m3", "i1", "x3", "x2"][i]}`), userId: u.id, reason: "Customer asked for a person", department: "Support", assignedAt: ago(5 - i), firstReplyAt: new Date(+ago(5 - i) + (4 + i * 3) * 60e3), resolvedAt: new Date(+ago(5 - i) + 3600e3), releasedAt: new Date(+ago(5 - i) + 3600e3), csat: [5, 4, 5, 3][i] }, ago(5 - i));
  for (const [i, [rating, text]] of [[5, "কাপড় খুব ভালো"], [4, "Delivery was quick"], [5, "Thank you!"], [2, "Parcel was late"], [4, ""]].entries()) await put(M.Feedback, `f${i}`, { customerId: id(`Customer:l${i + 1}`), token: `demo-feedback-${SHOP.own ? "own-" : ""}${i}`, rating, text, askedAt: ago(6 - i), answeredAt: ago(5 - i) }, ago(6 - i));

  /* ---------- ads, budget, optimisation, experiments ---------- */
  await put(M.AudienceReference, "repeat", { adAccountId: id("AdAccount:demo"), name: "Bought twice or more (demo)", kind: "custom", source: "CRM segment", consentBasis: "Customers who agreed in the order form", uploadStatus: "not sent (demo)", sizeEstimate: { lower: 900, upper: 1200 }, retentionDays: 180 });
  await put(M.AudienceReference, "look", { adAccountId: id("AdAccount:demo"), name: "Lookalike 1% Bangladesh (demo)", kind: "lookalike", source: "Bought twice or more", consentBasis: "Customers who agreed in the order form", uploadStatus: "not sent (demo)", sizeEstimate: { lower: 380000, upper: 450000 } });
  await put(M.AudienceReference, "saved", { adAccountId: id("AdAccount:demo"), name: "Women 18-40, Dhaka (demo)", kind: "saved", source: "Saved audience", consentBasis: "No personal data", spec: { countries: ["BD"], ageMin: 18, ageMax: 40, genders: ["female"] } });
  await put(M.PixelAsset, "main", { pixelId: "demo-pixel", name: `${SHOP.short} website (demo)`, adAccountId: "demo-000001", enabled: false, lastEventAt: ago(0, 3), diagnostics: [{ level: "info", text: "Demo: purchases are not sent to Meta" }] });
  for (const [i, eventName] of ["Purchase", "Purchase", "Lead", "ViewContent", "Purchase"].entries()) await put(M.ConversionEvent, `e${i}`, { pixelId: "demo-pixel", eventName, eventId: `demo-event-${i}`, orderId: "", status: i === 4 ? "failed" : "sent", error: i === 4 ? "Demo: no consent" : "" }, ago(i));
  const ended = await put(M.Campaign, "pohela", { adAccountId: id("AdAccount:demo"), brandId: brand._id, name: "Puja collection | Sales", objective: "OUTCOME_SALES", status: "ended", effectiveStatus: "ENDED", budget: 900, outcome: "Demo numbers", startAt: ago(55), endAt: ago(35), utm: { source: "facebook", medium: "paid", campaign: "puja" } }, ago(56));
  for (let d = 55; d >= 36; d--) await put(M.InsightSnapshot, `puja:${day(ago(d))}`, { level: "ad", metaId: "demo-puja", campaignId: ended, adId: "demo-puja", adAccountId: "demo-000001", day: day(ago(d)), spend: 860, impressions: 8200 + (d % 7) * 150, reach: 6000, clicks: 140 + (d % 5) * 6, linkClicks: 120, landingViews: 95, purchases: 1 + (d % 3), conversionValue: (1 + (d % 3)) * 2100, currency: "BDT", source: "demo", attribution: "demo numbers", syncedAt: new Date() });
  for (const key of ["eid", "lead", "tee"]) await M.Campaign.updateOne({ _id: campaigns[key], organizationId: ORG }, { utm: { source: "facebook", medium: "paid", campaign: key }, landingUrl: "https://example.com/shop", spendCap: 60000 });
  await put(M.CampaignChange, "b1", { entity: "Campaign", entityId: campaigns.eid, action: "budget", before: { budget: 1200 }, after: { budget: 1500 }, by: users.manager.name, mode: "manual" }, ago(9));
  await put(M.CampaignChange, "p1", { entity: "Campaign", entityId: campaigns.tee, action: "paused", before: { status: "active" }, after: { status: "paused" }, by: users.manager.name, mode: "recommend" }, ago(1));
  await put(M.BudgetPlan, "eid", { name: "Eid campaign", scope: "campaign", scopeId: campaigns.eid, period: "month", amount: 30000, thresholds: [50, 75, 90, 100] });
  await put(M.BudgetPlan, "day", { name: "Daily limit", scope: "tenant", period: "day", amount: 3500, thresholds: [80, 100], emergencyPause: false });
  await attempt("recommendations", () => ads.detect(ORG, { days: 14, targetCpl: 50 }));
  for (const [key, r] of Object.entries({
    r1: { campaignId: campaigns.tee, entity: "Campaign", entityId: campaigns.tee, kind: "low_ctr", title: "T-shirt clearance: click rate is below your average", evidence: { ctr: 0.81, average: 1.6 }, confidence: 78, risk: "Low: the campaign is paused", impact: "medium", effort: "low", limitations: ["Demo numbers"], narrative: "Try a new photo and a shorter first line." },
    r2: { campaignId: campaigns.eid, entity: "Campaign", entityId: campaigns.eid, kind: "scale", title: "Eid Collection: ROAS is above your target", evidence: { roas: 4.9, target: 3 }, confidence: 84, risk: "Medium: more budget may lower the ROAS", impact: "high", effort: "low", limitations: ["Demo numbers", "Meta-reported attribution"], narrative: "Raise the budget by 15% and look again after 3 days.", proposed: { budgetDelta: 15 } },
  })) await put(M.Recommendation, key, { ...r, period: { from: ago(14), to: new Date() }, dedupe: `demo-${key}` }, ago(1));
  await attempt("budget alerts", () => ads.checkBudgets(ORG));
  const done = await put(M.Experiment, "headline", { name: "Headline with price vs without", hypothesis: "Seeing the price brings more serious clicks", objective: "More purchases", kind: "ad_copy", metric: "purchase_rate", minSample: 1000, status: "running", startAt: ago(24), endAt: ago(10), variants: [{ label: "With price", x: 118, n: 2300 }, { label: "Without price", x: 64, n: 2250 }], learnings: "Show the price in the headline for panjabi ads." }, ago(25));
  if ((await M.Experiment.findOne({ _id: done, organizationId: ORG }).lean()).status === "running") await experiments.evaluate(ORG, done);
  await put(M.Experiment, "draft", { name: "Reel vs carousel", hypothesis: "Reels bring cheaper reach", objective: "Reach", kind: "creative", metric: "ctr", status: "draft", variants: [{ label: "Reel", x: 0, n: 0 }, { label: "Carousel", x: 0, n: 0 }] });

  /* ---------- leads and CRM ---------- */
  const form = await put(M.LeadForm, "wholesale", { formId: "demo-form-1", name: "Wholesale enquiry (demo)", pageId: SHOP.page, fieldMap: { full_name: "name", phone_number: "phone", city: "district", quantity: "message" }, active: true });
  await put(M.LeadForm, "size", { formId: "demo-form-2", name: "Size help (demo)", pageId: SHOP.page, fieldMap: { full_name: "name", phone_number: "phone" }, active: false });
  await M.LeadSubmission.updateMany({ organizationId: ORG, source: "facebook", formId: "" }, { formId: "demo-form-1", pageId: SHOP.page });
  // a second enquiry of the same person: one customer, two submissions
  await put(M.LeadSubmission, "l1b", { leadId: "demo-l1b", formId: "demo-form-1", pageId: SHOP.page, source: "facebook", createdTime: ago(2), data: encrypt(JSON.stringify({ full_name: "Md. Rafiqul Islam", phone_number: "01711200101", city: "Gazipur", quantity: "30 pieces" })), customerId: id("Customer:l1"), campaignId: campaigns.lead, status: "scored", score: 55, intent: "warm", summary: "Asked again, now 30 pieces", confidence: 82, consent: "form" }, ago(2));
  // the same person twice, without a phone: shown under Duplicates for a person to decide
  await put(M.Customer, "dup", { name: "Nasrin Sultana", district: "Rajshahi", stage: "lead", source: "comment", pipelineStage: "new", score: 10, notes: "Wrote a comment, left no number" }, ago(3));
  await put(M.Segment, "dhaka", { name: "Dhaka customers", rules: [{ field: "district", op: "eq", value: "Dhaka" }] });
  await put(M.Segment, "sleeping", { name: "Hot leads", rules: [{ field: "score", op: "gte", value: 75 }] });
  for (const [key, phone, tags] of [["a", "01713300201", ["vip", "dhaka"]], ["b", "01914300208", ["family"]], ["c", "01813300202", ["student"]]]) { await M.Customer.updateOne({ organizationId: ORG, phone, tags: { $size: 0 } }, { tags }); void key; }
  for (const [key, cust, channel, d, text, status] of [["f3", "l2", "whatsapp", 1, "Send saree photos", "due"], ["f4", "l6", "task", -1, "Ask if the jamdani fits", "done"], ["f5", "l3", "task", 3, "Offer the wholesale price list", "due"]]) await put(M.FollowUp, key, { customerId: id(`Customer:${cust}`), channel: channel === "whatsapp" ? "task" : channel, dueAt: ahead(d), text, status, assignedTo: users.sales.id, doneAt: status === "done" ? ago(0.5) : null });
  for (const key of ["l5", "l7"]) await refresh(M.FollowUp, key, { dueAt: ahead(key === "l7" ? 1 : 2, 11) }, { status: "due", dueAt: { $lt: new Date() } });
  await put(M.AssignmentRule, "sylhet", { name: "Sylhet leads", match: { district: "Sylhet" }, userIds: [users.sales.id], order: 0 });
  for (const [key, cust, kind, text] of [["n1", "l7", "note", "Wants delivery before 20th"], ["n2", "l7", "call", "Called: asked for 5% more"], ["n3", "l5", "note", "Logo file received by email"]]) await put(M.Activity, key, { customerId: id(`Customer:${cust}`), kind, text, by: users.sales.name }, ago(1));

  /* ---------- knowledge ---------- */
  await put(M.KnowledgeSource, "site", { kind: "website", title: `${SHOP.short} website`, url: "https://example.com/", status: "ready", lastSyncAt: ago(2), syncEveryHours: 0 });
  await put(M.KnowledgeSource, "policy", { kind: "text", title: "Delivery and exchange policy", url: "Delivery inside Dhaka takes 1 to 2 days.", status: "ready", lastSyncAt: ago(10), syncEveryHours: 0 });
  const k1 = await put(M.KnowledgeItem, "conf1", { sourceId: id("KnowledgeSource:site"), topic: "refund", title: "Refund time (website)", text: "Refunds are paid within 3 days.", language: "en", status: "pending", extractedAt: ago(2), hash: id("conf1"), conflictWith: [id("KnowledgeItem:conf2")] }, ago(2));
  const k2 = await put(M.KnowledgeItem, "conf2", { sourceId: id("KnowledgeSource:policy"), topic: "refund", title: "Refund time (policy)", text: "Refunds are paid within 7 working days.", language: "en", status: "pending", extractedAt: ago(10), hash: id("conf2"), conflictWith: [id("KnowledgeItem:conf1")] }, ago(10));
  await put(M.KnowledgeConflict, "refund", { topic: "refund", itemIds: [k1, k2], reason: "Different number of days", status: "open" }, ago(2));
  await put(M.KnowledgeItem, "pend2", { topic: "pricing", title: "Gift wrap", text: "Gift wrapping costs 50 taka.", language: "en", status: "pending", extractedAt: ago(1), hash: id("pend2") }, ago(1));
  await put(M.KnowledgeItem, "old", { topic: "pricing", title: "Puja offer", text: "Puja offer: 15% off sarees until October.", language: "en", status: "outdated", extractedAt: ago(60), expiresAt: ago(30), hash: id("old") }, ago(60));
  if (!(await M.ShopScan.exists({ _id: ORG }))) await M.ShopScan.create({ _id: ORG, status: "ready", step: "", website: "https://example.com/", sources: [{ kind: "page", title: `${SHOP.name} (demo)`, url: "" }, { kind: "web", title: `${SHOP.short} website`, url: "https://example.com/" }], knowledge: "## Delivery\n- Dhaka 1-2 days, outside 3-5 days\n## Payment\n- Cash on delivery, bKash, Nagad", deliveryTime: "Dhaka 1-2 days, outside 3-5 days", returnPolicy: "7 days exchange" });

  /* ---------- catalogue and inventory ---------- */
  await put(M.PriceList, "whole", { name: "Wholesale 2026", kind: "wholesale", rows: [{ productId: P("PJ-101")._id, variantId: null, minQty: 10, price: 1250 }, { productId: P("TS-401")._id, variantId: null, minQty: 20, price: 430 }, { productId: P("SR-202")._id, variantId: null, minQty: 10, price: 1400 }] });
  await put(M.Promotion, "kids", { name: "Kids week", code: "KIDS50", kind: "amount", value: 50, minSubtotal: 700, startsAt: ahead(5), endsAt: ahead(12), status: "active", usageLimit: 200 });
  await put(M.Promotion, "puja", { name: "Puja offer", code: "PUJA15", kind: "percent", value: 15, maxDiscount: 800, startsAt: ago(60), endsAt: ago(35), status: "ended", uses: 41 });
  const fitting = await put(M.ServicePackage, "fit", { name: "Panjabi fitting at the outlet", tier: "Standard", kind: "service", durationMin: 30, price: 200, capacity: 2, branchId: w.branch, schedule: "Every day 11:00-19:00", staff: ["Master Selim"], bookingPolicy: "Book one day before", cancellationPolicy: "Free until 2 hours before" });
  await put(M.ServicePackage, "bridal", { name: "Bridal styling session", tier: "Premium", kind: "service", durationMin: 90, price: 1500, capacity: 1, branchId: w.branch, schedule: "Friday and Saturday", staff: ["Tania Apa"] });
  for (const [key, name, phone, d, status] of [["b1", "Hasan Mahmud", "01914300208", 1, "confirmed"], ["b2", "Sadia Rahman", "01713300201", 2, "pending"], ["b3", "Abdul Karim", "01613300204", -2, "done"]]) await put(M.Booking, key, { packageId: fitting, customerName: name, phone, slot: ahead(d, 15), seats: 1, status, total: 200 });
  for (const key of ["b1", "b2"]) await refresh(M.Booking, key, { slot: ahead(key === "b1" ? 1 : 2, 15) }, { slot: { $lt: new Date() } });
  await put(M.Quotation, "q2", { number: "QT-DEMO-2", customerName: "Arif Chowdhury", phone: "01511200105", items: [{ ...line("TS-401"), qty: 50, price: 430 }], subtotal: 21500, total: 21500, validUntil: ahead(10), status: "draft", notes: "With office logo" });
  await put(M.Supplier, "tangail", { name: "Tangail Weavers' Cooperative", phone: "01711000201", address: "Pathrail, Tangail", leadDays: 12 });
  await put(M.Supplier, "jamdani", { name: "Rupganj Jamdani Palli", phone: "01711000202", address: "Rupganj, Narayanganj", leadDays: 20 });
  for (const [key, supplier, status, rows, d] of [["pr1", "narayanganj", "ordered", [["KD-501", 0, 30, 430], ["KD-501", 1, 30, 430]], 6], ["pr2", "jamdani", "draft", [["SR-201", 0, 5, 4600]], 20], ["pr3", "tangail", "approved", [["SR-202", 0, 20, 1050]], 12]])
    await put(M.PurchaseRequisition, key, { number: `PR-DEMO-${key.slice(2)}`, supplierId: id(`Supplier:${supplier}`), status, lines: rows.map(([sku, v, qty, cost]) => ({ ...line(sku, v), qty, cost })), total: rows.reduce((t, [, , q, cost]) => t + q * cost, 0), expectedAt: ahead(d), note: status === "ordered" ? "Low stock" : "" }, ago(2));
  if (!(await M.StockTransfer.exists({ organizationId: ORG }))) {
    for (const [sku, v, qty] of [["TS-401", 5, 3], ["PJ-101", 4, 2]]) await attempt("transfer", async () => {
      const l = { ...line(sku, v), qty }, number = await nextNumber("transfer", "TR-", 5, ORG);
      await stock.transfer(ORG, l, w.main, w.ctg, number, users.owner.name);
      await M.StockTransfer.create({ organizationId: ORG, number, fromId: w.main, toId: w.ctg, lines: [{ productId: l.productId, variantId: l.variantId, qty }], status: "done", sentAt: ago(1), receivedAt: ago(0.5), note: "Eid stock for Chattogram" });
    });
  }
  await put(M.Batch, "cream1", { ...line("KD-501", 0), batchNo: "KD-2026-09", expiresAt: null, qty: 2 });
  await put(M.Batch, "cream2", { ...line("SR-201", 0), batchNo: "JMD-2026-11", expiresAt: ahead(400), qty: 4 });
  await put(M.Batch, "cream3", { ...line("TP-301", 0), batchNo: "LAWN-26-B", expiresAt: ahead(25), qty: 5 });
  for (let i = 1; i <= 5; i++) await put(M.SerialNumber, `s${i}`, { ...line("SR-201", i % 3), serial: `JMD-CERT-000${i}`, status: i > 3 ? "sold" : "in_stock", receivedAt: ago(40), ...(i > 3 ? { orderNo: i === 4 ? `${SHOP.prefix}100013` : `${SHOP.prefix}100015`, soldAt: ago(2), warrantyUntil: ahead(180) } : {}) });
  await put(M.Bundle, "combo", { productId: combo, name: "Eid Family Combo", parts: [{ ...line("PJ-102", 0), qty: 1 }, { ...line("TS-401", 0), qty: 2 }] });
  await M.Product.updateOne({ _id: combo, organizationId: ORG }, { description: "One embroidered Eid panjabi and two t-shirts." });
  for (const [key, phone, status] of [["rx1", "01713300201", "pending"], ["rx2", "01914300208", "approved"]]) {
    if (await M.Prescription.exists({ _id: id(`Prescription:${key}`), organizationId: ORG })) continue;
    const png = files[0] ? await storage.get(files[0].file) : Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await put(M.Prescription, key, { productId: cream, customerPhone: phone, file: await storage.put(ORG, "prescriptions", png, "image/png"), status, reviewedBy: status === "approved" ? users.owner.name : null, reviewedAt: status === "approved" ? ago(1) : null, note: "Demo file" }, ago(2));
  }
  for (const [key, sku, v, source, ours, theirs, status] of [["d1", "TS-401", 1, "website", 25, 22, "open"], ["d2", "PJ-101", 0, "erp", 17, 18, "open"], ["d3", "SR-202", 0, "website", 13, 13, "resolved"]]) await put(M.StockDiscrepancy, key, { ...line(sku, v), label: `${P(sku).name} · ${P(sku).variants[v].name}`, source, ours, theirs, status, resolvedBy: status === "resolved" ? users.owner.name : null }, ago(1));
  await put(M.CatalogueSync, "erp", { source: "erp", fieldTruth: { price: "here", stock: "erp" }, lastRunAt: ago(0.5), status: "conflicts", conflicts: [{ sku: "TS-401-M-BLAC", field: "price", ours: 550, theirs: 530 }] });

  /* ---------- orders in every status, payments, refunds, returns, risk ---------- */
  const order = async (key, who, items, target, days, extra = {}) => {
    const idemKey = `demo:${key}`;
    const had = await M.Order.findOne({ organizationId: ORG, idemKey }).lean();
    if (had) return had;
    const [customerName, phone, address, district] = who;
    const o = await orders.createOrder(ORG, { customerName, phone, address, district, items, paymentMethod: "COD", source: "ai_chat", idemKey, allowDouble: true, ...extra }, "Demo data");
    for (const to of target) await orders.changeStatus(ORG, o._id, to, { by: "Demo data", tell: false, note: to === "on_hold" ? "Customer asked to wait until salary day" : "", courierName: "Own rider", trackingNo: `DEMO-${key.toUpperCase()}`, items: to === "partially_fulfilled" ? items.slice(0, 1) : undefined });
    const saved = await M.Order.findOne({ _id: o._id, organizationId: ORG }).lean(), at = ago(days);
    await M.Order.collection.updateOne({ _id: o._id }, { $set: { createdAt: at, history: saved.history.map((h, i) => ({ ...h, at: new Date(Math.min(Date.now(), +at + i * 3600e3)) })), ...(saved.deliveredAt ? { deliveredAt: ago(Math.max(0, days - 1)) } : {}) } });
    await M.RiskAssessment.collection.updateMany({ organizationId: ORG, orderId: o._id }, { $set: { createdAt: at } });
    return M.Order.findOne({ _id: o._id, organizationId: ORG }).lean();
  };
  const it = (sku, v, qty = 1) => ({ productId: P(sku)._id, variantId: P(sku).variants[v]._id, qty });
  await attempt("processing", () => order("o31", ["Shirin Akter", "01717400301", "House 14, Mohammadpur, Dhaka", "Dhaka"], [it("PJ-101", 2)], ["confirmed", "processing"], 1));
  await attempt("partly sent", () => order("o32", ["Delwar Hossain", "01817400302", "Court Road, Jashore Sadar, Jashore", "Jashore"], [it("TS-401", 3), it("SH-402", 2)], ["confirmed", "packed", "partially_fulfilled"], 2));
  await attempt("on hold", () => order("o33", ["Lima Khatun", "01917400303", "Sadar Road, Barishal Sadar, Barishal", "Barishal"], [it("SR-202", 1)], ["on_hold"], 1));
  await put(M.Order, "draft", { orderNo: `${SHOP.prefix}DRAFT-1`, status: "draft", stockState: "none", customerName: "Anika Tabassum", phone: "01617400304", address: "Address comes later", items: [{ ...line("TP-301", 1), variantName: P("TP-301").variants[1].name, qty: 1, price: 1850 }], subtotal: 1850, deliveryFee: 80, total: 1930, source: "manual", notes: "Waiting for the address", history: [{ status: "draft", note: "Draft", by: "Demo data", at: ago(0.3) }] }, ago(0.3));
  // bKash paid, delivered, sent back, inspected, refund approved
  const back = async (key, who, sku, v, cls, until) => attempt(`return ${key}`, async () => {
    const o = await order(key, who, [it(sku, v)], [], 6, { paymentMethod: "bKash" });
    if (o.status === "pending") {
      await payments.confirmByHand(ORG, { orderId: o._id, reference: `DEMO${key.toUpperCase()}`, method: "bkash" }, users.owner);
      for (const to of ["confirmed", "packed", "shipped", "delivered"]) { const now = await M.Order.findOne({ _id: o._id, organizationId: ORG }).select("status").lean(); if (now.status !== to) await orders.changeStatus(ORG, o._id, to, { by: "Demo data", tell: false }); }
      const r = await returns.request(ORG, { orderId: o._id, kind: "refund", reason: cls === "Damaged" ? "Stitching came open" : "Colour is different from the photo" }, users.support.name);
      await returns.decide(ORG, r._id, { approve: true }, users.owner);
      if (until === "approved") return;
      await returns.receive(ORG, r._id, users.owner.name);
      if (until === "received") return;
      await returns.inspect(ORG, r._id, { results: r.items.map((i) => ({ variantId: i.variantId, qty: i.qty, condition: cls === "Damaged" ? "damaged" : "unopened", stockClass: cls, note: "Demo inspection" })) }, users.owner);
      if (until === "inspected") return;
      await returns.finish(ORG, r._id, { action: "refund" }, users.owner);
      if (until === "asked") return;
      const a = await M.Approval.findOne({ organizationId: ORG, kind: "refund", status: "pending", title: new RegExp(o.orderNo) }).lean();
      await approvals.decide(ORG, a._id, { decision: "approve", note: "Photo checked", user: users.owner, perms: ["*"], freshMfa: async () => {} });
    }
  });
  await back("o34", ["Rokeya Begum", "01717400305", "Uposhohor, Rajshahi Sadar, Rajshahi", "Rajshahi"], "TP-301", 0, "Resellable", "done");
  await back("o35", ["Masud Rana", "01817400306", "Sonadanga, Khulna Sadar, Khulna", "Khulna"], "SH-402", 1, "Damaged", "asked");
  await back("o36", ["Nipa Roy", "01917400307", "Kotwali, Dinajpur Sadar, Dinajpur", "Dinajpur"], "PJ-101", 5, "Resellable", "inspected");
  await back("o37", ["Faruk Ahmed", "01617400308", "Ambarkhana, Sylhet Sadar, Sylhet", "Sylhet"], "TS-401", 6, "Resellable", "received");
  // medium risk: first order, high cash on delivery, short address. One waits, one was looked at by a person
  await attempt("medium risk", () => order("o38", ["Sazzad Hossain", "01717400309", "Station para", "Natore"], [it("SR-201", 0), it("PJ-102", 1)], [], 1));
  await attempt("risk release", async () => {
    const o = await order("o39", ["Tareq Aziz", "01817400310", "Bazar road", "Pabna"], [it("SR-201", 1), it("PJ-102", 3)], [], 2);
    const r = await M.RiskAssessment.findOne({ organizationId: ORG, orderId: o._id }).lean();
    if (r && !r.decision) await risk.review(ORG, r._id, { decision: "release", note: "Called, the address is right", user: users.owner });
  });
  await put(M.RiskRule, "new_high_cod", { key: "new_high_cod", name: "First order, high value, cash on delivery", weight: 15, params: { over: 8000 }, enabled: true });
  const some = await M.Order.find({ organizationId: ORG, status: "pending" }).sort({ createdAt: -1 }).limit(3).lean();
  for (const [i, [gateway, status, failReason]] of [["sandbox", "pending", ""], ["sandbox", "failed", "The customer closed the page"], ["sslcommerz", "mismatch", "Amount was different"]].entries()) if (some[i]) await put(M.Payment, `try${i}`, { orderId: some[i]._id, orderNo: some[i].orderNo, gateway, amount: some[i].total, status, failReason, reference: `demo-try-${i}` }, ago(0.2));
  if (!(await M.Reconciliation.exists({ organizationId: ORG }))) {
    const paid = await M.Payment.find({ organizationId: ORG, gateway: "bkash", status: "paid" }).lean();
    await attempt("reconcile", async () => { await payments.reconcile(ORG, { gateway: "bkash", from: ago(30), to: new Date(), rows: [...paid.slice(1).map((p) => ({ ref: p.providerRef, amount: p.amount })), { ref: "BK-UNKNOWN-1", amount: 500 }] }); await payments.reconcile(ORG, { gateway: "nagad", from: ago(30), to: new Date(), rows: (await M.Payment.find({ organizationId: ORG, gateway: "nagad", status: "paid" }).lean()).map((p) => ({ ref: p.providerRef, amount: p.amount })) }); });
  }
  await put(M.TaxRule, "vat", { name: "VAT (included in the price)", percent: 5, inclusive: true, active: true });
  // with a promotion code and VAT, so discounts and tax show up in the numbers
  await attempt("promotion", async () => {
    await order("o40", ["Samira Islam", "01717400311", "House 9, Road 4, Gulshan 1, Dhaka", "Dhaka"], [it("PJ-102", 1)], ["confirmed", "packed", "shipped", "delivered"], 4, { promoCode: "EID10" });
    await order("o41", ["Anwar Parvez", "01817400312", "Chawkbazar, Chattogram", "Chattogram"], [it("TP-301", 1), it("TS-401", 7)], ["confirmed"], 0.3, { promoCode: "EID10" });
  });
  // a tax on top of the price (the VAT above is inside it)
  await put(M.TaxRule, "gift", { name: "Gift packing VAT", percent: 7.5, category: "gift", inclusive: false, active: true });
  await M.Product.updateOne({ _id: combo, organizationId: ORG }, { taxCategory: "gift" });
  await attempt("gift order", () => order("o42", ["Mehedi Hasan", "01917400313", "House 31, Road 8, Uttara, Dhaka", "Dhaka"], [{ productId: combo, variantId: id("variant:CB-601"), qty: 1 }], ["confirmed", "packed", "shipped", "delivered"], 5));
  await M.Product.updateOne({ organizationId: ORG, sku: "SR-202", "offer.value": { $exists: false } }, { offer: { kind: "percent", value: 10, until: ahead(20) } });
  await M.Product.updateOne({ organizationId: ORG, sku: "KD-501", lowStockAt: 5 }, { lowStockAt: 12 });
  await put(M.TaxRule, "none", { name: "Export", percent: 0, category: "export", inclusive: false, active: false });
  // the parcels' story
  for (const s of await M.Shipment.find({ organizationId: ORG, trackingNo: /^DEMO-/ }).lean()) {
    const path = ["created", "picked", ...(s.status === "returned" ? ["failed", "returning"] : ["in_transit"])];
    for (const [i, status] of path.entries()) if (status !== s.status) await put(M.TrackingEvent, `${s.trackingNo}:${status}`, { shipmentId: s._id, status, note: { created: "Booked", picked: "Picked up at Mirpur", in_transit: "On the way", failed: "Customer was not at home", returning: "Coming back" }[status], at: new Date(+new Date(s.createdAt) + i * 6 * 3600e3), eventId: `demo-${s.trackingNo}-${status}` });
  }
  for (const [key, status, failReason] of [["out", "out_for_delivery", ""], ["failed", "failed", "Phone was switched off"]]) {
    const o = await M.Order.findOne({ organizationId: ORG, idemKey: key === "out" ? "demo:o12" : "demo:o13" }).lean();
    if (o) await put(M.Shipment, `x-${key}`, { orderId: o._id, orderNo: o.orderNo, courierKey: "manual", trackingNo: `DEMO2-${key.toUpperCase()}`, status, failReason, cod: 0, cost: 110, lastEventAt: ago(0.2) }, ago(1));
  }

  // one customer who returns often, and what WhatsApp messages would have cost
  for (let i = 0; i < 3; i++) await put(M.ReturnRequest, `often${i}`, { number: `RET-DEMO-1${i}`, orderId: id("Order:draft"), orderNo: "old order", customerName: "Hasan Mahmud", phone: "01914300208", kind: "exchange", items: [{ ...line("PJ-101"), qty: 1 }], reason: ["Size is too small", "Colour is different from the photo", "Changed mind"][i], eligible: i < 2, eligibility: [], status: "closed" }, ago(20 + i * 9));
  for (let i = 0; i < 6; i++) await put(M.OutboundMessage, `wa${i}`, { channel: "whatsapp", to: "demo", body: "Demo message (never sent)", status: "sent", template: ["order_shipped", "order_confirmed"][i % 2], audience: "customer_service", cost: 1.5, providerId: "demo-not-sent" }, ago(0.2 + i * 0.1));

  /* ---------- analytics, competitors ---------- */
  if (!(await M.Report.exists({ organizationId: ORG }))) for (const [kind, days] of [["marketing", 7], ["sales", 30]]) await attempt(`report ${kind}`, () => reports.create(ORG, { kind, days }, users.owner));
  await put(M.ReportSchedule, "weekly", { name: "Weekly marketing report", cadence: "weekly", kind: "marketing", recipients: ["owner@demo.marketingflow.local"], active: false });
  await put(M.KpiTarget, "ctr", { metric: "ctr", target: 1.8, direction: "up", period: "month" });
  await put(M.KpiTarget, "revenue", { metric: "revenue", target: 150000, direction: "up", period: "month" });
  for (const [i, text] of ["Panjabi from 1390 taka. Free delivery above 2500.", "Eid offer: 12% off all panjabi."].entries()) await put(M.CompetitorCapture, `c${i}`, { competitorId: id("Competitor:c1"), url: "https://example.com/", title: "Example shop", text, offers: i ? ["12% off panjabi"] : ["Free delivery above 2500"], capturedAt: ago(10 - i * 7), availability: "public page", summary: i ? "They started an Eid discount." : "Free delivery is their main message." });

  /* ---------- workspace ---------- */
  await put(M.Role, "packer", { name: "Packing staff", permissions: ["overview.view", "orders.view", "fulfilment.view", "inventory.view"] });
  for (const [key, rule] of Object.entries({
    big: { name: "Tell us about big orders", event: "order.created", conditions: [{ field: "total", op: "gt", value: "10000" }], actions: [{ type: "notify", params: { title: "Big order #{orderNo}", message: "Total {total}", view: "orders" } }], runs: 2, lastRunAt: ago(1) },
    tag: { name: "Tag customers who bought", event: "order.delivered", conditions: [], actions: [{ type: "tag_customer", params: { tag: "buyer" } }], runs: 9, lastRunAt: ago(0.5) },
    lead: { name: "New lead: task for sales", event: "lead.received", conditions: [], actions: [{ type: "assign_lead", params: {} }], enabled: false },
  })) await put(M.AutomationRule, key, rule);
  await put(M.DeadLetter, "demo", { source: "publish", refId: id("ContentItem:p7"), payload: { demo: true }, error: "Demo: the post \"Flash sale\" could not be published", attempts: 3, status: "open" }, ago(2));
  await put(M.SubscriptionInvoice, "i1", { number: `${SHOP.own ? "MF-" : ""}SUB-DEMO-1`, planKey: "agency", amount: 12000, status: "paid", dueAt: ago(35), paidAt: ago(36), method: "bKash" }, ago(40));
  await put(M.SubscriptionInvoice, "i2", { number: `${SHOP.own ? "MF-" : ""}SUB-DEMO-2`, planKey: "agency", amount: 12000, status: "paid", dueAt: ago(5), paidAt: ago(6), method: "bank" }, ago(10));
  await M.Organization.updateOne({ _id: ORG }, { plan: "agency", kind: "agency" });
  await M.Subscription.updateOne({ organizationId: ORG, planKey: { $ne: "agency" } }, { planKey: "agency", credits: 25000 });
  await credits.subscription(ORG);
  if (!SHOP.own) for (const [key, kind, amount, balance, task, note, d] of [["g", "grant", 25000, 25000, "", "Plan Agency", 10], ["u1", "use", -2, 24998, "content.caption", "", 3], ["u2", "use", -3, 24995, "content.ad", "", 3], ["u3", "use", -1, 24994, "support.reply", "", 1]]) await put(M.CreditLedger, key, { kind, amount, balance, task, note }, ago(d));
  // self-hosted and rule based only: the paid expense stays 0
  const TASKS = [["content.caption", "self_hosted", 2], ["support.reply", "self_hosted", 1], ["support.reply", "rules", 0], ["classify.intent", "rules", 0], ["lead.qualify", "self_hosted", 1], ["embed", "self_hosted", 0], ["report.narrative", "self_hosted", 2]];
  for (let i = 0; i < 56; i++) {
    const [task, costType, cost] = TASKS[i % TASKS.length], at = ago((i % 14) + 0.1), hit = i % 9 === 0, own = costType === "self_hosted" && !hit;
    await put(M.AiUsageRecord, `u${i}`, { task, costType, providerKey: own ? "ollama" : "", model: own ? (task === "embed" ? "bge-m3" : "qwen3:4b") : "", inputTokens: own ? 320 + (i * 17) % 300 : 0, outputTokens: own ? 90 + (i * 11) % 120 : 0, ms: own ? 2400 + (i * 137) % 5200 : 3, firstTokenMs: own ? 600 : 0, cache: hit ? "hit" : "miss", success: i % 23 !== 0, error: i % 23 === 0 ? "validation: language" : "", credits: own ? cost : 0, estimatedCost: own ? 0.04 : 0, actualCost: 0, month: at.toISOString().slice(0, 7) }, at);
  }
  // the platform's webhook numbers of the last 24 hours (handled already, so nothing picks them up again)
  await M.WebhookEvent.deleteMany({ organizationId: ORG, eventId: /^demo-/, createdAt: { $lt: ago(0.5) } });
  for (let i = 0; i < 9; i++) if (!(await M.WebhookEvent.exists({ organizationId: ORG, eventId: `demo-${i}` }))) await M.WebhookEvent.create({ organizationId: ORG, provider: i % 3 ? "meta" : "payments", eventId: `demo-${i}`, signatureOk: i !== 8, payload: { demo: true }, status: "done" });
  for (const [i, [title, message, view]] of [["🛒 New order", "Rezaul Karim ordered a shirt", "orders"], ["⚠️ Low stock", "Kids Frock · S / Red: 2 left", "stock"], ["💬 A customer waits", "Lubna Akter: late delivery", "inbox"], ["✅ Report is ready", "Weekly marketing report", "analytics"]].entries()) await put(M.Notification, `n${i}`, { title, message, view, read: i > 2 }, ago(i * 0.3));
  if (!(await M.ExportJob.exists({ organizationId: ORG }))) for (const kind of ["orders", "customers"].filter((k) => governance.KINDS[k])) await attempt(`export ${kind}`, () => governance.startExport(ORG, { kind, format: "xlsx" }, users.owner));
  await put(M.DeletionRequest, "d1", { subject: "customer", subjectRef: "0171…", source: "shop", status: "done", doneAt: ago(12), note: "Demo request" }, ago(13));
  for (const u of Object.values(users)) if (!(await M.NotificationPreference.exists({ organizationId: ORG, userId: u.id }))) await put(M.NotificationPreference, `np-${u.id}`, { userId: u.id, channels: { in_app: true, email: true, push: true, whatsapp: false }, quietFrom: "23:00", quietTo: "07:00" });

  /* ---------- agency: two client workspaces with their own data ---------- */
  for (const [key, name, spend, label] of SHOP.clients) {
    const org = id(`client:${key}`);
    if (!(await M.Organization.exists({ _id: org }))) await runTenant(org, () => M.Organization.create({ _id: org, name, agencyOrgId: ORG, plan: "agency", onboarded: true, approvals: { content: true, adActivation: true, adChange: true } }));
    const logoUrl = await art.logo(`client-${key}`, name);
    await runTenant(org, () => M.Organization.updateOne({ _id: org, logoUrl: "" }, { logoUrl }));
    await put(M.ClientWorkspace, key, { clientOrgId: org, name, billingLabel: label, managers: [users.owner.id, users.manager.id], whiteLabel: key === SHOP.clients[0][0] ? { name: `${SHOP.short} Agency`, color: SHOP.colors.primary } : {} }, ago(30));
    await runTenant(org, async () => {
      const inClient = (model, k, doc, at) => put(model, `${key}:${k}`, { ...doc, organizationId: org }, at);
      await startShop(org, name);
      for (const [n, u] of [["o", users.owner], ["m", users.manager]]) await inClient(M.Membership, `mem-${n}`, { userId: u.id, role: "agency_manager" });
      const camp = await inClient(M.Campaign, "c", { adAccountId: "demo", name: `${name} | Sales`, objective: "OUTCOME_SALES", status: "active", budget: spend, outcome: "Demo numbers", startAt: ago(20) }, ago(20));
      for (let d = 20; d >= 1; d--) await inClient(M.InsightSnapshot, day(ago(d)), { level: "ad", metaId: `demo-${key}`, campaignId: camp, adId: `demo-${key}`, adAccountId: `demo-${key}`, day: day(ago(d)), spend, impressions: spend * 9, reach: spend * 6, clicks: Math.round(spend / 6), linkClicks: Math.round(spend / 7), leads: 3 + (d % 4), purchases: 1 + (d % 2), conversionValue: (1 + (d % 2)) * spend * 2.2, currency: "BDT", source: "demo", syncedAt: new Date() });
      for (let i = 0; i < 4; i++) await inClient(M.Order, `o${i}`, { orderNo: `CL-${100 + i}`, status: ["delivered", "delivered", "shipped", "confirmed"][i], stockState: "none", customerName: ["Salma Akter", "Rubel Mia", "Jesmin Ara", "Kabir Hossain"][i], phone: `0171850040${i}`, address: "House 4, Road 2, Dhaka", district: "Dhaka", items: [{ name: { spice: "Masala gift box", tea: "Seven-layer tea box", leather: "Leather wallet" }[key] || "Nokshi bed cover", qty: 1, price: 1800 }], subtotal: 1800, deliveryFee: 80, total: 1880, history: [{ status: "confirmed", by: "Demo data", at: ago(i + 1) }] }, ago(i + 1));
      await inClient(M.Approval, "a", { kind: "content", refId: id(`${key}:post`), title: "Post: Weekend offer", summary: "Waits for the client", requestedByName: users.manager.name, requestedBy: users.manager.id, client: true, needs: "content.approve" }, ago(1));
      for (const [n, action, summary] of [["l1", "content.submitted", "Post: Weekend offer"], ["l2", "campaign.active", `${name} | Sales`]]) await inClient(M.AuditLog, n, { actorName: users.manager.name, actorId: users.manager.id, action, entity: "ContentItem", summary }, ago(1));
      await inClient(M.ContentItem, "p", { title: "Weekend offer", text: "এই শুক্রবার বিশেষ অফার।", status: "Draft" }, ago(1));
    });
  }
  for (const phone of await M.Order.distinct("phone", { organizationId: ORG })) await crm.recount(ORG, phone).catch(() => {});
  await crm.refreshSegments(ORG);
  void form;
  // making orders told people about each one: the bell keeps the demo notes only
  await M.Notification.updateMany({ organizationId: ORG, read: false, createdAt: { $gte: startedAt }, _id: { $nin: [0, 1, 2].map((i) => id(`Notification:n${i}`)) } }, { read: true });
  return tasks;
};
