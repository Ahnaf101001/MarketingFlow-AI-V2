// Realistic, tenant-scoped demo data for both engines (marketing and commerce), in two workspaces:
//   1. the demo shop "Rongdhonu Fashion" with its own logins
//   2. the Super Admin's own workspace, so no page is empty there either (left alone when it holds real data)
//
//   npm run seed:demo                  (= docker exec mf2-worker node scripts/seed-demo.js)
//   npm run seed:demo -- --shop-only   only the demo shop
//   npm run seed:demo -- --clear-admin takes the Super Admin portal's demo customers out again (seed-demo-admin.js)
//   npm run seed:demo -- --clear-own   takes the demo data out of the Super Admin's workspace again
//   DEMO_PASSWORD=… node scripts/seed-demo.js --live   on a live server (SANDBOX_MODE=off): the same sample shop, logins
//                                      with that password only (at least 14 characters, never the published one)
//
// - Running it again is safe: every record has a fixed id, what exists is left alone (posts that are still waiting get a
//   new date, the demo logins get the demo password again).
// - Orders, payments, stock and risk scores are made by the app's own services, so the numbers agree with each other.
// - Only with SANDBOX_MODE=on: the demo logins have a known password. No paid AI key is ever written (AI-LOCK-01).
// - People, phone numbers and results are invented. The accounts are "demo-…": nothing is ever sent to Meta for them.
const crypto = require("crypto");
const mongoose = require("mongoose");
const { SANDBOX, SUPER_ADMIN_EMAILS } = require("../src/config");
const { connectDB } = require("../src/db");
const M = require("../src/models");
const { runTenant, runSystem } = require("../src/lib/tenant");
const { hashPassword, encrypt } = require("../src/lib/crypto");
const taxonomy = require("../src/services/taxonomy");
const orders = require("../src/services/orders");
const payments = require("../src/services/payments");
const stock = require("../src/services/stock");
const knowledge = require("../src/services/knowledge");
const crm = require("../src/services/crm");
const experiments = require("../src/services/experiments");
const credits = require("../src/ai/credits");

const PASSWORD = process.env.DEMO_PASSWORD || "Demo-Shop-2026";
const hash = (key) => crypto.createHash("sha1").update(`mf-demo:${key}`).digest("hex").slice(0, 24);
const DEMO = hash("org");
const SHOPS = {
  demo: { name: "Rongdhonu Fashion", short: "Rongdhonu", handle: "rongdhonu.fashion", page: "demo-page", prefix: "RF-", colors: { primary: "#c2185b", secondary: "#1a237e", text: "#ffffff" }, clients: [["nokshi", "Nokshi Kantha House", 900, "Nokshi Crafts Ltd."], ["spice", "Chattogram Spice Co.", 600, "CSC Foods"]] },
  own: { own: true, name: "MarketingFlow", short: "MarketingFlow", handle: "marketingflow.shop", page: "demo-page-own", prefix: "MF-", colors: { primary: "#4f46e5", secondary: "#0f1424", text: "#ffffff" }, clients: [["tea", "Sylhet Tea Corner", 750, "Tea Corner Ltd."], ["leather", "Padma Leather", 1100, "Padma Leather & Co."]] },
};
let SHOP = SHOPS.demo, ORG = DEMO; // the workspace that is being filled
const id = (key) => hash(`${SHOP.own ? "own:" : ""}${key}`);
const DAY = 86400e3;
const ago = (days, hours = 0) => new Date(Date.now() - days * DAY - hours * 3600e3);
const ahead = (days, hour = 12) => { const d = new Date(Date.now() + days * DAY); d.setUTCHours(hour - 6, 0, 0, 0); return d; }; // hour in Dhaka
const day = (d) => new Date(d).toISOString().slice(0, 10);
let count = {}, made = 0;

// Creates a record once. createdAt is set behind Mongoose's back, so lists and charts show a history.
async function put(model, key, doc, at = null) {
  const _id = id(`${model.modelName}:${key}`);
  count[model.modelName] = (count[model.modelName] || 0) + 1;
  if (await model.exists({ _id })) return _id;
  await model.create({ _id, ...(model.schema.path("organizationId") ? { organizationId: ORG } : {}), ...doc });
  made++;
  if (at) await model.collection.updateOne({ _id }, { $set: { createdAt: at, updatedAt: at } });
  return _id;
}

/* ---------- people ---------- */
const TEAM = [
  ["owner", "Nusrat Jahan", "owner@demo.marketingflow.local", null],
  ["manager", "Tanvir Ahmed", "marketing@demo.marketingflow.local", "marketing_manager"],
  ["sales", "Farhana Akter", "sales@demo.marketingflow.local", "sales_executive"],
  ["support", "Shakil Hossain", "support@demo.marketingflow.local", "support_agent"],
];
async function people() {
  const users = {};
  for (const [key, name, email, role] of TEAM) {
    if (SHOP.own) {
      // the Super Admin is the owner here; the demo team gets its usual roles, no new logins
      if (!role) { users.owner = { id: SHOP.owner._id, _id: SHOP.owner._id, name: SHOP.owner.name }; continue; }
      const u = await M.User.findOne({ email, organizationId: DEMO }).lean();
      if (!u) throw new Error("the demo shop has to be made first");
      await put(M.Membership, key, { userId: u._id, role, languages: ["bn", "en"], departments: role === "sales_executive" ? ["Sales"] : role === "support_agent" ? ["Support"] : [] });
      users[key] = { id: u._id, _id: u._id, name };
      continue;
    }
    const taken = await M.User.findOne({ email }).lean();
    if (taken && taken.organizationId !== ORG) throw new Error(`${email} belongs to another shop`);
    const passwordHash = await hashPassword(PASSWORD);
    const _id = taken?._id || id(`User:${key}`);
    if (taken) await M.User.updateOne({ _id }, { $set: { passwordHash, failedLogins: 0, lockedUntil: null } });
    else { await M.User.create({ _id, organizationId: ORG, name, email, passwordHash }); made++; }
    if (role) await put(M.Membership, key, { userId: _id, role, languages: ["bn", "en"], departments: role === "sales_executive" ? ["Sales"] : role === "support_agent" ? ["Support"] : [] });
    users[key] = { id: _id, _id, name };
  }
  count.User = TEAM.length;
  return users;
}

