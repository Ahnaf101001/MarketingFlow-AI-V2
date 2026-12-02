// Pictures for the demo data (called by seed-demo-pages.js): product photos, photos per colour, logos, portraits and
// Meta banners in four sizes. Drawn by demo-art.js, rendered by our own Chromium, kept in the app's own places:
//   product photos, logos, portraits = Photo (/photos/<id>)      banners, colour photos = creative library (file storage)
const M = require("../src/models");
const creative = require("../src/services/creative");
const art = require("./demo-art");

const COLOURS = { "PJ-101": ["White", "Blue"], "PJ-102": ["Black", "Beige"], "SR-201": ["Red", "Green", "White"], "SR-202": ["Blue", "Beige"], "TP-301": ["Red", "Blue", "Green"], "TS-401": ["Black", "White", "Beige"], "SH-402": ["White", "Blue"], "KD-501": ["Red", "White"] };
// [key, sku, label on the picture, headline, text, price, button, ad campaign, colours]
const BANNERS = [
  ["eid", "PJ-102", "EID10", "ঈদের নতুন পাঞ্জাবি", "১০% ছাড়, সারা দেশে ক্যাশ অন ডেলিভারি", "৳2,450", "অর্ডার করুন", "eid", null],
  ["jamdani", "SR-201", "HANDMADE", "ঢাকাই জামদানি শাড়ি", "তাঁতির হাতে বোনা, ১২ হাত, ব্লাউজ পিসসহ", "৳6,800", "ইনবক্স করুন", "lead", ["#7f1d1d", "#b45309"]],
  ["tee", "TS-401", "NEW", "Drop Shoulder T-Shirt", "200 GSM cotton, three colours, does not shrink", "৳550", "Shop now", "tee", ["#0f766e", "#1e293b"]],
  ["winter", "SH-402", "PREVIEW", "Formal Full Sleeve Shirt", "Wrinkle resistant. Made for the office.", "৳1,250", "See more", "winter", ["#1d4ed8", "#0f172a"]],
  ["kids", "KD-501", "KIDS50", "বাচ্চাদের নরম ফ্রক", "৩ থেকে ৮ বছর, আরামের সুতি কাপড়", "৳780", "অর্ডার করুন", null, ["#db2777", "#7c3aed"]],
];
const WOMEN = /Nusrat|Farhana|Sadia|Lubna|Ritu|Tanjila|tasnim|moumita|Sumaiya|Jannatul|Nasrin|Tahmina/i;

