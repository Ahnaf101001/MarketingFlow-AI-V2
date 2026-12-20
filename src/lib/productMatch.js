// Which of the shop's products a text is about: a customer's message or comment, a post's caption, or the words OCR read
// in a picture. Used by the chat agent, the comment engine, the photo matcher, the Page scan and the bulk import.
//
//   resolve(text, products) -> { best, candidates: [{ p, score, code }], ambiguous }
//     1. a model code ("HS30" = "HS 30" = "hs-30", "Product Code : IH 60", Bangla digits too) names a product by itself
//     2. otherwise the words of the product's name, each weighted by how rare it is in this catalogue (a brand that 300
//        products share says little), with Bangla product words read as English ("হেয়ার ড্রায়ার" -> hair dryer)
//     A word only counts as a whole word: "How much for this?" once matched "Baby Weighing Trousers (For Model …)" on "for".
//     best = one clear product; several equal ones (a post showing three nebulizers) are the candidates, never a guess.
//   productsIn(text, products) -> products named in a text (the AI writer, shared posts, ads)
//   codesOf(...texts)          -> the model codes in texts, written one way ("ih60")
const { normalizeText } = require("./places");

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const latin = (s) => String(s || "").replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));

/* ---------- model codes ---------- */
// in a product's own name: capitals with a space or dash ("KS 32", "IH-60"), or letters glued to the number in any case
// ("HS30", "hm16"); in what a customer wrote or OCR read, any case ("ih 60 er dam?")
const CODE_SPACED = /(?<![\p{L}\p{N}])([A-Z]{1,4})[- ]?(\d{2,5})([A-Za-z]?)(?![\p{L}\p{N}])/gu;
const CODE_ANY = /(?<![\p{L}\p{N}])([A-Za-z]{1,4})[- ]?(\d{2,5})([A-Za-z]?)(?![\p{L}\p{N}])/gu;
// never a code: money, sizes, units, times ("TK 500", "XL 42", "500 ml", "size 42", "pm 12")
const NOT_CODE = /^(tk|bdt|mrp|cod|off|pcs|pc|ml|mm|cm|kg|gm|g|gb|tb|mb|mah|xl|xxl|xs|am|pm|hz|kw|w|v|size|no|qty|day|days|yr|min|inch|mp|fps|db|x|ta|ti|er|dam|koto|price|only|vat|rs|usd|ft|sl|ref|ord|inv|id|pin|otp)$/i;
function codesOf(...texts) {
  const out = new Set();
  for (const t of texts) {
    const s = latin(t);
    for (const m of s.matchAll(CODE_SPACED)) if (!NOT_CODE.test(m[1])) out.add(`${m[1]}${m[2]}${m[3]}`.toLowerCase());
    for (const m of s.matchAll(/(?<![\p{L}\p{N}])([A-Za-z]{1,4})(\d{2,5})([A-Za-z]?)(?![\p{L}\p{N}])/gu)) if (!NOT_CODE.test(m[1])) out.add(`${m[1]}${m[2]}${m[3]}`.toLowerCase());
  }
  return out;
}
// what a customer or a picture says: any case ("by 40", "Ih60")
function codesInText(text) {
  const out = new Set();
  for (const m of latin(text).matchAll(CODE_ANY)) if (!NOT_CODE.test(m[1])) out.add(`${m[1]}${m[2]}${m[3]}`.toLowerCase());
  return out;
}

/* ---------- words ---------- */
// words that never tell one product from another
const STOP = new Set(("the and for with this that these those from into your our you are was were has have had will can its it's not " +
  "new set pcs piece pieces pack type model brand original made high end quality best good item items product products " +
  "price prices dam daam koto taka how much what which does do ache ase available stock please plz pls want need " +
  "ami amar apni apnar eta etar eita oita ota ki kii er r ar o te e na ta ti gula gulo " +
  "এই এটা এটার এটি ওটা কি কী কত দাম টাকা আছে আমি আমার আপনি আপনার এর ও না টা টি").split(/\s+/));
