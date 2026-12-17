// How many a customer asked for, read by rules (AI Intent Training Specification v3.0, Section 16: "the LLM never does
// arithmetic"). A screenshot showed the bug this file fixes: "I would like to order 10 Beurer KS 59 Domestic Scale and 15
// KS 32 Kitchen Scale." became 1 × each, because a number without "ta / pcs" was no quantity and "|| 1" filled the gap.
//
//   parseQuantity(raw, packSize)        -> the spec's reference reader for one quantity phrase ("এক ডজন" -> 12), or null
//   quantityFor(part, { strip, unit, pack }) -> { qty, invalid } for the part of a message about ONE product: the product's
//       own name and model code are taken out first ("KS 59" is never 59 pieces), then a number next to the product, a
//       number with a unit ("10ta", "১০টি", "x10", "10 of"), a number word ("দশটা", "fifteen", "a dozen"), a multiplier
//       ("dui dozen" 24, "৩ হালি" 12, "২ কার্টন" 2 × pack), or one bare number. A phone number, an amount of money, a
//       percentage or a size is never a quantity. "২.৫টা" of a piece item is invalid (ask again); of a kg item it is 2.5.
//   cartChange(text)                    -> a change to the cart already open: { op: "add" | "sub" | "set" | "double" |
//       "remove", n } ("আরও ৫টা যোগ করেন", "৩টা কমিয়ে দেন", "না না, ১০টা না ১২টা", "দুইটাই ডাবল করে দেন", "KS 59 বাদ দেন")
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const enDigits = (s) => String(s || "").replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 1-100 in Bangla, Banglish and English (Section 16 asks for the full table, not only 1-20)
const BN = ["", "এক", "দুই", "তিন", "চার", "পাঁচ", "ছয়", "সাত", "আট", "নয়", "দশ", "এগারো", "বারো", "তেরো", "চৌদ্দ", "পনেরো", "ষোলো", "সতেরো", "আঠারো", "উনিশ", "বিশ",
  "একুশ", "বাইশ", "তেইশ", "চব্বিশ", "পঁচিশ", "ছাব্বিশ", "সাতাশ", "আঠাশ", "উনত্রিশ", "ত্রিশ", "একত্রিশ", "বত্রিশ", "তেত্রিশ", "চৌত্রিশ", "পঁয়ত্রিশ", "ছত্রিশ", "সাঁইত্রিশ", "আটত্রিশ", "উনচল্লিশ", "চল্লিশ",
  "একচল্লিশ", "বিয়াল্লিশ", "তেতাল্লিশ", "চুয়াল্লিশ", "পঁয়তাল্লিশ", "ছেচল্লিশ", "সাতচল্লিশ", "আটচল্লিশ", "উনপঞ্চাশ", "পঞ্চাশ"];
const WORDS = {
  // Bangla script (with the usual other spellings)
  একটা: 1, একটি: 1, দুইটা: 2, দুটো: 2, দুইটি: 2, দুটি: 2, দুই: 2, দু: 2, নয়: 9, ষোল: 16, ষাট: 60, সত্তর: 70, আশি: 80, নব্বই: 90, একশ: 100, একশো: 100, একশত: 100,
  // Banglish
  ek: 1, ekta: 1, akta: 1, ekti: 1, dui: 2, duita: 2, duto: 2, duti: 2, tin: 3, tinta: 3, char: 4, charta: 4, pach: 5, panch: 5, pachta: 5,
  choy: 6, chhoy: 6, soy: 6, sat: 7, shat: 7, at: 8, aat: 8, noy: 9, dosh: 10, dos: 10, das: 10, egaro: 11, baro: 12, tero: 13, choddo: 14,
  ponero: 15, panero: 15, sholo: 16, solo: 16, sotero: 17, atharo: 18, unish: 19, bish: 20, pochish: 25, ponchish: 25, tirish: 30, chollish: 40,
  ponchash: 50, panchash: 50, shat_: 60, eksho: 100, ekso: 100,
  // English
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, "a hundred": 100, "one hundred": 100,
};
BN.forEach((w, i) => { if (w) WORDS[w] = i; });
for (const [w, n] of Object.entries({ twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 })) {
  ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].forEach((u, i) => { WORDS[`${w} ${u}`] = n + i + 1; WORDS[`${w}-${u}`] = n + i + 1; });
}
delete WORDS.shat_;
const WORD_LIST = Object.keys(WORDS).map((w) => w.normalize("NFC")).sort((a, b) => b.length - a.length);
const NUMBER_WORD = WORD_LIST.map(esc).join("|");
const WORD_OF = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k.normalize("NFC"), v]));

