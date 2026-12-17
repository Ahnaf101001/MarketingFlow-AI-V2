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

/* ---------- 15 Dec live chat (Youth Extract): IH 60 photo, then "And this one?" + the IH 21 banner ---------- */
const ih21b = item("ih21b", "IH 21 Nebulizer", 7286, 50, { category: "Nebulizer", mainCategory: "Health" });
const ih60b = item("ih60b", "IH 60 Nebulizer", 7858, 50, { category: "Nebulizer", mainCategory: "Health" });
const picSol = item("picsol", "Air Family Nebulizer (Pic Solution)", 2858, 0, { category: "Nebulizer", mainCategory: "Health", imageUrl: "/photos/phPicSol" });
const NEB = [ih21b, ih60b, picSol];
// a picture and a product photo of the SAME banner template: 10 bits apart (a look-alike, not the same picture)
function lookAlike() {
  const IM = require("../src/services/imageMatch"), jpeg = require("jpeg-js");
  const W = 160, H = 120, px = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, v = (x * 5 + y * 3 + ((x / 16) | 0) * 50) % 256; px[i] = v; px[i + 1] = 255 - v; px[i + 2] = 90; px[i + 3] = 255; }
  const buf = jpeg.encode({ data: px, width: W, height: H }, 90).data, h = IM.dhash(buf);
  let far = BigInt(`0x${h}`); for (let b = 0; b < 10; b++) far ^= 1n << BigInt(b * 6);
  return { buf, far: far.toString(16).padStart(16, "0") };
}
async function withOcr(text, fn) {
  const { Photo } = require("../src/models"), pt = require("../src/services/pictureText");
  const { buf, far } = lookAlike();
  const keep = [pt.readText, Photo.find, Photo.findOne];
  pt.readText = async () => ({ text, via: "ocr" });
  Photo.find = () => ({ select: () => ({ lean: async () => [{ _id: "phPicSol", dhash: far }] }) });
  Photo.findOne = () => ({ select: () => ({ lean: async () => null }) });
  try { return await fn(buf); } finally { [pt.readText, Photo.find, Photo.findOne] = keep; }
}

test("photo: the IH 21 banner is the IH 21 (code + printed price), never the look-alike Pic Solution banner", async () => {
  const IM = require("../src/services/imageMatch");
  // what OCR really read from the customer's banner (three passes)
  const real = await withOcr("New Qvvival, © NebEiESs Nr\nYew Qviival, Nebulizer | PRICE 7,286 TK\nProduct Code:IH21 = ,g%R", (b) => IM.identify("shop", b, NEB, { vision: false }));
  assert.equal(real.best?.name, "IH 21 Nebulizer");
  assert.equal(real.price, 7286);
  assert.ok(real.candidates[0].via.includes("code"));
  // OCR mistakes in the code are fixed: "1H 2l" = "IH 21"
  const typo = await withOcr("Product Code : 1H 2l\nPRICE 7,286 TK", (b) => IM.identify("shop", b, NEB, { vision: false }));
  assert.equal(typo.best?.name, "IH 21 Nebulizer");
  // the code strip unreadable: the printed price + the kind of product ("Nebulizer" at ৳7,286)
  const byPrice = await withOcr("New Arrival\nNebulizer\nPRICE 7,286 TK", (b) => IM.identify("shop", b, NEB, { vision: false }));
  assert.equal(byPrice.best?.name, "IH 21 Nebulizer");
  // nothing readable: the same-template banner is only a candidate to ask about, never the answer
  const none = await withOcr("New Qvvival, © NebEiESs Nr", (b) => IM.identify("shop", b, NEB, { vision: false }));
  assert.equal(none.best, null);
  assert.deepEqual(none.candidates.map((c) => c.p.name), ["Air Family Nebulizer (Pic Solution)"]);
  assert.deepEqual(none.candidates[0].via, ["look-alike"]);
});

test("photo: OCR code fixes and the 'one' that is no quantity", () => {
  const pt = require("../src/services/pictureText"), flow = require("../src/services/orderFlow");
  assert.ok(pt.fixCodes("Product Code : 1H 21").includes("IH 21"));
  assert.ok(pt.fixCodes("IH 2l").includes("IH 21"));
  assert.ok(pt.fixCodes("HS3O").includes("HS 30"));
  assert.deepEqual(pt.fixCodes("KS 32 RH 301"), [], "a code read right is not changed");
  assert.equal(pt.parse("Product Code: IH 2\nProduct Code:IH21").code, "IH21", "the whole code, not a cut one");
  for (const t of ["And this one?", "which one?", "the blue one", "this one koto?"]) assert.equal(flow.quantityIn(t), null, t);
  for (const [t, n] of [["I want one", 1], ["one piece", 1], ["one", 1], ["2 ta", 2]]) assert.equal(flow.quantityIn(t), n, t);
});

