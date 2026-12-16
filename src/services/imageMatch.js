// Which of the shop's products a picture shows: a photo a customer sent in Messenger / Instagram, a photo under a
// comment, a post's picture. Self-hosted only (SRS AI-00), in stages, and it never fails for lack of a vision model:
//   1. OCR (services/pictureText.js: Tesseract, English + Bangla): the printed name, model code ("Product Code : IH 60",
//      "BY 40", "HS30") and price, matched against the catalogue (lib/productMatch.js). A printed price that is the
//      product's own price makes the match surer; the price we quote is always the catalogue's (FR-COM-AR-02).
//   2. Perceptual hash: a 64-bit difference hash (dHash) of the picture, compared with the shop's product photos (the hash
//      of each product photo is kept on the photo, made once). A distance of a few bits = the same picture. A shop's
//      banners share one template (logo, dark blue, "PRICE" box, "Order Now"): two DIFFERENT products' banners came out
//      10 bits apart, so a far match only makes a product a candidate, never the answer by itself.
// Order of trust: the model code read in the picture (with its printed price: surer), then the same picture, then the
// printed price + the kind of product ("Nebulizer" at ৳7,286 = IH 21 when the code strip can't be read), then the name.
// Never a random product of the same category: unsure -> up to three candidates, and the customer is asked which.
//   3. A self-hosted vision model, only when one is loaded (Super Admin → AI): it may add a product the first two missed
//      and a description; without one, stages 1 and 2 are the answer.
// -> { best, candidates: [{ p, score, via }], text, code, price, stages, note }
const { Photo } = require("../models");
const { fetchImage } = require("../lib/web");
const PM = require("../lib/productMatch");
const pictureText = require("./pictureText");

const MAX_BYTES = 6 * 1024 * 1024;
const NEAR_BITS = 10; // of 64: may be the same picture (resized, recompressed, a sticker added) or the same template
const SAME_BITS = 5; // of 64: the same picture