/* ---------- shop ---------- */
// The Super Admin's workspace already exists: only what is still empty is filled in
async function fillOwn() {
  const o = await M.Organization.collection.findOne({ _id: ORG });
  const set = {};
  for (const [k, v] of Object.entries({ phone: "01711000900", orderPrefix: SHOP.prefix, returnPolicy: "7 days exchange. Keep the tag on the product.", timezone: "Asia/Dhaka", currency: "BDT", country: "BD", "commerce.reserveMinutes": 43200, "ai.knowledge": `${SHOP.name} sells panjabi, saree, three piece and t-shirts. Delivery: Dhaka 1-2 days, outside 3-5 days. Cash on delivery everywhere.`, "ai.deliveryTime": "Dhaka 1-2 days, outside Dhaka 3-5 days" })) {
    const now = k.split(".").reduce((x, y) => x?.[y], o);
    if (now === undefined || now === null || now === "") set[k] = v;
  }
  if (Object.keys(set).length) await M.Organization.updateOne({ _id: ORG }, { $set: set });
}
async function shop() {
  if (SHOP.own) await fillOwn();
  if (!(await M.Organization.exists({ _id: ORG }))) {
    await M.Organization.create({
      _id: ORG, name: SHOP.name, phone: "01711000100", plan: "pro", timezone: "Asia/Dhaka", currency: "BDT", country: "BD", orderPrefix: SHOP.prefix,
      returnPolicy: "7 days exchange. Keep the tag on the product.",
      // demo orders wait for you: the stock of a pending order is held for 30 days
      commerce: { reserveMinutes: 43200 },
      ai: { knowledge: `${SHOP.name} sells panjabi, saree, three piece and t-shirts. Delivery: Dhaka 1-2 days, outside 3-5 days. Cash on delivery everywhere.` },
    });
    made++;
  }
  await credits.subscription(ORG);
  if (!(await M.TenantConfiguration.exists({ organizationId: ORG }))) await taxonomy.generateConfiguration(ORG, { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: SHOP.name, businessModels: ["B2C", "D2C"] });
  const branch = await put(M.Branch, "dhk", { name: "Mirpur outlet", address: "House 12, Road 5, Mirpur 10, Dhaka", district: "Dhaka", phone: "01711000101", hours: "10:00-21:00" });
  const main = await M.Warehouse.findOne({ organizationId: ORG, isDefault: true }).lean();
  const ctg = await put(M.Warehouse, "ctg", { name: "Chattogram store", address: "GEC Circle, Chattogram" });
  return { branch, main: main._id, ctg };
}

/* ---------- catalogue ---------- */
// [sku, name, Bangla, category, price, cost, attributes, stock per variant, text, own price of variants]
const PRODUCTS = [
  ["PJ-101", "Cotton Panjabi", "কটন পাঞ্জাবি", "Men", 1450, 900, { brand: "Rongdhonu", fabric_material: "100% cotton", gender: "Men", size: ["M", "L", "XL"], colour: ["White", "Blue"] }, 18, "Soft summer cotton with a simple band collar.", {}],
  ["PJ-102", "Embroidered Eid Panjabi", "এমব্রয়ডারি ঈদ পাঞ্জাবি", "Men", 2450, 1500, { brand: "Rongdhonu", fabric_material: "Cotton silk", design_pattern: "Embroidery", gender: "Men", size: ["M", "L", "XL", "XXL"], colour: ["Black", "Beige"] }, 10, "Neck embroidery, comfortable for the whole day.", { XXL: 2600 }],
  ["SR-201", "Dhakai Jamdani Saree", "ঢাকাই জামদানি শাড়ি", "Women", 6800, 4600, { brand: "Rongdhonu", fabric_material: "Cotton jamdani", design_pattern: "Hand woven", gender: "Women", colour: ["Red", "Green", "White"] }, 6, "Hand woven, 12 hand with blouse piece.", {}],
  ["SR-202", "Tangail Cotton Saree", "টাঙ্গাইল সুতি শাড়ি", "Women", 1650, 1050, { fabric_material: "Cotton", gender: "Women", colour: ["Blue", "Beige"] }, 14, "Light everyday saree from Tangail.", {}],
  ["TP-301", "Lawn Three Piece (unstitched)", "লন থ্রি পিস", "Women", 1850, 1200, { fabric_material: "Lawn", design_pattern: "Digital print", gender: "Women", colour: ["Red", "Blue", "Green"] }, 12, "Kameez, salwar and chiffon orna.", {}],
  ["TS-401", "Drop Shoulder T-Shirt", "ড্রপ শোল্ডার টি-শার্ট", "Unisex", 550, 280, { fabric_material: "Cotton 200 GSM", gender: "Unisex", size: ["M", "L", "XL"], colour: ["Black", "White", "Beige"] }, 25, "Relaxed fit, does not shrink.", {}],
  ["SH-402", "Formal Full Sleeve Shirt", "ফরমাল শার্ট", "Men", 1250, 720, { fabric_material: "Cotton blend", gender: "Men", size: ["M", "L", "XL"], colour: ["White", "Blue"] }, 9, "Wrinkle resistant office shirt.", {}],
  ["KD-501", "Kids Frock", "বাচ্চাদের ফ্রক", "Kids", 780, 430, { fabric_material: "Cotton", gender: "Girls", age_group: "3-8 years", size: ["S", "M"], colour: ["Red", "White"] }, 3, "Soft cotton frock for girls.", {}], // low stock on purpose
];
async function catalogue(w) {
  const form = await taxonomy.formFields(ORG);
  const products = {};
  for (const [sku, name, nameBn, category, price, costPrice, attrs, qty, description, own] of PRODUCTS) {
    const _id = id(`Product:${sku}`);
    count.Product = (count.Product || 0) + 1;
    if (!(await M.Product.exists({ _id, organizationId: ORG }))) {
      const attributes = taxonomy.cleanAttributes(form.fields, attrs);
      const variants = taxonomy.buildVariants(form.fields, attributes, [], { sku, stock: qty }).map((v) => ({ ...v, _id: id(`variant:${sku}:${v.name}`), price: own[v.values.size] || null }));
      await M.Product.create({ _id, organizationId: ORG, name, nameBn, sku, category, price, costPrice, description, lowStockAt: 5, businessTypeKey: form.businessTypeKey, attributes, variants, weightKg: 0.4, createdAt: ago(60) });
      await taxonomy.saveAttributes(ORG, _id, form.fields, attributes);
      for (const v of variants) {
        const there = Math.floor(qty / 3); // a third is in Chattogram
        await M.StockLevel.create([{ organizationId: ORG, productId: _id, variantId: v._id, warehouseId: w.main, onHand: qty - there, reorderPoint: 4, reorderQty: 20 }, { organizationId: ORG, productId: _id, variantId: v._id, warehouseId: w.ctg, onHand: there }]);
        await M.StockMovement.create({ organizationId: ORG, productId: _id, variantId: v._id, label: stock.labelOf({ name }, v), onHandChange: qty, reason: "initial", by: "Demo data" });
      }
      made++;
    }
    products[sku] = await M.Product.findOne({ _id, organizationId: ORG }).lean();
  }
  // no longer sold: the "Archived" list
  await put(M.Product, "SW-801", { name: "Winter Check Shirt (old season)", nameBn: "শীতের চেক শার্ট", sku: "SW-801", category: "Men", price: 1350, costPrice: 800, description: "Last winter's shirt, sold out.", archived: true, variants: [{ _id: id("variant:SW-801"), name: "Default", sku: "SW-801", onHand: 0, reserved: 0, available: 0 }] }, ago(200));
  await put(M.Supplier, "narayanganj", { name: "Narayanganj Textile House", phone: "01711000200", address: "Narayanganj", leadDays: 7 });
  await put(M.Promotion, "eid10", { name: "Eid early bird", code: "EID10", kind: "percent", value: 10, minSubtotal: 2000, maxDiscount: 500, startsAt: ago(5), endsAt: ahead(60), status: "active", aiMayOffer: true, terms: "Once per customer", perCustomer: 1 });
  return products;
}