test("chat: \"And this one?\" waits for the picture sent with it, and both are one turn", async () => {
  const wh = require("../src/routes/webhooks")._test;
  for (const t of ["And this one?", "How much is this product?", "eta koto?", "price?", "এটার দাম কত?", "is this available?"]) assert.ok(wh.pointsAtPicture(t), t);
  for (const t of ["IH 21 er dam koto", "Ami 10 ta order korbo", "I like that", "Name: Ahnaf"]) assert.ok(!wh.pointsAtPicture(t), t);
  const { WebhookEvent } = require("../src/models");
  const keep = WebhookEvent.find, ts = Date.now();
  let calls = 0;
  WebhookEvent.find = () => ({ select: () => ({ lean: async () => (++calls < 2 ? [] : [{ payload: { entry: [{ messaging: [{ sender: { id: "psid1" }, timestamp: ts + 450, message: { mid: "m.img", attachments: [{ type: "image", payload: { url: "https://x.test/ih21.png" } }] } }, { sender: { id: "other" }, timestamp: ts + 400, message: { mid: "m.no", attachments: [{ type: "image", payload: { url: "https://x.test/no.png" } }] } }] }] } }]) }) });
  try {
    const got = await wh.picturesComing("shop", "psid1", ts, 4000);
    assert.deepEqual(got.map((g) => [g.mid, g.url]), [["m.img", "https://x.test/ih21.png"]], "the same person's picture, found on the second look");
  } finally { WebhookEvent.find = keep; }
});

test("chat: a photo of another product puts the unconfirmed IH 60 cart aside and answers IH 21 ৳7,286 (50 in stock)", async () => {
  const agent = require("../src/services/agent"), messenger = require("../src/services/messenger"), catalogue = require("../src/services/catalogue");
  const IM = require("../src/services/imageMatch"), gateway = require("../src/ai/gateway"), { Cart } = require("../src/models");
  const keep = [IM.identify, catalogue.onSale, messenger.reply, gateway.ruleAnswer, Cart.updateMany];
  const sent = [];
  IM.identify = async () => ({ best: ih21b, candidates: [{ p: ih21b, score: 20, via: ["code"] }], text: "Product Code:IH21 PRICE 7,286 TK", code: "IH21", price: 7286, stages: ["ocr", "hash"] });
  catalogue.onSale = async () => NEB;
  messenger.reply = async (org, conv, from, text) => { sent.push(text); return messenger.addMessage(conv, from, text); };
  gateway.ruleAnswer = () => {};
  Cart.updateMany = async () => ({});
  const conv = { _id: "c1", messages: [{ from: "customer", text: "And this one?" }], language: "en", customerName: "Ahnaf", markModified() {}, draft: { status: "awaiting_confirm", version: 15, name: "Ahnaf", phone: "01725315443", address: "233, Model School Rd, Gopalganj", district: "Gopalganj", items: [{ productId: "ih60b", name: "IH 60 Nebulizer", qty: 1, price: 7858 }] } };
  try {
    const r = await agent.photoTurn("shop", conv, "https://x.test/ih21.png");
    assert.equal(r.handled, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /IH 21 Nebulizer: ৳7,286, in stock ✅ \(50 available\)/);
    assert.match(sent[0], /how many/i);
    assert.doesNotMatch(sent[0], /summary|IH 60|Pic Solution/i);
    assert.deepEqual([conv.draft.status, conv.draft.items.length, conv.draft.name, conv.draft.phone], ["collecting", 0, "Ahnaf", "01725315443"], "the cart is put aside, the details stay");
    assert.ok(conv.messages.some((m) => m.from === "system" && /put aside: IH 60 Nebulizer × 1/.test(m.text)));
    assert.deepEqual(conv.lastProductIds, ["ih21b"]);
    // unsure: the close one is asked about, nothing is guessed
    sent.length = 0;
    IM.identify = async () => ({ best: null, candidates: [{ p: picSol, score: 0.5, via: ["look-alike"] }], text: "", code: "", price: null, stages: ["ocr", "hash"] });
    await agent.photoTurn("shop", conv, "https://x.test/unclear.png");
    assert.match(sent[0], /Is it this one\?/);
  } finally { [IM.identify, catalogue.onSale, messenger.reply, gateway.ruleAnswer, Cart.updateMany] = keep; }
});