module.exports = async function media({ ORG, SHOP, put, id, users, products, campaigns, brand, kids, fb, ig, attempt }) {
  // A picture in the database, drawn only once
  const photo = async (key, svg, extra = {}) => {
    const _id = id(`Photo:v2:${key}`);
    if (!(await M.Photo.exists({ _id }))) {
      const png = await art.png(svg);
      await put(M.Photo, `v2:${key}`, { kind: "demo", mimeType: "image/png", data: png.toString("base64"), size: png.length, ...extra });
    }
    return `/photos/${_id}`;
  };
  const logo = (key, name, a = SHOP.colors.primary, b = SHOP.colors.secondary) => photo(`logo:${key}`, art.logo(name, a, b));

  /* ---------- logos and portraits ---------- */
  await attempt("logos", async () => {
    const main = await logo("shop", SHOP.name);
    await M.Organization.updateOne({ _id: ORG, logoUrl: { $in: ["", null] } }, { logoUrl: main });
    await M.Brand.updateOne({ _id: brand._id, organizationId: ORG, logoUrl: "" }, { logoUrl: main });
    await M.Brand.updateOne({ _id: kids, organizationId: ORG, logoUrl: "" }, { logoUrl: await logo("kids", `${SHOP.short} Kids`, "#00897b", "#004d40") });
    await M.SocialAccount.updateMany({ _id: { $in: [fb, ig] }, organizationId: ORG, pictureUrl: null }, { pictureUrl: main });
  });
  await attempt("portraits", async () => {
    for (const [key, u] of Object.entries(users)) {
      const url = await photo(`user:${key}`, art.avatar(u.name, WOMEN.test(u.name)));
      await M.User.updateOne({ _id: u.id, avatar: { $in: ["", null] } }, { avatar: url });
    }
  });
  // called again when the chats are there
  const portraits = () => attempt("portraits", async () => {
    for (const c of await M.Conversation.find({ organizationId: ORG, psid: /demo_/, avatar: null, channel: { $ne: "Website" } }).select("customerName").lean()) {
      const url = await photo(`chat:${c.customerName}`, art.avatar(c.customerName, WOMEN.test(c.customerName)));
      await M.Conversation.updateOne({ _id: c._id, organizationId: ORG }, { avatar: url }, { timestamps: false }); // the list is sorted by the last change
    }
  });

  /* ---------- product photos ---------- */
  for (const sku of Object.keys(art.MAIN)) await attempt(`picture ${sku}`, async () => {
    const product = await M.Product.findOne({ organizationId: ORG, sku }).select("imageUrl").lean();
    const old = `/photos/${id(`Photo:${sku}`)}`; // the simpler drawing of an earlier version
    if (!product || (product.imageUrl && product.imageUrl !== old)) return;
    const url = await photo(`product:${sku}`, art.product(sku), { kind: "product", productId: product._id });
    await M.Product.updateOne({ _id: product._id, organizationId: ORG }, { imageUrl: url });
    await M.Photo.deleteOne({ _id: id(`Photo:${sku}`), organizationId: ORG });
  });

  /* ---------- creative library ---------- */
  await creative.ensure(ORG);
  const rights = { licence: "own design", owner: SHOP.name, consent: "", expiresAt: null };
  const keep = async (name, svg, extra) => {
    const had = await M.CreativeAsset.findOne({ organizationId: ORG, name, tags: "demo-art" }).lean();
    if (had) return had;
    return creative.store(ORG, await art.png(svg()), "image/png", { name, brandId: brand._id, rights, approval: "approved", approvedBy: users.manager.name, ...extra, tags: ["demo-art", ...extra.tags] }, users.manager);
  };
  for (const [sku, colours] of Object.entries(COLOURS)) for (const colour of colours)
    await attempt(`photo ${sku} ${colour}`, () => keep(`${products[sku].name} · ${colour}`, () => art.product(sku, colour), { productId: products[sku]._id, tags: ["product", colour.toLowerCase()] }));

  const made = {};
  for (const [key, sku, kicker, title, sub, price, cta, campaign, colours] of BANNERS) for (const [size, [w, h]] of Object.entries(art.SIZES)) await attempt(`banner ${key} ${size}`, async () => {
    const campaignId = campaign ? campaigns[campaign] : null;
    const [a, b] = colours || [SHOP.colors.primary, SHOP.colors.secondary];
    const waits = key === "kids" && size === "landscape"; // one design still waits for approval
    const asset = await keep(`${products[sku].name} ${creative.PRESETS[size].name}`, () => art.banner({ w, h, sku, kicker, title, sub, price, cta, a, b, brand: key === "kids" ? `${SHOP.short} Kids` : SHOP.name }), { productId: products[sku]._id, campaignId, brandId: key === "kids" ? kids : brand._id, tags: ["design", size, "ad"], ...(waits ? { approval: "pending", approvedBy: null } : {}) });
    made[`${key}:${size}`] = asset._id;
    await put(M.CreativeVariant, `${key}:${size}`, { templateKey: "offer_banner", label: `${key} ${size}`, width: w, height: h, copy: { headline: title, details: sub, price, cta, badge: kicker }, campaignId, approval: waits ? "pending" : "approved", hypothesis: "Demo: price and photo first", assetId: asset._id, parentAssetId: size === "square" ? null : made[`${key}:square`] || null });
  });
  // the simpler designs of an earlier version make room
  const old = await M.CreativeVariant.find({ organizationId: ORG, hypothesis: { $in: ["Demo: price first", "Demo: offer first", "Demo: new badge"] } }).select("assetId").lean();
  await M.CreativeAsset.updateMany({ _id: { $in: old.map((v) => v.assetId) }, organizationId: ORG }, { archived: true });

  // ads show their creative
  for (const [key, , , , , , , campaign] of BANNERS) if (campaign) for (const [v, size] of [["A", "square"], ["B", "landscape"]])
    await M.Ad.updateOne({ _id: id(`Ad:${campaign}${v}`), organizationId: ORG }, { assetId: made[`${key}:${size}`] || null });

  return { portraits, of: (key, size) => (made[`${key}:${size}`] ? [made[`${key}:${size}`]] : []), logo };
};