/* ---------- marketing ---------- */
async function marketing(users, products) {
  const brand = await M.Brand.findOne({ organizationId: ORG, isDefault: true });
  if (!brand.description) {
    Object.assign(brand, { description: "Everyday and festive Bangladeshi clothing at fair prices.", location: "Dhaka", serviceArea: "All 64 districts", contact: "01711000100", colors: SHOP.colors,
      voice: { tone: "warm and respectful", language: "bn", vocabulary: ["উৎসব", "আরাম", "দেশি"], emoji: "some", ctaStyle: "direct", forbidden: ["best in the world", "100% guarantee"] }, prohibitedClaims: ["cheapest in Bangladesh"] });
    await brand.save();
    made++;
  }
  count.Brand = 1;
  await put(M.Persona, "student", { brandId: brand._id, name: "University student, Dhaka", needs: "Trendy clothes under ৳1500", problems: "Afraid of wrong size online", ageRange: "18-25", location: "Dhaka", language: "bn" });
  await put(M.Persona, "family", { brandId: brand._id, name: "Family shopper", needs: "Matching festival clothes", problems: "Little time to shop", ageRange: "28-45", location: "Chattogram, Sylhet", language: "bn" });
  const offer = await put(M.Offer, "eid", { brandId: brand._id, name: "Eid early bird 10%", details: "10% off above ৳2000 with code EID10", terms: "Maximum ৳500 off", startsAt: ago(5), endsAt: ahead(60), status: "approved", approvedBy: users.owner.name });

  const FAQ = [
    ["delivery", "Delivery time", "Delivery inside Dhaka takes 1 to 2 days. Outside Dhaka it takes 3 to 5 days."],
    ["delivery", "ডেলিভারি চার্জ", "ঢাকার ভেতরে ডেলিভারি চার্জ ৮০ টাকা, ঢাকার বাইরে ১৩০ টাকা।"],
    ["returns", "Exchange", "Products can be exchanged within 7 days if the tag is still on and the product is unused."],
    ["payment", "Payment methods", "We accept cash on delivery, bKash, Nagad and cards (Visa, Mastercard) through an SSLCommerz payment link."],
    ["products", "Size guide", "Panjabi sizes: M chest 40 inches, L chest 42 inches, XL chest 44 inches, XXL chest 46 inches."],
    ["hours", "Opening hours", "The Mirpur outlet is open every day from 10 am to 9 pm."],
    ["location", "Address", "Our outlet is at House 12, Road 5, Mirpur 10, Dhaka."],
    ["products", "Washing", "Wash jamdani by dry cleaning only. Cotton products can be washed at home in cold water."],
    // the full shop handbook the AI answers from (English, Bangla, Banglish), all of it approved
    ["delivery", "Delivery charges by area", "Delivery charge: inside Dhaka city 80 taka, Dhaka suburbs (Gazipur, Narayanganj) 100 taka, everywhere else in Bangladesh 130 taka. The charge is added to the order total."],
    ["delivery", "Delivery charge (Banglish)", "Dhaka city te delivery charge 80 taka, Gazipur ar Narayanganj e 100 taka, Dhakar baire 130 taka. Dhakay 1-2 din, baire 3-5 din lage."],
    ["delivery", "ডেলিভারির সময়", "ঢাকা সিটিতে অর্ডার কনফার্মের পর ১-২ দিনে, ঢাকার বাইরে ৩-৫ দিনে ডেলিভারি হয়। শুক্রবার ডেলিভারি বন্ধ থাকে।"],
    ["payment", "Cash on delivery", "Cash on delivery (COD) is available in all 64 districts. Please check the product in front of the delivery person before paying."],
    ["payment", "bKash payment", "bKash: after the order is confirmed we send the merchant number. Send the total and reply with the transaction ID. The order is shipped after the payment is checked."],
    ["payment", "কার্ড পেমেন্ট (SSLCommerz)", "ভিসা, মাস্টারকার্ড ও অনলাইন ব্যাংকিংয়ে SSLCommerz-এর নিরাপদ পেমেন্ট লিংকে টাকা দেওয়া যায়। অর্ডার কনফার্মের পর লিংক পাঠানো হয়।"],
    ["payment", "Payment (Banglish)", "Payment cash on delivery, bKash, Nagad ba card (SSLCommerz link) diye kora jay. Advance lagbe na, shudhu high-value order e confirm korar jonno call kora hoy."],
    ["returns", "Return and refund", "Wrong or damaged product: tell us within 48 hours with a photo and we replace it free. Refunds are sent to bKash or the bank within 7 working days after the product comes back."],
    ["returns", "এক্সচেঞ্জ নিয়ম", "পণ্য হাতে পাওয়ার ৭ দিনের মধ্যে সাইজ বা কালার বদলানো যায়, ট্যাগ থাকতে হবে ও পণ্য অব্যবহৃত হতে হবে। এক্সচেঞ্জের ডেলিভারি চার্জ ক্রেতা দেবেন।"],
    ["returns", "Exchange (Banglish)", "7 diner moddhe size ba color change kora jay, tag thakte hobe ar product use kora jabe na."],
    ["warranty", "Stitching warranty", "Every panjabi, shirt and three piece has a 30 day stitching warranty: a seam that opens is repaired free at the Mirpur outlet or by courier."],
    ["warranty", "সেলাই ওয়ারেন্টি", "পাঞ্জাবি, শার্ট ও থ্রি পিসে ৩০ দিনের সেলাই ওয়ারেন্টি: সেলাই খুলে গেলে মিরপুর আউটলেটে বা কুরিয়ারে বিনা খরচে ঠিক করে দেওয়া হয়।"],
    ["location", "Branch pickup", "Free pickup from the Mirpur outlet (House 12, Road 5, Mirpur 10, Dhaka), every day 10 am to 9 pm. Orders confirmed before 2 pm are ready the same day."],
    ["location", "আউটলেট থেকে সংগ্রহ", "মিরপুর ১০-এর আউটলেট (বাড়ি ১২, রোড ৫) থেকে বিনা ডেলিভারি চার্জে পণ্য নিতে পারেন, প্রতিদিন সকাল ১০টা থেকে রাত ৯টা।"],
    ["products", "Prices and stock", "Prices and stock change often: the price and stock in the chat always come from the shop's live system. Wholesale prices (20 pieces or more) are given by the sales team."],
    ["products", "Fabric and fit", "Cotton Panjabi: 100% cotton, regular fit. Embroidered Eid Panjabi: cotton silk with neck embroidery. Drop Shoulder T-Shirt: 200 GSM cotton, relaxed fit, does not shrink. Lawn Three Piece: unstitched kameez, salwar and chiffon orna."],
    ["products", "সাইজ গাইড (Banglish)", "Panjabi size: M chest 40 inch, L 42, XL 44, XXL 46. T-shirt M chest 38, L 40, XL 42. Size bujhte na parle height ar weight likhun."],
    ["hours", "খোলার সময়", "মিরপুর আউটলেট প্রতিদিন সকাল ১০টা থেকে রাত ৯টা পর্যন্ত খোলা। অনলাইনে অর্ডার ২৪ ঘণ্টা নেওয়া হয়।"],
    ["hours", "Online order hours", "Online orders are taken 24 hours a day. The team answers chats from 9 am to 11 pm; the AI assistant answers at any time."],
  ];
  for (const [i, [topic, title, text]] of FAQ.entries()) {
    const _id = await put(M.KnowledgeItem, `faq${i}`, { topic, title, text, language: /[ঀ-৿]/.test(text) ? "bn" : "en", status: "pending", extractedAt: ago(20), hash: id(text) }, ago(20));
    const item = await M.KnowledgeItem.findOne({ _id, organizationId: ORG }).lean();
    if (item.status === "pending") await knowledge.approve(ORG, _id, users.owner).catch((e) => console.warn(`  ${title}: ${e.message}`));
  }
  await put(M.KnowledgeItem, "pending", { topic: "warranty", title: "Colour guarantee", text: "The colour of our t-shirts is guaranteed for 6 months.", language: "en", status: "pending", extractedAt: ago(1), hash: id("pending") }, ago(1));
  await put(M.CannedReply, "price", { title: "Price and order", keywords: ["price", "দাম", "koto"], question: "দাম কত?", answer: "ধন্যবাদ! দাম ছবির সাথে দেওয়া আছে। অর্ডার করতে নাম, ঠিকানা ও ফোন নম্বর দিন।" });

  const P = (sku) => products[sku]._id;
  const brief = await put(M.ContentBrief, "eid", { brandId: brand._id, title: "Eid collection launch", goal: "Sales", platforms: ["Facebook", "Instagram"], audience: "Women and men 18-40", offerId: offer, productIds: [P("PJ-102"), P("SR-201")], cta: "Order in inbox", language: "bn", status: "approved", from: new Date(), to: ahead(30) });
  const post = (key, doc, at) => put(M.ContentItem, key, { brandId: brand._id, ownerId: users.manager.id, format: "text", ...doc }, at);
  await post("p1", { title: "Eid panjabi teaser", text: "ঈদের পাঞ্জাবি চলে এসেছে! 🌙 নরম কটন সিল্ক আর গলায় সূক্ষ্ম এমব্রয়ডারি। ইনবক্সে সাইজ লিখুন।", hashtags: ["#EidCollection", "#Panjabi"], status: "Scheduled", scheduledAt: ahead(3, 19), briefId: brief }, ago(2));
  await post("p2", { title: "Jamdani story", text: "প্রতিটি জামদানি তাঁতির হাতে বোনা। লাল, সবুজ আর সাদা: কোনটা আপনার পছন্দ?", hashtags: ["#Jamdani", "#DeshiSaree"], status: "Scheduled", scheduledAt: ahead(5, 20), briefId: brief }, ago(2));
  await post("p3", { title: "Weekend t-shirt", text: "আরামের টি-শার্ট, তিন রঙে। ২০০ GSM কটন, ধুলেও ছোট হবে না।", hashtags: ["#Tshirt"], status: "Draft" }, ago(1));
  await post("p4", { title: "Exchange policy", text: "সাইজ মিলল না? ৭ দিনের মধ্যে বদলে নিন। ট্যাগ রাখলেই হবে।", status: "Draft" }, ago(1));
  await post("p5", { title: "Three piece arrival", text: "নতুন লন থ্রি পিস এসেছে। লাল, নীল ও সবুজ।", hashtags: ["#ThreePiece"], status: "Published", publishedAt: ago(6), scheduledAt: ago(6), manualReason: "Demo: published by hand" }, ago(8));
  await post("p6", { title: "Customer review", text: "“কাপড়টা যেমন ছবিতে, তেমনই পেয়েছি।” ধন্যবাদ আমাদের সব ক্রেতাকে ❤️", status: "Published", publishedAt: ago(12), scheduledAt: ago(12), manualReason: "Demo: published by hand" }, ago(14));

  // "Demo" is not a usable state, so nothing is ever sent to Meta for it
  const account = await put(M.AdAccount, "demo", { accountId: "demo-000001", name: `${SHOP.short} Ads (demo, not connected)`, currency: "BDT", timezone: "Asia/Dhaka", state: "Demo" });
  const CAMPAIGNS = [
    ["eid", "Eid Collection | Sales", "OUTCOME_SALES", "active", 1500, { spend: 1400, impressions: 14500, ctr: 0.019, buy: 0.011, value: 2300 }],
    ["lead", "Wholesale enquiries | Leads", "OUTCOME_LEADS", "active", 800, { spend: 760, impressions: 9500, ctr: 0.014, lead: 0.1 }],
    ["tee", "T-shirt clearance | Traffic", "OUTCOME_TRAFFIC", "paused", 500, { spend: 480, impressions: 7200, ctr: 0.008, buy: 0.02, value: 600 }],
    ["winter", "Winter preview | Awareness", "OUTCOME_AWARENESS", "draft", 1000, null],
  ];
  const campaigns = {};
  for (const [key, name, objective, status, budget, r] of CAMPAIGNS) {
    const c = (campaigns[key] = await put(M.Campaign, key, { adAccountId: account, brandId: brand._id, name, objective, status, effectiveStatus: status.toUpperCase(), budget, outcome: "Demo numbers", offerId: key === "eid" ? offer : null, startAt: ago(21), utm: { source: "facebook", campaign: key } }, ago(22)));
    const set = await put(M.AdSet, key, { campaignId: c, name: `${name} | BD 18-40`, status, budget, audience: { countries: ["BD"], ageMin: 18, ageMax: 40 } }, ago(22));
    for (const [v, share] of [["A", 0.55], ["B", 0.45]]) {
      const ad = await put(M.Ad, `${key}${v}`, { adSetId: set, campaignId: c, name: `${name} | ${v}`, status, primaryText: v === "A" ? "ঈদের নতুন কালেকশন, সারা দেশে ক্যাশ অন ডেলিভারি।" : "এই ঈদে নিজেকে সাজান দেশি কাপড়ে।", headline: v === "A" ? "Order now" : "See the collection", variantLabel: v }, ago(22));
      if (r) for (let d = 20; d >= 1; d--) {
        const wave = (0.85 + ((d * 37) % 30) / 100) * share; // the same numbers every time
        const impressions = Math.round(r.impressions * wave), clicks = Math.round(impressions * r.ctr * (v === "A" ? 1.1 : 0.9));
        const purchases = Math.round(clicks * (r.buy || 0)), leads = Math.round(clicks * (r.lead || 0));
        // day is part of the key: filling it again on another day adds only the missing days
        await put(M.InsightSnapshot, `${ad}:${day(ago(d))}`, { level: "ad", metaId: `demo-${key}-${v}`, campaignId: c, adSetId: set, adId: `demo-${key}-${v}`, adAccountId: "demo-000001", day: day(ago(d)), spend: r.spend * wave, impressions, reach: Math.round(impressions * 0.72), clicks, linkClicks: Math.round(clicks * 0.85), landingViews: Math.round(clicks * 0.7), leads, purchases, conversionValue: purchases * (r.value || 0), currency: "BDT", source: "demo", attribution: "demo numbers", syncedAt: new Date() });
      }
    }
  }
  for (let d = 20; d >= 1; d--) await put(M.InsightSnapshot, `organic:${day(ago(d))}`, { level: "account", kind: "organic", metaId: SHOP.page, accountId: SHOP.page, day: day(ago(d)), impressions: 2600 + ((d * 53) % 900), reach: 1900 + ((d * 41) % 700), engagement: { reactions: 60 + ((d * 7) % 40), comments: 12 + (d % 9), shares: 5 + (d % 6), saves: 4 + (d % 5) }, source: "demo", syncedAt: new Date() });
  await put(M.BudgetPlan, "month", { name: "Monthly ads budget", scope: "tenant", period: "month", amount: 90000, thresholds: [50, 75, 90, 100] });
  await put(M.KpiTarget, "roas", { metric: "roas", target: 3, direction: "up", period: "month" });
  await put(M.KpiTarget, "cpl", { metric: "cpl", target: 60, direction: "down", period: "month" });

  const ex1 = await put(M.Experiment, "cta", { name: "Button text: Order now vs See collection", hypothesis: "A direct \"Order now\" gets more clicks", objective: "More clicks", kind: "ad_copy", metric: "ctr", minSample: 3000, status: "running", startAt: ago(6), endAt: ahead(8), variants: [{ label: "Order now", x: 412, n: 18200 }, { label: "See the collection", x: 371, n: 18050 }] }, ago(7));
  const ex2 = await put(M.Experiment, "photo", { name: "Photo on model vs flat photo", hypothesis: "People buy more when they see the panjabi on a person", objective: "More purchases", kind: "creative", metric: "purchase_rate", minSample: 1000, status: "running", startAt: ago(4), endAt: ahead(10), variants: [{ label: "On model", x: 61, n: 1420 }, { label: "Flat", x: 44, n: 1390 }] }, ago(5));
  for (const e of [ex1, ex2]) if (!(await M.Experiment.findOne({ _id: e, organizationId: ORG }).lean()).result) await experiments.evaluate(ORG, e);
  await put(M.Competitor, "c1", { name: "A neighbourhood fashion page (example)", urls: ["https://example.com/"], notes: "Example only: add your own competitors", active: false });
  return { campaigns, brand };
}

