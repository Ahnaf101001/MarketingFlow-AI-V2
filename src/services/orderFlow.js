// The chat order, by rules (FR-COM-AR-02: prices, totals and delivery fees come from the database, never from a model).
// It answers four things for agent.js:
//   - does this message want to order ("10 ta nibo", "অর্ডার করতে চাই", "I want to buy"), and how many,
//   - the customer's details written in it (phone, district, "amar nam …", "thikana: …"),
//   - what to say next in the customer's language: which product (when none was named), the item + price + delivery
//     fees + the details still missing, or only the details still missing,
//   - never the same reply twice in a row (a chat once got "10 ta Medical Face Shield order kore dekha?" four times).
const { taka, normalizePhone, isValidPhone } = require("../lib/utils");
const { normalizeText, findDistrict, DEFAULT_ZONES } = require("../lib/places");
const { priceOf } = require("./stock");
const Q = require("../lib/quantity");

// "order korbo", "10 ta nibo", "kinte chai", "অর্ডার করতে চাই", "I want to buy", "2 ta lagbe"
const ORDER_WORDS = /\b(?:order|odr|ordar|oder|nibo|nebo|nite chai|niteci|kinbo|kinte chai|buy|purchase)\b|অর্ডার|নিব|নেব|নিতে চাই|কিনব|কিনতে চাই/i;
// "lagbe" alone is also "delivery charge koto lagbe?": an order only with a quantity ("2 ta lagbe")
const NEED_WORDS = /\blagbe\b|লাগবে/i;
// About an order that exists or how ordering works: not a new order ("amar order kothay?", "how do I order?")
const NOT_NEW_ORDER = /\b(?:my order|amar order|order (?:status|kothay|kothai|kobe|ta kothay|cancel)|track(?:ing)?|cancel|kivabe|kibhabe|how (?:to|do|can|long)|koto din|kotodin|kobe pabo|delivery time|minimum)\b|কিভাবে|কীভাবে|কবে পাব|কত দিন|আমার অর্ডার|বাতিল|ক্যানসেল/i;
// "I want / I need / I'll take / give me": an order only with a quantity or "both / all of them" ("I want both of them. 10
// each."), never alone ("I want to know the price")
const WANT_WORDS = /\bi(?:'d| would)? (?:want|need|like)\b|\bi(?:'ll| will) take\b|\b(?:give|send) me\b/i;
// "both of them", "duitai", "দুটোই", "all of them", "shobgula": every product the chat was just about
const BOTH = /\b(?:both|all of (?:them|these|those)|all (?:these|those|three|3)|duita(?:i|e)?|duitai|dutoi|duto ?i|duitoi|sob ?gula|shob ?gula|sobgulo|shobgulo)\b|দুটোই|দুইটাই|দুটিই|দুইটিই|সবগুলো|সবগুলোই|সবকটা/i;
const wantsToOrder = (t) => { const s = String(t || ""); return (ORDER_WORDS.test(s) || ((NEED_WORDS.test(s) || WANT_WORDS.test(s)) && (quantityIn(s) !== null || BOTH.test(s)))) && !NOT_NEW_ORDER.test(s); };
// "o", "aro", "also", "সাথে": one more product, not another instead
const ADDS = /\b(?:add|jog|aro|also|plus|sathe|shathe|soho|with)\b|আরও|আরো|সাথে|সহ|যোগ/i;

