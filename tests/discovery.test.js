// Product discovery on the shop's Meta assets and product popularity: the parts that need no database.
//   npm run test:unit   (the database parts are in tests/meta.test.js and tests/e2e.test.js)
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const scan = require("../src/services/metaProductScan")._test;
const pop = require("../src/services/productPopularity");
const { fetchImage } = require("../src/lib/web");
const { WORKFLOWS } = require("../src/data/workflows");
const { STEPS } = require("../src/services/workflowSteps");

test("captions: prices are only copied when they are written (FR-COM-AR-02)", () => {
  assert.deepEqual(scan.pricesIn("Cotton Panjabi\nPrice: 1450 tk"), [1450]);
  assert.deepEqual(scan.pricesIn("দাম ১,২৫০ টাকা"), [1250]);
  assert.deepEqual(scan.pricesIn("Only ৳990!"), [990]);
  assert.deepEqual(scan.pricesIn("New stock of silk sarees, inbox for details"), [], "no price written = no price");
  assert.deepEqual(scan.pricesIn("Call 01712345678 to order"), [], "a phone number is not a price");
});

test("captions: the name is the first line that reads like one", () => {
  assert.equal(scan.nameFrom("✨ Eid Panjabi ✨\nPrice 1450 tk #eid #panjabi"), "Eid Panjabi");
  assert.equal(scan.nameFrom("Silk Saree\nAvailable now, inbox for price"), "Silk Saree");
  assert.equal(scan.nameFrom("https://shop.example 🛍️ #sale"), "");
});

test("captions: greetings and news are not products; prices or sale words with a picture are", () => {
  assert.equal(scan.looksLikeProduct("Eid Mubarak to all our customers!", true), false);
  assert.equal(scan.looksLikeProduct("Kids Frock 780 tk", false), true);
  assert.equal(scan.looksLikeProduct("New collection, inbox to order", true), true);
  assert.equal(scan.looksLikeProduct("New collection, inbox to order", false), false);
  assert.equal(scan.looksLikeProduct("", true), false);
});

test("captions without the AI: list lines, one product, and no guess when two prices are written", async () => {
  const ctx = () => ({ ai: { left: 0 }, warnings: [], source: "test" });
  const list = await scan.fromCaption("org", "EID COLLECTION\nCotton Panjabi - 1450 tk\nSilk Panjabi - 2450 tk", ctx());
  assert.deepEqual(list.map((r) => [r.name, r.price]), [["Cotton Panjabi", 1450], ["Silk Panjabi", 2450]]);
  const one = await scan.fromCaption("org", "Leather Wallet\nPrice: 1,200 tk only", ctx());
  assert.deepEqual(one.map((r) => [r.name, r.price]), [["Leather Wallet", 1200]]);
  const two = await scan.fromCaption("org", "Abaya\nPrice 2500 tk, with hijab 2900 tk", ctx());
  assert.equal(two[0].price, null, "two different prices: left empty, never picked");
  const none = await scan.fromCaption("org", "Silk Saree\nInbox for price", ctx());
  assert.deepEqual(none.map((r) => [r.name, r.price]), [["Silk Saree", null]]);
});

test("captions like a Bangla Page: 'মাত্র৪,২৮৬৳' lists, a model number is not a price, a headline is not a product", async () => {
  const ctx = () => ({ ai: { left: 0 }, warnings: [], source: "t" });
  const list = "🌬️শ্বাস নিন স্বস্তিতে! 🌬️\n🔥সেরা নেবুলাইজার সমূহ:\n💨IH 18 Nebulizer (Beurer) – মাত্র৪,২৮৬৳\n💨IH 60 Nebulizer (Beurer) – মাত্র১০,০০০৳\n📞 01537-570379";
  assert.deepEqual((await scan.fromCaption("org", list, ctx())).map((r) => [r.name, r.price, r.category]), [["IH 18 Nebulizer (Beurer)", 4286, ""], ["IH 60 Nebulizer (Beurer)", 10000, ""]]);
  assert.deepEqual((await scan.fromCaption("org", "IH 18 Nebulizer (Beurer) – মাত্র ৪,২৮৬৳", ctx())).map((r) => [r.name, r.price]), [["IH 18 Nebulizer (Beurer)", 4286]]);
  assert.ok(scan.looksLikeProduct("Kitchen Scale KS 32\n• Brand Beurer", true), "a model code marks a product");
  assert.deepEqual((await scan.fromCaption("org", "Kitchen Scale KS 32\n• Brand Beurer", ctx())).map((r) => [r.name, r.price]), [["Kitchen Scale KS 32", null]], "32 is the model, not a price");
  assert.equal(scan.looksLikeProduct("🌟 Youth Extract: Your Health & Beauty Partner 🌟\nStay tuned", true), false);
  assert.deepEqual(await scan.fromCaption("org", "Best nebulizers:\nIH 18 at 4,286 tk, IH 21 at 7,286 tk and IH 60 at 10,000 tk", ctx()), [], "a list we cannot read line by line: left out, no product named after the headline");
});