/* ---------- CRM, inbox, comments ---------- */
// [key, name, phone, district, pipeline stage, source, score, intent, what they said]
const LEADS = [
  ["l1", "Rafiqul Islam", "01711200101", "Gazipur", "new", "facebook", 45, "warm", "I saw the ad. Do you have wholesale price?"],
  ["l2", "Sumaiya Khatun", "01811200102", "Dhaka", "new", "website", 40, "warm", "Need 5 saree for a holud program"],
  ["l3", "Mahmudul Hasan", "01911200103", "Cumilla", "contacted", "facebook", 58, "warm", "২০ পিস পাঞ্জাবি লাগবে, দাম কত?"],
  ["l4", "Jannatul Ferdous", "01611200104", "Sylhet", "contacted", "manual", 35, "cold", "Will decide after salary"],
  ["l5", "Arif Chowdhury", "01511200105", "Chattogram", "qualified", "facebook", 82, "hot", "Order 50 t-shirt with office logo, budget 30000, this week"],
  ["l6", "Nasrin Sultana", "01712200106", "Rajshahi", "qualified", "whatsapp", 76, "hot", "Jamdani red, want to buy today"],
  ["l7", "Kamrul Hossain", "01812200107", "Khulna", "proposal", "facebook", 88, "hot", "Please send quotation for 100 panjabi"],
  ["l8", "Tahmina Begum", "01912200108", "Barishal", "won", "messenger", 91, "hot", "Order confirmed, thank you"],
  ["l9", "Imran Kabir", "01612200109", "Mymensingh", "lost", "facebook", 22, "cold", "Too far, price is high"],
];
async function leads(users, campaigns) {
  for (const [i, [key, name, phone, district, pipelineStage, source, score, intent, message]] of LEADS.entries()) {
    const at = ago(14 - i, i);
    const customerId = await put(M.Customer, key, { name, phone, district, language: /[ঀ-৿]/.test(message) ? "bn" : "en", stage: pipelineStage === "won" ? "customer" : "lead", source: source === "facebook" ? "lead_ad" : source, pipelineStage, score, scoreReasons: ["+25 valid phone", "+5 name", `+15 source: ${source}`], assignedTo: ["new", "lost"].includes(pipelineStage) ? null : users.sales.id, tags: pipelineStage === "proposal" || key === "l5" ? ["wholesale"] : [] }, at);
    await put(M.LeadSubmission, key, { leadId: `demo-${key}`, source, createdTime: at, data: encrypt(JSON.stringify({ full_name: name, phone_number: phone, city: district, message })), customerId, campaignId: source === "facebook" ? campaigns.lead : "", status: "scored", score, intent, summary: message, confidence: 80, assignedTo: ["new", "lost"].includes(pipelineStage) ? null : users.sales.id, consent: "form" }, at);
    await put(M.Activity, key, { customerId, kind: "lead", text: `Lead from ${source}: ${message}`, by: "Demo data" }, at);
    await put(M.ConsentRecord, key, { customerId, address: phone, channel: "all", granted: true, source: "demo lead form", basis: "person submitted the form", at });
  }
  await put(M.FollowUp, "l7", { customerId: id("Customer:l7"), channel: "task", dueAt: ahead(1, 11), text: "Call about the quotation for 100 panjabi", assignedTo: users.sales.id });
  await put(M.FollowUp, "l5", { customerId: id("Customer:l5"), channel: "task", dueAt: ahead(2, 15), text: "Send the logo print sample", assignedTo: users.sales.id });
  await put(M.AssignmentRule, "wholesale", { name: "Everything to sales", match: {}, userIds: [users.sales.id], order: 1 });
  await put(M.Segment, "repeat", { name: "Bought twice or more", rules: [{ field: "orderCount", op: "gte", value: 2 }] });
  await put(M.Segment, "wholesale", { name: "Wholesale", rules: [{ field: "tags", op: "in", value: "wholesale" }] });
}

