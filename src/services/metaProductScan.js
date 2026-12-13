// Products found on the shop's OWN Meta assets: its Meta catalogue, its Facebook Page (posts, uploaded photos, videos)
// and its Instagram posts.
// Nothing is added without a person: connecting a Page or saving a Meta app only ASKS ("Scan your Page for products?").
//   ask(org, reason)            -> the question is shown in Setup → Connections (also after a reload) until answered
//   decide(org, decision, user) -> "auto" (one-time approval, used by WF-COM-017), "preview" or "later" (stops asking)
//   preview(org, opts)          -> rows to look at; nothing is saved except the pictures, kept for a day like an import
//   addApproved(org, approval)  -> scan + add, only with an unused approval made by a person in the last hour
//                                  (WF-COM-017 then counts popularity again: products.popularity)
//   addRows(org, rows, actor)   -> the rows a person ticked in the preview (popularity is counted again right after)
// Prices are only ever copied (FR-COM-AR-02): from the caption / photo text, from the catalogue, or printed inside the
// product picture (services/pictureText.js: OCR or a self-hosted vision model copies the writing, rules take the number).
//   no price anywhere          -> price 0, saved as a draft ("No price written") until the shop writes one
//   price read from a picture  -> saved as a draft too ("Price read from the picture: check it"), reading can be wrong
// Captions go through simple patterns first, then the self-hosted AI through the AI Gateway (knowledge.extract, only
// when its benchmark gate is open; every price it returns must be written in the caption). Demo accounts are never read
// (F41), pictures come only from public https addresses (F43, lib/web.js). A Graph edge Meta refuses (permission,
// token) is reported by name instead of a silent "0 found".
const crypto = require("crypto");
const { Organization, SocialAccount, MetaConnection, CatalogueSync, BusinessPortfolio, Product, InsightSnapshot } = require("../models");
const { graphAll, isDemo } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { fetchImage } = require("../lib/web");
const { audit } = require("../platform/audit");
const productCategory = require("./productCategory");
const importer = require("./bulkProductImport");
const pictureText = require("./pictureText");

const MAX_POSTS = 100, MAX_PHOTOS_READ = 100, MAX_VIDEOS = 25, MAX_ITEMS = 1000, MAX_PHOTOS = 100, MAX_AI = 15, MAX_PICTURE_READS = 25, APPROVAL_MS = 3600e3;
const REASONS = { page: "A Facebook Page was connected", instagram: "An Instagram account was connected", app: "Your Meta app was saved" };
// what the scan calls outside (tests replace them: the real picture download refuses local test addresses)
const deps = { graphAll, fetchImage, readPicture: pictureText.read };

/* ---------- the question and the answer ---------- */
const stateOf = async (org) => (await Organization.findById(org).select("productDiscovery").lean())?.productDiscovery || {};
// the whole object is written: a dotted $set can't go into a field that is null (new workspaces)
const setState = async (org, set) => Organization.updateOne({ _id: org }, { $set: { productDiscovery: { ...(await stateOf(org)), ...set } } });
const realPages = (org) => SocialAccount.find({ organizationId: org, platform: { $in: ["Facebook", "Instagram"] }, health: { $ne: "Disconnected" } }).select("+accessToken").lean().then((r) => r.filter((a) => !isDemo(a.accountId) && !isDemo(a.pageId)));

// Asks once per connection; an earlier "Not now" is not overruled silently: a NEW connection asks again
async function ask(org, reason = "page") {
  if (!(await realPages(org)).length) return false; // nothing to scan yet (a saved app asks again when the Page is connected)
  await setState(org, { pending: true, reason: REASONS[reason] || REASONS.page, askedAt: new Date() });
  return true;
}

async function state(org) {
  const s = await stateOf(org);
  const pages = await realPages(org);
  return {
    pending: !!s.pending && pages.length > 0, reason: s.reason || "", askedAt: s.askedAt || null, decision: s.decision || "", decidedAt: s.decidedAt || null,
    lastRun: s.lastRun || null, running: !!(s.approval && !s.approval.used && Date.now() - new Date(s.approval.at) < APPROVAL_MS && s.approval.started),
    accounts: pages.map((a) => ({ _id: a._id, platform: a.platform, name: a.accountName })),
  };
}

// The person's answer. "auto" makes a one-time approval that the workflow step must show before it adds anything.
async function decide(org, decision, user) {
  if (!["auto", "preview", "later"].includes(decision)) throw fail(400, "Choose Scan & add, Preview first or Not now");
  const set = { pending: false, decision, decidedAt: new Date(), decidedBy: user?.name || "" };
  if (decision === "auto") set.approval = { id: crypto.randomBytes(12).toString("hex"), by: user?.name || "", userId: user?.id || "", at: new Date(), used: false, started: false };
  await setState(org, set);
  await audit(org, "product.meta_scan_decision", { entity: "organization", entityId: org, summary: `Product scan of the Meta assets: ${decision === "auto" ? "scan & add automatically" : decision === "preview" ? "preview first" : "not now"}`, actor: user ? { id: user.id, name: user.name } : null });
  return set.approval?.id || null;
}