test("captions of a real Page: labelled fields, the delivery footer, price labels and promo headlines are not products", async () => {
  const ctx = () => ({ ai: { left: 0 }, warnings: [], source: "t", pages: ["Youth Extract"] });
  const labelled = "🌟 উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র 🌟\n🔹 মেমোরি ফাংশন: শেষ মাপা ওজন সংরক্ষণ করে।\n✅ ব্রান্ডঃ Beurer\n✅ মডেলঃ KS 59\n✅ দেশঃ Germany\n✅ ডিসকাউন্ট দামঃ 4,572 টাকা  (15% OFF)\n#অর্ডার কনফার্ম করতে পোডাক্ট নাম্বার ইনবক্স করুন অথবা কল করুন 📞+880 1537-570379\n#সারাদেশে ডেলিভারি 150 টাকা\n#ঢাকার বাইরে RedX এর মাধ্যমে হোম ডেলিভারি";
  assert.deepEqual((await scan.fromCaption("org", labelled, ctx())).map((r) => [r.name, r.price, r.sku, r.via]), [["Beurer KS 59 – উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র", 4572, "KS 59", "fields"]], "the discount price is the written selling price; the 150 delivery charge is not a product");
  const words = "✨ পেশাদার হেয়ার ড্রায়ার ✨\n✅ ব্রান্ডঃ Beurer\n✅ মডেলঃ HS 80 Straightener\n✅ দামঃ 3,358 টাকা";
  assert.deepEqual((await scan.fromCaption("org", words, ctx())).map((r) => [r.name, r.price, r.sku]), [["Beurer HS 80 Straightener", 3358, "HS 80"]]);
  const english = "Kitchen Scale KS 32\n• Origin  Germany\n• Brand  Beurer\n• 1 Years Warranty\n• Price:1750 Taka\nContact:  01537570379\nDelivery free...";
  assert.deepEqual((await scan.fromCaption("org", english, ctx())).map((r) => [r.name, r.price, r.sku]), [["Kitchen Scale KS 32", 1750, "KS 32"]], "not \"• Price\" at 1750");
  assert.deepEqual(await scan.fromCaption("org", "ঢাকার মধ্যে ডেলিভারি চার্জ ৮০ টাকা\nসারাদেশে ডেলিভারি ১৫০ টাকা", ctx()), [], "delivery charges are never products");
  assert.equal(scan.pricesIn("Silk Saree\n#সারাদেশে ডেলিভারি 150 টাকা").length, 0, "a footer price is not the product's price");
  for (const promo of ["আমাদের সংগ্রহে রয়েছে\nIlluminated Mirror, Digital BP Monitor", "Youth Extract - আপনার প্রিয় পণ্য, এখন ফ্রি হোম ডেলিভারি সহ!", "কেন Youth Extract বেছে নেবেন", "All Beurer products are FDA approved", "সুলভ মূল্যে আপনার কাঙ্খিত সকল পণ্য সংগ্রহ করুন", "রাতে শোবার আগে ১০ মিনিট ব্যবহারে রিল্যাক্সে ঘুমাতে পারবেন সহজেই"]) {
    assert.deepEqual(await scan.fromCaption("org", promo, ctx()), [], `marketing copy is not a product: ${promo}`);
  }
  // a promo headline in math-bold letters above the real name
  assert.deepEqual((await scan.fromCaption("org", "💥💥সেরা💥💥অফার💥💥\n𝗟𝗼𝘄𝗲𝘀𝘁 𝗣𝗿𝗶𝗰𝗲 ( 𝗚𝘂𝗮𝗿𝗮𝗻𝘁𝗲𝗲𝗱)\nBeurer Eplilator - HL 70\nমূল্যঃ ২,৫৫০ টাকা", ctx())).map((r) => [r.name, r.price]), [["Beurer Eplilator - HL 70", 2550]]);
  assert.equal(scan.tidy("ব্র\u200D্যান্ড Beurer 😍"), "ব্র\u200D্যান্ড Beurer", "a joiner inside a Bangla word stays");
});