const C = (text, ai = {}) => ({ from: "customer", text, ...ai }), AI = (text, meta) => ({ from: "ai", text, meta }), A = (text) => ({ from: "agent", text });
const CHATS = [
  ["m1", "Messenger", "Sadia Rahman", "open", "bn", [C("আসসালামু আলাইকুম, কটন পাঞ্জাবির দাম কত?"), AI("ওয়ালাইকুম আসসালাম! কটন পাঞ্জাবির দাম ৳1,450। M, L ও XL সাইজ আছে।", { intent: "price", confidence: 93 }), C("ঢাকার বাইরে কতদিন লাগে?"), AI("ঢাকার বাইরে ৩ থেকে ৫ দিন লাগে।", { intent: "delivery", confidence: 91 })], 0.2],
  ["m2", "Messenger", "Rakib Hasan", "needs_human", "en", [C("I received the wrong size, please help"), AI("ধন্যবাদ! আমাদের টিমের একজন শীঘ্রই আপনাকে উত্তর দেবেন 🙏", { intent: "complaint", confidence: 88 })], 0.5, "Complaint: wrong size received", "high"],
  ["w1", "WhatsApp", "Mizanur Rahman", "open", "en", [C("Do you have Jamdani in red?"), AI("Yes, the Dhakai Jamdani Saree is available in red. The price is ৳6,800.", { intent: "stock", confidence: 95 }), C("Can I pay by bKash?"), AI("Yes. We accept cash on delivery, bKash and Nagad.", { intent: "payment", confidence: 94 })], 1.2],
  ["w2", "WhatsApp", "Lubna Akter", "needs_human", "bn", [C("আমার অর্ডার এখনো পাইনি, ৬ দিন হয়ে গেল"), AI("ধন্যবাদ! আমাদের টিমের একজন শীঘ্রই আপনাকে উত্তর দেবেন 🙏", { intent: "complaint", confidence: 90 }), C("কেউ আছেন?")], 0.8, "Delivery is late", "urgent"],
  ["i1", "Instagram", "tasnim.styles", "closed", "en", [C("Is the black Eid panjabi available in XXL?"), AI("Yes, XXL is available for ৳2,600.", { intent: "stock", confidence: 92 }), C("Thanks, I will order"), A("Thank you! Send your name, address and phone whenever you are ready.")], 4],
  ["m3", "Messenger", "Abdul Karim", "closed", "bn", [C("৭ দিনের মধ্যে বদলানো যাবে?"), AI("জি, ট্যাগ থাকলে ও অব্যবহৃত হলে ৭ দিনের মধ্যে বদলানো যায়।", { intent: "returns", confidence: 90 }), C("ধন্যবাদ")], 6],
];
async function inbox(users) {
  for (const [key, channel, customerName, status, language, rows, days, handoffReason, priority] of CHATS) {
    const start = Date.now() - days * DAY, messages = rows.map((m, i) => ({ ...m, at: new Date(start + i * 90e3) }));
    const last = messages[messages.length - 1], lastCustomer = [...messages].reverse().find((m) => m.from === "customer");
    const needs = status === "needs_human";
    const conv = await put(M.Conversation, key, { psid: `${channel === "WhatsApp" ? "wa_" : ""}demo_${key}`, channel, customerName, status, language, messages, unread: needs ? 1 : 0, aiPaused: needs, handoffReason: handoffReason || null, priority: priority || "normal", assignedTo: needs ? users.support.id : null, department: needs ? "Support" : "", lastMessage: last.text, lastCustomerAt: lastCustomer.at, firstReplyAt: messages[1].at, summary: needs ? `${customerName}: ${handoffReason}. The customer waits for a person.` : "" }, new Date(start));
    if (needs) {
      await put(M.AgentAssignment, key, { conversationId: conv, userId: users.support.id, reason: handoffReason, department: "Support", priority, assignedAt: new Date(start + 120e3) });
      await put(M.SupportTicket, key, { subject: handoffReason, body: rows[0].text, kind: "complaint", priority, department: "Support", status: "open", conversationId: conv, assignedTo: users.support.id, dueAt: ahead(1) }, new Date(start));
    }
  }
  const COMMENTS = [
    ["c1", "Facebook", "Shirin Akter", "দাম কত আপু?", "price", "replied", "ধন্যবাদ! দাম ইনবক্সে পাঠানো হয়েছে 😊", 0.3],
    ["c2", "Facebook", "Md. Sohel", "Size XL ache?", "size", "replied", "জি, XL আছে। অর্ডার করতে ইনবক্স করুন।", 1],
    ["c3", "Instagram", "nabila_h", "Love this saree! ❤️", "praise", "replied", "Thank you so much! ❤️", 2],
    ["c4", "Facebook", "Jahid Hasan", "Ordered 5 days ago, no update. Very bad service", "complaint", "needs_human", "", 0.6],
    ["c5", "Facebook", "Easy Money BD", "Earn 5000 daily from home, click my profile", "spam", "spam", "", 1.5],
    ["c6", "Facebook", "Ruma Khan", "Is the jamdani hand made?", "other", "approval", "Yes, our jamdani saree is hand woven.", 0.2],
  ];
  for (const [key, platform, fromName, message, category, status, reply, days] of COMMENTS) await put(M.Comment, key, { platform, pageId: SHOP.page, commentId: `demo_${key}`, postId: "demo-post", fromName, message, category, status, reply, suggestion: reply, confidence: 90, classifiedBy: "rules", replySentAt: status === "replied" ? ago(days) : null, note: status === "needs_human" ? "Complaint: a person should answer" : "" }, ago(days));
}