/* ---------- reading the captions ---------- */
const PRICE_NEAR = /(?:৳|tk\.?|taka|টাকা|bdt|price|dam|দাম|মূল্য|mullo)\s*[:=-]?\s*([\d০-৯][\d০-৯,]*(?:\.\d+)?)|([\d০-৯][\d০-৯,]*(?:\.\d+)?)\s*(?:৳|tk\b\.?|taka|টাকা|bdt|\/-)/gi;
const SALE_WORDS = /\b(price|dam|order|inbox|size|stock|available|cod|delivery|offer|sale|new arrival|collection)\b|দাম|অর্ডার|ইনবক্স|সাইজ|স্টক|ডেলিভারি|অফার|কালেকশন/i;
// a model / product code in the first lines ("Kitchen Scale KS 32", "Beurer HC 25 …", "Product Code: IH 60")
const MODEL_CODE = /(?:product|item|model)\s*code\s*[:#-]?\s*[A-Za-z0-9-]{2,}|\b[A-Z]{1,4}[- ]?\d{2,4}[A-Z]?\b/;
// "মাত্র" / "only" before a price is a word, not part of the name: "IH 18 Nebulizer – মাত্র৪,২৮৬৳" -> "IH 18 Nebulizer – ৪,২৮৬৳"
const ONLY = /\s*(?:মাত্র|matro|only|just)\s*(?=[৳\d০-৯]|tk|taka|টাকা)/gi;
// hashtags with Bangla vowel signs (\p{M}) go whole ("#সারাদেশে" left "ারাদেশে"); an emoji with its joiners goes, a joiner
// inside a Bangla word ("ব্র‍্যান্ড") stays
const tidy = (s) => String(s || "").replace(/[\u{1D400}-\u{1D7FF}]/gu, (c) => c.normalize("NFKC")).replace(/https?:\/\/\S+/g, " ").replace(/#[\p{L}\p{M}\p{N}_]+/gu, " ").replace(/\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*️?/gu, " ").replace(/️/g, "").replace(ONLY, " ").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
// the shop's footer and call-to-action lines are never a product or its price: "#সারাদেশে ডেলিভারি 150 টাকা",
// "ঢাকার মধ্যে ডেলিভারি চার্জ ৮০ টাকা", "Contact: 017…", "#অর্ডার কনফার্ম করতে … ইনবক্স করুন"
const FOOTER = /delivery|ডেলিভারি|চার্জ|\bcharges?\b|courier|কুরিয়ার|contact|যোগাযোগ|\bcall\b|কল করুন|ইনবক্স|\binbox\b|hotline|হটলাইন|whats ?app|বিকাশ|bkash|নগদ|nagad|অর্ডার কনফার্ম|cash on|ক্যাশ অন|redx|pathao|পরিবহন|সুন্দরবন/i;
const body = (text) => tidy(String(text || "").split(/\r?\n/).filter((l) => !/^\s*\p{Extended_Pictographic}*\s*#/u.test(l) && !FOOTER.test(l)).join("\n"));

// Every price written in the text (copied, never calculated); footer lines don't count
function pricesIn(text) {
  const out = [];
  for (const m of body(text).matchAll(PRICE_NEAR)) { const n = importer.toNumber(m[1] || m[2]); if (n != null && n < 10e6) out.push(n); }
  return out;
}
// The product's name: the first line that reads like a name (no price talk, no phone number)
function nameFrom(text) {
  for (const raw of body(text).split(/\n|[।|]/)) {
    const line = raw.replace(PRICE_NEAR, " ").replace(/\b(price|dam|order now|inbox|call|whats ?app|cod|delivery)\b.*$/i, "").replace(/[:\-–=,.!?]+\s*$/, "").replace(/\s+/g, " ").trim();
    if (line.length >= 3 && line.length <= 90 && /[\p{L}]{2}/u.test(line) && !/(\+?88)?01[3-9]\d{8}/.test(line)) return line;
  }
  return "";
}
const firstLines = (text) => body(text).split("\n").slice(0, 2).join("\n");
// A post looks like it sells something: a price is written, a model code is in its first lines or labelled, or sale
// words with a picture
const looksLikeProduct = (text, hasPicture) => !!tidy(text) && (pricesIn(text).length > 0 || MODEL_CODE.test(firstLines(text)) || !!fieldsOf(body(text)).model || (hasPicture && SALE_WORDS.test(tidy(text))));

// A guessed name (the first line of a caption) must read like a product, not like marketing copy
const PRICE_WORDS_ONLY = /^[\s•*·:ঃ-]*(?:(?:price|mrp|regular|discount|offer|sale|special|only|দাম|মূল্য|ডিসকাউন্ট|অফার|রেগুলার|মাত্র)[\s:ঃ-]*)+$/i;
const PROMO = /%|\b(all|our|your|we|best|approved|guarantee\w*|discount|offer|free|welcome|stay tuned|lowest|highest)\b|আপনার|আমাদের|আমরা|সেরা|বেস্ট|অফার|ডিসকাউন্ট|ফ্রি|সংগ্রহ করুন|উপলক্ষে|স্বাগতম|\border(?:ing)?\b|\binbox\b|অর্ডার|ইনবক্স|করতে|করুন|পণ্যের কোড/i;
// up to 8 words (10 with a model code: "Beurer Style Pro HS30 High End Triple Ionic Hair Straightener"), never the Page's own name
const goodName = (n, pages = []) => !!n && n.length <= 70 && n.split(/\s+/).length <= (CODE_IN.test(n) ? 10 : 8) && !PROMO.test(n) && !PRICE_WORDS_ONLY.test(n) && !pages.some((p) => p && n.toLowerCase().includes(String(p).toLowerCase()));
// the name of a caption without labels: its first line, or one of the next two lines when that one carries a model code
// or names a known kind of product (a promo headline above "Beurer Eplilator - HL 70")
function guessName(clean, pages) {
  const lines = clean.split("\n").map((l) => l.replace(PRICE_NEAR, " ").replace(/[:\-–=,.!?]+\s*$/, "").replace(/\s+/g, " ").trim()).filter((l) => /[\p{L}]{2}/u.test(l)).slice(0, 3);
  return lines.find((l, i) => goodName(l, pages) && (i === 0 || (!l.includes(",") && (CODE_IN.test(l) || !!productCategory.classify({ name: l }).subCategory)))) || "";
}

// A caption that names its product only in a hashtag ("#Beurer_Illuminated_cosmetics_mirror"): three or more words
// joined by "_", read as a name when they name a known kind of product or carry a model code
function hashtagName(text, pages) {
  for (const m of String(text || "").matchAll(/#([\p{L}\p{N}]+(?:_[\p{L}\p{N}]+){2,})/gu)) {
    const n = m[1].replace(/_/g, " ").trim();
    if (goodName(n, pages) && (CODE_IN.test(n) || productCategory.classify({ name: n }).subCategory)) return n;
  }
  return "";
}

// Labelled lines of a product post: "✅ ব্রান্ডঃ Beurer", "✅ মডেলঃ KS 59", "✅ ডিসকাউন্ট দামঃ 4,572 টাকা (15% OFF)", "• Price:1750 Taka"
const label = (words) => new RegExp(`^[\\s•\\-*·]*(?:${words})(?:\\s*[:ঃ=\\-–]\\s*|\\s+)(\\S.*)$`, "i");
const FIELDS = [
  ["brand", label("ব্র্যান্ড|ব্রান্ড|ব্রেন্ড|brand")],
  ["model", label("মডেল|model(?: no\\.?| number)?|product code|item code")],
  ["sale", label("ডিসকাউন্ট দাম|ডিসকাউন্ট মূল্য|অফার দাম|অফার মূল্য|বিশেষ মূল্য|discount price|offer price|sale price|special price")],
  ["price", label("দাম|মূল্য|price|mrp|regular price|রেগুলার দাম|রেগুলার মূল্য")],
];
function fieldsOf(clean) {
  const f = {};
  for (const line of String(clean || "").split("\n")) {
    for (const [k, re] of FIELDS) { const m = re.exec(line); if (m) { if (!f[k] && m[1].trim()) f[k] = m[1].trim().slice(0, 120); break; } }
  }
  return f;
}
// the number of a labelled price line ("4,572 টাকা (15% OFF)" -> 4572; a percentage is not a price)
const labelledPrice = (v) => { const m = /([\d০-৯][\d০-৯,]*(?:\.\d+)?)(?!\s*%)/.exec(String(v || "").replace(/\(?\d+\s*%[^)]*\)?/g, " ")); return m ? importer.toNumber(m[1]) : null; };
const CODE_IN = /\b[A-Z]{1,4}[- ]?\d{1,4}[A-Z]?\b/;

function fromFields(clean, f, pages) {
  const price = f.sale ? labelledPrice(f.sale) : f.price ? labelledPrice(f.price) : null;
  if (!f.model && !(f.brand && price != null)) return null;
  const brand = f.brand && /^[\p{L}\p{N} .&'-]{2,30}$/u.test(f.brand) ? f.brand : "";
  const headline = nameFrom(clean);
  let name, sku;
  if (f.model) {
    sku = (CODE_IN.exec(f.model) || [])[0] || "";
    const words = f.model.replace(CODE_IN, " ").replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 1);
    // a headline with another model code in it names a second product ("HEM7120" + "Bionime GM300"): not this one's name
    const other = (CODE_IN.exec(headline) || [])[0];
    const fits = goodName(headline, pages) && headline.length <= 45 && !(other && other.replace(/[- ]/g, "") !== String(sku).replace(/[- ]/g, ""));
    name = words.length ? f.model : `${sku || f.model}${fits ? ` – ${headline}` : ""}`;
    if (brand && !name.toLowerCase().includes(brand.toLowerCase())) name = `${brand} ${name}`;
  } else {
    name = headline;
    sku = (CODE_IN.exec(headline) || [])[0] || "";
    if (!goodName(name, pages)) return null;
  }
  return { name: name.slice(0, 200), sku, brand, price, via: "fields" };
}

// Candidates from one caption: labelled fields, then "Name - 1200 tk" lines, then the AI (gated), then one product
// named after its first line (only when that line reads like a product name)
async function fromCaption(org, text, ctx) {
  const clean = body(text), pages = ctx.pages || [];
  const fielded = fromFields(clean, fieldsOf(clean), pages);
  if (fielded) return [fielded];
  // a "name" that itself holds a price or price talk is a sentence, not a product line ("Price 2500 tk, with hijab 2900 tk")
  // a number is only a price when it is written as one somewhere (৳ / tk / price …): "Kitchen Scale KS 32" costs nothing yet
  const written = new Set(pricesIn(clean));
  const lines = importer.rowsFromTextPatterns(clean, ctx.source).filter((r) => written.has(r.price) && !pricesIn(r.name).length && !PRICE_WORDS_ONLY.test(r.name) && !/^(price|dam|offer|only|now|with|দাম|মূল্য)\b/i.test(r.name) && !/\d{3,}/.test(r.name));
  // the pattern's heading is not a category here (a Bangla sentence has no capitals): the name sorts the product
  if (lines.length) return lines.map((r) => ({ name: r.name, price: r.price, sku: r.sku, category: "", via: "pattern" }));
  if (ctx.ai.left > 0) {
    ctx.ai.left--;
    const rows = await importer.rowsFromTextAI(org, clean, ctx.source, ctx.warnings).catch(() => null);
    if (rows?.length) return rows.filter((r) => !PRICE_WORDS_ONLY.test(r.name)).map((r) => ({ name: r.name, price: r.price, sku: r.sku, category: r.category, brand: r.brand, variants: r.variants, via: "ai" }));
    if (rows === null) ctx.ai.left = 0; // gate closed: patterns only for the rest
  }
  const name = guessName(clean, pages) || hashtagName(text, pages), prices = [...new Set(pricesIn(clean))];
  // a list of 3+ prices we could not read line by line is left out: one product named after the headline is worse
  if (prices.length > 2 || !name) return [];
  return [{ name, price: prices.length === 1 ? prices[0] : null, via: "rules" }];
}

/* ---------- the sources: every item as { kind, id, text, picture, e, permalink, day } ---------- */
const recordEngagement = (org, accountId, postId, day, e) => InsightSnapshot.updateOne({ organizationId: org, level: "post", metaId: postId, day, breakdown: "" }, { $set: { kind: "organic", accountId, source: "meta", verified: true, syncedAt: new Date(), engagement: e } }, { upsert: true }).catch(() => {});
const dayOf = (t) => String(t || "").slice(0, 10) || new Date().toISOString().slice(0, 10);
const total = (x) => x?.summary?.total_count || 0;

// One Graph edge; Meta's refusal (no permission, old token) becomes a note with the edge's name, never a silent 0
async function edge(label, path, token, params, max, notes) {
  try { return await deps.graphAll(path, { token, params }, max); }
  catch (e) {
    const msg = String(e.message || e).slice(0, 160);
    notes.push(/permission|\(#(10|200|283)\)|OAuth|token|scope|not authori[sz]ed/i.test(msg) ? `${label}: Meta did not allow reading them (${msg}). Connect the Page again and allow every permission asked.` : `${label}: could not be read (${msg})`);
    return [];
  }
}

async function facebookItems(a, notes) {
  const token = decrypt(a.accessToken), id = a.accountId, items = [];
  // every post the Page published (no date limit: a shop's products are often in old posts)
  for (const p of await edge("Posts", `/${id}/posts`, token, { fields: "id,message,created_time,permalink_url,full_picture,attachments{media,type,title,description,subattachments{media,title,description}},reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares", limit: 50 }, MAX_POSTS, notes)) {
    const at = p.attachments?.data?.[0];
    const text = [p.message, at?.title && !String(p.message || "").includes(at.title) ? at.title : ""].filter(Boolean).join("\n");
    items.push({ kind: "post", id: p.id, text, picture: p.full_picture || at?.media?.image?.src || at?.subattachments?.data?.[0]?.media?.image?.src || "", e: { reactions: total(p.reactions), comments: total(p.comments), shares: p.shares?.count || 0 }, permalink: p.permalink_url || "", day: dayOf(p.created_time) });
  }
  // photos the Page uploaded: one product per photo, its caption often holds the name and the price
  for (const p of await edge("Photos", `/${id}/photos`, token, { type: "uploaded", fields: "id,name,images,link,created_time,likes.summary(true).limit(0),comments.summary(true).limit(0)", limit: 100 }, MAX_PHOTOS_READ, notes)) {
    const best = (p.images || []).slice().sort((x, y) => (y.width || 0) - (x.width || 0)).find((i) => (i.width || 0) <= 1280) || p.images?.[0];
    items.push({ kind: "photo", id: p.id, text: p.name || "", picture: best?.source || "", e: { reactions: total(p.likes), comments: total(p.comments) }, permalink: p.link || "", day: dayOf(p.created_time) });
  }
  // videos and reels: title / description, the largest thumbnail, views
  for (const v of await edge("Videos", `/${id}/videos`, token, { fields: "id,title,description,picture,thumbnails{uri,width,is_preferred},permalink_url,created_time,views,likes.summary(true).limit(0),comments.summary(true).limit(0)", limit: 25 }, MAX_VIDEOS, notes)) {
    const thumb = (v.thumbnails?.data || []).slice().sort((x, y) => (y.is_preferred - x.is_preferred) || (y.width || 0) - (x.width || 0))[0]?.uri || v.picture || "";
    items.push({ kind: "video", id: v.id, text: [v.title, v.description].filter(Boolean).join("\n"), picture: thumb, e: { reactions: total(v.likes), comments: total(v.comments), views: Number(v.views) || 0 }, permalink: !v.permalink_url ? "" : /^https:\/\//.test(v.permalink_url) ? v.permalink_url : `https://www.facebook.com${v.permalink_url.startsWith("/") ? "" : "/"}${v.permalink_url}`, day: dayOf(v.created_time) });
  }
  return items;
}

async function instagramItems(a, notes) {
  const token = decrypt(a.accessToken), items = [];
  for (const m of await edge("Instagram posts", `/${a.accountId}/media`, token, { fields: "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count", limit: 25 }, MAX_POSTS, notes)) {
    items.push({ kind: "instagram", id: `ig:${m.id}`, postId: m.id, text: m.caption || "", picture: m.media_type === "VIDEO" ? m.thumbnail_url || "" : m.media_url || "", e: { reactions: m.like_count || 0, comments: m.comments_count || 0 }, permalink: m.permalink || "", day: dayOf(m.timestamp) });
  }
  return items;
}

// Items -> product rows. An item whose words name no product but that has a picture is kept for the picture reading.
async function rowsOf(org, a, items, ctx) {
  const out = [];
  for (const it of items) {
    const postId = it.postId || it.id;
    await recordEngagement(org, a.accountId, postId, it.day, it.e);
    const source = { kind: it.kind, id: it.id, postId, postIds: [postId], permalink: it.permalink };
    const from = `${it.kind === "instagram" ? "Instagram post" : it.kind === "photo" ? "Facebook photo" : it.kind === "video" ? "Facebook video" : "Facebook post"} · ${a.accountName}`;
    const found = looksLikeProduct(it.text, !!it.picture) ? await fromCaption(org, it.text, { ...ctx, source: `${a.accountName} ${it.kind}` }) : [];
    if (!found.length) {
      if (it.picture && it.kind !== "post") ctx.unread.push({ it, source, from, page: a.accountName }); // a photo / video: its picture may name the product
      else if (it.picture && !tidy(it.text)) ctx.unread.push({ it, source, from, page: a.accountName }); // a post with a picture and no words
      continue;
    }
    // several products in one post share no picture (each gets its own photo when the Page uploaded one)
    found.forEach((f, i) => out.push({ ...f, description: body(it.text).slice(0, 1000), picture: found.length === 1 ? it.picture : "", engagement: it.e, from,
      metaSource: { ...source, id: found.length > 1 ? `${it.id}:${i + 1}` : it.id } }));
  }
  return out;
}

// The shop's Meta catalogue (only with catalog_management); items MarketingFlow itself sent there are not taken back
async function catalogueItems(org) {
  const c = await MetaConnection.findOne({ organizationId: org, status: "Connected" }).select("+token").lean();
  if (!c?.token || !(c.scopes || []).includes("catalog_management")) return { rows: [], note: "" };
  const token = decrypt(c.token), ids = new Set();
  const cfg = await CatalogueSync.findOne({ organizationId: org, source: "meta" }).lean();
  if (cfg?.catalogId && !isDemo(cfg.catalogId)) ids.add(cfg.catalogId);
  for (const b of await BusinessPortfolio.find({ organizationId: org }).lean()) {
    if (isDemo(b.businessId)) continue;
    for (const x of await deps.graphAll(`/${b.businessId}/owned_product_catalogs`, { token, params: { fields: "id", limit: 50 } }).catch(() => [])) if (!isDemo(x.id)) ids.add(x.id);
  }
  const ours = new Set((await Product.find({ organizationId: org }).select("_id").lean()).map((p) => p._id));
  const rows = [];
  for (const id of [...ids].slice(0, 5)) {
    const items = await deps.graphAll(`/${id}/products`, { token, params: { fields: "id,retailer_id,name,price,availability,image_url,description,brand,category,product_type", limit: 200 } }, MAX_ITEMS).catch(() => []);
    for (const x of items) {
      if (!x.name || ours.has(String(x.retailer_id || "").split("_")[0])) continue;
      const price = importer.toNumber(String(x.price || "").replace(/[A-Za-z]{3}/g, ""));
      rows.push({ name: String(x.name).slice(0, 200), sku: String(x.retailer_id || "").slice(0, 64), price, category: x.product_type || x.category || "", brand: x.brand || "", stock: /out of stock/i.test(x.availability || "") ? 0 : null,
        description: String(x.description || "").slice(0, 1000), picture: x.image_url || "", via: "catalogue", metaSource: { kind: "catalogue", id: `cat:${x.id}`, postId: "", postIds: [], permalink: "" }, from: "Meta catalogue" });
    }
  }
  return { rows, note: "" };
}

/* ---------- pictures: downloaded once, read when the words were not enough ---------- */
async function pictureOf(ctx, url) {
  if (!url) return null;
  if (!ctx.pictures.has(url)) ctx.pictures.set(url, await deps.fetchImage(url).catch(() => null));
  return ctx.pictures.get(url);
}
async function readPictureOf(ctx, url, exclude) {
  if (ctx.reads.left <= 0) return null;
  const buffer = await pictureOf(ctx, url);
  if (!buffer) return null;
  ctx.reads.left--;
  const r = await deps.readPicture(buffer).catch(() => null);
  if (!r) { ctx.reads.failed++; return null; }
  ctx.reads.done++;
  return { ...pictureText.parse(r.text, { exclude }), via: r.via };
}

/* ---------- scan: every source, one list ---------- */
const normName = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function scan(org, { accountIds = null, useAI = true, readPictures = true } = {}) {
  const ctx = { ai: { left: useAI ? MAX_AI : 0 }, warnings: [], pages: [], unread: [], pictures: new Map(), reads: { left: readPictures ? MAX_PICTURE_READS : 0, done: 0, failed: 0 } }, sources = [], found = [];
  const accounts = (await realPages(org)).filter((a) => !accountIds?.length || accountIds.includes(a._id));
  ctx.pages = (await realPages(org)).map((a) => a.accountName).filter(Boolean);
  for (const a of accounts) {
    const notes = [];
    if (a.platform === "Facebook" && a.scopes?.length && !a.scopes.includes("pages_read_engagement")) notes.push("Posts: the Page was connected without \"pages_read_engagement\". Connect it again and allow it.");
    if (a.platform === "Instagram" && a.scopes?.length && !a.scopes.includes("instagram_basic")) notes.push("Instagram posts: connected without \"instagram_basic\". Connect it again and allow it.");
    try {
      const items = a.platform === "Facebook" ? await facebookItems(a, notes) : await instagramItems(a, notes);
      const before = ctx.unread.length;
      const rows = await rowsOf(org, a, items, ctx);
      found.push(...rows);
      sources.push({ name: a.accountName, platform: a.platform, read: items.length, found: rows.length, unread: ctx.unread.length - before, ...(notes.length ? { notes, error: rows.length || items.length ? "" : notes[0] } : {}) });
    } catch (e) { sources.push({ name: a.accountName, platform: a.platform, read: 0, found: 0, error: e.message.slice(0, 200), notes }); }
  }
  if (!accountIds?.length) {
    try { const c = await catalogueItems(org); if (c.rows.length) { sources.push({ name: "Meta catalogue", platform: "Catalogue", found: c.rows.length }); found.push(...c.rows); } }
    catch (e) { sources.push({ name: "Meta catalogue", platform: "Catalogue", found: 0, error: e.message.slice(0, 200) }); }
  }

  // pictures, within a budget: first the price of products whose words had none, then photos / videos without words
  const pages = accounts.map((a) => a.accountName);
  for (const r of found) {
    if (r.price != null || !r.picture || ctx.reads.left <= 0) continue;
    const seen = await readPictureOf(ctx, r.picture, pages);
    if (seen?.price != null) Object.assign(r, { price: seen.price, needsCheck: true, priceFrom: "picture" });
    if (seen?.code && !r.sku) r.sku = seen.code;
  }
  let fromPictures = 0;
  for (const u of ctx.unread) {
    if (ctx.reads.left <= 0) break;
    const seen = await readPictureOf(ctx, u.it.picture, pages);
    // only a picture that clearly shows a product for sale: a printed price or a product code (a logo or a greeting is not)
    if (!seen || (seen.price == null && !seen.code)) continue;
    const name = seen.name || (goodName(nameFrom(u.it.text), ctx.pages) ? nameFrom(u.it.text) : "") || seen.code;
    if (!name) continue;
    fromPictures++;
    found.push({ name, sku: seen.code || "", price: seen.price, needsCheck: seen.price != null, priceFrom: seen.price != null ? "picture" : "", via: seen.via === "vision" ? "picture (vision)" : "picture (OCR)",
      description: body(u.it.text).slice(0, 1000), picture: u.it.picture, engagement: u.it.e, from: u.from, metaSource: u.source });
  }
  if (ctx.unread.length && readPictures && !pictureText.available()) ctx.warnings.push("Pictures were not read: the picture reader (Tesseract OCR) is not installed on this server.");
  if (ctx.unread.length > ctx.reads.done + ctx.reads.failed && ctx.reads.left <= 0) ctx.warnings.push(`${ctx.unread.length} photos or videos without a written product: the first ${MAX_PICTURE_READS} pictures were read, scan again for more.`);

  // the same product once (SKU, else name). Found in several posts / photos: one product that keeps all of them
  // (popularity counts each), a written price wins over one read from a picture, the product's own photo wins.
  const byKey = new Map(), merged = [];
  for (const r of found) {
    const keys = [r.sku ? `sku:${r.sku.toLowerCase()}` : null, `name:${normName(r.name)}`].filter(Boolean);
    const prev = keys.map((k) => byKey.get(k)).find(Boolean);
    if (!prev) { merged.push(r); keys.forEach((k) => byKey.set(k, r)); continue; }
    const better = (prev.price == null && r.price != null) || (prev.needsCheck && r.price != null && !r.needsCheck);
    if (better) Object.assign(prev, { price: r.price, needsCheck: !!r.needsCheck, priceFrom: r.priceFrom || "" });
    if (!prev.picture && r.picture) prev.picture = r.picture;
    if (!prev.sku && r.sku) prev.sku = r.sku;
    prev.metaSource.postIds = [...new Set([...(prev.metaSource.postIds || []), ...(r.metaSource.postIds || [])])].slice(0, 20);
    if (r.engagement) prev.engagement = Object.fromEntries(["reactions", "comments", "shares", "views"].map((k) => [k, (prev.engagement?.[k] || 0) + (r.engagement[k] || 0)]));
    keys.forEach((k) => byKey.set(k, prev));
  }

  // already in Products: marked, never changed
  const existing = await Product.find({ organizationId: org, $or: [{ "metaSource.id": { $in: merged.map((r) => r.metaSource.id) } }, { sku: { $in: merged.map((r) => r.sku).filter(Boolean) } }, { name: { $in: merged.map((r) => r.name) } }] }).select("name sku metaSource").lean();
  const isKnown = (r) => existing.some((p) => p.metaSource?.id === r.metaSource.id || (r.sku && p.sku === r.sku) || normName(p.name) === normName(r.name));
  let photos = 0;
  const rows = [];
  for (const [i, r] of merged.entries()) {
    const duplicate = isKnown(r);
    let image = "";
    if (!duplicate && r.picture && photos < MAX_PHOTOS) {
      const buffer = await pictureOf(ctx, r.picture);
      if (buffer) { const saved = await importer.keepPhoto(org, { name: r.name, buffer }); if (saved.url) { image = saved.url; photos++; } }
    }
    const cat = productCategory.classify({ name: r.name, category: r.category || "", description: r.description || "" });
    rows.push({
      key: `m${i + 1}`, name: r.name, sku: r.sku || "", price: r.price ?? null, priceMissing: r.price == null, needsCheck: !!r.needsCheck, priceFrom: r.priceFrom || (r.price != null ? "text" : ""),
      category: r.category || "General", brand: r.brand || "", stock: r.stock ?? null,
      description: r.description || "", images: image ? [image] : [], variants: (r.variants || []).filter((v) => v.price != null), via: r.via, from: r.from, engagement: r.engagement || null,
      mainCategory: cat.mainCategory || "", subCategory: cat.subCategory || "", format: cat.format || "", platform: cat.platform || "", audience: cat.audience || "",
      metaSource: { ...r.metaSource, priceFrom: r.priceFrom || "" }, duplicate,
    });
  }
  const fresh = rows.filter((r) => !r.duplicate);
  return {
    rows, sources, warnings: [...new Set(ctx.warnings)].slice(0, 10),
    summary: { found: rows.length, new: fresh.length, duplicates: rows.length - fresh.length, priceMissing: fresh.filter((r) => r.priceMissing).length, priceFromPicture: fresh.filter((r) => r.needsCheck).length, fromPictures, picturesRead: ctx.reads.done },
  };
}

const preview = (org, opts = {}) => scan(org, opts);

// Saves rows: existing products are never changed (mode "skip"); rows without a written price, or with a price read
// from a picture, become drafts
async function save(org, rows, actor, how) {
  const fresh = rows.filter((r) => !r.duplicate).map((r) => ({ ...r, categoryManual: false }));
  const result = { created: 0, updated: 0, skipped: rows.length - fresh.length, drafts: fresh.filter((r) => r.price == null || r.needsCheck).length, failed: [] };
  for (let i = 0; i < fresh.length; i += 200) {
    const r = await importer.commit(org, { rows: fresh.slice(i, i + 200), mode: "skip", missingPrice: "draft", defaultStock: 0, file: `Meta assets (${how})`, batch: `meta-scan-${Date.now()}` }, actor);
    result.created += r.created; result.updated += r.updated; result.skipped += r.skipped; result.failed.push(...r.failed);
  }
  return result;
}

async function finish(org, mode, scanned, result, actor) {
  const lastRun = { at: new Date(), mode, found: scanned.summary.found, created: result.created, skipped: result.skipped, drafts: result.drafts, failed: result.failed.length, sources: scanned.sources, warnings: scanned.warnings, picturesRead: scanned.summary.picturesRead || 0 };
  await setState(org, { lastRun });
  await audit(org, "product.meta_scan", { entity: "product", summary: `Products from the Meta assets (${mode}): ${scanned.summary.found} found, ${result.created} added (${result.drafts} as drafts: no price written or a price read from a picture), ${result.skipped} already there or skipped`, after: lastRun, actor });
  return lastRun;
}

// Popularity right after products came in, so the Page's best posts show at once (never fails the import)
const countPopularity = (org, actor) => require("./productPopularity").refresh(org, { by: actor }).catch(() => null);

// The rows a person ticked in the preview
async function addRows(org, rows, actor) {
  if (!Array.isArray(rows) || !rows.length) throw fail(400, "Tick at least one product");
  if (rows.length > 1000) throw fail(400, "At most 1000 products at once");
  const result = await save(org, rows, actor, "preview");
  const lastRun = await finish(org, "preview", { summary: { found: rows.length }, sources: [], warnings: [] }, result, actor);
  const popularity = await countPopularity(org, actor);
  return { ...result, lastRun, popular: popularity?.popular ?? null };
}

// "Scan & add automatically": only with the approval the person made by pressing the button (used once).
// Popularity is counted by the next step of WF-COM-017 (products.popularity).
async function addApproved(org, { approvalId, accountIds = null, useAI = true, readPictures = true } = {}) {
  const s = await stateOf(org), a = s.approval;
  if (!a || !approvalId || a.id !== approvalId) return { stop: true, reason: "no approval from a person" };
  if (a.used) return { stop: true, reason: "this approval was already used" };
  if (Date.now() - new Date(a.at) > APPROVAL_MS) return { stop: true, reason: "the approval is older than an hour" };
  const took = await Organization.updateOne({ _id: org, "productDiscovery.approval.id": approvalId, "productDiscovery.approval.used": false }, { $set: { "productDiscovery.approval.used": true, "productDiscovery.approval.started": true } });
  if (!took.modifiedCount) return { stop: true, reason: "this approval was already used" };
  const actor = { id: a.userId || null, name: a.by || "approved scan" };
  const scanned = await scan(org, { accountIds, useAI, readPictures });
  const result = await save(org, scanned.rows, actor, "scan & add");
  const lastRun = await finish(org, "auto", scanned, result, actor);
  return { found: lastRun.found, created: lastRun.created, drafts: lastRun.drafts, skipped: lastRun.skipped };
}

module.exports = { ask, state, decide, preview, scan, addRows, addApproved, _deps: deps, _test: { hashtagName, pricesIn, nameFrom, looksLikeProduct, fromCaption, tidy, fieldsOf, goodName } };