test("comment \"How much?\": the public reply and the private Messenger reply go out at once, together, and only once", async () => {
  const comments = require("../src/services/comments"), catalogue = require("../src/services/catalogue"), gateway = require("../src/ai/gateway");
  const { Comment, Conversation, Organization } = require("../src/models");
  const ks = item("ks32b", "KS 32 Kitchen Scale", 1858, 40, { metaSource: { postId: "sim_post_ks32" } });
  const keep = [Organization.findById, Comment.create, Comment.updateOne, Conversation.findOne, catalogue.onSale, gateway.ruleAnswer];
  const statuses = [], conv = { messages: [], draft: { items: [], status: "collecting" }, markModified() {}, save: async () => {} };
  let claimed = false, row = null;
  Organization.findById = () => ({ select: () => ({ lean: async () => ({ comments: { autoReply: true, sendDm: true, delaySec: 30, needApproval: false }, zones: [] }) }) });
  Comment.create = async (d) => (row = { ...d, _id: "cm1", isNew: false, dmSent: false, actions: [], async save() { statuses.push(this.status); return this; } });
  Comment.updateOne = async (f, u) => { if (u.$set?.dmSent === true) { const first = !claimed; claimed = true; return { modifiedCount: first ? 1 : 0 }; } return { modifiedCount: 1 }; };
  Conversation.findOne = async () => conv;
  catalogue.onSale = async () => [ks];
  gateway.ruleAnswer = () => {};
  try {
    const started = Date.now();
    const c = await comments.handleNewComment("shop", { pageId: "sim_page", commentId: "sim_c_1", postId: "sim_post_ks32", fromName: "Ahnaf Khan", message: "How much?" });
    assert.ok(Date.now() - started < 2000, "no 30 s wait");
    assert.equal(c.status, "replied");
    assert.ok(c.replySentAt instanceof Date);
    assert.equal(c.dmSent, true);
    assert.match(c.reply, /KS 32 Kitchen Scale/);
    assert.match(c.reply, /৳1,858/);
    assert.match(c.reply, /Messenger/);
    assert.equal(statuses[0], "sending", "claimed before anything is sent: the delayed-reply job never posts it again");
    assert.ok(conv.messages.some((m) => m.from === "ai" && /KS 32 Kitchen Scale/.test(m.text)), "the private reply is in the inbox chat");
    assert.deepEqual(conv.lastProductIds, ["ks32b"]);
    // the same comment again (Meta retries, a workflow retry): no second private reply
    const before = conv.messages.length;
    await comments.sendDm("shop", row, { product: ks, candidates: [ks] });
    assert.equal(conv.messages.length, before);
  } finally { [Organization.findById, Comment.create, Comment.updateOne, Conversation.findOne, catalogue.onSale, gateway.ruleAnswer] = keep; }
});

/* ---------- 16 Dec live chat (Youth Extract): BS 55 + KS 59 photos, "I want both of them. 10 each." ---------- */
const bs55 = item("bs55", "BS 55 Illuminated Cosmetic Mirror", 2286, 100, { category: "Mirror", mainCategory: "Beauty" });
const ks59 = item("ks59", "KS 59 Domestic Scale", 4572, 100, { category: "Kitchen Scale", mainCategory: "Home" });
const ks59old = item("ks59old", "Beurer KS 59 – উচ্চ ক্ষমতাসম্পন্ন ডিজিটাল ওজন মাপার যন্ত্র", 4572, 0, { category: "Kitchen Scale", mainCategory: "Home" });
const SHOP = [bs55, ks59, ks59old, ks32];
async function orderChat(fn) {
  const agent = require("../src/services/agent"), messenger = require("../src/services/messenger"), catalogue = require("../src/services/catalogue");
  const taxonomy = require("../src/services/taxonomy");
  const keep = [catalogue.onSale, messenger.reply, taxonomy.orderBlocks];
  const sent = [];
  catalogue.onSale = async () => SHOP;
  messenger.reply = async (org, conv, from, text) => { sent.push(text); return messenger.addMessage(conv, from, text); };
  taxonomy.orderBlocks = async () => [];
  const { DEFAULT_ZONES } = require("../src/lib/places");
  const settings = { zones: DEFAULT_ZONES, ai: {} };
  const conv = { _id: "c3", psid: "sim_order", language: "en", markModified() {}, messages: [{ from: "customer", text: "And this one? Price?" }], lastProductIds: ["ks59"], recentProductIds: ["ks59", "bs55"],
    draft: { items: [], status: "collecting", version: 3, name: "Ahnaf", phone: "01725315443", address: "House 5, Road 3, Mirpur 10, Dhaka", district: "Dhaka" } };
  const say = async (t) => { sent.length = 0; conv.messages.push({ from: "customer", text: t }); const ok = await agent._test.orderTurn("shop", settings, conv, t, conv.draft, { orders: [], known: null }); return { ok, sent: [...sent] }; };
  try { await fn({ agent, conv, say }); } finally { [catalogue.onSale, messenger.reply, taxonomy.orderBlocks] = keep; }
}
const lines = (conv) => conv.draft.items.map((i) => `${i.name} × ${i.qty} = ${i.price * i.qty}`).sort();