/* ---------- orders, payments, risk ---------- */
// [key, name, phone, address, district, [[sku, variant index, qty]], target status, days ago, payment, source]
const ORDERS = [
  ["o01", "Tahmina Begum", "01912200108", "House 8, Nobogram Road, Barishal Sadar", "Barishal", [["SR-202", 0, 1]], "completed", 19, "bKash", "ai_chat"],
  ["o02", "Sadia Rahman", "01713300201", "Flat 4B, House 21, Road 3, Dhanmondi, Dhaka", "Dhaka", [["PJ-101", 0, 1]], "completed", 18, "COD", "ai_chat"],
  ["o03", "Mizanur Rahman", "01813300202", "45 Agrabad C/A, Chattogram", "Chattogram", [["TS-401", 1, 3]], "completed", 17, "Nagad", "manual"],
  ["o04", "Sharmin Nahar", "01913300203", "House 5, Uposhohor, Sylhet Sadar, Sylhet", "Sylhet", [["TP-301", 0, 1]], "delivered", 15, "COD", "ai_chat"],
  ["o05", "Abdul Karim", "01613300204", "Station Road, Bogura Sadar, Bogura", "Bogura", [["SH-402", 1, 2]], "delivered", 14, "COD", "comment"],
  ["o06", "Sadia Rahman", "01713300201", "Flat 4B, House 21, Road 3, Dhanmondi, Dhaka", "Dhaka", [["PJ-102", 2, 1]], "delivered", 12, "bKash", "ai_chat"],
  ["o07", "Ruma Khan", "01513300205", "Shaheb Bazar, Rajshahi Sadar, Rajshahi", "Rajshahi", [["KD-501", 0, 1], ["KD-501", 2, 1]], "delivered", 11, "COD", "manual"],
  ["o08", "Nayeem Uddin", "01714300206", "House 77, Sector 7, Uttara, Dhaka", "Dhaka", [["TS-401", 4, 2]], "delivered", 10, "COD", "ai_chat"],
  ["o09", "Lubna Akter", "01814300207", "KDA Avenue, Khulna Sadar, Khulna", "Khulna", [["TP-301", 1, 1]], "delivered", 9, "COD", "ai_chat"],
  ["o10", "Hasan Mahmud", "01914300208", "Kandirpar, Cumilla Sadar, Cumilla", "Cumilla", [["PJ-101", 3, 2]], "delivered", 8, "Nagad", "manual"],
  ["o11", "Farzana Yasmin", "01614300209", "Charpara, Mymensingh Sadar, Mymensingh", "Mymensingh", [["SR-202", 1, 1]], "returned", 8, "COD", "ai_chat"],
  ["o12", "Rezaul Karim", "01514300210", "House 3, Block C, Bashundhara R/A, Dhaka", "Dhaka", [["SH-402", 3, 1], ["TS-401", 0, 1]], "shipped", 3, "COD", "ai_chat"],
  ["o13", "Mithila Das", "01715300211", "Jamal Khan Road, Chattogram", "Chattogram", [["SR-201", 1, 1]], "shipped", 2, "bKash", "ai_chat"],
  ["o14", "Ashraful Alam", "01815300212", "Maijdee Court, Noakhali Sadar, Noakhali", "Noakhali", [["PJ-102", 4, 1]], "packed", 1, "COD", "manual"],
  ["o15", "Nasrin Sultana", "01712200106", "Laxmipur, Rajshahi Sadar, Rajshahi", "Rajshahi", [["SR-201", 0, 1]], "confirmed", 1, "Nagad", "ai_chat"],
  ["o16", "Tasnim Jahan", "01915300213", "House 19, Road 11, Banani, Dhaka", "Dhaka", [["PJ-102", 6, 1], ["TS-401", 8, 1]], "confirmed", 0.6, "COD", "ai_chat"],
  ["o17", "Sabbir Rahman", "01615300214", "Tongi Station Road, Gazipur", "Gazipur", [["TS-401", 2, 2]], "pending", 0.4, "COD", "ai_chat"],
  ["o18", "Parvin Akter", "01515300215", "Zindabazar, Sylhet Sadar, Sylhet", "Sylhet", [["TP-301", 2, 2]], "pending", 0.2, "COD", "comment"],
  ["o19", "Monir Hossain", "01716300216", "College Road, Feni Sadar, Feni", "Feni", [["PJ-101", 1, 1]], "pending", 0.1, "bKash", "manual"],
  ["o20", "Jewel Rana", "01816300217", "Notun Bazar, Barishal Sadar, Barishal", "Barishal", [["SH-402", 0, 1]], "cancelled", 5, "COD", "ai_chat"],
  // first order, cash on delivery, far above the usual order, short address, odd number: the risk rules hold it
  ["o21", "Sohag Mia", "01711111111", "Main road", "", [["SR-201", 2, 2], ["PJ-102", 1, 1]], "risk", 0.3, "COD", "ai_chat"],
  // above the high-value limit: waits for approval
  ["o22", "Kamrul Hossain", "01812200107", "Shib Bari Mor, Khulna Sadar, Khulna", "Khulna", [["PJ-102", 3, 8], ["PJ-102", 5, 2]], "approval", 0.5, "bKash", "manual"],
];
const STEPS = { confirmed: ["confirmed"], packed: ["confirmed", "packed"], shipped: ["confirmed", "packed", "shipped"], delivered: ["confirmed", "packed", "shipped", "delivered"], completed: ["confirmed", "packed", "shipped", "delivered", "completed"], returned: ["confirmed", "packed", "shipped", "returned"], cancelled: ["cancelled"] };
async function sales(users, products, campaigns) {
  for (const [key, customerName, phone, address, district, lines, target, days, paymentMethod, source] of ORDERS) {
    count.Order = (count.Order || 0) + 1;
    const idemKey = `demo:${key}`;
    if (await M.Order.exists({ organizationId: ORG, idemKey })) continue;
    const items = lines.map(([sku, v, qty]) => ({ productId: products[sku]._id, variantId: products[sku].variants[v]._id, qty }));
    const order = await orders.createOrder(ORG, { customerName, phone, address, district, items, paymentMethod, source, idemKey, allowDouble: true, attribution: source === "ai_chat" && days > 1 ? { source: "facebook_ad", campaignId: campaigns.eid } : null }, "Demo data");
    const paidFirst = paymentMethod !== "COD" && ["confirmed", "packed", "shipped", "delivered", "completed"].includes(target);
    if (paidFirst) await payments.confirmByHand(ORG, { orderId: order._id, reference: `DEMO${key.toUpperCase()}`, method: paymentMethod.toLowerCase() }, users.owner);
    for (const to of STEPS[target] || []) {
      const now = await M.Order.findOne({ _id: order._id, organizationId: ORG }).select("status").lean();
      if (now.status === to) continue; // the payment may have confirmed it already
      await orders.changeStatus(ORG, order._id, to, { by: "Demo data", tell: false, note: to === "cancelled" ? "Customer changed their mind" : to === "returned" ? "Customer was not at home" : "", courierName: to === "shipped" ? "Own rider" : undefined, trackingNo: to === "shipped" ? `DEMO-${key.toUpperCase()}` : undefined });
    }
    if (["shipped", "delivered", "completed", "returned"].includes(target)) {
      const moved = await put(M.Shipment, key, { orderId: order._id, orderNo: order.orderNo, courierKey: "manual", trackingNo: `DEMO-${key.toUpperCase()}`, status: target === "shipped" ? "in_transit" : target === "returned" ? "returned" : "delivered", cod: paymentMethod === "COD" ? order.total : 0, cost: district === "Dhaka" ? 60 : 110, lastEventAt: ago(Math.max(0, days - 2)) }, ago(days - 0.5));
      await put(M.TrackingEvent, key, { shipmentId: moved, status: target === "shipped" ? "in_transit" : target === "returned" ? "returned" : "delivered", note: "Demo", at: ago(Math.max(0, days - 2)), eventId: `demo-${key}` });
    }
    // the history happened over days
    const at = ago(days);
    const saved = await M.Order.findOne({ _id: order._id, organizationId: ORG }).lean();
    const history = saved.history.map((h, i) => ({ ...h, at: new Date(Math.min(Date.now(), at.getTime() + i * (days > 2 ? 0.4 * DAY : 600e3))) }));
    const late = days > 4 ? { ...(saved.deliveredAt ? { deliveredAt: ago(days - 2) } : {}), ...(saved.completedAt ? { completedAt: ago(Math.max(0, days - 4)) } : {}) } : {};
    await M.Order.collection.updateOne({ _id: order._id }, { $set: { createdAt: at, updatedAt: history[history.length - 1].at, history, ...late } });
    for (const model of [M.Payment, M.RiskAssessment]) await model.collection.updateMany({ organizationId: ORG, orderId: order._id }, { $set: { createdAt: at } });
    made++;
  }
  await put(M.ReturnRequest, "o07", await (async () => {
    const o = await M.Order.findOne({ organizationId: ORG, idemKey: "demo:o07" }).lean();
    return { number: "RET-DEMO-1", orderId: o._id, orderNo: o.orderNo, customerName: o.customerName, phone: o.phone, kind: "exchange", items: [{ productId: o.items[0].productId, variantId: o.items[0].variantId, name: o.items[0].name, qty: 1 }], reason: "Size is too small", eligible: true, eligibility: [], status: "requested" };
  })(), ago(1));
  await put(M.Quotation, "q1", { number: "QT-DEMO-1", customerName: "Kamrul Hossain", phone: "01812200107", items: [{ name: "Cotton Panjabi", qty: 100, price: 1250 }], subtotal: 125000, total: 125000, validUntil: ahead(14), status: "sent", notes: "Wholesale price for 100 pieces" }, ago(1));
  for (const phone of new Set(ORDERS.map((o) => o[2]))) await crm.recount(ORG, phone).catch(() => {});
  await crm.refreshSegments(ORG);
}

