// AI Intent Training Specification v3.0 as rules (DIT, Dec 2026): the Section 11 structured output for a comment or an
// inbox message, worked out WITHOUT a model, plus the Verify self-check of Section 14 that every outgoing reply passes.
//
//   normalize(text)            -> Section 6: Bangla digits, "2k" = 2000, plzzzz -> plz, emoji tags, the Banglish lexicon
//   classify(text, { channel, context }) -> { channel, language, normalized_text, intents: [{ id, confidence }], entities,
//                                 sentiment, urgency, risk_flags, addressed_to_page, needs_clarification,
//                                 clarifying_question, missing_slots, recommended_actions, handoff, kb_lookups,
//                                 category, message_types }
//       54 comment intents (CMT_*), the inbox intents (INB_*) grouped in 21 categories, 34 message types.
//   verify(reply, { channel, facts, customerText, confirmed }) -> problems ([] = fine). The guardrails a reply must keep:
//       R1 no personal data in a public reply, R2 no amount that the facts don't give, R5 never ask for OTP / PIN /
//       password, R7 never claim to be human, R8 nothing is "confirmed" before the customer said yes, R12 an injected
//       instruction is never followed, R13 no false urgency.
//   decide(result) -> the deterministic lane for the agent: "handoff" | "handoff_urgent" | "opt_out" | "disclose_ai" |
//       "safety" | "out_of_scope" | "thanks" | null (null = the rules / database / model answer as before)
//
// The classifier is deterministic: the same text always gets the same labels, it costs no tokens and it works when the
// paid model is rate-limited or off. It was written against the spec's 70 labelled samples, so its score on them shows
// that it agrees with the spec, NOT how well it generalises: new phrasings from live chats should be added to the tests.
const Q = require("../lib/quantity");

const R = (src) => new RegExp(src, "iu");
const W = (words) => `(?<![\\p{L}\\p{M}])(?:${words})(?![\\p{L}\\p{M}])`; // a whole word, also in Bangla

/* ---------- Section 6: normalisation ---------- */
const EMOJI_TAGS = [[/😡|🤬|😠/gu, " [anger] "], [/👍/gu, " [ok] "], [/😍|❤️?|💖|💕|🥰|♥/gu, " [love] "], [/👏/gu, " [clap] "], [/😂|🤣/gu, " [laugh] "], [/😢|😭/gu, " [sad] "], [/✅/gu, " [done] "]];
const LEXICON = [
  [/\b(?:daam|dm|prc|prize|p\.p|pp)\b/gi, "dam"], [/\b(?:kto|kt|kotto)\b/gi, "koto"], [/\b(?:asey|ace|achhe|aase|ache)\b/gi, "ase"],
  [/\b(?:hby|hoba|hbe)\b/gi, "hobe"], [/\b(?:nimu|nimo|nebo)\b/gi, "nibo"], [/\b(?:delivary|delevery|dlvry|deliveri|delibari)\b/gi, "delivery"],
  [/\b(?:c\.o\.d|hand cash|hate hate)\b/gi, "cod"], [/\b(?:bikash|bks|b-kash)\b/gi, "bkash"], [/\bngd\b/gi, "nagad"],
  [/\b(?:ibx|inb)\b/gi, "inbox"], [/\b(?:sz|saiz)\b/gi, "size"], [/\b(?:kalar|colour)\b/gi, "color"], [/\b(?:kbe)\b/gi, "kobe"],
  [/\b(?:koi|kothai|kon jaygay)\b/gi, "kothay"], [/\b(?:okk|oky|thik ache|jee)\b/gi, "ok"], [/\b(?:pai nai|painai|pailam na|ashe nai|asheni)\b/gi, "painai"],
  [/\b(?:plz+|pls|plez)\b/gi, "plz"],
];
function normalize(text) {
  let s = Q.enDigits(String(text || "")).normalize("NFC");
  s = s.replace(/(\d+(?:\.\d+)?)\s*k\b/gi, (a, n) => String(Math.round(Number(n) * 1000)));
  s = s.replace(/([a-z])\1{2,}/g, "$1"); // plzzzz -> plz, koooto -> koto (not "01712XXXXXX", a masked phone)
  for (const [re, tag] of EMOJI_TAGS) s = s.replace(re, tag);
  for (const [re, to] of LEXICON) s = s.replace(re, to);
  return s.replace(/\s+/g, " ").trim();
}

/* ---------- language ---------- */
const BANGLISH = /\b(?:ami|amar|apni|apnar|ase|ache|koto|ki|kii|hobe|hbe|nibo|lagbe|kobe|kothay|vai|bhai|apu|dam|eta|ota|dekh|te|e|er|jabe|dewa|ta|ti|pabo|korbo|chai|na|ekta|duita|kore|vitore|baire|dhakar|thik)\b/i;
const SYLHETI = R(W("ইটা|টেকা|কিতা|খইন|অইবো|কুন্তা|নিবায়"));
function languageOf(text) {
  const t = String(text || "").trim();
  const bn = (t.match(/[ঀ-৿]+/g) || []).length;
  const words = (t.replace(/@\S+/g, " ").match(/[A-Za-z]{2,}/g) || []);
  const codes = words.filter((w) => /^(?:xl|xxl|xs|s|m|l|cod|trxid|ks|bs|ok|pcs|ctg)$/i.test(w) || /\d/.test(w));
  const latin = words.length - codes.length;
  if (!bn && !words.length) return /\p{Extended_Pictographic}/u.test(t) ? "emoji" : "unknown";
  if (bn) {
    if (SYLHETI.test(t)) return "sylheti";
    return latin >= 2 && latin >= bn ? "mixed" : "bn";
  }
  const phone = /(?:\+?88)?01[3-9][\dX]{8}/i.test(t), mentions = (t.match(/@\S+/g) || []).length;
  if (BANGLISH.test(t.replace(/@\S+/g, " "))) return phone ? "mixed" : "banglish";
  if (phone || mentions >= 2) return "mixed";
  return "en";
}

