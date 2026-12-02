// Creative & media studio (SRS 7.5, 11.9): designs are made from SVG templates filled with text, prices, brand colours,
// logo and product photos, then rendered to PNG here. No AI image service is called.
const crypto = require("crypto");
const browser = require("../lib/browser");
const { CreativeTemplate, CreativeAsset, CreativeVariant, CreativePreset, Photo, Product } = require("../models");
const { fail } = require("../lib/errors");
const storage = require("../platform/storage");
const studio = require("./studio");
const { priceOf } = require("./stock");
const { fetchPage } = require("../lib/web");

// Sizes the platforms use, with the area that stays free of their buttons (safe area, in %)
const PRESETS = {
  square: { name: "Square 1:1", width: 1080, height: 1080, safe: { top: 5, bottom: 5 } },
  portrait: { name: "Portrait 4:5", width: 1080, height: 1350, safe: { top: 5, bottom: 8 } },
  story: { name: "Story / Reel 9:16", width: 1080, height: 1920, safe: { top: 14, bottom: 20 } },
  landscape: { name: "Link 1.91:1", width: 1200, height: 628, safe: { top: 6, bottom: 6 } },
  cover: { name: "Page cover", width: 1640, height: 624, safe: { top: 8, bottom: 8 } },
};
// The built-in sizes plus the shop's own (FR-MKT-CRE-04)
async function presetsOf(org) {
  const own = await CreativePreset.find({ organizationId: org, active: true }).lean();
  return { ...PRESETS, ...Object.fromEntries(own.map((p) => [p.key, { name: p.name, width: p.width, height: p.height, safe: { top: p.safeTop, bottom: p.safeBottom }, format: p.format, own: true, _id: p._id }])) };
}
function checkPreset(d) {
  if (d.key !== undefined && (!/^[a-z0-9_]{2,30}$/.test(d.key) || PRESETS[d.key])) throw fail(400, "Key: 2-30 small letters, numbers or _ (not a built-in one)");
  for (const k of ["width", "height"]) if (d[k] !== undefined) { d[k] = Math.round(Number(d[k])); if (!(d[k] >= 200 && d[k] <= 4096)) throw fail(400, "Width and height: 200 to 4096 pixels"); }
  for (const k of ["safeTop", "safeBottom"]) if (d[k] !== undefined) d[k] = Math.max(0, Math.min(40, Number(d[k]) || 0));
  if (d.format !== undefined && !FORMATS[d.format]) throw fail(400, "Format: png, jpeg or webp");
}
const FORMATS = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };
const LIMITS = { image: { maxBytes: 8 * 1024 * 1024, minWidth: 320 }, video: { maxBytes: 100 * 1024 * 1024, minSec: 3, maxSec: 90 } };

