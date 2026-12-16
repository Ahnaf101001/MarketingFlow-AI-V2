// The chat order by rules and the comment replies (no database, no network).   npm run test:unit
// Found live on 14 Dec: "Ami 10 ta product order dbo?" got a product picked for the customer, then "10 ta Medical Face
// Shield order kore dekha? Price: ৳792 each. In stock!" four times; "Price koto kore?" was answered in Bangla script.
process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
process.env.N8N_TRIGGER_SECRET ||= "t".repeat(32);
process.env.N8N_CALLBACK_SECRET ||= "c".repeat(32);
delete process.env.REDIS_URL;
const { test } = require("node:test");
const assert = require("node:assert/strict");
const flow = require("../src/services/orderFlow");
const agent = require("../src/services/agent");
const comments = require("../src/services/comments");
const { DEFAULT_ZONES } = require("../src/lib/places");

const shield = { _id: "p1", name: "Medical Face Shield", price: 792, variants: [{ _id: "v1", name: "Default", price: 792, available: 100 }] };
const scale = { _id: "p2", name: "Kitchen Scale KS 32", price: 1750, variants: [{ _id: "v2", name: "Default", price: 1750, available: 0 }] };
const mirror = { _id: "p3", name: "Illuminated Mirror", price: 1100, variants: [{ _id: "v3", name: "Default", price: 1100, available: 4 }] };
const products = [shield, scale, mirror];
const settings = { zones: [] };
const chat = () => ({ messages: [], draft: { items: [], status: "collecting" }, customerName: "Ahnaf Khan", markModified() {} });
const say = (conv, from, text) => conv.messages.push({ from, text });

test("an order that names no product: asks which one, with real prices, and picks none", () => {
  for (const t of ["Ami 10 ta product order dbo?", "Order korte chai", "অর্ডার করতে চাই", "I want to buy 2"]) assert.ok(flow.wantsToOrder(t), t);
  for (const t of ["amar order kothay?", "How do I order?", "delivery charge koto lagbe?", "Medical Face Shield er chobi pathan", "dam koto?"]) assert.ok(!flow.wantsToOrder(t), t);
  assert.ok(flow.wantsToOrder("2 ta lagbe"));
  assert.equal(agent.namedProducts(products, " ami 10 ta product order dbo ").length, 0, "no product is named");
  const text = flow.whichProductText(products, "banglish", 10, ["p1"]);
  assert.match(text, /Kon product ta 10 ta order korte chan\?/);
  assert.match(text, /• Medical Face Shield: ৳792\n• Illuminated Mirror: ৳1,100/, "the product of the chat first, then the others in stock");
  assert.doesNotMatch(text, /Kitchen Scale/, "an out-of-stock product is not offered");
  assert.match(flow.whichProductText(products, "bn"), /কোন প্রোডাক্টটি অর্ডার করতে চান\?/);
  assert.match(flow.whichProductText(products, "en", 3), /Which product would you like to order \(3 pcs\)\?/);
});

test("the reply language: Banglish written with English words is still Banglish", () => {
  const l = (t) => flow.languageOf(t, agent.writtenIn);
  assert.equal(l("Ami 10 ta product order dbo?"), "banglish");
  assert.equal(l("amar nam Test Customer, thikana: House 12, Road 5, Agrabad"), "banglish");
  assert.equal(l("How much is Medical Face Shield and how many in stock?"), "en");
  assert.equal(l("দাম কত?"), "bn");
});

test("quantities and details are read from the customer's words", () => {
  assert.equal(flow.quantityIn("Ami 10 ta Medical Face Shield order korte chai"), 10);
  assert.equal(flow.quantityIn("১০টা নিব"), 10);
  assert.equal(flow.quantityIn("duita nibo"), 2);
  assert.equal(flow.quantityIn("amar number 01712345678"), null, "a phone number is no quantity");
  assert.equal(flow.quantityIn("House 5, Road 2, Mirpur"), null);
  assert.deepEqual(flow.detailsIn("amar nam Ahnaf Khan, phone 01712-345678, Mirpur 10, Dhaka"), { name: "Ahnaf Khan", phone: "01712345678", district: "Dhaka" });
  assert.equal(flow.detailsIn("০১৭১২৩৪৫৬৭৮").phone, "01712345678");
  assert.equal(flow.detailsIn("thikana: House 12, Road 5, Agrabad, Chattogram").address, "House 12, Road 5, Agrabad, Chattogram");
});