// A word ends where no letter or Bangla sign follows (\b does not know Bangla)
const END = "(?![\\p{L}\\p{M}\\p{N}])", START = "(?<![\\p{L}\\p{M}\\p{N}])";
// every count word (FIX 1, 17 Dec): "12 units of KS 32", "KS 32 12 units", "2 sets", "3 packs", "qty 12", "১২ পিস"
const UNIT = "(?:টা|টি|টো|খানা|খান|পিস|পিচ|সেট|ইউনিট|ta|ti|to|pcs|pc|pieces|piece|pis|nos|units|unit|items|item|sets|set|packs|pack|qty|quantity)";
const MULT = { "ডজন": 12, dozen: 12, dozens: 12, dojon: 12, dozon: 12, "হালি": 4, hali: 4, "জোড়া": 2, jora: 2, joda: 2, pair: 2, pairs: 2 };
const MULT_WORD = Object.keys(MULT).map((w) => esc(w.normalize("NFC"))).join("|");
const PACK_WORD = "কার্টন|কার্টুন|বক্স|carton|cartons|ctn|box|boxes|packet|packets|প্যাকেট";
const HALF = "আধা|অর্ধেক|half|adha|adhа";
const ONE_HALF = "দেড়|দেড়|der|one and a half";
const TWO_HALF = "আড়াই|আড়াই|arai|two and a half";

const NUM = `(\\d{1,5}(?:\\.\\d+)?|${NUMBER_WORD})`;
// number words that are also everyday words ("at", "sat", "tin", "char", "one", "নয়" = not): a quantity only with a unit
const AMBIGUOUS = new Set(["one", "at", "sat", "tin", "char", "das", "dos", "solo", "soy", "shat", "নয়", "নয়", "দু", "a hundred"].map((w) => w.normalize("NFC")));
const plainWord = (w) => AMBIGUOUS.has(String(w || "").toLowerCase().normalize("NFC"));
const valueOf = (s) => {
  const t = String(s || "").trim().toLowerCase().normalize("NFC").replace(/(?:টা|টি|টো|ta|ti|to)$/u, "");
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  return WORD_OF[t] ?? WORD_OF[String(s || "").trim().toLowerCase().normalize("NFC")] ?? null;
};

// The spec's reference reader (orderMath.ts parseQuantity), for one quantity phrase
function parseQuantity(raw, packSize) {
  let s = enDigits(String(raw || "")).trim().toLowerCase().normalize("NFC")
    .replace(/(টা|টি|পিস|সেট|ইউনিট)/g, " ").replace(/(?<![a-z])(ta|ti|pcs?|pis|pieces?|units?|items?|sets?|packs?|nos|qty|quantity)\b/g, " ").replace(/^of\b|\bof$/g, " ").replace(/^x\s*(?=\d)|(?<=\d)\s*x$|×/g, " ").replace(/\s+/g, " ").trim();
  // a weight: "5 kg" / "৫ কেজি" = 5, "500 gm" / "৫০০ গ্রাম" = 0.5 (kg items are priced per kg)
  const gram = s.match(/^(\d{1,5})\s*(?:গ্রাম|grams?|gm|g)$/u);
  if (gram) return Number(gram[1]) / 1000;
  s = s.replace(/\s*(?:কেজি|kgs?|kilo|কিলো)$/u, "").trim();
  let factor = 1;
  for (const [w, m] of Object.entries(MULT)) { const k = w.normalize("NFC"); if (s.includes(k)) { factor = m; s = s.replace(k, "").trim(); } }
  if (new RegExp(PACK_WORD).test(s)) { if (!packSize) return null; factor = packSize; s = s.replace(new RegExp(PACK_WORD), "").trim(); }
  s = s.replace(/^(a|an)(?:\s+|$)/, "").replace(/^এক\s*$/, "এক");
  if (new RegExp(`^(${HALF})`).test(s)) return factor * 0.5;
  if (new RegExp(`^(${ONE_HALF})`).test(s)) return factor * 1.5;
  if (new RegExp(`^(${TWO_HALF})`).test(s)) return factor * 2.5;
  const n = s === "" ? 1 : /^\d+(\.\d+)?$/.test(s) ? Number(s) : valueOf(s);
  return n === null || n === undefined ? null : n * factor;
}