// Bangla (and Banglish) product words -> the English word shop names use
const BN_WORDS = {
  "হেয়ার": "hair", "চুল": "hair", "ড্রায়ার": "dryer", "ড্রাইয়ার": "dryer", "স্ট্রেইটনার": "straightener", "স্ট্রেটনার": "straightener",
  "নেবুলাইজার": "nebulizer", "ইনহেলার": "inhaler", "ওজন": "weight", "স্কেল": "scale", "মেশিন": "machine", "যন্ত্র": "machine",
  "প্রেশার": "pressure", "প্রেসার": "pressure", "ব্লাড": "blood", "মনিটর": "monitor", "থার্মোমিটার": "thermometer",   "ব্রেস্ট": "breast", "পাম্প": "pump", "ম্যাসাজার": "massager", "ম্যাসাজ": "massage", "কিচেন": "kitchen", "রান্নাঘর": "kitchen", "বেবি": "baby", "শিশু": "baby",
  "অক্সিমিটার": "oximeter", "গ্লুকোমিটার": "glucometer", "ডায়াবেটিস": "glucose", "স্ট্রিপ": "strip", "মাস্ক": "mask", "হিটিং": "heating", "প্যাড": "pad",
  "ইলেকট্রিক": "electric", "ট্রিমার": "trimmer", "শেভার": "shaver", "এপিলেটর": "epilator", "আয়না": "mirror", "মিরর": "mirror",
  "ফেসিয়াল": "facial", "ব্রাশ": "brush", "হিউমিডিফায়ার": "humidifier", "স্টেথোস্কোপ": "stethoscope", "হুইলচেয়ার": "wheelchair",
  "বেল্ট": "belt", "বোতল": "bottle", "ফিডার": "feeder", "ডায়াপার": "diaper", "কুশন": "cushion", "বালিশ": "pillow",
  "জামদানি": "jamdani", "শাড়ি": "saree", "শাড়ী": "saree", "পাঞ্জাবি": "panjabi", "পাঞ্জাবী": "panjabi", "কটন": "cotton", "আবায়া": "abaya", "হিজাব": "hijab",
  "বোরকা": "borka", "কুর্তি": "kurti", "জুতা": "shoes", "ব্যাগ": "bag", "ঘড়ি": "watch", "ওয়ালেট": "wallet", "ক্রিম": "cream",
  // Banglish spellings of the same words
  hear: "hair", heyar: "hair", drayer: "dryer", draiyar: "dryer", nebulaizer: "nebulizer", nebuliser: "nebulizer", prosar: "pressure", presar: "pressure",
  termometer: "thermometer", thermometar: "thermometer", wazon: "weight", ojon: "weight", oxymeter: "oximeter", glukometer: "glucometer",
};
const BN_KEYS = Object.fromEntries(Object.entries(BN_WORDS).map(([k, v]) => [k.normalize("NFC"), v]));
const BN_ENDING = new RegExp("(গুলোর|গুলো|গুলি|টার|টির|টা|টি|দের|য়ের|য়ের|ের|এর|র|ে|য়|য়)$".normalize("NFC"), "u");
// "scales" = "scale", "nebulizers" = "nebulizer" (not "glass" -> "glas")
const singular = (w) => (w.length > 4 && /[^s]s$/.test(w) && !/(ss|us|is)$/.test(w) ? w.slice(0, -1) : w);
function tokens(text) {
  const out = [];
  for (const raw of normalizeText(latin(text)).trim().split(" ")) {
    if (!raw) continue;
    const bn = BN_KEYS[raw] || BN_KEYS[raw.replace(BN_ENDING, "")];
    out.push(bn || singular(raw));
  }
  return out;
}
const significant = (w) => !STOP.has(w) && !/^\d+$/.test(w) && (w.length >= 3 || /[ঀ-৿]/.test(w));

/* ---------- the catalogue's index (made once per list of products) ---------- */
const INDEX = new WeakMap();
function indexOf(products) {
  let ix = INDEX.get(products);
  if (ix) return ix;
  const rows = products.map((p) => {
    const codes = codesOf(p.name, p.sku || "", ...(p.variants || []).map((v) => v.sku || "").filter((s) => /[A-Za-z]/.test(s)));
    const codeParts = new Set([...codes].flatMap((c) => [c, c.replace(/\d.*$/, ""), c.replace(/^[a-z]+/, "")]));
    const words = new Set([...tokens(p.name), ...tokens(p.nameBn || "")].filter((w) => significant(w) && !codeParts.has(w)));
    return { p, codes, words };
  });
  const df = new Map();
  for (const r of rows) for (const w of r.words) df.set(w, (df.get(w) || 0) + 1);
  const n = Math.max(1, rows.length);
  const idf = (w) => Math.log(1 + n / (df.get(w) || 1));
  ix = { rows, df, idf, n };
  INDEX.set(products, ix);
  return ix;
}

// -> { best, candidates: [{ p, score, code }], ambiguous }
function resolve(text, products, { max = 3 } = {}) {
  const none = { best: null, candidates: [], ambiguous: false };
  if (!text || !products?.length) return none;
  const ix = indexOf(products);
  const said = new Set(tokens(text).filter(significant));
  const codes = codesInText(text);
  const scored = [];
  for (const r of ix.rows) {
    const code = [...r.codes].some((c) => codes.has(c));
    const hit = [...r.words].filter((w) => said.has(w));
    if (!code && !hit.length) continue;
    const total = [...r.words].reduce((s, w) => s + ix.idf(w), 0) || 1;
    const got = hit.reduce((s, w) => s + ix.idf(w), 0);
    const coverage = got / total;
    // a word that few products have ("straightener", "jamdani"): a name word every other product has is not enough
    const rare = hit.some((w) => (ix.df.get(w) || 0) <= Math.max(2, ix.n * 0.15));
    const byWords = (coverage >= 0.5 && rare) || (hit.length >= 2 && coverage >= 0.6) || coverage >= 0.999;
    if (!code && !byWords) continue;
    scored.push({ p: r.p, code, hit, score: (code ? 10 : 0) + coverage * 5 + hit.length * 0.25 });
  }
  if (!scored.length) return none;
  // a model code beats any number of words: "IH 60" is the IH 60, not every nebulizer
  const pool = scored.some((x) => x.code) ? scored.filter((x) => x.code) : scored;
  pool.sort((a, b) => b.score - a.score);
  const top = pool[0], second = pool[1];
  // One clear product: the only one; with the same code, the one that is that code and little else ("IH 18 Nebulizer",
  // not "IH 18 Nebulizer Accessories"); by words only when a word the customer wrote is in its name and not in the next
  // one's ("hair dryer" fits three dryers equally: they are listed, none is picked because its name is shortest)
  const gap = second ? top.score - second.score : Infinity;
  const distinct = second && top.hit.some((w) => !second.hit.includes(w));
  const clear = !second || (top.code ? gap >= 1.5 : distinct && gap >= 1.5);
  return { best: clear ? top.p : null, candidates: pool.slice(0, max).map(({ p, score, code }) => ({ p, score, code })), ambiguous: !clear };
}

