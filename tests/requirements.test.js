// The 15 Dec requirements, without a database or the network:
//   1-2 comments: the product from the comment, the caption or the banner; a public answer + a private reply (Messenger)
//   3   stock: available = onHand - reserved - allocated; out / limited (with the exact number) / in; "not carried"
//   4   chat: the catalogue cache is cleared on every product write
//   5-6 photos: rows / products without a photo get one (bulk import, "Scan for products")
//   7   customer photos: OCR (eng+ben) -> perceptual hash -> optional vision model; never "no photo model is running"
//   8   n8n: the agent reads live products, prices and stock through search_live_catalogue
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const PM = require("../src/lib/productMatch");
const SW = require("../src/lib/stockWords");
const comments = require("../src/services/comments");
const { DEFAULT_ZONES } = require("../src/lib/places");

const item = (id, name, price, units, more = {}) => ({ _id: id, name, price, status: "active", variants: [{ _id: `${id}v`, name: "Default", price, available: units }], ...more });
const hs30 = item("hs30", "HS 30 Hair Straightener", 3858, 100, { category: "Hair Care", mainCategory: "Beauty" });
const hc80 = item("hc80", "HC 80 Hair Dryer", 6858, 20, { category: "Hair Care", mainCategory: "Beauty" });
const hc25 = item("hc25", "HC 25 Hair Dryer", 2858, 12, { category: "Hair Care", mainCategory: "Beauty" });
const ks32 = item("ks32", "KS 32 Kitchen Scale", 1750, 3, { category: "Kitchen Scale", mainCategory: "Home" });
const by40 = item("by40", "BY 40 Electric Breast Pump Basic", 12858, 50, { category: "Mother & Baby", mainCategory: "Baby" });
const ih60 = item("ih60", "IH 60 Nebulizer", 7858, 0, { category: "Nebulizer", mainCategory: "Health" });
const ih50 = item("ih50", "IH 50 Nebulizer", 5858, 10, { category: "Nebulizer", mainCategory: "Health" });
const ih21 = item("ih21", "IH 21 Nebulizer", 4858, 8, { category: "Nebulizer", mainCategory: "Health" });
const trousers = item("mz", "Baby Weighing Trousers Model: MZ10018 (For Model: M114800)", 1200, 100, { category: "Baby Scale", mainCategory: "Baby" });
const ALL = [hs30, hc80, hc25, ks32, by40, ih60, ih50, ih21, trousers];

test("Req 1: the product is told from the comment or the post's caption (HS30 = HS 30), never from a small word", () => {
  assert.equal(PM.resolve("Beurer Style Pro HS30 Hair Straightener\nPrice: 3858 Taka", ALL).best?.name, "HS 30 Hair Straightener", "the caption's glued code");
  assert.equal(PM.resolve("IH 60 Nebulizer er price koto?", ALL).best?.name, "IH 60 Nebulizer");
  assert.equal(PM.resolve("hs-30 ache?", ALL).best?.name, "HS 30 Hair Straightener", "a code written any way");
  assert.equal(PM.resolve("How much for this?", ALL).best, null, "\"for\" is not \"For Model\" of the baby trousers");
  assert.equal(PM.resolve("price somporke jante chy", ALL).best, null);
  const dryers = PM.resolve("hair dryer er dam koto?", ALL);
  assert.equal(dryers.best, null, "two hair dryers: not one guessed");
  assert.deepEqual(dryers.candidates.map((c) => c.p.name).sort(), ["HC 25 Hair Dryer", "HC 80 Hair Dryer"]);
  const list = PM.resolve("Nebulizer collection: IH 60, IH 50 and IH 21 in stock", ALL);
  assert.equal(list.best, null, "a post with three nebulizers is a list");
  assert.equal(list.candidates.length, 3);
  assert.equal(comments.productInCaption("Beurer Style Pro HS30 · Price 3858 Taka", ALL)?.name, "HS 30 Hair Straightener");
  assert.equal(comments.productOf({ message: "How much for this?" }, ALL), null);
  for (const t of ["How nuch?", "hw much", "how muh"]) assert.equal(comments.categorize(t).category, "price", t);
});

