// Product photos and photos the shop sends in chats (models/Photo.js).
// The browser makes them small first, so they fit in the database; Facebook and Instagram fetch them from /photos/<id>.
const { Photo, Product } = require("../models");
const { fail } = require("../lib/errors");
const { PUBLIC_BASE_URL } = require("../config");

const MAX_BYTES = 1.5 * 1024 * 1024;
const CHAT_PHOTO_DAYS = 7;

// "data:image/jpeg;base64,..." -> a saved Photo. Returns its path "/photos/<id>".
async function savePhoto(org, dataUrl, { kind = "product", productId = null } = {}) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw fail(400, "Choose a JPG, PNG or WebP photo");
  const size = Math.floor((m[2].length * 3) / 4);
  if (size > MAX_BYTES) throw fail(400, "The photo is too big (max 1.5 MB)");
  const photo = await Photo.create({ organizationId: org, kind, productId, mimeType: m[1], data: m[2], size });
  return `/photos/${photo._id}`;
}

// A product's new photo (the old one is deleted)
async function setProductPhoto(org, productId, dataUrl) {
  const product = await Product.findOne({ _id: productId, organizationId: org });
  if (!product) throw fail(404, "Product not found");
  const url = await savePhoto(org, dataUrl, { kind: "product", productId });
  const old = product.imageUrl;
  product.images = [url, ...picturesOf(product).filter((x) => x !== old)];
  product.imageUrl = url;
  await dropFile(org, productId, old);
  await product.save();
  return url;
}

/* ---------- several pictures of one product: the first one is the cover ---------- */
const MAX_PICTURES = 10;
const picturesOf = (p) => [...new Set([p.imageUrl, ...(p.images || [])].filter(Boolean))];
const dropFile = async (org, productId, url) => { if (String(url || "").startsWith("/photos/")) await Photo.deleteOne({ _id: url.split("/").pop(), organizationId: org, productId }); };
async function addPicture(org, productId, dataUrl) {
  const product = await Product.findOne({ _id: productId, organizationId: org });
  if (!product) throw fail(404, "Product not found");
  const now = picturesOf(product);
  if (now.length >= MAX_PICTURES) throw fail(400, `At most ${MAX_PICTURES} pictures per product`);
  const url = await savePhoto(org, dataUrl, { kind: "product", productId });
  Object.assign(product, { images: [...now, url], imageUrl: now[0] || url });
  await product.save();
  return product.images;
}
// The new order, or fewer pictures: only pictures the product already has
async function setPictures(org, productId, urls) {
  const product = await Product.findOne({ _id: productId, organizationId: org });
  if (!product) throw fail(404, "Product not found");
  const now = picturesOf(product), next = [...new Set([].concat(urls || []).map(String))].filter((u) => now.includes(u));
  Object.assign(product, { images: next, imageUrl: next[0] || "" });
  await product.save();
  for (const u of now.filter((x) => !next.includes(x))) await dropFile(org, productId, u);
  return next;
}

// GET /photos/:id  (public: Facebook and Instagram download it from here)
async function servePhoto(req, res) {
  let photo = null;
  try { photo = await Photo.findById(String(req.params.id).replace(/\.\w+$/, "")).lean(); } catch { /* bad id */ }
  if (!photo) { res.statusCode = 404; return res.end("Not found"); }
  res.setHeader("Content-Type", photo.mimeType);
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable"); // a new photo always gets a new id
  res.end(Buffer.from(photo.data, "base64"));
}

// Full address Facebook can download: "/photos/x" -> "https://your-site/photos/x". null when the server isn't public.
function publicPhotoUrl(url) {
  if (/^https:\/\//.test(url || "")) return url;
  if (!url || !/^https:\/\//.test(PUBLIC_BASE_URL) || /localhost|127\.0\.0\.1/.test(PUBLIC_BASE_URL)) return null;
  return PUBLIC_BASE_URL + url;
}

// Photos sent from the Inbox are only needed for a few days
async function sweepChatPhotos() {
  await Photo.deleteMany({ kind: "chat", createdAt: { $lt: new Date(Date.now() - CHAT_PHOTO_DAYS * 86400e3) } });
}

module.exports = { savePhoto, setProductPhoto, addPicture, setPictures, picturesOf, servePhoto, publicPhotoUrl, sweepChatPhotos };