// The one product whose WHOLE name was said: "Swing Breastpump" is the "Swing Breastpump (EN NL)", not the "Swing Maxi
// Breastpump" ("Maxi" was never said); "Swing Maxi Breastpump" is the Maxi (the longer name wins). resolve() calls these
// ambiguous, and the order lost the item (20 Dec). "breast pump" = "breastpump". A product with a model code needs its
// number said too ("40 Electric Breast Pump Basic" = BY 40), so a general "breast pump" never picks the BY 15.
function exact(text, products) {
  if (!text || !products?.length) return null;
  const ix = indexOf(products), list = tokens(text), said = new Set(list);
  for (let i = 1; i < list.length; i++) said.add(list[i - 1] + list[i]);
  const full = ix.rows.filter((r) => r.words.size >= 2 && [...r.words].every((w) => said.has(w)));
  const size = (r) => [...r.words].join("").length;
  const top = full.filter((r) => full.every((o) => o === r || (size(o) < size(r) && [...o.words].every((w) => [...r.words].some((x) => x.includes(w))))));
  if (top.length !== 1) return null;
  // only a code in the NAME: a SKU ("TS-401") is the shop's own, no customer says it
  const codes = codesInText(text), own = [...codesOf(top[0].p.name)];
  return !own.length || own.some((c) => codes.has(c) || said.has(c.replace(/\D/g, ""))) ? top[0].p : null;
}

// Products named in a text (the AI writer, shared posts and ads): the clear one, else the close candidates
function productsIn(text, products, max = 5) {
  const r = resolve(text, products, { max });
  return r.best ? [r.best] : r.candidates.map((c) => c.p);
}

/* ---------- something the shop does not sell ---------- */
// Common kinds of product (English, Banglish, Bangla). Asked for and in no product name, category or description of the
// shop: the honest answer is "we don't carry it" (never an invented item).
const KINDS = ["laptop", "smartphone", "mobile phone", "tv", "television", "fridge", "refrigerator", "air conditioner", "camera", "headphone", "earphone",
  "earbuds", "smartwatch", "shoe", "shoes", "sandal", "sneaker", "saree", "shirt", "t shirt", "panjabi", "kurti", "hijab", "borka", "abaya", "handbag",
  "perfume", "lipstick", "rice", "book", "toy", "bicycle", "cycle", "helmet", "sofa", "mattress", "ceiling fan", "blender", "rice cooker", "oven",
  "microwave", "charger", "router", "printer", "keyboard", "sunglasses", "necklace", "earring", "jeans", "jacket", "watch", "wallet", "cap",
  "ল্যাপটপ", "মোবাইল", "টিভি", "ফ্রিজ", "জুতা", "শাড়ি", "শার্ট", "পাঞ্জাবি", "পারফিউম", "ঘড়ি", "বই", "খেলনা", "সাইকেল", "চাল", "লিপস্টিক", "হিজাব", "বোরকা"];
const KIND_KEYS = KINDS.map((k) => ({ k, n: normalizeText(k) }));
// -> the word asked for that the catalogue has nowhere, or null. `codes`: a model code no product has ("RH 301") counts too.
function notCarried(text, products) {
  const t = normalizeText(latin(text));
  const shop = normalizeText(products.map((p) => `${p.name} ${p.nameBn || ""} ${p.category || ""} ${p.subCategory || ""} ${p.mainCategory || ""}`).join(" "));
  const kind = KIND_KEYS.find((x) => t.includes(x.n) && !shop.includes(x.n) && !shop.includes(normalizeText(singular(x.k))));
  if (kind) return kind.k;
  const ix = indexOf(products);
  const all = new Set(ix.rows.flatMap((r) => [...r.codes]));
  const unknown = [...codesInText(text)].find((c) => !all.has(c) && /\d{2,}/.test(c) && /^[a-z]{1,3}\d/.test(c));
  return unknown ? unknown.replace(/^([a-z]+)(\d+)/, (_, a, b) => `${a.toUpperCase()} ${b}`) : null;
}

module.exports = { resolve, exact, productsIn, codesOf, codesInText, notCarried, tokens, _test: { significant, BN_KEYS } };