test("order: \"I want both of them. 10 each.\" orders BOTH products the chat was about, each × 10, and the code adds it up (৳68,580 + delivery)", async () => {
  const { taka } = require("../src/lib/utils");
  await orderChat(async ({ agent, conv, say }) => {
    const r = await say("I want both of them. 10 each.");
    assert.equal(r.ok, true);
    assert.deepEqual(lines(conv), ["BS 55 Illuminated Cosmetic Mirror × 10 = 22860", "KS 59 Domestic Scale × 10 = 45720"]);
    const t = agent.draftTotal(conv.draft);
    assert.equal(t.subtotal, 68580);
    assert.ok(t.fee > 0);
    assert.equal(t.total, 68580 + t.fee);
    const card = r.sent.find((x) => /^🧾/u.test(x)) || "";
    assert.match(card, /KS 59 Domestic Scale: 10 × ৳4,572 = ৳45,720/);
    assert.match(card, /BS 55 Illuminated Cosmetic Mirror: 10 × ৳2,286 = ৳22,860/);
    assert.match(card, /Products \(20 pcs\): ৳68,580/);
    assert.ok(card.includes(`Total (cash on delivery): ${taka(68580 + t.fee)}`), card);
    assert.equal(conv.draft.status, "awaiting_confirm");
    assert.deepEqual([...conv.lastProductIds].sort(), ["bs55", "ks59"]);
  });
});

test("order: both named in full, \"10 each\"; per-product quantities; one quantity changes and the other line stays", async () => {
  await orderChat(async ({ conv, say }) => {
    await say("I want both the Beurer KS 59 Domestic Scale and the BS 55 Illuminated Cosmetic Mirror. 10 each.");
    assert.deepEqual(lines(conv), ["BS 55 Illuminated Cosmetic Mirror × 10 = 22860", "KS 59 Domestic Scale × 10 = 45720"], "the out-of-stock copy of KS 59 is not added");
    conv.draft = { ...conv.draft, items: [], status: "collecting" };
    await say("2 ta BS 55 ar 3 ta KS 59");
    assert.deepEqual(lines(conv), ["BS 55 Illuminated Cosmetic Mirror × 2 = 4572", "KS 59 Domestic Scale × 3 = 13716"]);
    await say("KS 59 Domestic Scale 20 ta");
    assert.deepEqual(lines(conv), ["BS 55 Illuminated Cosmetic Mirror × 2 = 4572", "KS 59 Domestic Scale × 20 = 91440"], "the other item is kept, its quantity too");
    await say("duita e lagbe 5 ta kore");
    assert.deepEqual(lines(conv), ["BS 55 Illuminated Cosmetic Mirror × 5 = 11430", "KS 59 Domestic Scale × 5 = 22860"]);
  });
});

test("order: \"both\" with only one product talked about is no guess; quantity parsing for each / kore", async () => {
  const flow = require("../src/services/orderFlow");
  await orderChat(async ({ agent, conv }) => {
    conv.recentProductIds = ["ks59"];
    assert.equal(agent._test.severalProducts(SHOP.map(flow.plain), conv, "I want both of them. 10 each.", []), null);
  });
  for (const [t, n] of [["10 each", 10], ["5 ta kore", 5], ["each 3", 3], ["প্রতিটি ১০টি", 10], ["2 ta", null]]) assert.equal(flow.eachQuantityIn(t), n, t);
  for (const t of ["I want both of them. 10 each.", "I need 3 pcs", "give me 2 pcs"]) assert.ok(flow.wantsToOrder(t), t);
  for (const t of ["I want to know the price", "I need help", "And this one? Price?"]) assert.ok(!flow.wantsToOrder(t), t);
});

