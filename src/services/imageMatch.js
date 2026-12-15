// Which of the shop's products a picture shows: a photo a customer sent in Messenger / Instagram, a photo under a
// comment, a post's picture. Self-hosted only (SRS AI-00), in stages, and it never fails for lack of a vision model:
//   1. OCR (services/pictureText.js: Tesseract, English + Bangla): the printed name, model code ("Product Code : IH 60",
//      "BY 40", "HS30") and price, matched against the catalogue (lib/productMatch.js). A printed price that is the
//      product's own price makes the match surer; the price we quote is always the catalogue's (FR-COM-AR-02).
//   2. Perceptual hash: a 64-bit difference hash (dHash) of the picture, compared with the shop's product photos (the hash
//      of each product photo is kept on the photo, made once). A distance of a few bits = the same picture.
//   3. A self-hosted vision model, only when one is loaded (Super Admin → AI): it may add a product the first two missed
//      and a description; without one, stages 1 and 2 are the answer.
// -> { best, candidates: [{ p, score, via }], text, code, price, stages, note }
const { Photo } = require("../models");
const { fetchImage } = require("../lib/web");
const PM = require("../lib/productMatch");
const pictureText = require("./pictureText");

const MAX_BYTES = 6 * 1024 * 1024;
const NEAR_BITS = 10; // of 64: the same picture (resized, recompressed, a sticker added)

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
// JPEG and PNG are decoded in JavaScript (jpeg-js, pngjs); another format has no hash (OCR still reads it)
function pixels(buffer) {
  try {
    if (buffer[0] === 0xff && buffer[1] === 0xd8) { const j = require("jpeg-js").decode(buffer, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 40 }); return { w: j.width, h: j.height, d: j.data }; }
    if (buffer[0] === 0x89 && buffer[1] === 0x50) { const p = require("pngjs").PNG.sync.read(buffer); return { w: p.width, h: p.height, d: p.data }; }
  } catch { /* a broken picture has no hash */ }
  return null;
}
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
    out.text = read.text.replace(/\s+/g, " ").trim().slice(0, 600);
    const parsed = pictureText.parse(read.text);
    out.code = parsed.code || [...PM.codesInText(read.text)][0] || "";
    out.price = parsed.price;
    const r = PM.resolve(read.text, products, { max: 5 });
    for (const c of r.candidates) {
      // the price printed in the picture is the product's own price: surer (a banner of the same model with another price
      // still matches by its code)
      const own = (c.p.variants || []).some((v) => Math.abs((v.price ?? c.p.price) - (parsed.price || -1)) < 1) || Math.abs((c.p.price || 0) - (parsed.price || -1)) < 1;
      add(c.p, c.score + (own ? 3 : 0) + (r.best === c.p ? 2 : 0), "ocr");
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
      if (d <= NEAR_BITS) add(p, 12 - d, "picture");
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
  if (top && (!second || top.score - second.score >= 2.5 || (top.via.includes("picture") && !second.via.includes("picture")))) out.best = top.p;
  return out;
}

module.exports = { identify, dhash, distance, bufferOf, photoHashes };