test("pictures: the name, code and price printed in a banner are taken by rules from the copied text", () => {
  const pt = require("../src/services/pictureText");
  assert.deepEqual(pt.parse("New Arrival\nMesh Nebulizer\nSALE\n15% OFF\nOrder Now\nProduct Code : IH 50\nPRICE\n10,715 TK\n01537-570379\nYouth Extract", { exclude: ["Youth Extract"] }),
    { name: "Mesh Nebulizer", code: "IH 50", price: 10715, prices: [10715] });
  assert.equal(pt.parse("PRICE 10.000 TK").price, 10000, "a dot printed as the thousands mark");
  assert.equal(pt.parse("মূল্য ৩,৫০০ টাকা").price, 3500);
  assert.equal(pt.parse("Price 2,500 tk\nOld price 3,000 tk").price, null, "two prices in the picture: none is picked");
  assert.deepEqual(pt.parse("Happy New Year 2025\nYouth Extract", { exclude: ["Youth Extract"] }).price, null);
  assert.equal(pt.parse("SALE 15% OFF\nCall 01537570379").price, null, "a discount or a phone number is not a price");
});

test("pictures: internal and cloud-metadata addresses are refused (F43)", async () => {
  for (const u of ["https://127.0.0.1/a.jpg", "https://169.254.169.254/latest/meta-data", "https://10.0.0.5/p.png", "https://[::1]/x.jpg", "http://scontent.example/a.jpg", "file:///etc/passwd"]) assert.equal(await fetchImage(u), null, u);
});

test("popularity: the score is a fixed sum of counts and the reasons are the exact counts", () => {
  const { scoreOf, reasonsOf } = pop._test;
  const c = { orders: 14, units: 20, chats: 9, reactions: 180, comments: 12, shares: 4, clicks: 30, views: 400 };
  assert.equal(scoreOf(c), 14 * 10 + 20 * 2 + 9 * 4 + 180 + 12 * 2 + 4 * 3 + 30 * 0.5 + 400 * 0.05);
  assert.equal(reasonsOf(c), "14 orders · 20 sold · 9 chats · 180 reactions · 12 comments · 4 shares · 30 clicks · 400 views");
  assert.equal(scoreOf({ reactions: 3 }), pop.DEFAULTS.minScore, "a small Page: 3 reactions reach the default threshold");
  assert.equal(reasonsOf({ orders: 1, units: 1, chats: 0, reactions: 0, comments: 1, shares: 0, clicks: 0 }), "1 order · 1 sold · 1 comment");
  assert.equal(scoreOf({}), 0);
  assert.deepEqual(pop.WEIGHTS, { orders: 10, units: 2, chats: 4, shares: 3, comments: 2, reactions: 1, clicks: 0.5, views: 0.05 });
});

test("workflows: discovery and popularity are steps of the one step engine (n8n and BullMQ)", () => {
  const d = WORKFLOWS.find((w) => w.key === "WF-COM-017"), p = WORKFLOWS.find((w) => w.key === "WF-COM-018");
  assert.deepEqual([d.event, d.steps, !!d.ai], ["meta.products_scan", ["products.discover_meta", "products.popularity"], false]);
  assert.deepEqual([p.schedule, p.steps, !!p.ai], ["daily", ["products.popularity"], false]);
  assert.ok(STEPS["products.discover_meta"] && STEPS["products.popularity"]);
  // n8n stays the same loop: no new branch, no Meta or AI provider node
  const wf = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "n8n", "MarketingFlow-AI-V2.json"), "utf8"));
  assert.equal(wf.id, "MfAiV2Workflow01");
  assert.equal(wf.nodes.length, 36); // 21 Dec: + the agent's notify_when_available tool (no new branch)
  // Intent Spec v3 §16: the agent's order amounts come from code (calculate_order_quote), never from the model
  assert.ok(wf.nodes.some((n) => n.name === "calculate_order_quote" && /\/internal\/n8n\/quote$/.test(n.parameters.url)));
  assert.deepEqual(wf.connections.calculate_order_quote.ai_tool[0].map((c) => c.node), ["WF-COM-016 · agent.chat"]);
  // the fast lane: an AI step the live data already answers takes /internal/n8n/fast, then the same Run Step
  const fast = wf.nodes.find((n) => n.name === "Fast Grounded Lookup");
  assert.ok(fast && /\/internal\/n8n\/fast$/.test(fast.parameters.url) && fast.credentials.httpHeaderAuth.id === "MfV2StepKeyHdr01");
  assert.deepEqual(wf.connections["Fast Grounded Lookup"].main[0].map((c) => c.node), ["Run Step"]);
  assert.ok(wf.nodes.some((n) => n.name === "search_live_catalogue" && /\/internal\/n8n\/catalogue$/.test(n.parameters.url)), "the agent reads live products, prices and stock");
  assert.ok(!JSON.stringify(wf).includes("graph.facebook.com"));
  assert.ok(!wf.nodes.some((n) => /openAi$|anthropic|gemini|googlePalm/i.test(n.type) && !/lmChatOpenAi/.test(n.type)));
  assert.equal(wf.nodes.find((n) => n.name === "Next Action").parameters.rules.values.length, 2 + WORKFLOWS.filter((w) => w.ai).length); // step, the AI lanes, fast
});