test("Req 1-2: the public answer has the product, the live price and the stock; a private reply goes for every product question", () => {
  assert.equal(comments.templateReply("price", hs30, DEFAULT_ZONES, "banglish", { dm: true }), "HS 30 Hair Straightener er dam ৳3,858, stock e ache ✅ Details inbox e pathiyechi ✅");
  assert.equal(comments.templateReply("price", hs30, DEFAULT_ZONES, "en"), "HS 30 Hair Straightener: ৳3,858, in stock ✅ Message our Page to order 🙏");
  for (const c of ["price", "stock", "size", "delivery", "order"]) assert.equal(comments.dmWanted({ sendDm: true }, c), true, c);
  for (const c of ["praise", "other"]) assert.equal(comments.dmWanted({ sendDm: true }, c), false, c);
  assert.equal(comments.dmWanted({ sendDm: false }, "price"), false, "the shop's setting off: no private message");
  // several products fit: each with its price and stock, the customer is asked which one
  const many = comments.templateReply("price", null, DEFAULT_ZONES, "banglish", { candidates: [hc80, hc25] });
  assert.match(many, /^Amader ei product gulo ache:\n• HC 80 Hair Dryer: ৳6,858 \(stock e ache\)\n• HC 25 Hair Dryer: ৳2,858 \(stock e ache\)\nKon ta nite chan/);
  // the private message: the details, the price and the stock, then the order question
  const dm = comments.dmText({ fromName: "Rahim Uddin" }, by40, "banglish");
  assert.equal(dm, "Assalamu alaikum Rahim! 👋 Comment er jonno dhonnobad. BY 40 Electric Breast Pump Basic er dam ৳12,858, stock e ache ✅ Koyta lagbe janale ekhanei order niye nicchi.");
  const card = comments.productCard({ ...by40, imageUrl: "https://cdn.example/by40.jpg" }, "banglish");
  assert.equal(card.attachment.payload.template_type, "generic");
  assert.match(JSON.stringify(card), /ORDER_PRODUCT:by40/);
  assert.ok(!/01[3-9]\d{8}/.test(dm), "no personal data");
});

test("Req 3: stock = onHand - reserved - allocated; out / limited with the exact number / in; not carried is said honestly", () => {
  const v = (onHand, reserved, allocated, available) => ({ ...item("x", "X 10 Thing", 500, 0), variants: [{ name: "Default", price: 500, onHand, reserved, allocated, available }] });
  assert.deepEqual(SW.stockState(v(10, 3, 4, 10)), { state: "limited", available: 3 }, "10 - 3 - 4 = 3");
  assert.deepEqual(SW.stockState(v(10, 6, 4, 10)), { state: "out", available: 0 });
  assert.deepEqual(SW.stockState(v(40, 0, 0, 40)), { state: "in", available: 40 });
  assert.deepEqual(SW.stockState(v(40, 0, 0, 2)), { state: "limited", available: 2 }, "the stored available never says more than is left");
  assert.equal(SW.stockState({ ...ks32, lowStockAt: 2 }).state, "in", "the shop's own low-stock number");
  assert.equal(SW.stockState({ ...ih60, alwaysAvailable: true }).state, "in", "sold to order");
  assert.equal(comments.templateReply("price", ks32, DEFAULT_ZONES, "banglish"), "KS 32 Kitchen Scale er dam ৳1,750, limited stock: matro 3 ti stock-e baki ase, tai druto order confirm korle bhalo hoy. Order korte Page e message korun 🙏");
  assert.equal(SW.productFacts(ks32, "en"), "KS 32 Kitchen Scale: ৳1,750, limited stock: only 3 left, so it's best to confirm your order soon");
  // out of stock: politely, a restock offer, similar products that are in stock
  const out = SW.productFacts(ih60, "banglish", { all: ALL });
  assert.match(out, /^IH 60 Nebulizer er dam ৳7,858, ekhon stock e nei 🙏\nStock e ashle apnake janate pari, chaile bolun\.\nSame dhoroner ja stock e ache:\n• IH 50 Nebulizer: ৳5,858\n• IH 21 Nebulizer: ৳4,858$/);
  assert.match(comments.templateReply("price", ih60, DEFAULT_ZONES, "banglish", { all: ALL }), /ekhon stock e nei\)\. Stock e ache: IH 50 Nebulizer \(৳5,858\), IH 21 Nebulizer \(৳4,858\)\./);
  // not carried: what the shop does sell
  assert.equal(PM.notCarried("laptop ache?", ALL), "laptop");
  assert.equal(PM.notCarried("KS 32 ache?", ALL), null);
  const none = SW.notCarriedText("laptop", ALL, "en");
  assert.match(none, /^Sorry, we don't carry laptop 🙏\nWe have: /);
  assert.ok(!/IH 60/.test(none), "only what is in stock is offered");
});