// Text that holds numbers but no quantity: phone numbers, money, percentages, sizes, heights, dates and times
const NOT_QTY = [
  /(?:\+?88)?0?1[3-9](?:[\s-]?[\dX]){8}/gi, // a phone number (also masked: 01712XXXXXX)
  /(?:৳|tk\.?|taka|টাকা|bdt|rs\.?)\s*\d[\d,]*(?:\.\d+)?/gi, // ৳500, tk 500
  /\d[\d,]*(?:\.\d+)?\s*(?:k\s+)?(?:৳|tk\b|taka|টাকা|bdt|hajar|হাজার|thousand)/gi, // 500 taka, 15 hajar taka
  /\d+(?:\.\d+)?\s*%/g, // 10%
  /\d+\s*'\s*\d+\s*"?/g, // 5'6"
  /\b(?:size|saiz|সাইজ)\s*:?\s*\d{1,3}\b/gi, // size 42
  /\b\d{1,2}\s*(?:am|pm|টায়|tay|tar\b|ta\s*(?:e|y)\b)/gi, // 4 pm, ৪টায়
  /\b\d+\s*(?:din|দিন|days?|ghonta|ঘণ্টা|hours?|minutes?|min|মিনিট|mash|মাস|months?)\b/gi, // 10 din
  /\b\d+\s*(?:cm|mm|inch|ft|ml|gb|tb|mah|w|watt|v)\b/gi,
  /#\s*[a-z]?\d+/gi, // #A12 (a product code)
];
const KG = /(?:কেজি|kg|kilo|কিলো)/i, GRAM = /(?:গ্রাম|gram|gm|g)(?![a-z])/i;

// Takes the product's own words out of the part ("Beurer KS 59 Domestic Scale" -> " § ") so its digits are no quantity
function stripProduct(text, strip = []) {
  let s = ` ${text} `;
  const list = [...new Set(strip.filter((x) => x && String(x).trim().length > 1).map((x) => enDigits(String(x)).toLowerCase().normalize("NFC")))].sort((a, b) => b.length - a.length);
  for (const n of list) s = s.replace(new RegExp(`${START}${esc(n).replace(/\\?[ -]+/g, "[\\s-]*")}${END}`, "giu"), " § ");
  // any model code the list did not cover ("ks59", "KS-59", "BS 55"): letters + digits, never "x10" / "tk 500"
  // glued or with a dash in any case ("ks59", "KS-59"); with a space only in capitals ("BS 55", not "make it 20")
  const notCode = (a) => /^(x|tk|bdt|rs|pcs|pc|ta|ti|kg|gm|g|ml|qty|no|size|of|and|ar|or|r|o|e|te)$/i.test(a);
  s = s.replace(/(?<![\p{L}\p{N}])([a-z]{1,4})(?:-|)(\d{2,5})([a-z]?)(?![\p{L}\p{N}])/giu, (all, a) => (notCode(a) ? all : " § "));
  s = s.replace(/(?<![\p{L}\p{N}])([A-Z]{1,4}) (\d{2,5})([A-Za-z]?)(?![\p{L}\p{N}])/gu, (all, a) => (notCode(a) ? all : " § "));
  return s.replace(/(?:§\s*)+/g, "§ ");
}

