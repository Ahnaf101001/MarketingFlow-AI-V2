// Approved knowledge in English, Bangla and Banglish for the AI chat, then the search index of ALL approved facts is built
// again (bge-m3 embeddings + words), so a question finds its fact at once.
//
//   docker exec mfp-worker node scripts/seed-knowledge.js            the Super Admin's workspace and the sample shop
//   docker exec mfp-worker node scripts/seed-knowledge.js --clear    takes exactly these facts out again
//
// Real workspace (it holds a real shop): only facts that come from its own approved facts or its live catalogue, never a
// new policy, address, opening hour or fabric (those must come from the owner, docs/LIVE_DOMAIN_SETUP.md).
// Sample shop "Rongdhonu Fashion": translations of its approved English facts and an overview of its catalogue.
// Every fact has a fixed id (running it again adds nothing twice) and is listed in Setting "knowledgeSample".
const crypto = require("crypto");
const mongoose = require("mongoose");
const { SUPER_ADMIN_EMAILS } = require("../src/config");
const { connectDB } = require("../src/db");
const M = require("../src/models");
const { runTenant, runSystem } = require("../src/lib/tenant");
const knowledge = require("../src/services/knowledge");
const V = require("../src/ai/validate");

const KEY = "knowledgeSample";
const SAMPLE_SHOP = "Rongdhonu Fashion";
const sid = (key) => crypto.createHash("sha1").update(`mf-knowledge:${key}`).digest("hex").slice(0, 24);

// the real abaya shop: written from its catalogue (categories abaya, borka, hijab) and its approved size and hijab facts
const REAL = [
  ["about", "What we sell", "We sell women's modest wear: abayas, borkas and hijabs. Abayas and borkas come in sizes 50, 52, 54, 56 and 58 (length in inches), most with the option of a matching hijab; the zipper ready hijab is free size. Write a product name in the chat to see its price, colours and stock."],
  ["about", "আমরা কী বিক্রি করি", "আমরা মেয়েদের আবায়া, বোরকা ও হিজাব বিক্রি করি। আবায়া ও বোরকার সাইজ 50, 52, 54, 56 ও 58 (লম্বা, ইঞ্চিতে), বেশিরভাগের সাথে ম্যাচিং হিজাব নেওয়া যায়; জিপার রেডি হিজাব ফ্রি সাইজ। চ্যাটে পণ্যের নাম লিখলেই দাম, কালার আর স্টক জানতে পারবেন।"],
  ["about", "Ki ki bikri kori (Banglish)", "Amra meyeder abaya, borka ar hijab bikri kori. Abaya ar borka size 50, 52, 54, 56 ar 58 (lomba, inch e), beshirbhag er sathe matching hijab neya jay; zipper ready hijab free size. Chat e product er nam likhlei dam, color ar stock janate parbo."],
];
// the sample shop: its approved English facts in Bangla and Banglish, and an overview of its catalogue
const SAMPLE = [
  ["about", "About the shop", "Rongdhonu Fashion is a clothing shop in Dhaka with an outlet in Mirpur 10 and online orders all over Bangladesh. We sell men's panjabis and shirts, women's sarees (Dhakai Jamdani, Tangail cotton) and lawn three pieces, unisex T-shirts, kids' frocks and Eid family combos."],
  ["about", "দোকান সম্পর্কে", "রংধনু ফ্যাশন ঢাকার একটি পোশাকের দোকান, মিরপুর ১০-এ আউটলেট আর সারা বাংলাদেশে অনলাইন অর্ডার। আমরা ছেলেদের পাঞ্জাবি ও শার্ট, মেয়েদের শাড়ি (ঢাকাই জামদানি, টাঙ্গাইল কটন) ও লন থ্রি পিস, ইউনিসেক্স টি-শার্ট, বাচ্চাদের ফ্রক আর ঈদ ফ্যামিলি কম্বো বিক্রি করি।"],
  ["about", "Shop somporke (Banglish)", "Rongdhonu Fashion Dhaka-r ekta kapor er dokan, Mirpur 10 e outlet ar sara Bangladesh e online order. Amra cheleder panjabi ar shirt, meyeder saree (Dhakai Jamdani, Tangail cotton) ar lawn three piece, unisex T-shirt, baccader frock ar Eid family combo bikri kori."],
  ["hours", "Khola thake (Banglish)", "Mirpur outlet protidin sokal 10 ta theke rat 9 ta porjonto khola. Online order 24 ghonta neya hoy; team chat e sokal 9 ta theke rat 11 ta porjonto uttor dey, AI assistant sob somoy uttor dey."],
  ["location", "ঠিকানা", "আমাদের আউটলেট: বাড়ি ১২, রোড ৫, মিরপুর ১০, ঢাকা।"],
  ["location", "Address (Banglish)", "Amader outlet: House 12, Road 5, Mirpur 10, Dhaka. Outlet theke free te product nite parben."],
  ["products", "কাপড় ও ফিট", "কটন পাঞ্জাবি: ১০০% কটন, রেগুলার ফিট। এমব্রয়ডারি ঈদ পাঞ্জাবি: কটন সিল্ক, গলায় এমব্রয়ডারি। ড্রপ শোল্ডার টি-শার্ট: ২০০ জিএসএম কটন, রিল্যাক্সড ফিট, কুঁচকায় না। লন থ্রি পিস: আনস্টিচড কামিজ, সালোয়ার ও শিফন ওড়না।"],
  ["products", "Kapor ar fit (Banglish)", "Cotton Panjabi: 100% cotton, regular fit. Embroidered Eid Panjabi: cotton silk, gola-y embroidery. Drop Shoulder T-Shirt: 200 GSM cotton, relaxed fit, kuchkay na. Lawn Three Piece: unstitched kameez, salwar ar chiffon orna."],
  ["products", "ধোয়ার নিয়ম", "জামদানি শুধু ড্রাই ক্লিন করুন। কটনের পণ্য বাসায় ঠান্ডা পানিতে ধোয়া যায়।"],
  ["products", "Dhoyar niyom (Banglish)", "Jamdani shudhu dry clean korben. Cotton er product basay thanda panite dhoya jay."],
  ["warranty", "Selai warranty (Banglish)", "Protiti panjabi, shirt ar three piece e 30 diner selai warranty: selai khule gele Mirpur outlet e ba courier e free te thik kore deya hoy."],
  ["returns", "ফেরত ও রিফান্ড", "ভুল বা নষ্ট পণ্য পেলে ৪৮ ঘণ্টার মধ্যে ছবি সহ জানালে বিনা খরচে বদলে দেওয়া হয়। পণ্য ফেরত আসার পর ৭ কার্যদিবসের মধ্যে বিকাশ বা ব্যাংকে রিফান্ড পাঠানো হয়।"],
  ["returns", "Ferot ar refund (Banglish)", "Vul ba noshto product pele 48 ghontar moddhe chobi shoho janale free te bodle deya hoy. Product ferot ashar por 7 working day er moddhe bKash ba bank e refund pathano hoy."],
  ["payment", "পেমেন্ট পদ্ধতি", "ক্যাশ অন ডেলিভারি, বিকাশ, নগদ এবং SSLCommerz লিংকে কার্ড (ভিসা, মাস্টারকার্ড) দিয়ে পেমেন্ট করা যায়।"],
];