test("multi-turn order: ৳7,920 confirmed, details asked progressively, never the same reply twice, then the summary", () => {
  const conv = chat();
  say(conv, "customer", "Ami 10 ta Medical Face Shield order korte chai");
  const lang = flow.chatLanguage(conv, "Ami 10 ta Medical Face Shield order korte chai", agent.writtenIn);
  assert.equal(lang, "banglish");
  let d = agent.updateDraft(conv, settings, products, { items: [{ productId: "p1", qty: flow.quantityIn("Ami 10 ta Medical Face Shield order korte chai") }] });
  assert.equal(agent.draftTotal(d).subtotal, 7920);
  let missing = agent.draftMissing(d);
  assert.deepEqual(missing, ["name", "phone", "address", "district"]);
  const first = flow.startedText(d, settings.zones, missing, lang);
  assert.match(first, /Medical Face Shield 10 ta: prottekti ৳792, mot ৳7,920/);
  assert.match(first, /Delivery charge: Dhakar moddhe ৳80, Dhakar ashepashe ৳100, Dhakar baire ৳130\./);
  assert.match(first, /apnar nam ar phone number diben please/, "at most two details per message (spec v3 §7)");
  assert.doesNotMatch(first, /kore dekha/);
  say(conv, "ai", first);

  // the same words again: what is missing, said another way (not the same text)
  say(conv, "customer", "Ami 10 ta product order korte chai");
  const again = flow.unrepeat(conv, flow.startedText(d, settings.zones, missing, lang), { draft: d, missing, lang });
  assert.notEqual(again, first);
  assert.match(again, /Apnar order ekhon porjonto:/);
  say(conv, "ai", again);
  assert.notEqual(flow.unrepeat(conv, again, { draft: d, missing, lang }), again, "a third time differs again");

  // phone + district: only the name and the address are asked
  say(conv, "customer", "01712345678, Chattogram");
  d = agent.updateDraft(conv, settings, products, flow.detailsIn("01712345678, Chattogram"));
  missing = agent.draftMissing(d);
  assert.deepEqual(missing, ["name", "address"]);
  const progress = flow.progressText(missing, flow.chatLanguage(conv, "01712345678, Chattogram", agent.writtenIn), true);
  assert.equal(progress, "Dhonnobad, peyechi ✅ Order confirm korte apnar nam ar delivery thikana diben please 🙏");

  // the rest: complete -> the summary with the delivery fee of their zone and the grand total
  d = agent.updateDraft(conv, settings, products, { name: "Ahnaf Khan", address: "House 12, Road 5, Agrabad" });
  assert.deepEqual(agent.draftMissing(d), []);
  const t = agent.draftTotal(d);
  assert.deepEqual([t.subtotal, t.fee, t.total], [7920, 130, 8050]);
  const s = flow.summaryText(d, t, "banglish");
  assert.match(s, /Medical Face Shield × 10 = ৳7,920/);
  assert.match(s, /Delivery \(Outside Dhaka\): ৳130/);
  assert.match(s, /Mot \(cash on delivery\): ৳8,050/);
  assert.match(flow.summaryText(d, t, "bn"), /🧾 অর্ডার সামারি[\s\S]*মোট \(ক্যাশ অন ডেলিভারি\): ৳8,050/);
});

test("an item that needs an option or more stock is asked about first", () => {
  assert.match(flow.stockText({ name: "Illuminated Mirror", available: 4 }, "banglish"), /shudhu 4 ta stock e ache/);
  assert.match(flow.stockText({ name: "Kitchen Scale KS 32", available: 0 }, "en"), /out of stock/);
  assert.match(flow.optionText({ name: "Queen Abaya" }, "bn"), /Queen Abaya-এর কোন অপশনটি নেবেন/);
});

test("any reply: never the same text twice in a row", () => {
  const conv = chat();
  say(conv, "ai", "Medical Face Shield: ৳792.");
  assert.equal(flow.unrepeat(conv, "Medical Face Shield: ৳792.", { lang: "en" }), "Medical Face Shield: ৳792.\nAnything else I can help with? 😊");
  assert.equal(flow.unrepeat(conv, "Something new", { lang: "en" }), "Something new");
});

