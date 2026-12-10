// Product-category tree and the word-based sorting (no database, no network).   npm run test:unit
const { test } = require("node:test");
const assert = require("node:assert/strict");
const pc = require("../src/services/productCategory");
const { CATEGORIES } = require("../src/data/productCategories");
const onboarding = require("../src/data/taxonomy");

const sort = (name, category = "General", extra = {}) => pc.classify({ name, category, ...extra });

test("categories: 20 main categories, kept apart from the onboarding taxonomy", () => {
  assert.equal(CATEGORIES.length, 20);
  assert.equal(new Set(CATEGORIES.map((c) => c.name)).size, 20);
  for (const n of ["Electronics & Tech", "Fashion & Apparel", "Health & Wellness", "Gaming", "Books & Media", "Office & Stationery", "Industrial & Business (B2B)"]) assert.ok(pc.MAIN_NAMES.includes(n), n);
  const gaming = CATEGORIES.find((c) => c.name === "Gaming"), books = CATEGORIES.find((c) => c.name === "Books & Media");
  assert.deepEqual(gaming.subs, ["Consoles & Handhelds", "PC Gaming", "Video Games", "Accessories & Peripherals", "Furniture & Setup", "Gift Cards & Subscriptions"]);
  assert.deepEqual(books.subs, ["Fiction & Literature", "Non-Fiction", "Academic & Textbooks", "Comics, Manga & Graphic Novels"]);
  // formats are filters, never their own category tree
  for (const f of ["Hardcover", "Paperback", "Ebook", "Audiobook"]) assert.ok(!CATEGORIES.some((c) => c.name === f || c.subs.includes(f)), f);
  assert.ok(CATEGORIES.find((c) => c.name === "Office & Stationery").subs.includes("Library & Archival Supplies"));
  // the onboarding taxonomy (FR-ONB-03) is a different module and untouched
  assert.notEqual(onboarding, require("../src/data/productCategories"));
});

test("categories: medical price-list groups keep the sheet group as the subcategory", () => {
  const s = sort("Sheer Support Stockings 140 Den, Close Toe, Size: Large", "Sheer Support Stockings");
  assert.deepEqual([s.mainCategory, s.subCategory], ["Health & Wellness", "Sheer Support Stockings"]);
  const g = sort("GM100 Blood Glucose Monitor", "BLOOD GLUCOSE MONITOR & TEST STRIP");
  assert.deepEqual([g.mainCategory, g.subCategory], ["Health & Wellness", "Blood Glucose Monitor & Test Strip"]);
  assert.equal(sort("Latex Medical Examination Gloves", "Non Sterile Hand Gloves").mainCategory, "Health & Wellness");
  assert.equal(sort("Respirator KN 95 Face Mask", "Face Mask").subCategory, "Face Mask"); // two or more words: the sheet group stays
  assert.equal(sort("IH 18 Nebulizer", "Nebulizer").subCategory, "Nebulizers"); // one word: the tidy name
  assert.equal(sort("2\" roller Bandage", "Local Purchase").subCategory, "Bandages & Wound Care"); // a word that says nothing: the name decides
  assert.equal(sort("Dail Tharmometer", "Local Purchase").subCategory, "Thermometers");
  assert.equal(sort("Pipet Tips (100ul-1000ul)", "Lab items").mainCategory, "Industrial & Business (B2B)");
  assert.equal(sort("KS 25 Kitchen Scale", "Kitchen Scale").mainCategory, "Kitchen & Appliances");
  assert.equal(sort("LS 06 Luggage Scale", "Luggage Scale").mainCategory, "Luggage & Travel");
  assert.equal(sort("PS 240 Bathroom Scale", "Weight Measurement Scale").mainCategory, "Health & Wellness");
  assert.equal(sort("Harmony Manual Breast Pump", "Baby Care Item (Medela)").mainCategory, "Baby & Kids");
});

test("categories: abayas, Bengali names and clothes for men / women / kids", () => {
  const a = sort("নূর আবায়া", "borka");
  assert.deepEqual([a.mainCategory, a.subCategory, a.audience], ["Fashion & Apparel", "Abayas & Borkas", "Women"]);
  assert.equal(sort("জিপার রেডি হিজাব", "hijab").subCategory, "Hijabs & Scarves");
  const p = sort("Cotton Panjabi", "Men");
  assert.deepEqual([p.mainCategory, p.subCategory, p.audience], ["Fashion & Apparel", "Panjabi & Kurta", "Men"]);
  const k = pc.classify({ name: "Kids Frock", nameBn: "বাচ্চাদের ফ্রক", category: "Kids" }); // "চা" (tea) inside a Bengali word is not a word
  assert.deepEqual([k.mainCategory, k.subCategory, k.audience], ["Fashion & Apparel", "Dresses & Frocks", "Kids"]);
  assert.equal(sort("Baby Skin Cream (prescription)", "Kids").mainCategory, "Baby & Kids");
  assert.equal(sort("Queen Abaya", "borka").platform, ""); // no gaming filter on clothes
});