// {{slot}} = text (escaped, wrapped by {{text:slot,x,y,width,size,lines,anchor,weight,color}}), {{image:slot,x,y,w,h,radius}}
const SEED = [
  { key: "product_focus", name: "Product focus", slots: ["headline", "price", "cta", "photo"], svg: `<rect width="100%" height="100%" fill="{{primary}}"/><circle cx="{{W*0.9}}" cy="{{H*0.1}}" r="{{W*0.35}}" fill="{{secondary}}" opacity=".35"/>{{image:photo,{{W*0.1}},{{H*0.1}},{{W*0.8}},{{H*0.5}},40}}{{text:headline,{{W*0.5}},{{H*0.69}},{{W*0.84}},{{W*0.062}},2,middle,700,{{text}}}}<rect x="{{W*0.28}}" y="{{H*0.79}}" width="{{W*0.44}}" height="{{W*0.1}}" rx="{{W*0.05}}" fill="{{text}}"/>{{text:price,{{W*0.5}},{{H*0.79+W*0.069}},{{W*0.4}},{{W*0.056}},1,middle,700,{{primary}}}}{{text:cta,{{W*0.5}},{{H*0.95}},{{W*0.8}},{{W*0.034}},1,middle,500,{{text}}}}` },
  { key: "offer_banner", name: "Offer banner", slots: ["badge", "headline", "details", "cta", "photo"], svg: `<rect width="100%" height="100%" fill="{{secondary}}"/><rect x="0" y="{{H*0.62}}" width="100%" height="{{H*0.38}}" fill="{{primary}}"/>{{image:photo,{{W*0.08}},{{H*0.08}},{{W*0.84}},{{H*0.5}},30}}<rect x="{{W*0.06}}" y="{{H*0.05}}" width="{{W*0.36}}" height="{{W*0.11}}" rx="18" fill="#e11d48"/>{{text:badge,{{W*0.24}},{{H*0.05+W*0.075}},{{W*0.34}},{{W*0.05}},1,middle,700,#ffffff}}{{text:headline,{{W*0.5}},{{H*0.72}},{{W*0.88}},{{W*0.066}},2,middle,700,{{text}}}}{{text:details,{{W*0.5}},{{H*0.86}},{{W*0.84}},{{W*0.036}},2,middle,400,{{text}}}}{{text:cta,{{W*0.5}},{{H*0.96}},{{W*0.8}},{{W*0.034}},1,middle,700,{{text}}}}` },
  { key: "quote_card", name: "Tip / message card", slots: ["headline", "details", "cta"], svg: `<rect width="100%" height="100%" fill="{{primary}}"/><rect x="{{W*0.06}}" y="{{H*0.08}}" width="{{W*0.88}}" height="{{H*0.84}}" rx="40" fill="{{secondary}}" opacity=".28"/>{{text:headline,{{W*0.5}},{{H*0.34}},{{W*0.76}},{{W*0.075}},3,middle,700,{{text}}}}{{text:details,{{W*0.5}},{{H*0.6}},{{W*0.74}},{{W*0.04}},4,middle,400,{{text}}}}{{text:cta,{{W*0.5}},{{H*0.86}},{{W*0.74}},{{W*0.036}},1,middle,700,{{text}}}}` },
  { key: "new_arrival", name: "New arrival", slots: ["badge", "headline", "price", "photo"], svg: `<rect width="100%" height="100%" fill="#ffffff"/>{{image:photo,0,0,{{W}},{{H*0.68}},0}}<rect y="{{H*0.68}}" width="100%" height="{{H*0.32}}" fill="{{primary}}"/><rect x="{{W*0.06}}" y="{{H*0.645}}" width="{{W*0.36}}" height="{{W*0.075}}" rx="{{W*0.037}}" fill="{{secondary}}"/>{{text:badge,{{W*0.24}},{{H*0.645+W*0.052}},{{W*0.34}},{{W*0.034}},1,middle,700,#ffffff}}{{text:headline,{{W*0.06}},{{H*0.8}},{{W*0.88}},{{W*0.06}},2,start,700,{{text}}}}{{text:price,{{W*0.06}},{{H*0.94}},{{W*0.6}},{{W*0.06}},1,start,700,{{text}}}}` },
];
async function ensure(org) {
  for (const t of SEED) await CreativeTemplate.updateOne({ organizationId: org, key: t.key }, { $setOnInsert: { name: t.name, svg: t.svg, slots: t.slots } }, { upsert: true });
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Words into lines by an estimate of the letter width (Bangla letters are narrower per code unit)
function wrap(text, width, size, maxLines) {
  const w = (s) => [...s].reduce((n, c) => n + (/[ঀ-৿]/.test(c) ? (/[া-্ঁ-ঃ]/.test(c) ? 0.25 : 0.62) : /[A-Z৳0-9]/.test(c) ? 0.64 : 0.52), 0) * size;
  const lines = [];
  let line = "";
  for (const word of String(text || "").split(/\s+/).filter(Boolean)) {
    if (line && w(`${line} ${word}`) > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, -1)}…`; }
  const widest = Math.max(1, ...lines.map(w));
  return { lines, size: widest > width ? (size * width) / widest : size };
}
const COLOR = (c, d) => (/^#[0-9a-f]{6}$/i.test(c || "") ? c : d);

function build(template, { width: W, height: H, colors = {}, copy = {}, images = {} }) {
  const color = { primary: COLOR(colors.primary, "#4f46e5"), secondary: COLOR(colors.secondary, "#0f1424"), text: COLOR(colors.text, "#ffffff") };
  let svg = template.svg
    .replace(/\{\{([WH0-9.+\-* ]+)\}\}/g, (m, e) => {
      // only W, H, numbers and + - * : a sum of products
      const v = e.replace(/\s/g, "").split(/(?=[+-])/).reduce((s, term) => s + term.split("*").reduce((p, x) => { const sign = x.startsWith("-") ? -1 : 1; const k = x.replace(/^[+-]/, ""); return p * sign * (k === "W" ? W : k === "H" ? H : Number(k) || 0); }, 1), 0);
      return String(Math.round(v * 10) / 10);
    })
    .replace(/\{\{(primary|secondary|text)\}\}/g, (m, k) => color[k]);
  svg = svg.replace(/\{\{image:(\w+),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\}\}/g, (m, slot, x, y, w, h, r) => (images[slot] ? `<clipPath id="c_${slot}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/></clipPath><image href="${images[slot]}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" clip-path="url(#c_${slot})"/>` : `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${color.secondary}" opacity=".25"/>`));
  svg = svg.replace(/\{\{text:(\w+),([\d.]+),([\d.]+),([\d.]+),([\d.]+),(\d+),(start|middle|end),(\d+),(#[0-9a-f]{6})\}\}/gi, (m, slot, x, y, w, size, lines, anchor, weight, fill) => {
    const t = wrap(copy[slot], Number(w), Number(size), Number(lines));
    return `<text x="${x}" y="${y}" font-family="Noto Sans Bengali, Noto Sans, Inter, sans-serif" font-size="${Math.round(t.size * 10) / 10}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${t.lines.map((l, i) => `<tspan x="${x}" dy="${i ? t.size * 1.25 : 0}">${esc(l)}</tspan>`).join("")}</text>`;
  });
  if (images.logo) svg += `<image href="${images.logo}" x="${W * 0.04}" y="${H * 0.03}" width="${W * 0.13}" height="${W * 0.13}" preserveAspectRatio="xMidYMid meet"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${svg}</svg>`;
}

async function render(svg, width, height, format = "png") {
  if (!browser.ready()) throw fail(503, "Designs need Chromium on this server (CHROMIUM_PATH)");
  return browser.png(svg, width, height, format);
}

// A photo as data: the shop's own asset, a product photo, or a public https picture
async function imageData(org, ref) {
  if (!ref) return null;
  if (/^[0-9a-f]{24}$/i.test(ref)) { const a = await CreativeAsset.findOne({ _id: ref, organizationId: org }).lean(); return a?.mimeType.startsWith("image/") ? `data:${a.mimeType};base64,${(await storage.get(a.file, org)).toString("base64")}` : null; }
  if (ref.startsWith("/photos/")) { const p = await Photo.findOne({ _id: ref.split("/").pop(), organizationId: org }).lean(); return p ? `data:${p.mimeType};base64,${p.data}` : null; }
  return null;
}

async function checkTemplate(svg) {
  if (/<script|<foreignObject|on\w+\s*=|javascript:|href\s*=\s*["'](?!#|data:image)/i.test(svg)) throw fail(400, "The template may only hold drawing, no scripts or links");
  if (svg.length > 60000) throw fail(400, "The template is too big");
}

// One design -> one asset per preset. variant: { label, hypothesis, parentAssetId }
async function make(org, { templateKey, presets = ["square"], copy = {}, brandId, productId, photo, campaignId, label = "", hypothesis = "", group = "" }, user) {
  const PRESETS = await presetsOf(org);
  await ensure(org);
  const t = await CreativeTemplate.findOne({ organizationId: org, key: templateKey }).lean();
  if (!t) throw fail(404, "Template not found");
  const brand = await studio.brandOf(org, brandId);
  const product = productId ? await Product.findOne({ _id: productId, organizationId: org }).lean() : null;
  const full = { headline: product?.name || brand.name, price: product ? `৳${Math.min(...product.variants.map((v) => priceOf(product, v))).toLocaleString("en-IN")}` : "", cta: "ইনবক্সে অর্ডার করুন", badge: "NEW", details: product?.description?.slice(0, 120) || "", ...Object.fromEntries(Object.entries(copy).filter(([, v]) => v)) };
  if (product) full.price = copy.price && Number(String(copy.price).replace(/\D/g, "")) === Math.min(...product.variants.map((v) => priceOf(product, v))) ? copy.price : `৳${Math.min(...product.variants.map((v) => priceOf(product, v))).toLocaleString("en-IN")}`; // the price always comes from the catalogue
  const checks = studio.checkText(Object.values(full).join("\n"), { brand, strictAmounts: false }).filter((c) => c.level === "block");
  if (checks.length) throw fail(400, `Not allowed: ${checks.map((c) => `${c.check} (${c.detail})`).join("; ")}`);
  const images = { photo: await imageData(org, photo || product?.imageUrl), logo: await imageData(org, brand.logoUrl) };
  const out = [];
  for (const preset of presets.filter((p) => PRESETS[p])) {
    const { width, height, format = "png" } = PRESETS[preset];
    const file = await render(build(t, { width, height, colors: brand.colors, copy: full, images }), width, height, format);
    const asset = await store(org, file, FORMATS[format], { name: `${t.name} ${PRESETS[preset].name}`, brandId: brand._id || null, productId: productId || null, campaignId: campaignId || null, tags: ["design", preset], rights: { licence: "own design", owner: brand.name, consent: "", expiresAt: null } }, user);
    const v = await CreativeVariant.create({ organizationId: org, parentAssetId: out[0]?.assetId || null, templateKey, label: label || preset, width, height, copy: full, campaignId: campaignId || null, hypothesis, group, assetId: asset._id, createdBy: user?.id || null });
    out.push({ ...v.toObject(), assetId: asset._id, asset });
  }
  if (!out.length) throw fail(400, "Choose at least one size");
  return out;
}

// Save a file in the library: real type, size, duplicates
async function store(org, buffer, mimeType, meta, user) {
  const real = storage.sniff(buffer);
  if (!["image/png", "image/jpeg", "image/webp", "video/mp4"].includes(real)) throw fail(400, "Upload a PNG, JPG or WebP photo, or an MP4 video");
  const kind = real.startsWith("video") ? "video" : "image";
  if (buffer.length > LIMITS[kind].maxBytes) throw fail(400, `The file is too big (max ${LIMITS[kind].maxBytes / 1048576} MB)`);
  const size = kind === "image" ? storage.imageSize(buffer) : { width: 0, height: 0 };
  const video = kind === "video" ? storage.videoInfo(buffer) : {};
  if (video.durationSec != null && (video.durationSec < LIMITS.video.minSec || video.durationSec > LIMITS.video.maxSec)) throw fail(400, `Videos must be ${LIMITS.video.minSec} to ${LIMITS.video.maxSec} seconds (this one is ${video.durationSec})`);
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const twin = await CreativeAsset.findOne({ organizationId: org, hash, archived: false }).lean();
  if (twin) return { ...twin, duplicate: true };
  const file = await storage.put(org, "assets", buffer, real);
  return (await CreativeAsset.create({ organizationId: org, kind, mimeType: real, size: buffer.length, ...size, ...video, file, hash, createdBy: user?.id || null, ...meta, name: String(meta.name || "file").slice(0, 120) })).toObject();
}

// Crop / resize / convert to a preset: the picture is placed in an SVG and rendered again. The original stays.
async function resize(org, id, { preset, mode = "cover", focusX = 50, focusY = 50, format }, user) {
  const a = await CreativeAsset.findOne({ _id: id, organizationId: org }).lean();
  if (!a || a.kind !== "image") throw fail(400, "Choose a photo");
  // "keep" = the same size, only another file format
  const p = preset === "keep" ? { name: "same size", width: a.width || 1080, height: a.height || 1080 } : (await presetsOf(org))[preset];
  if (!p) throw fail(400, "Choose a size");
  const type = format || p.format || "png";
  if (!FORMATS[type]) throw fail(400, "Format: png, jpeg or webp");
  const data = await imageData(org, id);
  const al = (v, n) => (v < 34 ? `${n}Min` : v > 66 ? `${n}Max` : `${n}Mid`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${p.width} ${p.height}" width="${p.width}" height="${p.height}"><rect width="100%" height="100%" fill="#ffffff"/><image href="${data}" width="${p.width}" height="${p.height}" preserveAspectRatio="${al(focusX, "x")}${al(focusY, "Y")} ${mode === "contain" ? "meet" : "slice"}"/></svg>`;
  return store(org, await render(svg, p.width, p.height, type), FORMATS[type], { name: `${a.name} ${p.name}`, brandId: a.brandId, campaignId: a.campaignId, productId: a.productId, tags: [...new Set([...a.tags, preset === "keep" ? type : preset])], version: a.version + 1, parentId: a._id, rights: a.rights, approval: a.approval }, user);
}

// Why a file can't be published (FR-MKT-CRE-05)
function publishProblems(a, now = new Date()) {
  const p = [];
  if (a.archived) p.push("is archived");
  if (a.prohibited) p.push("is prohibited");
  if (a.approval !== "approved") p.push("is not approved");
  if (!a.rights?.licence) p.push("has no licence information");
  if (a.rights?.expiresAt && new Date(a.rights.expiresAt) < now) p.push("has expired usage rights");
  return p;
}

module.exports = { PRESETS, FORMATS, LIMITS, presetsOf, checkPreset, ensure, build, render, make, store, resize, publishProblems, checkTemplate, imageData, wrap, fetchPage };