test("scanner names (13 Dec live scan): OCR stock words, order instructions, two products in one name, hashtag names", () => {
  const pt = require("../src/services/pictureText");
  // OCR read "New Arrival" as "Yew Avrival": not a product name
  assert.equal(pt._test.stockWords("Yew Avrival"), true);
  assert.equal(pt._test.stockWords("Mesh Nebulizer"), false);
  assert.equal(pt.parse("Yew Avrival\nPrice 1500 tk").name, "");
  // a line of order instructions is not a product
  assert.equal(scan.goodName("Beurer অর্ডার করতে পণ্যের কোড লিখে ইনবক্স করুন"), false);
  assert.equal(scan.goodName("Order now inbox us"), false);
  assert.equal(scan.goodName("Beurer BY 15 Breast Pump"), true);
  // a model with another product's code as its headline keeps only its own code
  const f = scan.fieldsOf("Bionime GM300\nমডেলঃ HEM7120\nদামঃ 4,500 টাকা");
  return scan.fromCaption({}, "Bionime GM300\nমডেলঃ HEM7120\nদামঃ 4,500 টাকা", { ai: { left: 0 }, warnings: [], pages: [] }).then((rows) => {
    assert.equal(f.model, "HEM7120");
    assert.equal(rows[0].name, "HEM7120");
    assert.equal(rows[0].price, 4500);
    // a product named only in a hashtag
    assert.equal(scan.hashtagName("নতুন এসেছে 😍\n#Beurer_Illuminated_cosmetics_mirror #YouthExtract"), "Beurer Illuminated cosmetics mirror");
    assert.equal(scan.hashtagName("#stay_safe_and_healthy"), "");
  });
});

test("scan (13 Dec): model codes written any way are one product; different codes are two", () => {
  const same = (a, b) => scan.sameProduct(scan.signOf(a), scan.signOf(b));
  assert.equal(same("Beurer HM 16 thermo hygrometer", "Beurer HM16 Thermo-Hygrometer"), true);
  assert.equal(same("IH 18 Nebulizer (Beurer)", "Beurer IH18 Nebulizer"), true);
  assert.equal(same("Beurer Electric breast pump – BY 40", "Beurer BY40 Electric Breast Pump"), true);
  assert.equal(same("Beurer KS 59", "Beurer KS 59 – উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র"), true, "a bare code names the product");
  assert.equal(same("Beurer PO 30 Pulse Oximeter", "Beurer PO 40 Pulse Oximeter"), false);
  assert.equal(same("IH 50 Mesh Nebulizer (Beurer)", "IH 18 Nebulizer (Beurer)"), false);
  assert.equal(same("Electric Breast Pump", "Beurer Electric breast pump – BY 40"), false, "without a shared code only the same letters are one product");
  assert.equal(same("Cotton Panjabi", "Cotton Panjabi XL 42"), false, "a size is not a model code");
  assert.deepEqual([...scan.codesOf("Price 1500 TK 500, size XL 42, 500 ml")], [], "prices and sizes are not codes");
  assert.equal(scan.sameProduct(scan.signOf("Kids Frock", "SKU-77"), scan.signOf("Girls frock red", "sku 77")), true, "the same SKU");
});

test("comments (13 Dec): a request for a person waits for a person; 'Price?' under a product post names that product", () => {
  const comments = require("../src/services/comments");
  assert.deepEqual(comments.categorize("I want to talk to a human"), { category: "complaint", note: "asks for a person" });
  assert.equal(comments.categorize("manager er sathe kotha bolte chai").category, "complaint");
  assert.equal(comments.categorize("dam koto?").category, "price");
  const products = [
    { _id: "a", name: "Cotton Panjabi", variants: [], metaSource: { postId: "100_200" } },
    { _id: "b", name: "Silk Saree", variants: [], metaSource: { postIds: ["100_300", "400"] } },
  ];
  assert.equal(comments.productOf({ message: "Price?", postId: "100_200" }, products)?._id, "a", "the post's own product");
  assert.equal(comments.productOf({ message: "dam koto", postId: "100_400" }, products)?._id, "b", "a photo id matches its post");
  assert.equal(comments.productOf({ message: "Silk saree price?", postId: "100_200" }, products)?._id, "b", "a named product wins");
  assert.equal(comments.productOf({ message: "Price?", postId: "999" }, products), null);
});