test("categories: Books & Media formats are filters; library supplies go to Office & Stationery", () => {
  const novel = sort("The Great Gatsby (Paperback)", "Novel");
  assert.deepEqual([novel.mainCategory, novel.subCategory, novel.format], ["Books & Media", "Fiction & Literature", "Paperback"]);
  assert.equal(sort("Dune: Hardcover edition", "Sci-Fi").format, "Hardcover");
  assert.equal(sort("Atomic Habits audiobook", "Self-help").format, "Audiobook");
  assert.equal(sort("The Art of War", "Military Strategy").subCategory, "Non-Fiction");
  assert.equal(sort("Naruto Vol. 1", "Fantasy").subCategory, "Comics, Manga & Graphic Novels"); // the title is more specific than the genre
  assert.equal(sort("HSC Physics 1st Paper", "Textbook").subCategory, "Academic & Textbooks");
  for (const [name, cat] of [["Metal Bookends (pair)", "General"], ["Clear Book Covers 10 pcs", "Books"], ["LED Reading Light clip-on", "Library"], ["Library Spine Labels A4", "Stationery"], ["Steel Book Shelf 5 tier", "Others"]]) {
    const r = sort(name, cat);
    assert.deepEqual([r.mainCategory, r.subCategory, r.format], ["Office & Stationery", "Library & Archival Supplies", ""], name);
  }
});

test("categories: Gaming is platform first, with fixed subcategories", () => {
  const ps = sort("PS5 Slim Console 1TB", "Consoles");
  assert.deepEqual([ps.mainCategory, ps.subCategory, ps.platform], ["Gaming", "Consoles & Handhelds", "PlayStation"]);
  assert.deepEqual(Object.values(sort("Xbox Game Pass Ultimate 3 months", "Gift cards")).slice(0, 3), ["Gaming", "Gift Cards & Subscriptions", ""]);
  assert.equal(sort("Xbox Game Pass Ultimate 3 months", "Gift cards").platform, "Xbox");
  assert.deepEqual([sort("DualSense Wireless Controller", "Accessories").subCategory, sort("DualSense Wireless Controller", "Accessories").platform], ["Accessories & Peripherals", "PlayStation"]);
  assert.equal(sort("Nintendo Switch OLED", "General").platform, "Nintendo");
  assert.equal(sort("Logitech G502 Gaming Mouse", "PC").platform, "PC");
  assert.equal(sort("Ergonomic Gaming Chair", "Furniture").subCategory, "Furniture & Setup");
  assert.equal(sort("RTX 4060 Graphics Card", "Components").subCategory, "PC Gaming");
  assert.equal(sort("Elden Ring PS5 game disc", "Action").subCategory, "Video Games");
  assert.equal(sort("Wireless Mouse", "Computer").mainCategory, "Electronics & Tech"); // a normal mouse is not gaming gear
});

test("categories: a workspace's own main category fills the gaps; a person's choice is cleaned", () => {
  const shop = [{ name: "Cotton Panjabi", category: "Men" }, { name: "Jamdani Saree", category: "Women" }, { name: "Eid Special", category: "Festive" }];
  const r = pc.classifyMany(shop);
  assert.equal(r[2].mainCategory, "Fashion & Apparel");
  assert.equal(r[2].subCategory, "Festive");
  assert.equal(pc.classifyMany([{ name: "Kane Castaneda", category: "Voluptatem" }])[0].mainCategory, ""); // nothing to go on: not sorted
  assert.deepEqual(pc.fromInput({ mainCategory: "gaming", subCategory: "Novels", platform: "xbox", format: "Paperback" }), { mainCategory: "Gaming", subCategory: "Consoles & Handhelds", platform: "Xbox", format: "", audience: "" });
  assert.deepEqual(pc.fromInput({ mainCategory: "Books & Media", subCategory: "Non-Fiction", format: "ebook" }), { mainCategory: "Books & Media", subCategory: "Non-Fiction", format: "Ebook", platform: "", audience: "" });
  assert.equal(pc.fromInput({ mainCategory: "Not a category" }).mainCategory, "");
  assert.deepEqual(pc.fromInput({}), {});
  assert.equal(pc.tree().categories.length, 20);
});