test("Facebook comment \"Price koto kore?\": a price question, answered in Banglish with the post's product price", () => {
  assert.equal(comments.categorize("Price koto kore?").category, "price");
  assert.equal(comments.languageOf("Price koto kore?"), "banglish");
  assert.equal(comments.languageOf("দাম কত?"), "bn");
  const post = { ...scale, metaSource: { postId: "101_507" } };
  const product = comments.productOf({ message: "Price koto kore?", postId: "101_507" }, [post, shield]);
  assert.equal(product?.name, "Kitchen Scale KS 32", "the product the post shows");
  // 14 Dec: the answer is public, under the comment (product, live price, stock); "details in your inbox" only when a
  // private message really went out (a "Price koto?" once got that line in public and its answer in Messenger)
  assert.equal(comments.templateReply("price", product, DEFAULT_ZONES, "banglish"), "Kitchen Scale KS 32 er dam ৳1,750 (ekhon stock e nei).");
  assert.equal(comments.templateReply("price", shield, DEFAULT_ZONES, "en"), "Medical Face Shield: ৳792, in stock ✅ Message our Page to order 🙏");
  assert.equal(comments.templateReply("price", shield, DEFAULT_ZONES, "bn"), "Medical Face Shield এর দাম ৳792, স্টকে আছে ✅ অর্ডার করতে পেজে মেসেজ দিন 🙏");
  assert.equal(comments.templateReply("price", shield, DEFAULT_ZONES, "banglish", { dm: true }), "Medical Face Shield er dam ৳792, stock e ache ✅ Details inbox e pathiyechi ✅");
  assert.equal(comments.templateReply("price", null, DEFAULT_ZONES, "banglish"), "Kon product er kotha jante chan? Nam ta comment e likhun, dam janiye dibo 🙏", "no product known: asked in public, no price guessed");
  // 15 Dec (Req 1-2): every product, price, stock, delivery or order question also gets a private reply that opens the
  // Messenger chat, only with the shop's "Message buyers privately" on; praise and other comments never do
  assert.deepEqual(["price", "stock", "size", "delivery", "order"].map((c) => comments.dmWanted({ sendDm: true }, c)), [true, true, true, true, true]);
  assert.deepEqual(["praise", "other", "spam", "complaint"].map((c) => comments.dmWanted({ sendDm: true }, c)), [false, false, false, false]);
  assert.equal(comments.dmWanted({ sendDm: false }, "order"), false);
  assert.equal(comments.openDraft({ draft: { status: "awaiting_confirm", items: [{}] } }), true);
  assert.equal(comments.openDraft({ draft: { status: "placed", items: [{}] } }), false);
  assert.match(comments.metaProblem(new Error("(#200) Permissions error")), /pages_manage_engagement/);
  assert.match(comments.metaProblem(new Error("(#190) Error validating access token")), /reconnect the Page/);
  const ks = [{ name: "KS 32 Kitchen Scale" }, { name: "KS 25 Kitchen Scale" }, { name: "KS 54 Kitchen Scale (Bowl Type)" }];
  assert.equal(comments.productInCaption("Kitchen Scale KS 32\n\n• Origin Germany • Price:1750 Taka", ks)?.name, "KS 32 Kitchen Scale", "the post's own text names the product");
  assert.equal(comments.productInCaption("All our kitchen scales", ks), null);
  assert.match(comments.dmText({ fromName: "Ahnaf Khan" }, shield, "banglish"), /^Assalamu alaikum Ahnaf! 👋 .*Medical Face Shield er dam ৳792, stock e ache ✅ Koyta lagbe/);
  assert.match(comments.dmText({ fromName: "Ahnaf Khan" }, null, "en"), /which product/);
});