// bare: false = only a number that says it is a quantity (a unit, "x10", "10 of", a dozen, next to a model code), never a
// lone number or a lone number word (orderFlow.quantityIn, for a whole message whose product is not known yet)
function quantityFor(part, { strip = [], unit = "piece", pack = 0, bare = true } = {}) {
  let s = stripProduct(enDigits(String(part || "")).normalize("NFC"), strip).toLowerCase();
  for (const re of NOT_QTY) s = s.replace(re, " ");
  s = s.replace(/(\d),(\d{3})(?!\d)/g, "$1$2");
  const kgItem = unit === "kg";
  const done = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return { qty: null };
    if (n <= 0) return { qty: null, invalid: "zero" };
    if (!kgItem && !Number.isInteger(n)) return { qty: null, invalid: "fraction" };
    return n > 9999 ? { qty: null, invalid: "too_many" } : { qty: n };
  };
  // weight, only for a kg item ("৫ কেজি", "আড়াই কেজি", "৫০০ গ্রাম")
  if (kgItem) {
    let m = s.match(new RegExp(`(${TWO_HALF}|${ONE_HALF}|${HALF})\\s*${KG.source}`, "iu"));
    if (m) return done(new RegExp(TWO_HALF).test(m[1]) ? 2.5 : new RegExp(ONE_HALF).test(m[1]) ? 1.5 : 0.5);
    m = s.match(new RegExp(`${NUM}\\s*${KG.source}`, "iu"));
    if (m) return done(valueOf(m[1]));
    m = s.match(new RegExp(`(\\d{1,5})\\s*${GRAM.source}`, "iu"));
    if (m) return done(Number(m[1]) / 1000);
  }
  // half / one and a half / two and a half dozen
  let m = s.match(new RegExp(`${START}(${HALF}|${ONE_HALF}|${TWO_HALF})\\s*(${MULT_WORD})${END}`, "iu"));
  if (m) return done((new RegExp(TWO_HALF).test(m[1]) ? 2.5 : new RegExp(ONE_HALF).test(m[1]) ? 1.5 : 0.5) * MULT[m[2]]);
  // "2 dozen", "dui dozen", "এক ডজন", "a dozen", "৩ হালি", "3 pair"
  m = s.match(new RegExp(`${START}(?:${NUM}|a|an)?\\s*(?:${UNIT})?\\s*(${MULT_WORD})${END}`, "iu"));
  if (m) { const n = m[1] ? valueOf(m[1]) : 1; if (n !== null) return done(n * MULT[m[2]]); }
  // "২ কার্টন" = 2 × the pack size; without a pack size the quantity is unknown (ask)
  m = s.match(new RegExp(`${START}(?:${NUM}|a|an)?\\s*(?:${PACK_WORD})${END}`, "iu"));
  if (m && pack) { const n = m[1] ? valueOf(m[1]) : 1; if (n !== null) return done(n * pack); }
  else if (m && m[1]) return { qty: null, invalid: "pack_unknown" };
  // right next to the product: "10 §", "10 of §", "10x §", "§ x10", "§ 10ta", "§ 10"
  m = s.match(new RegExp(`${START}${NUM}\\s*(?:${UNIT}${END})?\\s*(?:of\\s+(?:the\\s+)?|x\\s*|×\\s*|\\*\\s*)?§`, "iu"));
  if (m) return done(valueOf(m[1]));
  m = s.match(new RegExp(`§\\s*(?:[-:=]\\s*)?(?:x|×|\\*)?\\s*${NUM}${END}`, "iu"));
  if (m && !plainWord(m[1])) return done(valueOf(m[1]));
  // a number with a unit or a times sign anywhere in the part
  m = s.match(new RegExp(`${START}(\\d{1,5}(?:\\.\\d+)?)\\s*${UNIT}${END}`, "iu")) || s.match(/(?:^|[^\p{L}\p{N}])(?:x|×|\*)\s*(\d{1,5})(?!\d)/iu) || s.match(/(?<![\p{L}\p{N}])(\d{1,5})\s*(?:x|×|\*)(?![\p{L}\p{N}])/iu) || s.match(/\b(?:qty|quantity|পরিমাণ)\s*[:=]?\s*(\d{1,5})\b/iu) || s.match(/(?<![\p{L}\p{N}])(\d{1,5})\s+of(?![\p{L}])/iu);
  if (m && !(plainWord(m[1]) && m[1].toLowerCase() !== "one")) return done(valueOf(m[1]));
  m = s.match(new RegExp(`${START}(${NUMBER_WORD})\\s*(?:${UNIT})${END}`, "iu")) || s.match(new RegExp(`${START}(${BN.filter(Boolean).concat(["একটা", "একটি", "দুইটা", "দুটো", "দুইটি", "দুটি"]).map(esc).join("|")})(?:টা|টি)?${END}`, "iu"));
  if (m) return done(valueOf(m[1]));
  if (!bare) return { qty: null };
  // a number word on its own ("fifteen KS 32", "dosh") — English "one" only right before the product (handled above)
  m = s.match(new RegExp(`${START}(${NUMBER_WORD})${END}`, "iu"));
  if (m && !plainWord(m[1])) return done(valueOf(m[1]));
  // one bare number left (more than one: unclear, so no guess)
  const lone = [...s.matchAll(/(?<![\p{L}\p{N}.])(\d{1,5}(?:\.\d+)?)(?![\p{L}\p{N}])/gu)].map((x) => x[1]);
  if (lone.length === 1) return done(Number(lone[0]));
  return { qty: null };
}

// "kotogulo / koyekta / কয়েকটা / কিছু / অনেকগুলো": a quantity that is no number (ask how many)
const VAGUE = /কয়েকটা|কয়েকটা|কয়েকটি|কিছু|অনেকগুলো|অনেক গুলো|\b(?:koyekta|koekta|kichu|onekgula|onek gula|some|a few|several|many)\b/iu;
const vague = (text) => VAGUE.test(String(text || ""));