test("photo: KS 59 on two listings (one out of stock): the one that can be sold is the answer, not a 3-way question", async () => {
  const IM = require("../src/services/imageMatch");
  const r = await withOcr("New Arrival DOMESTIC SCALE 4,572 TK Product Code: KS 59", (b) => IM.identify("shop", b, [...SHOP, picSol], { vision: false }));
  assert.equal(r.best?.name, "KS 59 Domestic Scale");
});

test("AI prompt: \"exceeds the available context size\" is a too-long prompt (shorter retry), never 4 failed tries", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../src/services/agent.js"), "utf8");
  const TOO_LONG = new RegExp(src.match(/const TOO_LONG = \/(.+)\/i;/)[1], "i");
  assert.ok(TOO_LONG.test("AI server: request (6439 tokens) exceeds the available context size (6144 tokens), try increasing it"));
});

test("photo: one banner after another (BS 55 → KS 59 → IH 21) is each its own product, never the one before", async () => {
  const IM = require("../src/services/imageMatch");
  const all = [...SHOP, ...NEB];
  for (const [text, name] of [["New Arrival ILLUMINATED MIRROR 2,286 TK Product Code: BS 55", "BS 55 Illuminated Cosmetic Mirror"], ["New Arrival DOMESTIC SCALE 4,572 TK Product Code: KS 59", "KS 59 Domestic Scale"], ["New Arrival Nebulizer PRICE 7,286 TK Product Code : IH 21", "IH 21 Nebulizer"]]) {
    const started = Date.now();
    const r = await withOcr(text, (b) => IM.identify("shop", b, all, { vision: false }));
    assert.equal(r.best?.name, name, text);
    assert.ok(Date.now() - started < 2000, "the match itself is quick (OCR is the slow part)");
  }
});

test("AI switched off (Ollama provider disabled): no model server is asked, the chat knows at once (no 8/30/90 s retries)", async () => {
  const { AiProvider, AiModel, PaidApiAuthorisation } = require("../src/models"), reg = require("../src/ai/registry"), providers = require("../src/ai/providers");
  const keep = [AiProvider.find, AiModel.find, providers.adapterFor, PaidApiAuthorisation.exists];
  PaidApiAuthorisation.exists = async () => null;
  let asked = 0;
  AiProvider.find = () => ({ lean: async () => [{ key: "ollama", kind: "ollama", enabled: false }, { key: "vllm", kind: "vllm", enabled: false }] });
  AiModel.find = () => ({ sort: () => ({ lean: async () => [{ _id: "m1", providerKey: "ollama", name: "qwen3:4b", capabilities: ["chat"], enabled: true, licence: { commercial: true } }] }) });
  providers.adapterFor = () => ({ health: async () => { asked++; return { ok: true, models: [] }; } });
  try {
    await reg.refresh();
    assert.equal(asked, 0, "a switched-off provider is never probed (no 127.0.0.1:11434 calls)");
    assert.equal(reg.ready("chat"), false);
    assert.equal(reg.off(), true);
    assert.equal(require("../src/lib/ai").aiOff(), true);
    // a cloud model the Super Admin authorised (Groq): the chat may use it, so the AI is not "off"
    PaidApiAuthorisation.exists = async () => ({ _id: "a1" });
    AiProvider.find = (q) => ({ lean: async () => [{ key: "ollama", kind: "ollama", enabled: false }], select: () => ({ lean: async () => (q?.paid ? [{ key: "groq" }] : []) }) });
    AiModel.find = (q) => (q?.providerKey ? { lean: async () => [{ providerKey: "groq", name: "openai/gpt-oss-120b", capabilities: ["chat", "classify"], enabled: true }] } : { sort: () => ({ lean: async () => [] }) });
    await reg.refresh();
    assert.equal(reg.ready("chat"), true);
    assert.equal(reg.off(), false);
    assert.equal(reg.ready("vision"), false);
  } finally { [AiProvider.find, AiModel.find, providers.adapterFor, PaidApiAuthorisation.exists] = keep; }
});