test("Req 4: the catalogue cache is per shop and forgotten on every product write", async () => {
  const shortCache = require("../src/lib/shortCache");
  let reads = 0;
  const load = async () => { reads++; return [{ name: "A" }]; };
  await shortCache.memo("catalogue", "shopA", 30000, load);
  await shortCache.memo("catalogue", "shopA", 30000, load);
  await shortCache.memo("catalogue", "shopB", 30000, load);
  assert.equal(reads, 2, "one read per shop");
  shortCache.forget("catalogue", "shopA");
  await shortCache.memo("catalogue", "shopA", 30000, load);
  assert.equal(reads, 3, "a write clears the shop's copy");
  const { Product } = require("../src/models");
  const hooks = JSON.stringify(Product.schema.s.hooks._posts ? [...Product.schema.s.hooks._posts.keys()] : []);
  for (const h of ["save", "updateOne", "findOneAndUpdate", "bulkWrite"]) assert.ok(hooks.includes(h), `Product ${h} clears the catalogue`);
});

test("Req 7: a customer's photo of a product is matched by its picture (perceptual hash), no vision model needed", async () => {
  const IM = require("../src/services/imageMatch");
  const jpeg = require("jpeg-js");
  const { Photo } = require("../src/models");
  // a product photo, and the customer's copy of it: smaller, brighter, saved again
  const W = 160, H = 120, photo = Buffer.alloc(W * H * 4), copy = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, v = (x * 3 + y * 2 + ((x / 20) | 0) * 40) % 256;
    photo[i] = v; photo[i + 1] = 255 - v; photo[i + 2] = (x * y) % 256; photo[i + 3] = 255;
    copy[i] = Math.min(255, v + 12); copy[i + 1] = Math.min(255, 255 - v + 12); copy[i + 2] = Math.min(255, ((x * y) % 256) + 12); copy[i + 3] = 255;
  }
  const a = jpeg.encode({ data: photo, width: W, height: H }, 90).data, b = jpeg.encode({ data: copy, width: W, height: H }, 60).data;
  const other = jpeg.encode({ data: Buffer.from(photo).reverse(), width: W, height: H }, 90).data;
  assert.ok(IM.distance(IM.dhash(a), IM.dhash(b)) <= 10, "the same picture is near");
  assert.ok(IM.distance(IM.dhash(a), IM.dhash(other)) > 10, "another picture is far");
  const find = Photo.find, findOne = Photo.findOne;
  Photo.find = () => ({ select: () => ({ lean: async () => [{ _id: "phIH60xx", dhash: IM.dhash(a) }] }) });
  Photo.findOne = () => ({ select: () => ({ lean: async () => null }) });
  try {
    const seen = await IM.identify("shop", b, ALL.map((p) => (p === ih60 ? { ...p, imageUrl: "/photos/phIH60xx" } : p)), { vision: false });
    assert.equal(seen.best?.name, "IH 60 Nebulizer");
    assert.ok(seen.stages.includes("hash"));
  } finally { Photo.find = find; Photo.findOne = findOne; }
});

const pictureText = require("../src/services/pictureText");
const ocrReady = pictureText.available();
test("Req 7: a banner the customer sends is read (Tesseract OCR eng+ben): name, code and price, no vision model", { skip: !ocrReady && "no OCR engine here", timeout: 180000 }, async () => {
  const IM = require("../src/services/imageMatch");
  const banner = (f) => fs.readFileSync(path.join(__dirname, "fixtures", f));
  const one = await IM.identify("shop", banner("banner-ih60.jpg"), ALL, { vision: false });
  assert.equal(one.best?.name, "IH 60 Nebulizer", `read: ${one.text.slice(0, 200)}`);
  assert.ok(one.stages.includes("ocr"));
  const two = await IM.identify("shop", banner("banner-by40.jpg"), ALL, { vision: false });
  assert.equal(two.best?.name, "BY 40 Electric Breast Pump Basic", `read: ${two.text.slice(0, 200)}`);
  await pictureText.stop();
});