test("order draft (14 Dec): cancel / restart words, the one line about an open order, review", () => {
  for (const s of ["cancel", "Cancel please", "bad din", "baad din", "batil", "order ta lagbe na", "nibo na", "বাতিল করুন", "notun kore order korbo", "batil, KS 25 2 ta nibo"]) assert.equal(flow.cancelsDraft(s), true, s);
  for (const s of ["ar kichu lagbe na", "R o kiki product ase apnader? Kono Gaming Product ase ki na?", "delivery charge koto?", "Confirm", "আর কিছু লাগবে না"]) assert.equal(flow.cancelsDraft(s), false, s);
  assert.equal(flow.wantsToOrder(flow.afterCancel("batil, KS 25 2 ta nibo")), true, "the new order after the cancel words");
  const d = { status: "awaiting_confirm", items: [{ name: "KS 32 Kitchen Scale", variantName: "", qty: 10 }] };
  assert.equal(flow.pendingText(d, [], "banglish"), 'Apnar order (KS 32 Kitchen Scale × 10) ekhono confirm er opekkhay: confirm korte "Confirm" likhun, batil korte "cancel" likhun 🙏');
  assert.equal(flow.pendingText({ ...d, status: "collecting" }, ["phone"], "en"), "Your order so far: KS 32 Kitchen Scale × 10. To confirm the order, please send your phone number.");
  assert.equal(flow.cancelledText(d, "bn"), "ঠিক আছে, আপনার অর্ডারটি (KS 32 Kitchen Scale × 10) বাতিল করলাম ✅ অন্য কিছু লাগলে জানাবেন 😊");
  assert.equal(flow.wantsReview("amar order ta dekhan"), true);
  assert.equal(flow.wantsReview("Kitchen er ki ki product ase?"), false);
  assert.equal(flow.wantsReview("summary ta abar dekhan"), true);
});

test("tone (14 Dec): 'apu' / 'bhai' / 'sir' only when the customer wrote it first; product names are kept", () => {
  const conv = { messages: [{ from: "customer", text: "price koto?" }] };
  assert.equal(flow.politeAddress("Ji apu, dam ৳1,485 😊", conv), "Ji, dam ৳1,485 😊");
  assert.equal(flow.politeAddress("Hello bhai! Ki jante chan?", conv), "Hello! Ki jante chan?");
  assert.equal(flow.politeAddress("আপু, দাম ৳৯০০।", conv), "দাম ৳৯০০।");
  assert.equal(flow.politeAddress("Thank you, sir.", conv), "Thank you.");
  assert.equal(flow.politeAddress("Ji apu, dam ৳1,485", { messages: [] }, "apu dam koto"), "Ji apu, dam ৳1,485");
  assert.equal(flow.politeAddress("Apurbo Saree, Shirt size L", conv), "Apurbo Saree, Shirt size L");
});

test("speed (14 Dec): settings / quick answers kept a few seconds; a Mongoose query (thenable) runs once; copies are private", async () => {
  const cache = require("../src/lib/shortCache");
  let runs = 0;
  const query = () => ({ then: (ok) => { runs++; if (runs > 1) throw new Error("Query was already executed"); ok({ ai: { enabled: true } }); } });
  const a = await cache.memo("t-org", "o1", 1000, () => query());
  a.ai.enabled = false; // a caller changes its copy
  const b = await cache.memo("t-org", "o1", 1000, () => query());
  assert.equal(runs, 1); assert.equal(b.ai.enabled, true);
  cache.forget("t-org", "o1"); runs = 0;
  assert.equal((await cache.memo("t-org", "o1", 1000, () => query())).ai.enabled, true);
  await assert.rejects(cache.memo("t-org", "bad", 1000, () => Promise.reject(new Error("down"))));
  assert.equal(await cache.memo("t-org", "bad", 1000, async () => 7), 7, "a failed read is not kept");
});

test("security (14 Dec): the try limit slides; 12 wrong codes before a window edge and more right after are not all allowed", async () => {
  const { rateLimit } = require("../src/platform/queue");
  const real = Date.now, edge = Math.ceil(real() / 900000) * 900000;
  try {
    Date.now = () => edge - 2000; // 2 s before a 15-minute edge (as in the 07:30:02 UTC regression run)
    for (let i = 0; i < 12; i++) assert.equal((await rateLimit("t:mfa:u1", 12, 900)).ok, true, `try ${i + 1}`);
    assert.equal((await rateLimit("t:mfa:u1", 12, 900)).ok, false, "13th try in the same window");
    Date.now = () => edge + 2000; // a new window: the 12 earlier tries still count
    assert.equal((await rateLimit("t:mfa:u1", 12, 900)).ok, false, "right after the edge, still locked");
    Date.now = () => edge + 900000 + 2000; // a whole window later: free again
    assert.equal((await rateLimit("t:mfa:u1", 12, 900)).ok, true);
  } finally { Date.now = real; }
});