// A change to the cart already open
const ADD = /আরও|আরো|যোগ|add|aro|plus|extra|more/iu;
const SUB = /কমিয়ে|কমায়|কম কর|কমান|বাদ দিয়ে|minus|less|komiye|komay|kom kore|reduce|remove\s+\d/iu;
const DOUBLE = /ডাবল|দ্বিগুণ|double|dabol|dobol|twice/iu;
const REMOVE = /বাদ দেন|বাদ দিন|বাদ দাও|বাদ|ফেলে দিন|remove|delete|drop|lagbe na|লাগবে না|chai na|চাই না|bad den|bad din|baad/iu;
// "না না, ১০টা না ১২টা" / "10 না 12" / "not 10, 12" / "10 noy 12": the last number counts
const CORRECTION = new RegExp(`(?:\\d{1,5}|${NUMBER_WORD})\\s*${UNIT}?(?:\\s*(?:দেন|দিন|দাও|den|din|dao|hobe|হবে))?[\\s,.…]*(?:না|নয়|নয়|na|noy|not|no|instead of|er bodole|এর বদলে)(?:[\\s,.…]+(?:না|na|no))*[\\s,.…]+(?:বরং\\s+)?(\\d{1,5}|${NUMBER_WORD})\\s*${UNIT}?`, "iu");
const SET = /করে দেন|করে দিন|কর দেন|kore den|kore din|kore dao|make it|change (?:it )?to|set (?:it )?to|hobe|হবে/iu;
function cartChange(text, strip = []) {
  const raw = enDigits(String(text || "")).toLowerCase().normalize("NFC");
  if (!raw.trim()) return null;
  const c = raw.match(CORRECTION);
  if (c) return { op: "set", n: valueOf(c[1]) };
  if (DOUBLE.test(raw)) return { op: "double", n: 2 };
  const n = quantityFor(enDigits(String(text || "")).replace(/(?:বাদ|ডাবল)/g, " "), { strip }).qty;
  if (n && ADD.test(raw) && !/more than|more info|more details|আরও তথ্য/i.test(raw)) return { op: "add", n };
  if (n && SUB.test(raw)) return { op: "sub", n };
  if (!n && REMOVE.test(raw)) return { op: "remove", n: 0 };
  if (n && SET.test(raw)) return { op: "set", n };
  return null;
}
// What a cart line becomes after the change (never below 1: "remove" takes the line out instead)
function applyChange(qty, change) {
  if (!change) return qty;
  const q = Number(qty) || 0;
  if (change.op === "add") return q + change.n;
  if (change.op === "sub") return Math.max(0, q - change.n);
  if (change.op === "double") return q * 2;
  if (change.op === "set") return change.n;
  if (change.op === "remove") return 0;
  return q;
}

// "কেএস ৫৯" -> "KS 59": a model code written in Bangla letters (spec v3 E04)
const BN_LETTERS = { "এইচ": "H", "এক্স": "X", "এফ": "F", "এল": "L", "এম": "M", "এন": "N", "এস": "S", "কিউ": "Q", "ডব্লিউ": "W", "ডাব্লিউ": "W", "ওয়াই": "Y", "জেড": "Z", "ইউ": "U", "আই": "I", "কে": "K", "বি": "B", "সি": "C", "ডি": "D", "জি": "G", "জে": "J", "পি": "P", "টি": "T", "ভি": "V", "আর": "R", "এ": "A", "ই": "E", "ও": "O" };
const BN_LETTER = Object.keys(BN_LETTERS).sort((a, b) => b.length - a.length).map(esc).join("|");
const BN_CODE = new RegExp(`${START}((?:${BN_LETTER}){2,3})[\\s-]?([০-৯0-9]{2,4})(?![\\p{L}\\p{M}\\p{N}])`, "gu");
const banglaCodes = (text) => String(text || "").normalize("NFC").replace(BN_CODE, (all, letters, digits) => {
  const latin = letters.match(new RegExp(BN_LETTER, "gu")).map((l) => BN_LETTERS[l]).join("");
  return `${latin} ${enDigits(digits)}`;
});

module.exports = { banglaCodes, parseQuantity, quantityFor, stripProduct, cartChange, applyChange, vague, valueOf, enDigits, NUMBER_WORDS: WORD_OF };