/* ---------- the Super Admin's workspace: what was there before, and taking the demo data out again ---------- */
const KEEP = "demoOwnKeep";
const HELD = Object.entries(M).filter(([, m]) => m?.schema?.path?.("organizationId"));
const LOGS = ["User", "Session", "AuditLog", "WorkflowRun", "Subscription", "CreditReservation", "CreditLedger"]; // never touched
async function realData(org) {
  if (await M.Order.exists({ organizationId: org, idemKey: { $not: /^demo:/ }, _id: { $ne: id("Order:draft") } })) return "it has real orders";
  if (await M.SocialAccount.exists({ organizationId: org, accountId: { $not: /^demo-/ } })) return "a real Facebook or Instagram account is connected";
  return "";
}
// The ids that were there before the demo data came: everything else goes away with --clear-own
async function remember(org) {
  if (await M.Setting.exists({ _id: KEEP })) return;
  const keep = {};
  for (const [name, m] of HELD) if (!LOGS.includes(name)) keep[name] = (await m.find({ organizationId: org }).select("_id").lean()).map((x) => String(x._id));
  await M.Setting.create({ _id: KEEP, value: { org, keep, brands: await M.Brand.collection.find({ organizationId: org }).toArray(), organization: await M.Organization.collection.findOne({ _id: org }) } });
}
async function clearOwn() {
  const saved = (await M.Setting.findById(KEEP).lean())?.value;
  if (!saved) return console.log("There is no demo data in the Super Admin's workspace");
  SHOP = SHOPS.own; ORG = saved.org;
  const why = await realData(ORG);
  if (why) throw new Error(`Nothing was removed: ${why}`);
  let n = 0;
  for (const c of await M.ClientWorkspace.find({ organizationId: ORG, _id: { $nin: saved.keep.ClientWorkspace || [] } }).lean()) {
    for (const [, m] of HELD) n += (await m.collection.deleteMany({ organizationId: c.clientOrgId })).deletedCount;
    await M.Organization.deleteOne({ _id: c.clientOrgId });
  }
  for (const [name, m] of HELD) if (!LOGS.includes(name)) n += (await m.collection.deleteMany({ organizationId: ORG, _id: { $nin: saved.keep[name] || [] } })).deletedCount;
  await M.ShopScan.deleteOne({ _id: ORG });
  const gone = (await M.User.find({ organizationId: ORG, avatar: /^\/photos\// }).select("avatar").lean()).filter((u) => u.avatar);
  for (const u of gone) if (!(await M.Photo.exists({ _id: u.avatar.split("/").pop() }))) await M.User.updateOne({ _id: u._id }, { avatar: "" });
  await M.Organization.collection.replaceOne({ _id: ORG }, saved.organization);
  for (const b of saved.brands || []) await M.Brand.collection.replaceOne({ _id: b._id }, b);
  await M.Counter.deleteMany({ _id: { $regex: `:${ORG.replace(/[^\w-]/g, "")}$` } });
  await M.Setting.deleteOne({ _id: KEEP });
  console.log(`Removed ${n} demo records from the Super Admin's workspace`);
}

async function fill(shopKey, org) {
  SHOP = { ...SHOPS[shopKey], startedAt: new Date() }; ORG = org; count = {}; made = 0;
  const w = await runTenant(ORG, shop); // the shop has to exist before its people
  const users = await runSystem(people);
  await runTenant(ORG, async () => {
    const products = await catalogue(w);
    const { campaigns, brand } = await marketing(users, products);
    await leads(users, campaigns);
    await inbox(users);
    await sales(users, products, campaigns);
    const open = await require("./seed-demo-pages")({ ORG, SHOP, put, id, ago, ahead, day, users, products, campaigns, brand, w, startShop: (o, name) => taxonomy.startingData(o, name, "") });
    for (const x of open) console.warn(`  not made: ${x}`);
    for (const [k, model] of [["Payment", M.Payment], ["RiskAssessment", M.RiskAssessment], ["Customer", M.Customer], ["StockLevel", M.StockLevel], ["Approval", M.Approval], ["CreativeAsset", M.CreativeAsset], ["Photo", M.Photo]]) count[k] = await model.countDocuments({ organizationId: ORG });
  });
  console.log(`\n"${SHOP.name}" (${ORG}): ${made} new records`);
  console.log(Object.entries(count).sort().map(([k, n]) => `  ${k}: ${n}`).join("\n"));
}

async function main() {
  // --live: the sample shop on a server without the sandbox, with a password nobody else knows (DEMO_PASSWORD)
  const LIVE = process.argv.includes("--live");
  if (LIVE && (String(process.env.DEMO_PASSWORD || "").length < 14 || process.env.DEMO_PASSWORD === "Demo-Shop-2026")) throw new Error("--live needs DEMO_PASSWORD: at least 14 characters, not the published demo password");
  if (!SANDBOX && !LIVE) throw new Error("The demo data is only made with SANDBOX_MODE=on (its logins have a known password), or with --live and DEMO_PASSWORD");
  await connectDB();
  const portal = require("./seed-demo-admin");
  if (process.argv.includes("--clear-own")) return runSystem(clearOwn);
  if (process.argv.includes("--clear-admin")) return portal.clear();
  await fill("demo", DEMO);
  if (!process.argv.includes("--shop-only")) {
    const owner = await runSystem(() => M.User.findOne({ email: { $in: SUPER_ADMIN_EMAILS.filter((e) => e !== portal.ADMIN) } }).lean());
    SHOP = SHOPS.own;
    const why = !owner ? "there is no Super Admin yet" : await runSystem(() => realData(owner.organizationId));
    if (why) console.log(`\nThe Super Admin's workspace was left alone: ${why}`);
    else {
      SHOPS.own.owner = owner;
      SHOPS.own.name = SHOPS.own.short = (await runSystem(() => M.Organization.findById(owner.organizationId).lean())).name;
      await runSystem(() => remember(owner.organizationId));
      await fill("own", owner.organizationId);
    }
  }
  const isAdmin = process.argv.includes("--shop-only") ? null : await portal.seed(PASSWORD);
  console.log(`\nLogins (password ${process.env.DEMO_PASSWORD ? "from DEMO_PASSWORD" : PASSWORD}):`);
  for (const [, name, email, role] of TEAM) console.log(`  ${email}  ${name}, ${role || "owner"}`);
  if (isAdmin !== null) console.log(`  ${portal.ADMIN}  Platform Admin, ${isAdmin ? "Super Admin" : "NOT a Super Admin yet: add this email to SUPER_ADMIN_EMAILS in .env and restart"}`);
}
main().then(() => mongoose.disconnect()).then(() => process.exit(0)).catch((e) => { console.error("Demo data:", e.message); process.exit(1); });