test("Req 5: bulk import rows without a photo get the photo of the same product the shop already has (HS30 = HS 30)", async () => {
  const importer = require("../src/services/bulkProductImport");
  const { Product, Photo } = require("../src/models");
  const saved = [];
  const orig = { pf: Product.find, ph: Photo.findOne, pc: Photo.create };
  Product.find = () => ({ select: () => ({ limit: () => ({ lean: async () => [{ _id: "old", name: "HS 30 Hair Straightener", sku: "", imageUrl: "/photos/oldphoto1" }] }) }) });
  Photo.findOne = () => ({ select: () => ({ lean: async () => ({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64") }) }) });
  Photo.create = async (doc) => { saved.push(doc); return { _id: `new${saved.length}xx` }; };
  const { MediaAsset } = require("../src/models");
  const ma = MediaAsset.find;
  MediaAsset.find = () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }) });
  try {
    const rows = [{ name: "Beurer HS30 Straightener", images: [] }, { name: "Unknown Gadget", images: [] }, { name: "KS 32", images: ["/photos/given1234"] }];
    const r = await importer._test.findPhotos("shop", rows, { pages: false });
    assert.equal(r.found, 1);
    assert.deepEqual(rows[0].images, ["/photos/new1xx"]);
    assert.equal(rows[0].imageMatch, "existing product");
    assert.equal(saved[0].kind, "import", "a copy: the product's own photo stays where it is");
    assert.deepEqual(rows[1].images, []);
    assert.deepEqual(rows[2].images, ["/photos/given1234"], "a row with a photo is not touched");
  } finally { Product.find = orig.pf; Photo.findOne = orig.ph; Photo.create = orig.pc; MediaAsset.find = ma; }
});

test("Req 5: a row is matched to a Page post by its model code in the caption, or printed in the picture (OCR)", async () => {
  const importer = require("../src/services/bulkProductImport");
  const scan = require("../src/services/metaProductScan");
  const { Product, Photo } = require("../src/models");
  const orig = { pf: Product.find, pc: Photo.create, dl: scan.downloadPicture };
  Product.find = () => ({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
  Photo.create = async () => ({ _id: "frompagexx" });
  scan.downloadPicture = async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]);
  const { MediaAsset } = require("../src/models");
  const ma = MediaAsset.find;
  MediaAsset.find = () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }) });
  try {
    const items = [
      { id: "p1", kind: "post", text: "New! IH 60 Nebulizer, IH 50 and IH 21 and IH 18 all in stock", picture: "https://x.example/list.jpg" },
      { id: "p2", kind: "photo", text: "Beurer KS 32 Kitchen Scale · 1750 Taka", picture: "https://x.example/ks.jpg" },
      { id: "p3", kind: "photo", text: "", picture: "https://x.example/banner.jpg" },
    ];
    const rows = [{ name: "KS 32 Kitchen Scale", images: [] }, { name: "BY 40 Breast Pump", images: [] }, { name: "IH 60 Nebulizer", images: [] }];
    const r = await importer._test.findPhotos("shop", rows, { pagePictures: async () => items, pictureWords: async (reader, it) => (it.id === "p3" ? { text: "Beurer BY 40 electric breast pump ৳12,858" } : null) });
    assert.equal(rows[0].imageMatch, "Facebook post", "by the caption");
    assert.equal(rows[1].imageMatch, "printed code in a post picture", "by OCR of the banner");
    assert.deepEqual(rows[2].images, [], "a post naming four models is a list, not this product's photo");
    assert.equal(r.found, 2);
  } finally { Product.find = orig.pf; Photo.create = orig.pc; scan.downloadPicture = orig.dl; MediaAsset.find = ma; }
});

test("Req 8: the n8n agent reads live products and stock (search_live_catalogue); tighter time limits; 4 credentials", () => {
  const wf = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "n8n", "MarketingFlow-AI-V2.json"), "utf8"));
  const by = (n) => wf.nodes.find((x) => x.name === n);
  const tool = by("search_live_catalogue");
  assert.ok(tool && /\/internal\/n8n\/catalogue$/.test(tool.parameters.url));
  assert.equal(tool.credentials.httpHeaderAuth.id, "MfV2StepKeyHdr01");
  assert.ok(wf.connections.search_live_catalogue.ai_tool[0].some((c) => /WF-COM-016/.test(c.node)));
  assert.equal(by("Load Pipeline").parameters.options.timeout, 30000);
  assert.equal(by("Start Due Workflows").parameters.options.timeout, 120000);
  assert.equal(by("AI Gateway Model").parameters.options.timeout, 180000);
  assert.match(wf.nodes.find((x) => /WF-COM-016/.test(x.name)).parameters.options.systemMessage, /search_live_catalogue[\s\S]*limited stock/);
  const ids = new Set(wf.nodes.flatMap((n) => Object.values(n.credentials || {}).map((c) => c.id)));
  assert.deepEqual([...ids].sort(), ["MfV2AiGateway001", "MfV2CallbackHmac", "MfV2StepKeyHdr01", "MfV2TriggerHmac1"]);
  assert.ok(!JSON.stringify(wf).includes("mongodb"), "no direct database access");
});