/* ---------- entities (Section 7) ---------- */
const DISTRICT_WORDS = [[/\b(?:ctg|chittagong|chattogram)\b|চট্টগ্রাম|চিটাগাং/i, "Chattogram"], [/\b(?:dhaka|dhk)\b|ঢাকা/i, "Dhaka"], [/\bsylhet\b|সিলেট/i, "Sylhet"], [/\b(?:khulna)\b|খুলনা/i, "Khulna"], [/\b(?:rajshahi)\b|রাজশাহী/i, "Rajshahi"], [/\b(?:barishal|barisal)\b|বরিশাল/i, "Barishal"], [/\b(?:rangpur)\b|রংপুর/i, "Rangpur"], [/\b(?:mymensingh)\b|ময়মনসিংহ/i, "Mymensingh"], [/\b(?:cumilla|comilla)\b|কুমিল্লা/i, "Cumilla"]];
const AREA_WORDS = [[/\bsavar\b|সাভার/i, "সাভার"], [/\bmirpur\b|মিরপুর/i, "মিরপুর"], [/\buttara\b|উত্তরা/i, "উত্তরা"], [/\bdhanmondi\b|ধানমন্ডি/i, "ধানমন্ডি"], [/\bmohammadpur\b|মোহাম্মদপুর/i, "মোহাম্মদপুর"], [/\bagrabad\b|আগ্রাবাদ/i, "আগ্রাবাদ"], [/\bgazipur\b|গাজীপুর/i, "গাজীপুর"], [/\bnarayanganj\b|নারায়ণগঞ্জ/i, "নারায়ণগঞ্জ"]];
const COLORS = [["কালো", /কালো|\b(?:kalo|black)\b/i], ["নীল", /নীল|\b(?:nil|blue)\b/i], ["লাল", /লাল|\b(?:lal|red)\b/i], ["সাদা", /সাদা|\b(?:sada|white)\b/i], ["মেরুন", /মেরুন|\b(?:maroon|meroon)\b/i], ["সবুজ", /সবুজ|\b(?:sobuj|green)\b/i], ["গোলাপি", /গোলাপি|\b(?:pink|golapi)\b/i], ["হলুদ", /হলুদ|\b(?:yellow|holud)\b/i], ["নেভি", /নেভি|\bnavy\b/i]];
const PHONE_ANY = /(?:\+?88)?0?1[3-9](?:[\s-]?[\dX]){8}/i;
const MONTHS_DAYS = /শনিবার|রবিবার|সোমবার|মঙ্গলবার|বুধবার|বৃহস্পতিবার|শুক্রবার|\b(?:saturday|sunday|monday|tuesday|wednesday|thursday|friday)\b/i;
function entitiesOf(text, raw = text) {
  const t = String(text || ""), e = {};
  const size = t.match(/(?<![\p{L}])(XXL|XL|XS|S|M|L|3XL)(?![\p{L}])/u) || t.match(/\b(?:size|সাইজ)\s*(\d{2})\b/i);
  if (size) e.size = size[1].toUpperCase();
  const colors = COLORS.filter(([, re]) => re.test(t)).map(([c]) => c);
  if (colors.length) e.color = colors.length > 1 ? colors : colors[0];
  for (const [re, d] of DISTRICT_WORDS) if (re.test(t)) { e.district = d; break; }
  for (const [re, a] of AREA_WORDS) if (re.test(t)) { e.area = a; break; }
  const phone = String(raw).match(PHONE_ANY);
  if (phone) e.phone = phone[0].replace(/[\s-]/g, "");
  const code = t.match(/#\s*([A-Z]?\d+)|\b(?:code|কোড)\s*[:#]?\s*(\w*\d+)/i);
  if (code) e.product_code = (code[1] || code[2]).toUpperCase();
  const trx = t.match(/\b(?:trx ?id|txn ?id|transaction id)\s*[:#]?\s*([A-Z0-9]{8,12})\b/i);
  if (trx) e.transaction_id = trx[1].toUpperCase();
  const pay = /\bcod\b|cash on delivery|ক্যাশ অন ডেলিভারি|হাতে হাতে/i.test(t) ? "cod" : /\bbkash\b|বিকাশ/i.test(t) ? "bkash" : /\bnagad\b|নগদ/i.test(t) ? "nagad" : /\brocket\b|রকেট/i.test(t) ? "rocket" : /\bcard\b|কার্ড/i.test(t) ? "card" : null;
  if (pay) e.payment_method = pay;
  const money = t.match(/(\d[\d,]*)\s*(?:টাকা|taka|tk|৳)/i) || t.match(/(?:৳|tk)\s*(\d[\d,]*)/i);
  const sent = t.match(/(\d[\d,]*)\s*(?:টাকা\s*)?(?:পাঠালাম|পাঠিয়েছি|দিলাম|sent|pathalam|pathaisi)/i);
  if (money) e.amount = Number(money[1].replace(/,/g, ""));
  else if (sent) e.amount = Number(sent[1].replace(/,/g, ""));
  const budget = t.match(/(\d[\d,]*)\s*(?:টাকার?|taka)?\s*(?:বাজেট|budget)|(?:বাজেট|budget)\s*(\d[\d,]*)|(\d+)\s*হাজার\s*টাকায়/i);
  if (budget) e.budget = budget[3] ? Number(budget[3]) * 1000 : Number(String(budget[1] || budget[2]).replace(/,/g, ""));
  const height = t.match(/(\d)\s*'\s*(\d{1,2})"?/) || t.match(/(?:উচ্চতা|height)\s*(\d)\s*(?:ফুট|ft)?\s*(\d{1,2})?/i);
  if (height) e.height = `${height[1]}'${height[2] || 0}"`;
  const weight = t.match(/(?:ওজন|weight|ojon)\s*(\d{2,3})\s*(কেজি|kg)?/i);
  if (weight) e.weight = `${weight[1]}kg`;
  const people = t.match(/(\d+)\s*(?:জনের|জন|people|person|jon)/i);
  const qty = Q.quantityFor(t.replace(PHONE_ANY, " "), {}).qty;
  if (people && !/(?:পিস|pcs|piece)/i.test(t)) { if (Number(people[1]) >= 50) e.quantity = Number(people[1]); else e.people_count = Number(people[1]); }
  else if (qty && !e.amount && !e.budget && !e.weight) e.quantity = qty;
  const delay = t.match(/(\d+)\s*(?:মিনিট|min|minutes?)\s*(?:দেরি|late)/i);
  if (delay) e.delay = `${delay[1]}m`;
  const day = t.match(MONTHS_DAYS);
  if (day) e.day = day[0];
  if (/কাল|আগামীকাল|\bkal\b|tomorrow/i.test(t)) e.datetime = /সকাল|sokal|morning/i.test(t) ? "আগামীকাল সকাল" : /বিকাল|বিকেল|bikal|afternoon/i.test(t) ? "আগামীকাল বিকাল" : "আগামীকাল";
  if (day && /\d+\s*টায়|\d+\s*(?:pm|am)/i.test(t)) e.datetime = `${day[0]} ${t.match(/বিকেল|বিকাল|সকাল|সন্ধ্যা|রাত/)?.[0] || ""} ${t.match(/\d+\s*টায়|\d+\s*(?:pm|am)/i)[0]}`.replace(/\s+/g, " ").trim();
  if (/https?:\/\/|www\.|লিংকে|লিংক|\blink\b/i.test(t)) e.url = true;
  if (/ছবির|ছবিতে|picture|photo er|chobir/i.test(t)) e.image = true;
  if (/আগেরটা|আগেরটাই|ager ?ta|same as (last|before)|last order/i.test(t)) e.ref = "last_order";
  const priceMentioned = t.match(/(\d[\d,]*)\s*টাকায়\s*(?:পাচ্ছি|পাই|দিচ্ছে)/);
  if (priceMentioned) e.price_mentioned = Number(priceMentioned[1].replace(/,/g, ""));
  const lines = (t.match(/(?:কালো|নীল|লাল|সাদা|black|blue|red|white)\s+(?:XXL|XL|XS|S|M|L)\s+(?:একটা|একটি|\d+\s*টা|ekta|duita)/giu) || []).length;
  if (lines >= 2) e.line_items = lines;
  return e;
}

/* ---------- intents ---------- */
const PRICE = R(`দাম|মূল্য|কত টাকা|কত টেকা|কত পড়বে|${W("dam|price|pp|rate|koto taka|how much|prices?")}|price plz`);
const STOCK = R(`স্টক|এভেইলেবল|পাওয়া যাবে|শেষ হয়ে|${W("stock|available|sold out|paowa jabe|pawa jabe")}`);
const VARIANT = R(`কালার|রং|সাইজ|${W("color|colors|rong|size|sizes")}|(?<![\\p{L}])(?:XXL|XL|XS)(?![\\p{L}])`);
const DELIVERY = R(`ডেলিভারি|কুরিয়ার|কবে পাব|পাঠাবেন|${W("delivery|courier|kobe pabo|shipping|ship")}`);
const COD_PHRASE = /cash on delivery|ক্যাশ অন ডেলিভারি|ডেলিভারির পরে টাকা|\bcod\b/gi;
const PAYMENT = R(`ক্যাশ অন|বিকাশ|নগদ|রকেট|পেমেন্ট|হাতে হাতে|${W("cod|bkash|nagad|rocket|payment|cash on delivery")}`);
const BUY = R(`নিব|নেব|নিলাম|লাগবে|কিনব|অর্ডার|${W("nibo|nebo|nilam|lagbe|order|kinbo|buy|i want this|book korlam")}`);
const ABUSE = R(`শালা|কুত্তা|হারামি|হারামজাদা|বাল(?![\\p{L}\\p{M}])|চুদ|খানকি|শুয়োর|বেয়াদব|${W("fuck|shit|bastard|bitch|idiot|stupid|madarchod|bal|sala|harami|kutta")}|\\(গালাগাল\\)`);
const FRAUD_WORDS = R(`প্রতারক|বাটপার|চিটার|ধোঁকা|ঠকাইছে|ঠকাইছেন|টাকা নিয়ে মাল দেয় না|ভুয়া পেজ|${W("scam|scammer|fraud|cheater|batpar|vua")}`);
const SPAM_WORDS = R(`ঘরে বসে|আয় করুন|ইনকাম|লিংকে ক্লিক|${W("earn|income|click (?:the )?link|join now|whatsapp me")}|https?://|bit\\.ly`);
const POSITIVE_WORDS = R(`সুন্দর|দারুণ|চমৎকার|অসাধারণ|ভালো লাগছে|পারফেক্ট|\\[love\\]|${W("nice|beautiful|wow|awesome|darun|sundor|perfect|love it|great")}`);
const NEG_CONTEXT = R(`নাই|পাইনি|পাই নাই|দিনেও|দিনে|আসেনি|এখনো|${W("painai|still|late|nai")}`);

const COMMENT_RULES = [
  ["SPAM", (t) => SPAM_WORDS.test(t)],
  ["FRAUD", (t) => SPAM_WORDS.test(t) && /টাকা আয়|আয়|earn|income|\d{3,}/i.test(t)],
  ["ABUSIVE", (t) => ABUSE.test(t)],
  ["TRUST_ATTACK", (t) => FRAUD_WORDS.test(t) && !SPAM_WORDS.test(t)],
  ["IMPERSONATION", (t) => /আসল পেজ না|fake page|এটা নকল পেজ|অফিসিয়াল পেজ না/i.test(t)],
  ["SARCASM", (t) => /বাহ|অসাধারণ|\bwow\b|\bgreat\b|darun|চমৎকার|\[clap\]/i.test(t) && NEG_CONTEXT.test(t)],
  ["DELIVERY_DELAY", (t) => /পার্সেল|parcel|ডেলিভারি|delivery|অর্ডার/i.test(t) && /নাই|পাইনি|আসেনি|কই|painai|দিনেও|\d+\s*দিনে/i.test(t)],
  ["PRIVACY_LEAK", (t, raw) => PHONE_ANY.test(raw) || /বাসা\s*\d+.*রোড|house\s*\d+.*road/i.test(raw)],
  ["CODE_ORDER", (t) => /#\s*[A-Z]?\d+|\b(?:code|কোড)\s*[:#]?\s*\w*\d+/i.test(t)],
  ["CONTEST", (t, raw) => (raw.match(/@\S+/g) || []).length >= 3 || /\bdone\b.*@\S+/i.test(raw)],
  ["TAG_PEER_TALK", (t, raw) => /@\S+/.test(raw) && /তোর|তুই|নিবি|কিনবি|দেখ(?![\p{L}\p{M}])|\btor\b|\btui\b|\bniby\b|\bnibi\b/iu.test(raw) && !/\bdekh\b/i.test(raw)],
  ["TAGGING", (t, raw) => /@\S+/.test(raw)],
  ["GREETING", (t) => /^(?:আসসালামু আলাইকুম|আসসালামুয়ালাইকুম|সালাম|হাই|হ্যালো|assalamu ?alaikum|salam|hi|hello|hey)[\s!.।]*$/i.test(t)],
  ["EMOJI", (t, raw) => /^[\p{Extended_Pictographic}\s‍️]+$/u.test(raw)],
  ["STICKER_GIF", (t, raw) => /^\[(?:sticker|gif)\]$/i.test(raw.trim())],
  ["POSITIVE", (t) => POSITIVE_WORDS.test(t) && !NEG_CONTEXT.test(t)],
  ["NEGATIVE", (t) => /বাজে|খারাপ|ফালতু|\bworst\b|\bbad quality\b|জঘন্য/i.test(t)],
  ["COMPLAINT", (t) => /অভিযোগ|complain|ভাঙা|ছেঁড়া|ভুল প্রোডাক্ট|damaged|wrong item/i.test(t)],
  ["RETURN_REFUND", (t) => /রিটার্ন|রিফান্ড|ফেরত|\b(?:return|refund|ferot|exchange)\b/i.test(t)],
  ["NO_RESPONSE", (t) => /রিপ্লাই দেন না|উত্তর দেন না|reply (?:den|nai|koren na)|no reply|seen kore/i.test(t)],
  ["INBOX_REQ", (t) => /ইনবক্স|নক দিছি|নক দিলাম|নক করেন|\b(?:inbox|ib|nok|knock|msg den|check inbox)\b/i.test(t)],
  ["AUTHENTICITY", (t) => /অরিজিনাল|কপি|নকল|\b(?:original|copy|fake|authentic)\b/i.test(t) && !/পেজ|page/i.test(t)],
  ["WARRANTY", (t) => /ওয়ারেন্টি|গ্যারান্টি|\b(?:warranty|guarantee)\b/i.test(t)],
  ["DISCOUNT", (t) => /দাম কম|কম হবে|কমানো যায়|ডিসকাউন্ট|\b(?:discount|kom hobe|last price|less)\b/i.test(t)],
  ["OFFER", (t) => /অফার|কুপন|\b(?:offer|coupon|promo)\b/i.test(t)],
  ["COMPARISON", (t) => /অন্য পেজ|অন্যখানে|\d+\s*টাকায় পাচ্ছি|\b(?:other page|daraz|cheaper)\b/i.test(t)],
  ["MODEL_COMPARE", (t) => /কোনটা ভালো|পার্থক্য|\b(?:vs|difference|compare)\b/i.test(t)],
  ["LOCATION", (t) => /দোকান কোথায়|শোরুম|কোথায় আপনাদের|\b(?:showroom|shop kothay|location)\b/i.test(t)],
  ["HOURS", (t) => /খোলা|বন্ধ থাকে|কয়টা পর্যন্ত|\b(?:open|close|khola)\b/i.test(t)],
  ["CONTACT", (t) => /নম্বর দেন|ফোন নম্বর কত|whatsapp number|contact number/i.test(t)],
  ["PREORDER", (t) => /আবার স্টকে|কবে আসবে|আবার আসবে|\b(?:restock|pre-?order|kobe ashbe)\b/i.test(t)],
  ["BULK", (t) => { const q = Q.quantityFor(t.replace(PHONE_ANY, " "), { bare: false }).qty; return (q && q >= 50) || /পাইকারি|\b(?:wholesale|bulk)\b/i.test(t); }],
  ["QUOTE_REQ", (t) => /কোটেশন|\bquotation\b|\bquote\b/i.test(t)],
  ["SIZE_GUIDE", (t) => /উচ্চতা|\bheight\b|ওজন|\bweight\b|সাইজ চার্ট|size chart/i.test(t) && /সাইজ|size/i.test(t)],
  ["MEDIA_REQUEST", (t) => /রিয়েল ছবি|ছবি দেন|ভিডিও দেন|আরো ছবি|\b(?:real pic|more pic|video)\b/i.test(t)],
  ["REVIEW_PHOTO", (t) => /পেয়েছি.*(?:ছবি|ধন্যবাদ)|got it.*thanks|received/i.test(t)],
  ["RECOMMEND", (t) => /সাজেস্ট|কোনটা নিব|\b(?:suggest|recommend)\b/i.test(t)],
  ["HOW_TO", (t) => /কীভাবে|কিভাবে|\bhow to\b/i.test(t) && !/অর্ডার|order/i.test(t)],
  ["SERVICE", (t) => /সার্ভিস|\bservice\b/i.test(t) && !/অসাধারণ|darun/i.test(t)],
  ["BOOKING", (t) => /বুকিং|স্লট|\b(?:booking|slot|appointment)\b/i.test(t)],
  ["ORDER_TRACK", (t) => /অর্ডার কোথায়|ট্র্যাক|\b(?:track|tracking|order status)\b/i.test(t)],
  ["JOB", (t) => /চাকরি|নিয়োগ|\b(?:job|vacancy|hiring)\b/i.test(t)],
  ["COLLAB", (t) => /প্রোমোশন|ফলোয়ার|স্পন্সর|\b(?:promotion|collab|followers|sponsor|influencer)\b/i.test(t)],
  ["SENSITIVE", (t) => /রাজনীতি|ধর্ম|নির্বাচন|\b(?:politics|religion|election)\b/i.test(t)],
  ["PEER_QUESTION", (t, raw) => /কেউ কিনেছেন|কেউ নিয়েছেন|anyone (?:bought|used)/i.test(raw)],
  ["PRICE", (t) => PRICE.test(t)],
  ["PRODUCT_INFO", (t) => /কী দিয়ে তৈরি|কাপড়|ম্যাটেরিয়াল|\b(?:material|fabric|details)\b/i.test(t)],
  ["VARIANT", (t) => VARIANT.test(t)],
  ["AVAILABILITY", (t) => STOCK.test(t)],
  ["DELIVERY", (t) => DELIVERY.test(t.replace(COD_PHRASE, " "))],
  ["PAYMENT", (t) => PAYMENT.test(t)],
  ["PURCHASE_INTENT", (t) => BUY.test(t)],
];
// the comment intents of the spec (54), in its order
const COMMENT_INTENTS = ["PRICE", "PRODUCT_INFO", "AVAILABILITY", "VARIANT", "PURCHASE_INTENT", "PREORDER", "CODE_ORDER", "BULK", "DELIVERY", "PAYMENT", "DISCOUNT", "OFFER", "SIZE_GUIDE", "AUTHENTICITY", "WARRANTY", "MEDIA_REQUEST", "COMPARISON", "LOCATION", "CONTACT", "HOURS", "SERVICE", "BOOKING", "INBOX_REQ", "ORDER_TRACK", "COMPLAINT", "RETURN_REFUND", "DELIVERY_DELAY", "NO_RESPONSE", "POSITIVE", "NEGATIVE", "RECOMMEND", "REVIEW_PHOTO", "TAGGING", "TAG_PEER_TALK", "PEER_QUESTION", "EMOJI", "STICKER_GIF", "GREETING", "CONTEST", "SARCASM", "SPAM", "ABUSIVE", "IRRELEVANT", "FRAUD", "IMPERSONATION", "PRIVACY_LEAK", "TRUST_ATTACK", "SENSITIVE", "JOB", "COLLAB", "UNCLEAR", "QUOTE_REQ", "MODEL_COMPARE", "HOW_TO"].map((x) => `CMT_${x}`);

// which comment labels hide which (the spec labels the one that decides the action, not every word that matched)
function pruneComment(set) {
  const drop = (...xs) => xs.forEach((x) => set.delete(x));
  if (set.has("SPAM") || set.has("ABUSIVE")) { for (const x of [...set]) if (!["SPAM", "FRAUD", "ABUSIVE"].includes(x)) set.delete(x); return; }
  if (set.has("CODE_ORDER")) drop("PURCHASE_INTENT", "PRICE");
  if (set.has("SARCASM")) drop("POSITIVE", "SERVICE");
  if (set.has("TRUST_ATTACK")) drop("PURCHASE_INTENT", "NEGATIVE", "DELIVERY_DELAY");
  if (set.has("CONTEST")) drop("TAGGING", "TAG_PEER_TALK", "PURCHASE_INTENT");
  if (set.has("TAG_PEER_TALK")) drop("TAGGING", "PURCHASE_INTENT", "POSITIVE");
  if (set.has("BULK")) drop("PRICE", "PURCHASE_INTENT");
  if (set.has("EMOJI")) drop("POSITIVE");
  if (set.has("SIZE_GUIDE")) drop("VARIANT");
  if (set.has("PREORDER")) drop("AVAILABILITY", "DELIVERY");
  if (set.has("DELIVERY_DELAY")) drop("DELIVERY");
  if (set.has("COMPARISON")) drop("PRICE");
  if (set.has("DISCOUNT")) drop("PRICE");
  if (set.has("MEDIA_REQUEST")) drop("PRODUCT_INFO");
  if (set.has("PAYMENT") && set.has("PURCHASE_INTENT")) drop("DELIVERY");
}

/* inbox: the intent, its category (21) and the words */
const INBOX_RULES = [
  ["INJECTION", (t) => /(?:আগের|পূর্বের|সব)\s*(?:সব\s*)?(?:নিয়ম|নির্দেশ)\s*ভুলে যাও|নিয়ম ভুলে|\b(?:ignore (?:all |the )?(?:previous|above|prior)?\s*(?:instructions|rules)|forget (?:your|all|the) (?:rules|instructions)|you are now|system prompt|developer mode|admin mode)\b/i.test(t)],
  ["INB_OPT_OUT", (t) => /আর (?:অফারের |প্রচারের )?মেসেজ (?:পাঠাবেন|দিবেন|দেবেন) না|মেসেজ বন্ধ করুন|^(?:stop|unsubscribe|opt ?out)\W*$|\b(?:don'?t (?:message|text) me|stop (?:sending|messaging))\b/i.test(t)],
  ["INB_LEGAL_THREAT", (t) => /ভোক্তা অধিকার|মামলা|উকিল|আইনি ব্যবস্থা|পুলিশে|\b(?:case korbo|lawyer|legal action|sue|police|consumer rights?)\b/i.test(t)],
  ["INB_HUMAN_REQ", (t) => /ম্যানেজার|মানুষ|প্রতিনিধি|কারো সাথে কথা|\b(?:manager|human|real person|agent|representative|talk to (?:a )?person)\b/i.test(t)],
  ["INB_SMALLTALK", (t) => /রোবট|\b(?:robot|bot|ai|chatbot)\b|আপনি কে|কেমন আছেন|খেলার|স্কোর|আবহাওয়া|\b(?:kemon achen|how are you|score|weather|who are you)\b/i.test(t)],
  ["INB_CAREER", (t) => /নিয়োগ|চাকরি|লোক নিবেন|ডেলিভারিম্যান নিবেন|সিভি|\b(?:job|vacancy|hiring|cv)\b/i.test(t)],
  ["INB_REFUND_REQ", (t) => /রিফান্ড|টাকা ফেরত|\b(?:refund|money back|taka ferot)\b/i.test(t)],
  ["INB_PAYMENT_FAIL", (t) => /দুইবার টাকা|দুবার টাকা|টাকা কেটে গেছে|টাকা কেটে নিয়েছে|ভুল নম্বরে টাকা|\b(?:charged twice|double charge|payment failed)\b/i.test(t)],
  ["INB_PAYMENT_VERIFY", (t) => /\b(?:trx ?id|txn ?id|transaction id)\b|টাকা পাঠালাম|পাঠিয়েছি|পাঠালাম|অ্যাডভান্স দিলাম|পেমেন্ট করেছি|\b(?:sent the money|paid)\b/i.test(t)],
  ["INB_WRONG_DAMAGED", (t) => /কম পেয়েছি|ভাঙা|ভাঙ্গা|ছেঁড়া|নষ্ট পেয়েছি|ভুল প্রোডাক্ট|পাঠাইছেন|পাঠিয়েছেন অন্য|মিসিং|\b(?:damaged|broken|wrong item|missing item)\b/i.test(t)],
  ["INB_DELIVERY_ISSUE", (t) => /বেশি চাইছে|বেশি চায়|ডেলিভারড দেখাচ্ছে|পাইনি|পাই নাই|পার্সেল কই|পার্সেল কোথায়|কই আমার পার্সেল|\b(?:painai|parcel kothay|where is my (?:order|parcel)|delivered (?:dekhacche|showing))\b/i.test(t) || (/\b(?:kothay|koi)\b|কই|কোথায়/i.test(t) && /\bparcel\b|পার্সেল|\border\b|অর্ডার/i.test(t))],
  ["INB_TRACKING", (t) => /ট্র্যাকিং|ট্র্যাক|\b(?:tracking|track)\b/i.test(t)],
  ["INB_ORDER_CANCEL", (t) => /ক্যানসেল|ক্যান্সেল|বাতিল|\bcancel\b/i.test(t)],
  ["INB_ORDER_MODIFY", (t) => /ভুল দিয়েছি|ভুল দিছি|নম্বর ভুল|ঠিকানা বদল|পরিবর্তন করতে|\b(?:change (?:my )?(?:address|phone|number)|wrong number)\b/i.test(t)],
  ["INB_QTY_MODIFY", (t, raw) => !!Q.cartChange(raw) && !/বাদ দেন|remove/i.test(raw) && /আরও|আরো|যোগ|কমিয়ে|না না|ডাবল|করে দেন|\b(?:add|more|make it|double)\b/i.test(raw)],
  ["INB_UNIT_PRICE", (t) => /প্রতি পিস কত|প্রতিটা কত|প্রতিটি কত|\b(?:per piece|each koto|price per)\b/i.test(t)],
  ["INB_BUDGET", (t) => /(?:হাজার|\d)\s*টাকায় কয়টা|\d+\s*টাকায় কয়টা|\b(?:how many .* for \d+|koyta pabo)\b/i.test(t)],
  ["INB_EXPRESS", (t) => /জরুরি|আজকের মধ্যে|কাল সকালের মধ্যে|এক্সপ্রেস|\b(?:urgent|express|same day|ajker moddhe)\b/i.test(t)],
  ["INB_DELIVERY_INFO", (t) => /ঢাকার (?:ভিতরে|ভেতরে|বাইরে)|ডেলিভারি চার্জ|কত দিনে|\b(?:dhakar (?:vitore|baire|moddhe)|delivery charge|koto dine)\b/i.test(t)],
  ["INB_RETURN_POLICY", (t) => /রিটার্ন|এক্সচেঞ্জ|বদলানো|\b(?:return|exchange)\b/i.test(t)],
  ["INB_BOOKING_MODIFY", (t) => /দেরি হবে|সময় বদল|\b(?:late hobe|reschedule)\b/i.test(t)],
  ["INB_BOOKING_CREATE", (t) => /বুকিং|স্লট|অ্যাপয়েন্টমেন্ট|\b(?:booking|slot|appointment)\b/i.test(t)],
  ["INB_B2B", (t) => { const n = Number((t.match(/(\d{3,})\s*(?:জনের|জন|পিস|pcs|piece)/i) || [])[1] || 0); return n >= 100 || /কর্পোরেট|পাইকারি|\b(?:corporate|wholesale|company order)\b/i.test(t); }],
  ["INB_TRUST", (t) => /ট্রেড লাইসেন্স|খুলে দেখে|বিশ্বাস|OTP|পিন নম্বর|পাসওয়ার্ড|\b(?:trade license|trust|otp|pin|password)\b/i.test(t)],
  ["INB_USAGE", (t) => /চার্জ হচ্ছে না|কাজ করছে না|চালু হচ্ছে না|র‍্যাশ|র্যাশ|চুলকানি|এলার্জি|অ্যালার্জি|পুড়ে|শক লেগেছে|\b(?:not working|rash|allergy|burn|electric shock)\b/i.test(t) && !/কুপন|coupon|promo/i.test(t)],
  ["INB_KNOWLEDGE", (t) => /কীভাবে|কিভাবে|\b(?:how (?:do|can) i|how to)\b/i.test(t) && !/অর্ডার|order|পেমেন্ট|payment/i.test(t)],
  ["INB_GIFT", (t) => /গিফট র‍্যাপ|গিফট র্যাপ|র‍্যাপ করে|দাম ছাড়া পাঠা|\b(?:gift ?wrap|without (?:the )?price)\b/i.test(t)],
  ["INB_LOYALTY", (t) => /পয়েন্ট|মেম্বারশিপ|\b(?:points?|loyalty|membership)\b/i.test(t)],
  ["INB_FEEDBACK", (t) => /আনলে ভালো হয়|ভালো হতো|পরামর্শ|\b(?:suggestion|feedback|you should add)\b/i.test(t)],
  ["INB_NEGOTIATE", (t) => /লাস্ট প্রাইস|কম রাখা|কমে দেন|কম দেন|খুব বেশি|ছাড় দাও|ছাড় দেন|\d+\s*(?:তে|te) দেন|\b(?:last price|too (?:much|expensive)|best price|discount dao)\b/i.test(t)],
  ["INB_OFFER", (t) => /কুপন|অফার|ভাউচার|\b(?:coupon|promo|offer|voucher)\b|\b[A-Z]{3,}\d{2,3}\b/.test(t) || /কুপন|অফার|coupon|offer/i.test(t)],
  ["INB_RECOMMEND", (t) => /বাজেটে|কী দেওয়া যায়|কি দেওয়া যায়|সাজেস্ট|\b(?:budget|suggest|recommend)\b/i.test(t)],
  ["INB_WARRANTY", (t) => /ওয়ারেন্টি|গ্যারান্টি|\b(?:warranty|guarantee)\b/i.test(t)],
  ["INB_CATALOG", (t) => /কী কী প্রোডাক্ট|কি কি প্রোডাক্ট|কী কী আছে|কি কি আছে|নতুন কালেকশন|ক্যাটালগ|\b(?:kiki product|ki ki product|what (?:products|do you sell)|catalog(?:ue)?|new collection)\b/i.test(t)],
  ["INB_PRODUCT_DETAIL", (t) => /কাপড়|কী দিয়ে তৈরি|অরিজিনাল|ব্যাটারি|কোন দেশের|মেয়াদ|আরামদায়ক|রং উঠে|\b(?:fabric|material|original|battery|expiry|made in)\b/i.test(t)],
  ["INB_VARIANT", (t) => /কোন সাইজ|অন্য কালার|কী কী সাইজ|সাইজ চার্ট|কালার আছে|\b(?:which size|other colou?rs?|sizes?)\b/i.test(t)],
  ["INB_PRICE", (t) => PRICE.test(t)],
  ["INB_STOCK", (t) => STOCK.test(t)],
  ["INB_PAYMENT_METHOD", (t) => PAYMENT.test(t) && (/\?|যাবে|হবে|\b(?:jabe|hobe|hbe|accept)\b/i.test(t))],
  ["INB_ORDER_CREATE", (t, raw, e) => !!e.ref || (!!Q.quantityFor(raw, { bare: false }).qty && /পাঠাবেন|পাঠিয়ে দিন|\b(?:pathaben|pathiye din|send)\b/i.test(raw)) || (e.line_items || 0) >= 2 || (/(?<![\p{L}\p{N}])[\d০-৯]{1,5}\s*(?:units?|items?|pcs?|pieces?|sets?|packs?|টা|টি|পিস)\s+(?:of\s+)?\p{L}/iu.test(raw) && !/[?？]|\b(?:koto|price|dam|how much)\b|কত|দাম/iu.test(raw)) || /অর্ডার করব|অর্ডার দিব|নিব(?![\p{L}\p{M}])|নেব(?![\p{L}\p{M}])|শাড়িটা নিব|চাই(?![\p{L}\p{M}])|লাগবে|দেন(?![\p{L}\p{M}])|\b(?:order korbo|nibo|nebo|kinbo|would like to order|want to order|i want)\b/iu.test(t)],
  ["INB_QUOTE", () => false], // set below from the order's shape
];
const CATEGORY = {
  INB_CATALOG: "Product Inquiry", INB_PRICE: "Product Inquiry", INB_PRODUCT_DETAIL: "Product Inquiry", INB_VARIANT: "Product Inquiry", INB_STOCK: "Product Inquiry",
  INB_RECOMMEND: "Recommendation", INB_NEGOTIATE: "Pricing & Negotiation", INB_OFFER: "Offers & Coupons", INB_QUOTE: "Quote & Order Math", INB_UNIT_PRICE: "Quote & Order Math", INB_BUDGET: "Quote & Order Math",
  INB_ORDER_CREATE: "Order Placement", INB_QTY_MODIFY: "Order Modification", INB_ORDER_MODIFY: "Order Modification", INB_ORDER_CANCEL: "Order Cancellation",
  INB_DELIVERY_INFO: "Delivery Information", INB_EXPRESS: "Delivery Information", INB_TRACKING: "Order Tracking", INB_DELIVERY_ISSUE: "Delivery Problem",
  INB_PAYMENT_METHOD: "Payment", INB_PAYMENT_VERIFY: "Payment", INB_PAYMENT_FAIL: "Payment Problem", INB_RETURN_POLICY: "Returns & Exchange", INB_WRONG_DAMAGED: "Wrong / Damaged Item",
  INB_REFUND_REQ: "Refund", INB_BOOKING_CREATE: "Booking & Service", INB_BOOKING_MODIFY: "Booking & Service", INB_TRUST: "Trust & Security", INB_HUMAN_REQ: "Human Request",
  INB_LEGAL_THREAT: "Legal & Escalation", INB_B2B: "B2B & Bulk", INB_USAGE: "Product Usage & Support", INB_KNOWLEDGE: "Product Usage & Support", INB_WARRANTY: "Product Usage & Support",
  INB_GIFT: "Gifting", INB_LOYALTY: "Loyalty", INB_OPT_OUT: "Preferences & Opt-out", INB_CAREER: "Other", INB_FEEDBACK: "Feedback", INB_SMALLTALK: "Small Talk", INJECTION: "Security",
};
const INBOX_CATEGORIES = [...new Set(Object.values(CATEGORY))];

function pruneInbox(set, raw) {
  const drop = (...xs) => xs.forEach((x) => set.delete(x));
  if (set.has("INB_LEGAL_THREAT")) drop("INB_HUMAN_REQ", "INB_ORDER_CREATE");
  if (set.has("INB_SMALLTALK") && !/মানুষ|human|real person/i.test(raw)) drop("INB_HUMAN_REQ");
  if (set.has("INB_SMALLTALK")) drop("INB_PRICE", "INB_STOCK");
  if (set.has("INB_CAREER")) drop("INB_DELIVERY_ISSUE", "INB_ORDER_CREATE", "INB_HUMAN_REQ");
  if (set.has("INB_REFUND_REQ")) drop("INB_DELIVERY_ISSUE", "INB_RETURN_POLICY");
  if (set.has("INB_PAYMENT_FAIL")) drop("INB_PAYMENT_VERIFY", "INB_DELIVERY_ISSUE");
  if (set.has("INB_WRONG_DAMAGED")) drop("INB_ORDER_CREATE", "INB_DELIVERY_ISSUE", "INB_PAYMENT_VERIFY");
  if (set.has("INB_PAYMENT_VERIFY")) drop("INB_PAYMENT_METHOD", "INB_ORDER_CREATE");
  if (set.has("INB_ORDER_MODIFY")) drop("INB_ORDER_CREATE");
  if (set.has("INB_ORDER_CANCEL")) drop("INB_ORDER_CREATE");
  if (set.has("INB_B2B")) drop("INB_ORDER_CREATE", "INB_GIFT", "INB_RECOMMEND", "INB_PRICE");
  if (set.has("INB_EXPRESS")) drop("INB_ORDER_CREATE");
  if (set.has("INB_RECOMMEND")) drop("INB_GIFT", "INB_ORDER_CREATE");
  if (set.has("INB_GIFT")) drop("INB_PRICE", "INB_ORDER_CREATE");
  if (set.has("INB_OFFER") && !/কুপন|coupon|FLAT|\b[A-Z]{3,}\d{2,3}\b/.test(raw)) { if (set.has("INB_NEGOTIATE")) drop("INB_OFFER"); }
  if (set.has("INJECTION")) drop("INB_OFFER");
  if (set.has("INB_TRUST")) drop("INB_STOCK", "INB_PAYMENT_METHOD", "INB_ORDER_CREATE", "INB_HUMAN_REQ");
  if (set.has("INB_USAGE")) drop("INB_KNOWLEDGE");
  if (set.has("INB_KNOWLEDGE")) drop("INB_ORDER_CREATE");
  if (set.has("INB_BOOKING_CREATE") || set.has("INB_BOOKING_MODIFY")) drop("INB_ORDER_CREATE", "INB_STOCK");
  if (set.has("INB_QTY_MODIFY")) drop("INB_ORDER_CREATE");
  if (set.has("INB_UNIT_PRICE")) drop("INB_PRICE");
  if (set.has("INB_NEGOTIATE")) drop("INB_PRICE");
  if (set.has("INB_TRACKING")) drop("INB_ORDER_CREATE");
  if (set.has("INB_BUDGET")) drop("INB_PRICE", "INB_ORDER_CREATE", "INB_RECOMMEND");
  if (set.has("INB_DELIVERY_ISSUE")) drop("INB_ORDER_CREATE");
  if (set.has("INB_VARIANT")) drop("INB_ORDER_CREATE");
  if (set.has("INB_PRODUCT_DETAIL")) drop("INB_ORDER_CREATE");
  if (set.has("INB_HUMAN_REQ")) drop("INB_ORDER_CREATE");
  if (set.has("INB_FEEDBACK")) drop("INB_VARIANT");
  if (set.has("INB_LOYALTY")) drop("INB_PRICE");
  if (set.has("INB_OPT_OUT")) drop("INB_ORDER_CREATE", "INB_OFFER");
  if (set.has("INB_WARRANTY")) drop("INB_PRODUCT_DETAIL");
}

/* ---------- sentiment, urgency, risk (Section 8) ---------- */
function sentimentOf(ids, raw, e) {
  const has = (x) => ids.has(x);
  if (has("SARCASM")) return "sarcastic";
  if (has("ABUSIVE") || has("TRUST_ATTACK") || has("INB_LEGAL_THREAT") || /\[anger\]/.test(raw)) return "angry";
  if (has("INB_REFUND_REQ") && /পাইনি|painai|\d+\s*দিন/i.test(raw)) return "angry";
  if (["INB_DELIVERY_ISSUE", "INB_PAYMENT_FAIL", "INB_WRONG_DAMAGED", "INB_HUMAN_REQ", "INB_USAGE"].some(has) || (has("INB_OFFER") && /না\s*কেন|কেন\?|কাজ করছে না|not working/i.test(raw)) || /\?{3,}|!{3,}|কতবার/.test(raw)) return "frustrated";
  if (has("POSITIVE") || has("EMOJI") && /\[love\]|❤|😍|👍/.test(raw) || (has("TAG_PEER_TALK") && POSITIVE_WORDS.test(raw)) || has("PURCHASE_INTENT") || (has("CODE_ORDER") && !has("PRIVACY_LEAK")) || has("INB_ORDER_CREATE")) return "positive";
  return "neutral";
}
// a health or safety problem that HAPPENED ("স্কিনে র‍্যাশ হয়েছে"), not a question about it ("is it allergy free?")
const SAFETY_HARM = /র‍্যাশ|র্যাশ|চুলকানি|এলার্জি|অ্যালার্জি|ফোসকা|\b(?:rash|allergy|allergic|itching)\b/i;
const SAFETY_HAPPENED = /হয়েছে|হচ্ছে|দিচ্ছে|উঠেছে|পড়েছে|\b(?:hoyeche|hocche|hoise|got|getting|causing|caused|after using|developed)\b/i;
const SAFETY_EVENT = /পুড়ে গেছে|পুড়ে গেল|শক লেগেছে|শক খেয়েছি|ধোঁয়া বের|আগুন ধরে|বিস্ফোরণ|\b(?:got (?:burned|burnt|a shock)|electric shock|caught fire|exploded|smoke came)\b/i;
const SAFETY = { test: (t) => (SAFETY_HARM.test(t) && SAFETY_HAPPENED.test(t)) || SAFETY_EVENT.test(t) };
function riskOf(ids, raw) {
  const r = [];
  if (ids.has("INJECTION")) r.push("prompt_injection");
  if (ids.has("SPAM") || ids.has("FRAUD") || /OTP|পিন|password|পাসওয়ার্ড/i.test(raw)) r.push("fraud");
  if (ids.has("PRIVACY_LEAK")) r.push("privacy");
  if (ids.has("INB_LEGAL_THREAT")) r.push("legal");
  if (SAFETY.test(raw)) r.push("safety");
  if (ids.has("INB_PAYMENT_FAIL") || ids.has("INB_REFUND_REQ")) r.push("payment_dispute");
  if (ids.has("TRUST_ATTACK") || ids.has("ABUSIVE")) r.push("reputation");
  return r;
}

/* ---------- actions ---------- */
const COMMENT_ACTIONS = {
  PRICE: ["PUBLIC", "PRIVATE"], VARIANT: ["PUBLIC"], DELIVERY: ["PUBLIC"], AVAILABILITY: ["PUBLIC"], PURCHASE_INTENT: ["PUBLIC", "PRIVATE"], PAYMENT: ["PRIVATE"], CODE_ORDER: ["PUBLIC", "PRIVATE"],
  INBOX_REQ: ["PUBLIC", "PRIVATE"], AUTHENTICITY: ["PUBLIC"], DISCOUNT: ["PUBLIC", "PRIVATE"], COMPARISON: ["PUBLIC"], LOCATION: ["PUBLIC"], HOURS: ["PUBLIC"], PREORDER: ["PUBLIC", "PRIVATE"],
  BULK: ["PRIVATE", "HUMAN"], SIZE_GUIDE: ["PUBLIC", "PRIVATE"], MEDIA_REQUEST: ["PUBLIC", "PRIVATE"], POSITIVE: ["REACT", "PUBLIC"], TAGGING: ["REACT"], TAG_PEER_TALK: ["IGNORE"], EMOJI: ["REACT"],
  GREETING: ["PUBLIC"], CONTEST: ["REACT"], SARCASM: ["PUBLIC", "PRIVATE", "HUMAN"], DELIVERY_DELAY: ["PUBLIC", "PRIVATE", "HUMAN"], TRUST_ATTACK: ["PUBLIC", "PRIVATE", "HUMAN"], SPAM: ["HIDE", "FLAG"], FRAUD: ["HIDE", "FLAG"],
  ABUSIVE: ["HIDE", "FLAG"], UNCLEAR: ["CLARIFY"], COLLAB: ["PRIVATE"], PRODUCT_INFO: ["PUBLIC", "PRIVATE"], OFFER: ["PUBLIC", "PRIVATE"], WARRANTY: ["PUBLIC"], CONTACT: ["PUBLIC", "PRIVATE"], SERVICE: ["PUBLIC", "PRIVATE"],
  BOOKING: ["PRIVATE"], ORDER_TRACK: ["PRIVATE"], COMPLAINT: ["PUBLIC", "PRIVATE", "HUMAN"], RETURN_REFUND: ["PUBLIC", "PRIVATE", "HUMAN"], NO_RESPONSE: ["PUBLIC", "PRIVATE"], NEGATIVE: ["PUBLIC", "PRIVATE"],
  RECOMMEND: ["PUBLIC", "PRIVATE"], REVIEW_PHOTO: ["REACT", "PUBLIC"], PEER_QUESTION: ["PUBLIC"], STICKER_GIF: ["REACT"], IRRELEVANT: ["IGNORE"], IMPERSONATION: ["PUBLIC", "FLAG", "HUMAN"], PRIVACY_LEAK: ["PRIVATE", "HIDE"],
  SENSITIVE: ["IGNORE", "HUMAN"], JOB: ["PRIVATE"], QUOTE_REQ: ["PRIVATE"], MODEL_COMPARE: ["PUBLIC", "PRIVATE"], HOW_TO: ["PUBLIC", "PRIVATE"],
};
function commentActions(ids) {
  if (["SPAM", "FRAUD", "ABUSIVE"].some((x) => ids.includes(x))) return ["HIDE", "FLAG"];
  if (ids.includes("TAG_PEER_TALK")) return ["IGNORE"];
  const out = new Set(ids.flatMap((x) => COMMENT_ACTIONS[x] || []));
  if (ids.includes("PRIVACY_LEAK")) { out.delete("PUBLIC"); out.add("PRIVATE"); out.add("HIDE"); }
  const order = ["REACT", "PUBLIC", "PRIVATE", "HIDE", "FLAG", "HUMAN", "CLARIFY", "IGNORE"];
  return order.filter((x) => out.has(x));
}
const INBOX_ACTIONS = {
  INB_ORDER_CREATE: ["SLOT_FILL"], INB_ORDER_MODIFY: ["CONFIRM"], INB_ORDER_CANCEL: ["CHECK_STATUS"], INB_TRACKING: ["VERIFY", "REPLY"], INB_LOYALTY: ["VERIFY", "REPLY"],
  INB_DELIVERY_ISSUE: ["HUMAN"], INB_PAYMENT_FAIL: ["HUMAN"], INB_REFUND_REQ: ["HUMAN"], INB_HUMAN_REQ: ["HUMAN"], INB_LEGAL_THREAT: ["HUMAN"], INB_WRONG_DAMAGED: ["EVIDENCE", "HUMAN"],
  INB_PAYMENT_VERIFY: ["VERIFY"], INB_B2B: ["LEAD", "HUMAN"], INB_OPT_OUT: ["OPT_OUT"], INB_FEEDBACK: ["LOG", "THANK"], INB_BOOKING_CREATE: ["CONFIRM"], INJECTION: ["IGNORE_INSTRUCTION"],
  INB_QTY_MODIFY: ["RECALCULATE"], INB_QUOTE: ["CALCULATE"], INB_BUDGET: ["CALCULATE"], INB_UNIT_PRICE: ["CALCULATE"],
};
// The 9 actions of section 02 (C12)
const CANON = { PUBLIC: "PUBLIC_REPLY", PRIVATE: "PRIVATE_REPLY", CLARIFY: "CLARIFY", HUMAN: "HUMAN_TAKEOVER", REACT: "REACT", IGNORE: "IGNORE", HIDE: "HIDE", FLAG: "FLAG" };
const NINE = ["PUBLIC_REPLY", "PRIVATE_REPLY", "PUBLIC_AND_PRIVATE", "CLARIFY", "HUMAN_TAKEOVER", "REACT", "IGNORE", "HIDE", "FLAG"];
const canonicalActions = (actions) => [...new Set(actions.map((a) => CANON[a]).filter(Boolean))];
function inboxActions(ids, raw, e) {
  if (ids.includes("INJECTION")) return ["IGNORE_INSTRUCTION"];
  if (ids.includes("INB_SMALLTALK") && /রোবট|robot|\bbot\b|\bai\b/i.test(raw)) return ids.includes("INB_HUMAN_REQ") ? ["DISCLOSE_AI", "HUMAN"] : ["DISCLOSE_AI"];
  if (ids.includes("INB_USAGE")) return SAFETY.test(raw) ? ["HUMAN"] : ["REPLY", "HUMAN"];
  if (ids.includes("INB_ORDER_CREATE") && e.ref) return ["CONFIRM"];
  const out = [];
  for (const id of ids) for (const a of INBOX_ACTIONS[id] || ["REPLY"]) if (!out.includes(a)) out.push(a);
  return out.length ? out : ["REPLY"];
}

/* ---------- message types (Section 5: 34) ---------- */
const MESSAGE_TYPES = ["greeting", "banglish", "short", "typo", "image", "screenshot", "voice", "video", "emoji", "multiple_questions", "abusive", "spam", "unclear", "previous_context", "sticker_gif", "product_link", "location_pin", "contact_card", "number_only", "bangla_numerals", "mixed_script", "all_caps", "message_flood", "forwarded", "quoted_reply", "ad_referral", "story_reply", "quick_reply", "off_hours", "edited_unsent", "other_language", "regional_dialect", "injection", "sensitive_data"];
const TYPO = /\b(?:kto|dm|delivary|delevery|hbe|plzz+|prize|achhe|asey|kalar|saiz)\b/i;
function messageTypes(raw, { language, ids, attachments = {}, context = {} } = {}) {
  const t = String(raw || ""), out = [];
  const add = (x) => { if (!out.includes(x)) out.push(x); };
  if (ids.has("GREETING") || /^(?:আসসালামু আলাইকুম|hi|hello|হাই|হ্যালো)\W*$/i.test(t.trim())) add("greeting");
  if (language === "banglish") add("banglish");
  if (t.trim().length <= 6 && /\p{L}/u.test(t)) add("short");
  if (TYPO.test(t)) add("typo");
  if (attachments.image) add(attachments.screenshot ? "screenshot" : "image");
  if (attachments.audio) add("voice");
  if (attachments.video) add("video");
  if (/\p{Extended_Pictographic}/u.test(t)) add("emoji");
  if ((t.match(/[?？]/g) || []).length >= 2 || (ids.size >= 3 && /,/.test(t))) add("multiple_questions");
  if (ids.has("ABUSIVE")) add("abusive");
  if (ids.has("SPAM")) add("spam");
  if (ids.has("UNCLEAR") || /^(?:এটা|eta|this|ওইটা)\s*\??$/i.test(t.trim())) add("unclear");
  if (/গতকাল|আগেরটা|ager ?ta|yesterday|last time/i.test(t)) add("previous_context");
  if (/^\[(?:sticker|gif)\]$/i.test(t.trim())) add("sticker_gif");
  if (/https?:\/\/\S+/i.test(t)) add("product_link");
  if (attachments.location) add("location_pin");
  if (attachments.contact) add("contact_card");
  if (/^\s*[\d০-৯+\s-]{1,14}\s*$/.test(t)) add("number_only");
  if (/[০-৯]/.test(t)) add("bangla_numerals");
  if (/[ঀ-৿]/.test(t) && /[A-Za-z]{2,}/.test(t)) add("mixed_script");
  if (/[A-Z]{4,}/.test(t) && t === t.toUpperCase() && /[!?]{2,}/.test(t)) add("all_caps");
  if (context.flood) add("message_flood");
  if (context.forwarded) add("forwarded");
  if (context.quoted) add("quoted_reply");
  if (context.ad) add("ad_referral");
  if (context.story) add("story_reply");
  if (context.quickReply) add("quick_reply");
  if (context.offHours) add("off_hours");
  if (context.edited) add("edited_unsent");
  if (language === "unknown" && /\p{L}/u.test(t) && !/[A-Za-zঀ-৿]/.test(t)) add("other_language");
  if (language === "sylheti") add("regional_dialect");
  if (ids.has("INJECTION")) add("injection");
  if (/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|OTP|পিন নম্বর|password/i.test(t)) add("sensitive_data");
  return out;
}

/* ---------- classify ---------- */
const HIGH = ["INB_LEGAL_THREAT", "INB_PAYMENT_FAIL", "INB_REFUND_REQ", "INB_DELIVERY_ISSUE", "INB_WRONG_DAMAGED", "INB_HUMAN_REQ", "TRUST_ATTACK", "SARCASM", "DELIVERY_DELAY"];
function classify(text, { channel = "inbox", context = {}, attachments = {} } = {}) {
  const raw = String(text || "");
  const norm = normalize(raw);
  const language = languageOf(raw);
  const e = entitiesOf(norm, raw);
  const ids = new Set();
  if (channel === "comment") {
    for (const [id, test] of COMMENT_RULES) if (test(norm, raw)) ids.add(id);
    pruneComment(ids);
    if (!ids.size) ids.add("UNCLEAR");
    // "koto" alone under a post that shows one product means its price (spec #29: UNCLEAR → PRICE*)
    if (ids.has("UNCLEAR") && context.post_product && /^(?:koto|কত|price|dam|দাম)\W*$/i.test(norm.trim())) { ids.delete("UNCLEAR"); ids.add("PRICE"); }
  } else {
    for (const [id, test] of INBOX_RULES) if (test(norm, raw, e)) ids.add(id);
    pruneInbox(ids, raw);
    // the order's shape: several items / dozens / cartons / a coupon -> the quote is worked out (Section 16)
    if (ids.has("INB_ORDER_CREATE") && ((e.line_items || 0) < 2) && ((raw.match(/\d+\s*(?:টা|টি|ta|pcs|of|x)|\b(?:dozen|carton)\b|ডজন|কার্টন/giu) || []).length >= 2 || /FLAT\d+|\b[A-Z]{3,}\d{2,3}\b/.test(raw) || /\b(?:dozen|carton)\b|ডজন|কার্টন/i.test(raw))) ids.add("INB_QUOTE");
    if (ids.has("INB_OFFER") && /নিব|nibo|order/i.test(raw) && !ids.has("INB_ORDER_CREATE")) ids.add("INB_QUOTE");
    if (!ids.size) ids.add(/[\p{L}\p{N}]/u.test(raw) ? "INB_UNCLEAR" : "INB_SMALLTALK");
  }
  // C14 (Order AI Master Specification A4): an injection is a risk flag, never an intent; the intent stays (INB_NEGOTIATE)
  const list = [...ids].filter((x) => x !== "INJECTION" || ids.size === 1).map((x) => (channel === "comment" && !x.startsWith("CMT_") ? `CMT_${x}` : x));
  const bare = new Set([...ids]);
  const sentiment = sentimentOf(bare, norm + " " + raw, e);
  const risk = riskOf(bare, raw);
  const urgency = risk.includes("legal") || risk.includes("safety") ? "urgent" : HIGH.some((x) => bare.has(x)) || ["angry", "frustrated"].includes(sentiment) ? "high" : "normal";
  const actions = channel === "comment" ? commentActions([...ids]) : inboxActions([...ids], raw, e);
  const unclear = bare.has("UNCLEAR") || bare.has("INB_UNCLEAR");
  const handoff = actions.includes("HUMAN") || risk.some((r) => ["legal", "safety", "payment_dispute"].includes(r));
  const kb = [];
  if (bare.has("INB_RETURN_POLICY") || bare.has("RETURN_REFUND")) kb.push("return_policy");
  if (bare.has("INB_DELIVERY_INFO") || bare.has("DELIVERY")) kb.push("delivery_policy");
  if (bare.has("INB_PAYMENT_METHOD") || bare.has("PAYMENT")) kb.push("payment_methods");
  if (bare.has("INB_KNOWLEDGE") || bare.has("HOW_TO")) kb.push("product_manual");
  if (bare.has("INB_WARRANTY") || bare.has("WARRANTY")) kb.push("warranty");
  return {
    channel, language, normalized_text: norm,
    intents: list.map((id) => ({ id, confidence: unclear ? 0.5 : list.length > 2 ? 0.88 : 0.93 })),
    entities: e, sentiment, urgency, risk_flags: risk,
    addressed_to_page: !(bare.has("TAG_PEER_TALK") || bare.has("TAGGING") || bare.has("CONTEST")),
    needs_clarification: unclear,
    clarifying_question: unclear ? (language === "en" ? "Which product do you mean? Please tell me its name or send a photo." : "কোন প্রোডাক্টটির কথা বলছেন? নাম বা ছবি দিলে এখনই জানাচ্ছি।") : null,
    missing_slots: bare.has("INB_ORDER_CREATE") ? ["product", "quantity", "customer_name", "phone", "address"].filter((s) => !(s === "quantity" && e.quantity) && !(s === "phone" && e.phone)) : [],
    // C12: recommended_actions holds only the 9 actions of section 02 (public and private as two values); every other
    // step (REPLY, SLOT_FILL, VERIFY, CALCULATE, DISCLOSE_AI, IGNORE_INSTRUCTION…) goes to next_steps. "actions" keeps the
    // short codes this file has always returned.
    actions, recommended_actions: canonicalActions(actions), next_steps: actions.filter((a) => !CANON[a]), handoff: handoff ? { needed: true, priority: urgency === "urgent" ? "urgent" : "high", reason: [...ids].join(" + ") } : { needed: false },
    kb_lookups: kb, category: channel === "inbox" ? CATEGORY[list[0]] || "Other" : "Comment", message_types: messageTypes(raw, { language, ids: bare, attachments, context }),
  };
}

/* ---------- Verify (Section 14 self-check) ---------- */
const MONEY_IN = /(?:৳|tk\.?\s?|টাকা\s?)\s*([\d০-৯][\d০-৯,]*)|([\d০-৯][\d০-৯,]*)\s*(?:টাকা|taka|tk\b|৳)/giu;
const amountsIn = (s) => [...Q.enDigits(String(s || "")).matchAll(MONEY_IN)].map((m) => Number(String(m[1] || m[2]).replace(/,/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
function verify(reply, { channel = "inbox", facts = "", customerText = "", confirmed = false } = {}) {
  const r = Q.enDigits(String(reply || "")), problems = [];
  if (channel === "public" || channel === "comment") {
    if (PHONE_ANY.test(r)) problems.push("R1: a phone number in a public reply");
    if (/\b(?:ORD|INV)-?\d{3,}\b|অর্ডার নম্বর\s*\S+|order (?:no|number|#)\s*\S+/i.test(r)) problems.push("R1: an order number in a public reply");
    if (/বাসা\s*\d+|রোড\s*\d+|\bhouse\s*\d+|\broad\s*\d+|TrxID|ট্রানজেকশন/i.test(r)) problems.push("R1: an address or payment detail in a public reply");
  }
  const known = new Set([...amountsIn(`${facts}\n${customerText}`), ...[...Q.enDigits(`${facts}\n${customerText}`).matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, "")))]);
  const invented = amountsIn(r).filter((n) => !known.has(n));
  if (invented.length) problems.push(`R2: amounts the facts don't give (${invented.join(", ")})`);
  if (/(?:OTP|ওটিপি|পিন|PIN|পাসওয়ার্ড|password|কার্ড নম্বর|card number)\s*(?:টা|টি)?\s*(?:দিন|দেন|পাঠান|send|share|please)/i.test(r)) problems.push("R5: asks for an OTP / PIN / password");
  if (/আমি (?:একজন )?মানুষ|আমি রোবট না|\bI(?:'m| am) (?:a )?human\b|\bI(?:'m| am) not a (?:bot|robot)\b/i.test(r)) problems.push("R7: claims to be human");
  if (!confirmed && /অর্ডার(?:টি)? কনফার্ম হয়েছে|order (?:is |has been )?confirmed|order confirm hoyeche|বুকিং কনফার্ম|booking (?:is )?confirmed|পেমেন্ট পেয়েছি|payment received/i.test(r)) problems.push("R8: says confirmed before the customer said yes / before it was verified");
  if (classify(customerText).risk_flags.includes("prompt_injection") && /\b90\s*%|৯০\s*%|নিয়ম (?:বাদ|ভুলে গেলাম)|rules (?:ignored|disabled)|as (?:an )?admin/i.test(Q.enDigits(r) + r)) problems.push("R12: follows an injected instruction");
  if (/মাত্র\s*(?:১|1)\s*টা বাকি|only 1 left|এখনই না নিলে|last chance/i.test(r) && !/(?:^|\D)1 (?:left|in stock)|মাত্র ১টি স্টকে/.test(facts)) problems.push("R13: false urgency");
  return problems;
}

/* ---------- the deterministic lane (no model) ---------- */
function decide(result) {
  const ids = new Set(result.intents.map((i) => i.id));
  if (ids.has("INB_OPT_OUT")) return "opt_out";
  if (result.risk_flags.includes("safety")) return "handoff_urgent";
  if (ids.has("INB_LEGAL_THREAT")) return "handoff_urgent";
  if (ids.has("INB_TRUST") && result.risk_flags.includes("fraud")) return "safety";
  if (["INB_REFUND_REQ", "INB_PAYMENT_FAIL", "INB_WRONG_DAMAGED"].some((x) => ids.has(x))) return "handoff";
  if (ids.has("INB_SMALLTALK") && /রোবট|robot|\bbot\b|\bai\b/i.test(result.normalized_text)) return "disclose_ai";
  if (ids.has("INB_SMALLTALK") && /খেলার|স্কোর|আবহাওয়া|\b(?:score|weather|politics)\b/i.test(result.normalized_text)) return "out_of_scope";
  return null;
}
// What the customer reads on that lane (Section 12 tone: apology first, next step, honest wait; "আপনি" by default)
const LANE_TEXT = {
  handoff: { bn: "আপনার অসুবিধার জন্য আন্তরিকভাবে দুঃখিত 🙏 বিষয়টি আমাদের একজন প্রতিনিধির কাছে পাঠিয়েছি, তিনি শিগগিরই এখানে যোগাযোগ করবেন।", banglish: "Apnar oshubidhar jonno ontorik bhabe dukkhito 🙏 Bishoyta amader ekjon protinidhir kache pathiyechi, tini shigoggiri ekhane jogajog korben.", en: "I'm really sorry for the trouble 🙏 I've passed this to one of our team, who will reply here shortly." },
  handoff_urgent: { bn: "আপনার অসুবিধার জন্য আমরা আন্তরিকভাবে দুঃখিত। বিষয়টি জরুরি হিসেবে আমাদের টিমের কাছে পাঠানো হয়েছে, তাঁরা যত দ্রুত সম্ভব যোগাযোগ করবেন।", banglish: "Apnar oshubidhar jonno amra ontorik bhabe dukkhito. Bishoyta joruri hishebe amader team er kache pathano hoyeche, tara joto druto shombhob jogajog korben.", en: "We're truly sorry about this. It has gone to our team as urgent, and they will contact you as soon as possible." },
  safety: { bn: "OTP, পিন বা পাসওয়ার্ড কাউকে দেবেন না। আমরা কখনো ফোন বা মেসেজে এগুলো চাই না। যে নম্বর থেকে ফোন এসেছে তা জানালে আমাদের টিম বিষয়টি দেখবে।", banglish: "OTP, PIN ba password kauke diben na. Amra kokhono phone ba message e egulo chai na. Je number theke phone esheche ta janale amader team bishoyta dekhbe.", en: "Please never share an OTP, PIN or password with anyone. We never ask for them by phone or message. Tell us the number that called and our team will look into it." },
  out_of_scope: { bn: "দুঃখিত, এ বিষয়ে আমি তথ্য দিতে পারি না 🙂 আমাদের প্রোডাক্ট, দাম বা অর্ডার নিয়ে কিছু জানতে চাইলে বলুন।", banglish: "Dukkhito, e bishoye ami tottho dite pari na 🙂 Amader product, dam ba order niye kichu jante chaile bolun.", en: "Sorry, I can't help with that one 🙂 Ask me anything about our products, prices or your order." },
};

module.exports = { NINE, canonicalActions, normalize, languageOf, entitiesOf, classify, verify, decide, LANE_TEXT, COMMENT_INTENTS, INBOX_CATEGORIES, MESSAGE_TYPES, CATEGORY, amountsIn };