const ids = [];
let made = 0;
async function add(org, owner, list) {
  for (const [i, [topic, title, text]] of list.entries()) {
    const _id = sid(`${org}:${i}:${title}`);
    ids.push(_id);
    if (!(await M.KnowledgeItem.exists({ _id }))) {
      await M.KnowledgeItem.create({ _id, organizationId: org, topic, title, text, language: V.detectLanguage(text), status: "pending", extractedAt: new Date(), hash: sid(`text:${text}`), createdBy: "knowledge seed" });
      made++;
    }
    const item = await M.KnowledgeItem.findById(_id).lean();
    if (item.status === "pending") await knowledge.approve(org, _id, { name: owner.name });
  }
}

async function clear() {
  const saved = (await M.Setting.findById(KEY).lean())?.value;
  if (!saved) return console.log("There is no seeded knowledge");
  const n = (await M.KnowledgeItem.collection.deleteMany({ _id: { $in: saved.ids } })).deletedCount;
  await M.KnowledgeChunk.collection.deleteMany({ itemId: { $in: saved.ids } });
  await M.Setting.deleteOne({ _id: KEY });
  console.log(`Removed ${n} seeded facts`);
}

async function main() {
  await connectDB();
  if (process.argv.includes("--clear")) return runSystem(clear);
  const admin = await runSystem(() => M.User.findOne({ email: { $in: SUPER_ADMIN_EMAILS } }).lean());
  const sample = await runSystem(() => M.Organization.findOne({ name: SAMPLE_SHOP }).select("_id").lean());
  if (!admin) throw new Error("No Super Admin yet");
  const sampleOwner = sample && (await runSystem(() => M.User.findOne({ organizationId: sample._id }).lean()));
  for (const [org, owner, list] of [[admin.organizationId, admin, REAL], ...(sampleOwner ? [[sample._id, sampleOwner, SAMPLE]] : [])]) {
    await runTenant(org, async () => {
      await add(org, owner, list);
      const n = await knowledge.reindex(org);
      const chunks = await M.KnowledgeChunk.countDocuments({ organizationId: org, "vector.0": { $exists: true } });
      console.log(`${org}: ${list.length} facts (${made} new so far), ${n} approved facts indexed, ${chunks} chunks with an embedding`);
    });
  }
  await runSystem(() => M.Setting.updateOne({ _id: KEY }, { $set: { value: { at: new Date(), ids } } }, { upsert: true }));
}
main().then(() => mongoose.disconnect()).then(() => process.exit(0)).catch((e) => { console.error("Knowledge seed:", e.message); process.exit(1); });