test("Req 8: the grounded catalogue context names products with exact stock, or says honestly what is not sold", async () => {
  const catalogue = require("../src/services/catalogue");
  const onSale = catalogue.onSale;
  catalogue.onSale = async () => ALL;
  try {
    const one = await catalogue.context("shop", "KS32 er stock ache?");
    assert.deepEqual(one.products.map((p) => [p.name, p.stock, p.available]), [["KS 32 Kitchen Scale", "limited", 3]]);
    const none = await catalogue.context("shop", "laptop ache?");
    assert.equal(none.notCarried, "laptop");
    assert.ok(none.top.every((p) => p.stock !== "out"));
    assert.match(none.text, /does not sell "laptop"/);
  } finally { catalogue.onSale = onSale; }
});

test("Req 4: an unfinished cart older than 3 days is put aside when the customer writes again (details kept, a note says what it held)", () => {
  const { putAsideOldCart } = require("../src/services/agent");
  const old = new Date(Date.now() - 4 * 86400e3);
  const conv = { lastCustomerAt: old, messages: [], draft: { status: "awaiting_confirm", version: 2, name: "Rina", phone: "01700000000", address: "Mirpur", items: [{ name: "HS 30 Hair Straightener", qty: 1 }] } };
  assert.equal(putAsideOldCart(conv), true);
  assert.deepEqual([conv.draft.status, conv.draft.items.length, conv.draft.name, conv.draft.phone], ["collecting", 0, "Rina", "01700000000"]);
  assert.match(conv.messages.at(-1).text, /Unfinished cart from .* put aside after 3 days: HS 30 Hair Straightener × 1/);
  const fresh = { lastCustomerAt: new Date(Date.now() - 3600e3), messages: [], draft: { status: "collecting", items: [{ name: "X", qty: 1 }] } };
  assert.equal(putAsideOldCart(fresh), false, "a cart from an hour ago stays");
  const placed = { lastCustomerAt: old, messages: [], draft: { status: "placed", items: [{ name: "X", qty: 1 }] } };
  assert.equal(putAsideOldCart(placed), false, "a placed order is the record, not a cart");
});

test("chat: \"Nam Audit Tester, phone 017…, address …\" gives the name too (no colon); a question about a name is no name", () => {
  const { detailsIn } = require("../src/services/orderFlow");
  assert.deepEqual(detailsIn("Nam Audit Tester, phone 01712345678, address House 5, Road 3, Mirpur 10, Dhaka"), { phone: "01712345678", name: "Audit Tester", address: "House 5, Road 3, Mirpur 10, Dhaka", district: "Dhaka" });
  assert.equal(detailsIn("নাম রহিম উদ্দিন, ০১৭১২৩৪৫৬৭৮, মিরপুর ঢাকা").name, "রহিম উদ্দিন");
  assert.equal(detailsIn("nam ta ki? 01712345678").name, undefined);
  assert.equal(detailsIn("product er nam bolen").name, undefined);
  assert.equal(detailsIn("Nam: Karim, 01812345678").name, "Karim");
});

test("chat: \"delivery charge koto?\" is answered from the shop's delivery zones (also during an open order), never guessed", () => {
  const { deliveryFeeAnswer } = require("../src/services/agent");
  const settings = { zones: [{ name: "Inside Dhaka", fee: 80, districts: ["Dhaka"] }, { name: "Dhaka Suburbs", fee: 100 }, { name: "Outside Dhaka", fee: 130, isDefault: true }] };
  assert.match(deliveryFeeAnswer(settings, "delivery charge koto?").text, /^Delivery charge: .*৳80.*৳100.*৳130\.$/);
  const d = { items: [{ name: "AK 77", qty: 2 }], zone: { name: "Inside Dhaka", fee: 80 } };
  assert.match(deliveryFeeAnswer(settings, "delivery charge koto?", d).text, /\nApnar order e: .*৳80/);
  assert.match(deliveryFeeAnswer(settings, "ডেলিভারি চার্জ কত?").text, /^ডেলিভারি চার্জ: /);
  assert.equal(deliveryFeeAnswer(settings, "delivery kobe pabo?"), null, "delivery time: the approved facts / the model");
  assert.equal(deliveryFeeAnswer(settings, "AK 77 er dam koto?"), null);
});
