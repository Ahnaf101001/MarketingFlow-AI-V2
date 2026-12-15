// A product for any kind of shop (clothes, electronics, food…). The shop writes everything in its own words:
//   info     = free "label: value" lines, e.g. Warranty: 1 year, Fabric: cotton, RAM: 8GB
//   variants = options the customer picks, e.g. M / L, 8/128GB Black, 500g. Each has its own price and stock.
//   alwaysAvailable = don't count stock (pre-order, made to order, digital)
//   offer    = { kind: "percent" | "amount", value, until }: a sale price the AI quotes and orders use (lib/offer.js)
// Stock lives on the variant:
//   onHand    = units physically in the shop
//   reserved  = units held by open orders (not shipped yet)
//   available = onHand - reserved  (what can still be sold)
const { mongoose, Schema, newId, options, f: { money, moneyOrNull, notNegative } } = require("./_base");

const variantSchema = new Schema(
  {
    _id: { type: String, default: newId },
    name: { type: String, default: "Default" }, // "M", "L / Red"
    sku: { type: String, default: "" },
    price: moneyOrNull, // empty = use the product price
    values: { type: Schema.Types.Mixed, default: undefined }, // variant axes: { size: "M", colour: "Red" }
    onHand: { type: Number, default: 0 },
    reserved: { type: Number, default: 0 },
    available: { type: Number, default: 0 },
    storeId: { type: String, default: null }, // the variant's id on the shop's website (WooCommerce / Shopify)
  }
);

const productSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    nameBn: { type: String, default: "" },
    sku: { type: String, default: "" },
    category: { type: String, default: "General" }, // the shop's own word or the sheet's group, kept as written
    // Product-category tree (src/data/productCategories.js, services/productCategory.js). Not the onboarding taxonomy.
    mainCategory: { type: String, default: "" }, // one of the 20 main categories ("" = not sorted yet)
    subCategory: { type: String, default: "" }, // "Sheer Support Stockings", "Fiction & Literature"
    format: { type: String, default: "" }, // Books & Media only: Hardcover / Paperback / Ebook / Audiobook
    platform: { type: String, default: "" }, // Gaming only: PlayStation / Xbox / Nintendo / PC / Mobile
    audience: { type: String, default: "" }, // Fashion & Apparel only: Men / Women / Kids / Unisex
    categorySource: { type: String, default: "" }, // "auto" = sorted by words · "manual" = a person chose it (never re-sorted)
    price: { ...money, default: undefined, required: true, validate: notNegative },
    costPrice: moneyOrNull,
    description: { type: String, default: "" },
    imageUrl: { type: String, default: "" }, // the first picture
    images: { type: [String], default: [] }, // all pictures, the first one is the cover (product_images)
    lowStockAt: { type: Number, default: 5 },
    info: { type: [{ _id: false, label: String, value: String }], default: [] },
    alwaysAvailable: { type: Boolean, default: false },
    offer: { type: new Schema({ kind: { type: String, default: "percent" }, value: { type: Number, default: 0 }, until: { type: Date, default: null } }, { _id: false }), default: null },
    archived: { type: Boolean, default: false },
    storeId: { type: String, default: null }, // product id on the shop's website: kept in sync by services/storeSync.js
    storeText: { type: String, default: "" },
    offerFromStore: { type: Boolean, default: false }, // the offer is the website's sale (ends when the sale ends there) // the website's description (the AI reads it; the shop's own "description" is never overwritten)
    variants: { type: [variantSchema], default: [] },
    businessTypeKey: { type: String, default: "" }, // which field template the product uses (services/taxonomy.js)
    attributes: { type: Schema.Types.Mixed, default: {} }, // { fieldKey: value }: read copy of ProductAttributeValue
    taxCategory: { type: String, default: "" },
    weightKg: { type: Number, default: 0.5 },
    digital: { type: new Schema({ url: { type: String, default: "" }, fileKey: { type: String, default: "" }, note: { type: String, default: "" } }, { _id: false }), default: null }, // SRS 9.10: sold as a download
    regulated: { type: Schema.Types.Mixed, default: null }, // { prescription: true, approval: true } = order-blocking rules
    status: { type: String, default: "active" }, // active | draft | archived
    source: { type: String, default: "manual" },
    // Found on the shop's own Meta assets (services/metaProductScan.js): { kind: catalogue|post|instagram, id, postId, permalink, scannedAt }
    metaSource: { type: Schema.Types.Mixed, default: undefined },
    // Popularity counted in code from orders, chats and post engagement (services/productPopularity.js, FR-MKT-OPT-01)
    isPopular: { type: Boolean, default: false },
    popularityTag: { type: String, default: "" }, // "Most popular" | "Trending" | ""
    popularityScore: { type: Number, default: 0 },
    popularityReasons: { type: String, default: "" }, // the exact counts: "14 orders · 9 chats · 180 reactions"
    popularityUpdatedAt: { type: Date, default: null },
  },
  options
);
productSchema.index({ organizationId: 1, mainCategory: 1, subCategory: 1 });
productSchema.index({ organizationId: 1, "metaSource.id": 1 }, { sparse: true });
productSchema.index({ organizationId: 1, isPopular: 1 });

// Every way a product is saved (form, importer, website sync, seeds) gets a main category. A person's own choice stays;
// an automatic one follows a changed name or category.
productSchema.pre("validate", function sortIntoCategory() {
  if (this.categorySource === "manual") return;
  if (!this.isNew && this.mainCategory && !this.isModified("name") && !this.isModified("category")) return;
  if (this.isNew && this.mainCategory) { this.categorySource = this.categorySource || "auto"; return; }
  Object.assign(this, require("../services/productCategory").classify(this), { categorySource: "auto" });
});

require("../lib/shortCache").clearOnWrite(productSchema, "example"); // the intro's example product (agent.js)
// the catalogue the chat, comment and photo rules read (services/catalogue.js): a price or stock change is seen at once
require("../lib/shortCache").clearOnWrite(productSchema, "catalogue", (x) => { const id = x.getFilter ? x.getFilter().organizationId : x.organizationId; return typeof id === "string" ? id : undefined; });
module.exports = mongoose.model("Product", productSchema);