/* ---------- the picture's bytes ---------- */
async function bufferOf(source) {
  if (Buffer.isBuffer(source)) return source;
  const s = String(source || "");
  if (s.startsWith("data:image/")) { const b = Buffer.from(s.slice(s.indexOf(",") + 1), "base64"); return b.length <= MAX_BYTES ? b : null; }
  if (s.startsWith("/photos/")) { const p = await Photo.findById(s.split("/").pop()).select("data").lean().catch(() => null); return p ? Buffer.from(p.data, "base64") : null; }
  if (!/^https:\/\//.test(s)) return null;
  const b = await fetchImage(s, MAX_BYTES).catch(() => null); // public https only (lib/web.js refuses local addresses)
  return b && b.length <= MAX_BYTES ? b : null;
}

/* ---------- perceptual hash (dHash) ---------- */
// JPEG and PNG are decoded in JavaScript (lib/pixels.js); another format has no hash (OCR still reads it)
const pixels = (buffer) => require("../lib/pixels").decode(buffer);
// the picture made 9 × 8 grey (each cell the average of its pixels), then one bit per cell: brighter than the next one
function dhash(buffer) {
  const px = pixels(buffer);
  if (!px || px.w < 9 || px.h < 8) return null;
  const W = 9, H = 8, grey = new Float64Array(W * H), count = new Float64Array(W * H);
  const stepX = Math.max(1, Math.floor(px.w / 180)), stepY = Math.max(1, Math.floor(px.h / 160)); // a sample is enough
  for (let y = 0; y < px.h; y += stepY) {
    const cy = Math.min(H - 1, Math.floor((y * H) / px.h));
    for (let x = 0; x < px.w; x += stepX) {
      const i = (y * px.w + x) * 4, cx = Math.min(W - 1, Math.floor((x * W) / px.w));
      grey[cy * W + cx] += 0.299 * px.d[i] + 0.587 * px.d[i + 1] + 0.114 * px.d[i + 2];
      count[cy * W + cx]++;
    }
  }
  let bits = "";
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits += grey[y * W + x] / (count[y * W + x] || 1) > grey[y * W + x + 1] / (count[y * W + x + 1] || 1) ? "1" : "0";
  return BigInt(`0b${bits}`).toString(16).padStart(16, "0");
}
function distance(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}
// the hash of every product photo of these products, made once and kept on the photo
async function photoHashes(org, products) {
  const ids = [...new Set(products.map((p) => String(p.imageUrl || "")).filter((u) => u.startsWith("/photos/")).map((u) => u.split("/").pop()))];
  if (!ids.length) return new Map();
  const rows = await Photo.find({ _id: { $in: ids }, organizationId: org }).select("dhash").lean();
  const out = new Map(rows.filter((r) => r.dhash).map((r) => [r._id, r.dhash]));
  const missing = rows.filter((r) => !r.dhash).map((r) => r._id).slice(0, 200);
  for (const id of missing) {
    const p = await Photo.findOne({ _id: id, organizationId: org }).select("data").lean();
    const h = p ? dhash(Buffer.from(p.data, "base64")) : null;
    await Photo.updateOne({ _id: id, organizationId: org }, { $set: { dhash: h || "none" } }).catch(() => {});
    if (h) out.set(id, h);
  }
  for (const [k, v] of out) if (v === "none") out.delete(k);
  return out;
}

/* ---------- the stages together ---------- */
async function identify(org, source, products, { vision = true } = {}) {
  const out = { best: null, candidates: [], text: "", code: "", price: null, stages: [], note: "" };
  const buffer = await bufferOf(source);
  if (!buffer) { out.note = "the picture could not be downloaded"; return out; }
  const scores = new Map(); // product id -> { p, score, via: Set }
  const add = (p, score, via) => { const k = String(p._id), x = scores.get(k) || { p, score: 0, via: new Set() }; x.score += score; x.via.add(via); scores.set(k, x); };

  // 1. the printed words
  const read = await pictureText.readText(buffer).catch(() => null);
  if (read?.text) {
    out.stages.push("ocr");
    // what OCR read, plus the same codes with its usual mistakes fixed ("1H 21", "IH 2l" -> "IH 21")
    const fixed = pictureText.fixCodes(read.text);
    const all = [read.text, ...fixed].join("\n");
    out.text = read.text.replace(/\s+/g, " ").trim().slice(0, 600);
    const parsed = pictureText.parse(all);
    out.code = parsed.code || [...PM.codesInText(all)][0] || "";
    out.price = parsed.price ?? parsed.prices?.[0] ?? null;
    const printed = parsed.prices || (parsed.price != null ? [parsed.price] : []);
    const ownPrice = (p) => printed.some((n) => Math.abs((p.price || 0) - n) < 1 || (p.variants || []).some((v) => Math.abs((v.price ?? p.price) - n) < 1));
    const r = PM.resolve(all, products, { max: 5 });
    for (const c of r.candidates) {
      // the price printed in the picture is the product's own price: surer (a banner of the same model with another price
      // still matches by its code)
      add(c.p, c.score + (ownPrice(c.p) ? 3 : 0) + (r.best === c.p ? 2 : 0), c.code ? "code" : "ocr");
    }
    // no code could be read: the printed price and the kind of product the banner names ("Nebulizer", ৳7,286)
    if (!r.candidates.some((c) => c.code) && printed.length) {
      const words = new Set(PM.tokens(all).filter((w) => w.length >= 4));
      const byPrice = products.filter((p) => ownPrice(p) && PM.tokens(p.name).some((w) => w.length >= 4 && words.has(w)));
      if (byPrice.length && byPrice.length <= 3) for (const p of byPrice) add(p, byPrice.length === 1 ? 9 : 5, "price");
    }
  }
  // 2. the picture itself
  const h = dhash(buffer);
  if (h) {
    out.stages.push("hash");
    const hashes = await photoHashes(org, products).catch(() => new Map());
    for (const p of products) {
      const ph = hashes.get(String(p.imageUrl || "").split("/").pop());
      if (!ph) continue;
      const d = distance(h, ph);
      if (d <= SAME_BITS) add(p, 12 - d, "picture");
      else if (d <= NEAR_BITS) add(p, (NEAR_BITS + 1 - d) / 2, "look-alike"); // the same template, maybe another product
    }
  }
  // 3. a vision model, when one is loaded: only adds (never a reason to fail)
  if (vision && require("./vision").visionReady()) {
    const seen = await require("./vision").describePhoto(buffer.length < 4 * 1024 * 1024 ? `data:image/jpeg;base64,${buffer.toString("base64")}` : source, products).catch(() => null);
    if (seen) {
      out.stages.push("vision");
      out.description = seen.text || "";
      if (seen.writing && !out.text) out.text = seen.writing;
      const p = seen.productId && products.find((x) => String(x._id) === String(seen.productId));
      if (p) add(p, 6, "vision");
    }
  }
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score).map((x) => ({ p: x.p, score: x.score, via: [...x.via] }));
  out.candidates = ranked.slice(0, 3);
  const [top, second] = ranked;
  // a look-alike alone (the same banner template) is never the answer: it is a candidate to ask about
  const sure = top && top.via.some((v) => ["code", "picture", "price", "ocr", "vision"].includes(v));
  if (sure && (!second || top.score - second.score >= 2.5 || (top.via.includes("code") && !second.via.includes("code")) || (top.via.includes("picture") && !second.via.includes("picture") && !second.via.includes("code")))) out.best = top.p;
  // the same model code on two listings (an old copy out of stock, "KS 59 Domestic Scale" in stock): the one that can be
  // sold, else the one whose name the picture prints ("DOMESTIC SCALE"). The customer was asked to choose between copies.
  if (!out.best && top?.via.includes("code")) {
    const twins = ranked.filter((c) => c.via.includes("code") && top.score - c.score < 2.5);
    const sellable = twins.filter((c) => inStock(c.p));
    if (twins.length > 1 && sellable.length === 1) out.best = sellable[0].p;
    else if (twins.length > 1) {
      const printed = new Set(PM.tokens(out.text || "").filter((w) => w.length >= 4));
      const fit = (c) => PM.tokens(c.p.name).filter((w) => w.length >= 4 && printed.has(w)).length;
      const pool = sellable.length ? sellable : twins, most = Math.max(...pool.map(fit));
      const tops = pool.filter((c) => fit(c) === most);
      if (most > 0 && tops.length === 1) out.best = tops[0].p;
    }
  }
  return out;
}

const inStock = (p) => !!p.alwaysAvailable || (p.variants || []).some((v) => (v.available ?? 0) > 0) || (!(p.variants || []).length && (p.stock ?? 0) > 0);
module.exports = { identify, dhash, distance, bufferOf, photoHashes };