const enDigits = (s) => String(s || "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
const NUMBER_WORDS = Object.fromEntries(Object.entries({
  ek: 1, ekta: 1, akta: 1, one: 1, dui: 2, duita: 2, duto: 2, duti: 2, two: 2, tin: 3, tinta: 3, three: 3, char: 4, charta: 4, four: 4,
  pach: 5, pachta: 5, five: 5, একটা: 1, একটি: 1, দুইটা: 2, দুটো: 2, দুইটি: 2, দুটি: 2, তিনটা: 3, তিনটি: 3, চারটা: 4, চারটি: 4, পাঁচটা: 5, পাঁচটি: 5,
}).map(([k, v]) => [k.normalize("NFC"), v]));
// "10 ta", "১০টা", "5 pcs", "x3", "qty 2", "duita": the quantity, or null (a phone number or a house number is no quantity)
// "one" counts after a buying word ("I want one", "order one", "just one") or before a unit ("one piece", "one ta"), or alone
const ONE_BEFORE = new Set(["want", "need", "order", "buy", "take", "get", "give", "send", "add", "just", "only", "me", "lagbe", "nibo", "chai", "dao", "din"]);
const ONE_AFTER = new Set(["piece", "pieces", "pcs", "pc", "unit", "units", "item", "ta", "ti", "more", "box", "set", "pack", "packet", "lagbe", "nibo", "chai"]);
const ONE_IS_COUNT = (words, i) => words.length === 1 || ONE_BEFORE.has(words[i - 1]) || ONE_AFTER.has(words[i + 1]);
function quantityIn(text) {
  const t = enDigits(text);
  const m = t.match(/(?:^|[^\d])(\d{1,3})\s*(?:ta|ti|to|pcs?|piece|pieces|pis|units?|items?|sets?|packs?|nos|each|kore|টা|টি|পিস|সেট|খানা|করে)(?![a-z])/i) || t.match(/\b(?:qty|quantity|x)\s*:?\s*(\d{1,3})\b/i) || t.match(/\b(?:each|prottekta|prottek ?ta|protita)\s*(\d{1,3})\b/i);
  if (m) { const n = parseInt(m[1], 10); return n >= 1 && n <= 999 ? n : null; }
  const words = normalizeText(text).split(" ").filter(Boolean);
  for (const [i, w] of words.entries()) {
    const n = NUMBER_WORDS[w.normalize("NFC")];
    if (!n) continue;
    // English "one" is mostly a pronoun: "And this one?", "which one?", "the blue one" are no quantity (the model's cart
    // line for the PREVIOUS product passed as "the customer gave a quantity" and its summary card was sent)
    if (w === "one" && !ONE_IS_COUNT(words, i)) continue;
    return n;
  }
  // "x10", "10 of", "10 × KS 59", "a dozen", "৩ হালি", "দশটা", "fifteen pcs" (lib/quantity.js; never a lone number)
  const more = Q.quantityFor(text, { bare: false }).qty;
  return more && Number.isInteger(more) && more <= 9999 ? more : null;
}

// "10 each", "5 ta kore", "প্রতিটি ১০টি", "each 10": one quantity for every product in the message, or null
function eachQuantityIn(text) {
  const t = enDigits(text);
  const m = t.match(/(?:^|[^\d])(\d{1,3})\s*(?:(?:ta|ti|pcs?|pieces?|units?|টা|টি|পিস)\s*)?(?:each|of each|kore|korey|করে)(?![a-z])/i) || t.match(/\b(?:each|prottekta|prottek ?ta|protita|protiti)\s*(\d{1,3})\b/i) || t.match(/(?:প্রতিটি|প্রত্যেকটি|প্রতিটা)\s*(\d{1,3})/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return n >= 1 && n <= 999 ? n : null;
}

// The details a customer wrote: a valid phone, a district (from any place name), a labelled name or address
const PHONE = /(?:\+?88)?0?1[3-9](?:[\s-]?\d){8}/;
const STOP = /\s+(?:ami|amar|ar|and|phone|mobile|number|address|thikana|district|jela|zilla|ঠিকানা|ফোন|নম্বর|জেলা|এবং)\b.*$/i;
// Product names are taken out first: "Tangail Cotton Saree" is no district (it set the delivery zone to Tangail).
function detailsIn(text, productNames = []) {
  let raw = String(text || "");
  for (const n of [...productNames].filter((x) => x && x.trim().length > 2).sort((a, b) => b.length - a.length)) raw = raw.split(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join(" ");
  const t = enDigits(raw), out = {};
  const p = t.match(PHONE);
  if (p) { const n = normalizePhone(p[0]); if (isValidPhone(n)) out.phone = n; }
  const name = raw.match(/(?:amar nam|amar naam|amar name|my name is|name\s*[:-]|nam\s*[:-]|naam\s*[:-]|আমার নাম|নাম\s*[:-])\s*([^\n,.;:০-৯0-9]{2,40})/i);
  if (name) { const n = name[1].replace(STOP, "").replace(/\s+(?:hocche|hoche|holo|is)$/i, "").trim(); if (n.length > 1) out.name = n; }
  // "Nam Audit Tester, phone 017…, address …": a name without a colon, at the start or after a comma, only next to a valid
  // phone in the same message (so "nam ta ki?" or "product er nam bolen" is never taken as a name)
  if (!out.name && out.phone) {
    const loose = raw.match(/(?:^|[,\n;]\s*)(?:nam|naam|name|নাম)\s+([\p{L}\p{M} .'-]{2,40}?)(?=\s*(?:[,\n;]|$|\s+(?:phone|mobile|number|address|thikana|ফোন|ঠিকানা)\b))/iu);
    const n = loose?.[1]?.trim();
    if (n && n.length > 1 && !/\b(?:ki|kii|koto|ta|ti|bolen|bolun|likhe|likhun|din|diben|ki\?|কি|কী|বলুন|লিখুন)\b/iu.test(n)) out.name = n;
  }
  const addr = raw.match(/(?:address|thikana|ঠিকানা)\s*(?:holo|hocche|is)?\s*[:-]?\s*([^\n]{6,200})/i);
  if (addr) out.address = addr[1].replace(/\s+(?:phone|mobile|ফোন)\s*[:-].*$/i, "").trim();
  const district = findDistrict(raw);
  if (district) out.district = district;
  return out;
}

const CUSTOMER_FIELDS = ["name", "phone", "address", "district"];
const FIELD = {
  en: { name: "name", phone: "phone number", address: "delivery address", district: "district" },
  banglish: { name: "nam", phone: "phone number", address: "delivery thikana", district: "jela (district)" },
  bn: { name: "নাম", phone: "ফোন নম্বর", address: "ডেলিভারি ঠিকানা", district: "জেলা" },
};
const AND = { en: "and", banglish: "ar", bn: "এবং" };
const listOf = (words, lang) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} ${AND[lang]} ${words.at(-1)}`);
const lng = (lang) => (["en", "banglish", "bn"].includes(lang) ? lang : "bn");

// "Order confirm korte apnar nam, phone number, delivery thikana ar jela (district) diben please 🙏"
function askFor(missing, lang) {
  lang = lng(lang);
  // at most two details per message (Intent Spec v3 §7 slot-filling): name + phone first, then address + district
  const f = CUSTOMER_FIELDS.filter((m) => missing.includes(m)).slice(0, 2).map((m) => FIELD[lang][m]);
  if (!f.length) return "";
  return { en: `To confirm the order, please send your ${listOf(f, lang)}.`, banglish: `Order confirm korte apnar ${listOf(f, lang)} diben please 🙏`, bn: `অর্ডার কনফার্ম করতে আপনার ${listOf(f, lang)} জানাবেন 🙏` }[lang];
}

const ZONE_WORDS = { "inside dhaka": { bn: "ঢাকার ভেতরে", banglish: "Dhakar moddhe" }, "outside dhaka": { bn: "ঢাকার বাইরে", banglish: "Dhakar baire" }, "dhaka suburbs": { bn: "ঢাকার আশেপাশে", banglish: "Dhakar ashepashe" } };
const zoneName = (z, lang) => ZONE_WORDS[String(z.name).toLowerCase()]?.[lang] || z.name;
// The delivery fee: the customer's own zone once it is known, else every zone (at most 3), from the shop's settings
function feeLine(zones, lang, zone = null) {
  lang = lng(lang);
  const list = (zones?.length ? zones : DEFAULT_ZONES).slice(0, 3);
  const head = { en: "Delivery charge", banglish: "Delivery charge", bn: "ডেলিভারি চার্জ" }[lang];
  const body = zone?.name ? `${zoneName(zone, lang)} ${taka(zone.fee || 0)}` : list.map((z) => `${zoneName(z, lang)} ${taka(z.fee)}`).join(", ");
  return `${head}: ${body}${lang === "bn" ? "।" : "."}`;
}

// One line of the quote, the same in every language and every message (FIX 1/3, 17 Dec): "KS 32 Kitchen Scale: 12 × ৳1,858
// = ৳22,296". A unit price is never shown without its quantity and its subtotal (the chat said "(৳1,858 each)" for 12).
const lineName = (i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""}`;
const lineCalc = (i) => `${lineName(i)}: ${i.qty} × ${taka(i.price)} = ${taka(i.price * i.qty)}`;
function itemsText(d, lang) {
  return (d.items || []).map(lineCalc).join("\n");
}

// The first answer once the product and the quantity are known: the item, its exact price and subtotal, the delivery
// fees, and the details still missing
function startedText(d, zones, missing, lang) {
  lang = lng(lang);
  const head = { en: "Sure! ✅", banglish: "Ji, obosshoi! ✅", bn: "জি, অবশ্যই! ✅" }[lang];
  return [head, itemsText(d, lang), feeLine(zones, lang, d.zone), askFor(missing, lang)].filter(Boolean).join("\n");
}
// Details came in, some are still missing
function progressText(missing, lang, got = true) {
  lang = lng(lang);
  const thanks = got ? { en: "Thank you, got it ✅", banglish: "Dhonnobad, peyechi ✅", bn: "ধন্যবাদ, পেয়েছি ✅" }[lang] : "";
  return [thanks, askFor(missing, lang)].filter(Boolean).join(" ");
}
// The same ask said another way (the repeat guard's second wording)
function reminderText(d, missing, lang) {
  lang = lng(lang);
  const head = { en: "Your order so far:", banglish: "Apnar order ekhon porjonto:", bn: "আপনার অর্ডার এখন পর্যন্ত:" }[lang];
  const ask = { en: `Only your ${listOf(CUSTOMER_FIELDS.filter((m) => missing.includes(m)).map((m) => FIELD.en[m]), "en")} ${missing.filter((m) => CUSTOMER_FIELDS.includes(m)).length > 1 ? "are" : "is"} missing, then I'll send the summary.`, banglish: `Shudhu apnar ${listOf(CUSTOMER_FIELDS.filter((m) => missing.includes(m)).map((m) => FIELD.banglish[m]), "banglish")} pele summary pathiye dibo 😊`, bn: `শুধু আপনার ${listOf(CUSTOMER_FIELDS.filter((m) => missing.includes(m)).map((m) => FIELD.bn[m]), "bn")} পেলেই সামারি পাঠিয়ে দেব 😊` }[lang];
  return [head, itemsText(d, lang), CUSTOMER_FIELDS.some((m) => missing.includes(m)) ? ask : ""].filter(Boolean).join("\n");
}
function optionText(item, lang) {
  return { en: `Which option of ${item.name} would you like? Please choose below 👇`, banglish: `${item.name} er kon option ta niben? Niche theke bechhe nin please 👇`, bn: `${item.name}-এর কোন অপশনটি নেবেন? নিচ থেকে বেছে নিন 👇` }[lng(lang)];
}
function stockText(item, lang) {
  const left = Math.max(0, item.available ?? 0);
  return left
    ? { en: `Sorry, only ${left} of ${item.name} ${left === 1 ? "is" : "are"} in stock right now. How many would you like?`, banglish: `Dukkhito, ${item.name} ekhon shudhu ${left} ta stock e ache. Koyta niben?`, bn: `দুঃখিত, ${item.name} এখন মাত্র ${left}টি স্টকে আছে। কয়টি নেবেন?` }[lng(lang)]
    : { en: `Sorry, ${item.name} is out of stock right now. Would you like to see something else?`, banglish: `Dukkhito, ${item.name} ekhon stock e nei. Onno kichu dekhabo?`, bn: `দুঃখিত, ${item.name} এখন স্টকে নেই। অন্য কিছু দেখাব?` }[lng(lang)];
}

// A product's price as the customer reads it: one amount, or the lowest – highest of its options
function priceText(p) {
  const prices = [...new Set((p.variants || []).map((v) => priceOf(p, v)))].sort((a, b) => a - b);
  return !prices.length ? "" : prices.length > 1 ? `${taka(prices[0])} – ${taka(prices.at(-1))}` : taka(prices[0]);
}
const inStock = (p) => p.alwaysAvailable || (p.variants || []).some((v) => (v.available ?? 0) > 0);
// "Ami 10 ta product order dbo?" names no product: ask which one, with the products the chat was about first, then the
// ones in stock (at most 5), each with its exact price. No product is ever picked for the customer.
function whichProductText(products, lang, qty = null, firstIds = []) {
  lang = lng(lang);
  const first = firstIds.map(String), order = (p) => (first.includes(String(p._id)) ? first.indexOf(String(p._id)) : 99);
  const list = products.filter((p) => inStock(p) && priceText(p)).sort((a, b) => order(a) - order(b)).slice(0, 5);
  const rows = list.map((p) => `• ${p.name}: ${priceText(p)}`).join("\n");
  const n = qty ? { en: ` (${qty} pcs)`, banglish: ` ${qty} ta`, bn: ` ${qty}টি` }[lang] : "";
  if (!rows) return { en: `Sure! Which product would you like to order${n}? Please write its name.`, banglish: `Ji, obosshoi! Kon product ta${n} order korte chan? Nam ta likhe din please 😊`, bn: `জি, অবশ্যই! কোন প্রোডাক্টটি${n} অর্ডার করতে চান? নামটি লিখে দিন 😊` }[lang];
  return {
    en: `Sure! Which product would you like to order${n}?\n${rows}\nJust write the product name 😊`,
    banglish: `Ji, obosshoi! Kon product ta${n} order korte chan?\n${rows}\nProduct er nam ta likhe din please 😊`,
    bn: `জি, অবশ্যই! কোন প্রোডাক্টটি${n} অর্ডার করতে চান?\n${rows}\nপ্রোডাক্টের নামটি লিখে দিন 😊`,
  }[lang];
}

function summaryText(d, total, lang) {
  lang = lng(lang);
  const lines = (d.items || []).map((i) => `• ${lineCalc(i)}${i.fullPrice > i.price ? ` 🏷️ (${lang === "bn" ? "অফার, আগে" : "offer, was"} ${taka(i.fullPrice * i.qty)})` : ""}`);
  const who = [`👤 ${d.name}`, `📞 ${d.phone}`, `📍 ${d.address}, ${d.district}`];
  const L = {
    bn: ["🧾 অর্ডার সামারি", "পণ্যের দাম", `ডেলিভারি (${d.zone?.name || "-"})`, "মোট (ক্যাশ অন ডেলিভারি)", 'সব ঠিক থাকলে "Confirm" লিখুন বা নিচের বাটনে চাপুন।'],
    banglish: ["🧾 Order summary", "Product er dam", `Delivery (${d.zone?.name || "-"})`, "Mot (cash on delivery)", 'Sob thik thakle "Confirm" likhun ba nicher button e chapun.'],
    en: ["🧾 Order summary", "Products", `Delivery (${d.zone?.name || "-"})`, "Total (cash on delivery)", 'If everything is right, write "Confirm" or tap the button below.'],
  }[lang];
  const pcs = (d.items || []).reduce((n, i) => n + (Number(i.qty) || 0), 0);
  const count = (d.items || []).length > 1 || pcs > 1 ? ` (${{ en: `${pcs} pcs`, banglish: `${pcs} ta`, bn: `${pcs}টি` }[lang]})` : "";
  // a discount (the shop's own bulk tier or coupon) and an advance only when the quote has one (services/quoteEngine.js)
  const disc = total.discount > 0 ? `${{ en: "Discount", banglish: "Chhar", bn: "ছাড়" }[lang]}${total.coupon ? ` (${total.coupon})` : ""}: −${taka(total.discount)}` : null;
  const adv = total.advance > 0 ? `${{ en: "Advance", banglish: "Advance", bn: "অগ্রিম" }[lang]}: ${taka(total.advance)} · ${{ en: "due on delivery", banglish: "delivery te baki", bn: "ডেলিভারিতে বাকি" }[lang]}: ${taka(total.codDue)}` : null;
  // fast / urgent delivery: Standard Delivery + Fast/Urgent Surcharge = Total Delivery, line by line before Confirm
  const fee = total.surcharge > 0
    ? `${L[2]}: ${{ en: "Standard", banglish: "Standard", bn: "স্ট্যান্ডার্ড" }[lang]} ${taka(total.standardFee)} + ${{ en: "Fast/Urgent Surcharge", banglish: "Fast/Urgent charge", bn: "দ্রুত/আর্জেন্ট চার্জ" }[lang]} ${taka(total.surcharge)} = ${{ en: "Total Delivery", banglish: "Mot delivery", bn: "মোট ডেলিভারি" }[lang]} ${taka(total.fee)}`
    : `${L[2]}: ${taka(total.fee)}`;
  return [L[0], ...lines, "", `${L[1]}${count}: ${taka(total.gross ?? total.subtotal)}`, disc, fee, `${L[3]}: ${taka(total.total)}`, adv, "", ...who, "", L[4]].filter((x) => x !== null).join("\n");
}
const summaryLead = (lang) => ({ en: "Here is your order summary 👇", banglish: "Apnar order er summary niche dilam 👇", bn: "অর্ডারের সামারি নিচে দিলাম 👇" }[lng(lang)]);

// One message's language for a reply: Bangla script, Banglish or English. writtenIn() alone read "Ami 10 ta product order
// dbo?" and "amar nam …, thikana: …" as English (product, order, house, road are English words): a Bangla word written
// in English letters decides it.
const BANGLISH_MARK = /\b(?:ami|amar|amake|apni|apnar|apnara|apnader|ta|ti|gula|gulo|korte|korbo|korben|kori|chai|chan|dbo|dibo|diben|nibo|niben|nebo|nam|naam|thikana|koto|kot|ki|kii|hobe|hoy|ache|achhe|ase|lagbe|kobe|kothay|keno|bhai|vai|apu|dam|daam|dhonnobad|ji|jodi|tahole|ekta|duita)\b/i;
function languageOf(text, writtenIn) {
  const t = String(text || "");
  if (/[\u0980-\u09FF]/.test(t) && writtenIn(t) === "bn") return "bn";
  const w = writtenIn(t);
  return w === "en" && BANGLISH_MARK.test(t) ? "banglish" : w;
}

// The language of the chat for an order turn: a message that is only a phone number or an address ("House 5, Mirpur")
// says little, so the customer's last few messages decide, the newest first on a tie
function chatLanguage(conv, current, writtenIn) {
  const own = (t) => String(t || "").replace(/\(Comment on your post\)\s*/, "");
  const said = [current, ...[...(conv?.messages || [])].reverse().filter((m) => m.from === "customer").map((m) => own(m.text))]
    .filter((t) => /\p{L}{2,}.*\s+\p{L}{2,}/u.test(String(t || "").replace(/[\d০-৯+()-]/g, " "))).slice(0, 4);
  if (!said.length) return "bn";
  const langs = said.map((t) => languageOf(t, writtenIn));
  if (langs[0] === "bn") return "bn";
  const count = (l) => langs.filter((x) => x === l).length;
  return ["banglish", "en", "bn"].reduce((best, l) => (count(l) > count(best) ? l : best), langs[0]);
}

// Never the same reply twice in a row in one chat
const sameText = (a, b) => !!a && !!b && normalizeText(a).trim() === normalizeText(b).trim();
const lastAiText = (conv) => [...(conv?.messages || [])].reverse().find((m) => m.from === "ai" && !m.image)?.text || "";
const repeats = (conv, text) => sameText(lastAiText(conv), text);
const ANOTHER = { en: "Anything else I can help with? 😊", banglish: "Ar kichu jante chaile janaben 😊", bn: "আর কিছু জানতে চাইলে জানাবেন 😊" };
// The model's answer when it is the same as the last one: an order in progress asks for what is missing in other
// words; any other answer gets one friendly line more (so a customer is never sent the same text twice)
function unrepeat(conv, text, { draft = null, missing = [], lang = "bn" } = {}) {
  if (!repeats(conv, text)) return text;
  if (draft?.items?.length) {
    const r = reminderText(draft, missing, lang);
    if (!repeats(conv, r)) return r;
    return progressText(missing, lang, false) || r;
  }
  return `${text}\n${ANOTHER[lng(lang)]}`;
}

// Dropping the order being put together: "cancel", "bad din", "batil", "order ta lagbe na", "notun kore order korbo".
// "ar kichu lagbe na" (nothing else) is no cancel. A placed order is never cancelled by words: a person does that.
const CANCEL_WORDS = /\b(?:cancel|cancle|cansel|cancell?ed|batil|bad din|baad din|bad dao|baad dao|bad den|baad den|bad diye din)\b|বাতিল|ক্যান্সেল|ক্যানসেল|বাদ দিন|বাদ দাও/i;
const DONT_WANT = /\b(?:order|eta|ota|oita|eita|ta)\s+(?:lagbe na|chai na|korbo na|nibo na|nebo na)\b|\b(?:nibo na|nebo na|order korbo na)\b|অর্ডার লাগবে না|অর্ডার করব না|নেব না|নিব না/i;
const RESTART = /\b(?:notun kore|new order|start over|abar notun|onno product|onno ta|another product|forget (?:the |my |about )?(?:previous|old|earlier|last|other)(?: ones?| orders?| items?)?|forget (?:it|that|everything)|ager(?: ?ta| ?gula| ?gulo)? (?:bad|baad|batil|lagbe na))\b|নতুন করে|নতুন অর্ডার|অন্য পণ্য|আগের(?:টা|গুলো|টি)? (?:বাদ|বাতিল|লাগবে না)/i;
const NOTHING_ELSE = /\b(?:ar kichu|aro kichu|r kichu|anything else|something else|nothing else)\b|আর কিছু/i;
function cancelsDraft(text) {
  const s = String(text || "");
  if (!s.trim() || s.length > 160 || NOTHING_ELSE.test(s)) return false;
  return CANCEL_WORDS.test(s) || DONT_WANT.test(s) || RESTART.test(s);
}
// what is left of "batil, notun kore KS 25 2 ta nibo" once the cancel words are taken out ("KS 25 2 ta nibo")
const afterCancel = (text) => String(text || "").replace(new RegExp(CANCEL_WORDS.source, "gi"), " ").replace(new RegExp(RESTART.source, "gi"), " order ").replace(/\s+/g, " ").trim();
const restarts = (text) => RESTART.test(String(text || ""));

const itemsShort = (d) => (d.items || []).map((i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""} × ${i.qty}`).join(", ");
function cancelledText(d, lang, again = false) {
  lang = lng(lang);
  const what = itemsShort(d);
  const next = again ? "" : { en: " Let me know if you'd like anything else 😊", banglish: " Onno kichu lagle janaben 😊", bn: " অন্য কিছু লাগলে জানাবেন 😊" }[lang];
  return { en: `Okay, I've cancelled that order (${what}) ✅${next}`, banglish: `Thik ache, apnar order (${what}) batil korlam ✅${next}`, bn: `ঠিক আছে, আপনার অর্ডারটি (${what}) বাতিল করলাম ✅${next}` }[lang];
}
// One line about the order still open, after the answer to another question (the summary card itself is not sent again)
function pendingText(d, missing, lang) {
  lang = lng(lang);
  const what = itemsShort(d);
  if (!what) return "";
  if (d.status === "awaiting_confirm") return { en: `Your order (${what}) is still waiting for you: write "Confirm" to place it or "cancel" to drop it 🙏`, banglish: `Apnar order (${what}) ekhono confirm er opekkhay: confirm korte "Confirm" likhun, batil korte "cancel" likhun 🙏`, bn: `আপনার অর্ডার (${what}) এখনো কনফার্মের অপেক্ষায়: কনফার্ম করতে "Confirm" লিখুন, বাতিল করতে "cancel" লিখুন 🙏` }[lang];
  const ask = askFor(missing, lang);
  return [{ en: `Your order so far: ${what}.`, banglish: `Apnar order e ache: ${what}.`, bn: `আপনার অর্ডারে আছে: ${what}।` }[lang], ask].filter(Boolean).join(" ");
}
// "summary dekhan", "amar order ta dekhan", "review": the customer wants to see the summary card again
const REVIEW = /\b(?:summary|summery|review|order ta dekhan|order dekhan|order ta dekhao|show (?:me )?(?:my |the )?order)\b|সামারি|অর্ডারটা দেখান|অর্ডার দেখান/i;
const wantsReview = (text) => REVIEW.test(String(text || ""));

// Product rows as plain data with string ids (the database returns ObjectIds in some installs)
const plain = (p) => ({ ...p, _id: String(p._id), variants: (p.variants || []).map((v) => ({ ...v, _id: String(v._id) })) });


// "apu", "bhai", "sir" ... only when the customer wrote that word first (SRS tone rule: polite "apni", no guessing who
// they are). The small model sometimes adds them anyway; this takes them out of a model reply, keeping the sentence.
const ADDRESS = { apu: /apu|apa|আপু|আপা/, bhai: /bhai|vai|bhaiya|vaiya|ভাই|ভাইয়া/, sir: /sir|স্যার/, madam: /madam|maam|ma'am|ম্যাডাম/ };
const ADDRESS_WORD = /(?<![\p{L}\p{M}])(?:apu|apa|bhai|vai|bhaiya|vaiya|sir|madam|maam|ma'am|আপু|আপা|ভাইয়া|ভাই|স্যার|ম্যাডাম)(?![\p{L}\p{M}])/giu;
function politeAddress(text, conv, current = "") {
  if (!text) return text;
  const said = [current, ...(conv?.messages || []).filter((m) => m.from === "customer").map((m) => m.text)].join(" ").toLowerCase();
  const allowed = (w) => Object.values(ADDRESS).some((re) => re.test(w.toLowerCase()) && new RegExp(`(?<![\\p{L}\\p{M}])(?:${re.source})(?![\\p{L}\\p{M}])`, "iu").test(said));
  return String(text)
    .replace(new RegExp(`[ ,]*${ADDRESS_WORD.source}`, "giu"), (m) => (allowed(m.replace(/^[ ,]+/, "")) ? m : ""))
    .replace(/ +([!?.,।])/g, "$1").replace(/([!?.,।])\1+/g, "$1").replace(/^[ ,]+/gm, "").replace(/ {2,}/g, " ");
}

// "What am I ordering now?", "amar order e ki ache?", "আমি কী অর্ডার করছি?": the open order, line by line, from the draft's
// own quote (agent.draftTotal) — never the model (it answered "KS 32 Kitchen Scale (৳1,858 each)" for 12 pieces)
const ASK_CURRENT = /\bwhat (?:am i|i am|i'm) (?:ordering|buying|getting)\b|\bwhat(?:'s|s| is| are)? (?:in )?my (?:current )?(?:order|cart)\b|\bwhat (?:did|have) i (?:order(?:ed)?|add(?:ed)?)\b|\bmy (?:current )?(?:order|cart) (?:now|details|so far)\b|\bami ki(?: ki)? (?:order|nicchi|nichi|kinchi)|\bki (?:ki )?order (?:korchi|korsi|korteci|kortesi|korlam|dilam|disi)\b|\bamar (?:order|cart)(?: e| a)? ki(?: ki)? (?:ache|ase|ace)\b|আমি (?:কী|কি) (?:অর্ডার|নিচ্ছি|কিনছি)|(?:কী|কি) (?:কী |কি )?অর্ডার কর(?:ছি|লাম)|আমার (?:অর্ডারে|কার্টে) (?:কী|কি)/i;
const asksCurrentOrder = (text) => { const s = String(text || ""); return s.length <= 120 && ASK_CURRENT.test(s); };
function currentOrderText(d, total, missing, lang, zones = null) {
  lang = lng(lang);
  if (!(d.items || []).length) return { en: "You have no order open right now 🙂", banglish: "Apnar kono order ekhon khola nei 🙂", bn: "আপনার এখন কোনো অর্ডার খোলা নেই 🙂" }[lang];
  const head = { en: "You are ordering:", banglish: "Apni order korchen:", bn: "আপনি অর্ডার করছেন:" }[lang];
  const pcs = (d.items || []).reduce((n, i) => n + (Number(i.qty) || 0), 0);
  const sub = `${{ en: "Products", banglish: "Product er dam", bn: "পণ্যের দাম" }[lang]} (${{ en: `${pcs} pcs`, banglish: `${pcs} ta`, bn: `${pcs}টি` }[lang]}): ${taka(total.gross ?? total.subtotal)}`;
  const disc = total.discount > 0 ? `${{ en: "Discount", banglish: "Chhar", bn: "ছাড়" }[lang]}${total.coupon ? ` (${total.coupon})` : ""}: −${taka(total.discount)}` : null;
  const known = !!d.zone?.name;
  const fee = !known ? feeLine(zones, lang)
    : total.surcharge > 0 ? `${{ en: "Delivery", banglish: "Delivery", bn: "ডেলিভারি" }[lang]} (${d.zone.name}): ${taka(total.standardFee)} + ${taka(total.surcharge)} = ${taka(total.fee)}`
      : `${{ en: "Delivery", banglish: "Delivery", bn: "ডেলিভারি" }[lang]} (${d.zone.name}): ${taka(total.fee)}`;
  const sum = known ? `${{ en: "Total", banglish: "Mot", bn: "মোট" }[lang]}: ${taka(total.total)}` : `${{ en: "Total before delivery", banglish: "Delivery charara mot", bn: "ডেলিভারি ছাড়া মোট" }[lang]}: ${taka(total.net ?? total.subtotal)}`;
  const adv = total.advance > 0 ? `${{ en: "Advance", banglish: "Advance", bn: "অগ্রিম" }[lang]}: ${taka(total.advance)} · ${{ en: "due on delivery", banglish: "delivery te baki", bn: "ডেলিভারিতে বাকি" }[lang]}: ${taka(total.codDue)}` : null;
  const next = d.status === "awaiting_confirm" && !missing.length ? { en: 'Write "Confirm" to place it 🙏', banglish: 'Confirm korte "Confirm" likhun 🙏', bn: 'কনফার্ম করতে "Confirm" লিখুন 🙏' }[lang] : askFor(missing, lang);
  return [head, ...(d.items || []).map((i) => `• ${lineCalc(i)}`), sub, disc, fee, sum, adv, next].filter(Boolean).join("\n");
}

// PREVIOUS_ORDER_GUARD (FIX 2/4, 17 Dec): an unconfirmed order is open and the customer orders ANOTHER product without
// "add / also" or "cancel / new order". Nothing is replaced or mixed silently: they choose.
const PREVIOUS_BUTTONS = {
  en: ["↩️ Previous order", "🆕 New order", "➕ Combine both"],
  banglish: ["↩️ Ager order", "🆕 Notun order", "➕ Duita eksathe"],
  bn: ["↩️ আগের অর্ডার", "🆕 নতুন অর্ডার", "➕ দুটো একসাথে"],
};
function previousOrderText(oldItems, newItems, lang) {
  lang = lng(lang);
  const rows = (list) => list.map((i) => `• ${lineCalc(i)}`).join("\n");
  return {
    en: `You already have an unconfirmed order:\n${rows(oldItems)}\nAnd now you asked for:\n${rows(newItems)}\nShall I continue the previous order, make this a new order (the previous one is dropped), or combine both? 🙂`,
    banglish: `Apnar ekta order ekhono confirm hoyni:\n${rows(oldItems)}\nAr ekhon chaichen:\n${rows(newItems)}\nAger order ta continue korbo, eta notun order hobe (ager ta batil), naki duita eksathe korbo? 🙂`,
    bn: `আপনার একটি অর্ডার এখনো কনফার্ম হয়নি:\n${rows(oldItems)}\nআর এখন চাইছেন:\n${rows(newItems)}\nআগের অর্ডারটি চালিয়ে যাব, এটি নতুন অর্ডার হবে (আগেরটি বাতিল), নাকি দুটো একসাথে করব? 🙂`,
  }[lang];
}
// An item the customer asked for that fits several products (or none): said, never left out silently
function unclearItemText(unclear, lang) {
  lang = lng(lang);
  const rows = unclear.options.map((p, i) => `${i + 1}. ${p.name}: ${priceText(p)}`).join("\n");
  const said = `"${unclear.said}"`;
  return rows
    ? { en: `Which one do you mean by ${said}?\n${rows}\nPlease write the number or the name 😊`, banglish: `${said} bolte konta bujhiyechen?\n${rows}\nNumber ba nam ta likhe din please 😊`, bn: `${said} বলতে কোনটি বুঝিয়েছেন?\n${rows}\nনম্বর বা নামটি লিখে দিন 😊` }[lang]
    : { en: `Sorry, I couldn't find ${said} in our shop, so it is not in the order. Could you check the name?`, banglish: `Dukkhito, ${said} amader shop e khuje paini, tai order e nei. Nam ta ektu dekhe bolben?`, bn: `দুঃখিত, ${said} আমাদের শপে খুঁজে পাইনি, তাই অর্ডারে নেই। নামটি একটু দেখে বলবেন?` }[lang];
}
// The answer to that question: "new" (the old items go), "previous" (the new ones go), "combine", or null
const CHOOSE_COMBINE = /\b(?:combine|merge|together|both|all|duita|duitai|duitoi|dutoi|duto|eksathe|ek sathe|sob ?gula|shob ?gula|milie|miliye)\b|দুটো|দুইটা|দুটোই|দুইটাই|একসাথে|এক সাথে|মিলিয়ে|সবগুলো|^\s*(?:3|৩)\s*$/i;
const CHOOSE_NEW = /\b(?:new|notun|latest|this one|second|2nd)\b|নতুন|এটা|এটি|^\s*(?:2|২)\s*$/i;
// "forget / drop / cancel / batil … the previous one" is the new order; a bare "cancel" drops everything (cancelsDraft)
const DROP_WORD = /\b(?:forget|discard|drop|cancel|batil|bad|baad|replace|remove)\b|বাতিল|বাদ|ভুলে/i;
const CHOOSE_OLD = /\b(?:previous|old|older|ager|agerta|agertai|aager|first|1st|continue|keep|same)\b|আগের|আগেরটা|পুরনো|পুরোনো|প্রথম|^\s*(?:1|১)\s*$/i;
function previousChoice(text) {
  const s = String(text || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!s || s.length > 120) return null;
  if (s === PREVIOUS_BUTTONS.en[2].slice(3) || CHOOSE_COMBINE.test(s)) return "combine";
  if (CHOOSE_NEW.test(s) || (DROP_WORD.test(s) && CHOOSE_OLD.test(s))) return "new";
  if (DROP_WORD.test(s)) return null;
  if (CHOOSE_OLD.test(s)) return "previous";
  return null;
}

module.exports = { cancelsDraft, afterCancel, restarts, lineCalc, asksCurrentOrder, currentOrderText, PREVIOUS_BUTTONS, previousOrderText, previousChoice, unclearItemText, cancelledText, pendingText, wantsReview, itemsShort, politeAddress, languageOf, wantsToOrder, ADDS, BOTH, quantityIn, eachQuantityIn, detailsIn, askFor, feeLine, itemsText, startedText, progressText, reminderText, optionText, stockText, whichProductText, summaryText, summaryLead, chatLanguage, repeats, unrepeat, lastAiText, priceText, plain, CUSTOMER_FIELDS };
