// Shared schema options: string ids and createdAt/updatedAt. Every model gets the tenant plugin (lib/tenant.js).
const mongoose = require("mongoose");
const { tenantPlugin } = require("../lib/tenant");

mongoose.plugin(tenantPlugin);

const newId = () => new mongoose.Types.ObjectId().toString();

// Every record is sent to the browser with its "_id" (same as in MongoDB)
const options = { timestamps: true, versionKey: false };
const { Schema } = mongoose;
const { Mixed } = Schema.Types;

// Short way to define a collection that belongs to a shop: string id, organizationId, createdBy, timestamps.
//   define("Brand", { name: req, voice: {} }, { index: [{ name: 1 }], unique: [{ code: 1 }] })
// Indexes always start with organizationId (SRS FR-DATA-02, NFR-SCALE-05). { global: true } = platform data without a shop.
function define(name, shape, { index = [], unique = [], global: isGlobal = false, appendOnly = false } = {}) {
  const schema = new Schema({
    _id: { type: String, default: newId },
    ...(isGlobal ? {} : { organizationId: { type: String, required: true } }),
    createdBy: { type: String, default: null },
    ...shape,
  }, { ...options, minimize: false });
  // no query of the app can change or delete a row
  if (appendOnly) schema.pre(["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], { query: true, document: false }, () => { throw new Error(`${name}: rows can't be changed`); });
  // a record about an order belongs to the branch of the order (FR-ROLE-01)
  if (shape.branchId && shape.orderId) schema.pre("validate", async function branchOfOrder() { if (this.isNew && this.orderId && !this.branchId) this.branchId = (await mongoose.model("Order").findOne({ _id: this.orderId, organizationId: this.organizationId }).select("branchId").lean())?.branchId || null; });
  const lead = isGlobal ? {} : { organizationId: 1 };
  if (!isGlobal) schema.index({ organizationId: 1, createdAt: -1 });
  for (const i of index) schema.index({ ...lead, ...i });
  for (const u of unique) {
    const { $sparse, ...keys } = u; // unique: [{}] = one row per shop
    schema.index({ ...lead, ...keys }, { unique: true, ...($sparse ? { partialFilterExpression: Object.fromEntries($sparse.map((k) => [k, { $type: "string" }])) } : {}) });
  }
  return mongoose.model(name, schema);
}

// field shorthands
const str = (d = "") => ({ type: String, default: d });
const req = { type: String, required: true };
const num = (d = 0) => ({ type: Number, default: d });
const bool = (d = false) => ({ type: Boolean, default: d });
const date = { type: Date, default: null };
const list = { type: [String], default: [] };
const any = (d) => ({ type: Mixed, default: d === undefined ? null : typeof d === "object" && d !== null ? () => JSON.parse(JSON.stringify(d)) : d });
const money = { type: Number, default: 0, set: (v) => (v == null ? v : Math.round((Number(v) || 0) * 100) / 100) }; // two decimals; maths in lib/money.js
const currency = { type: String, default: "BDT" };

module.exports = { mongoose, Schema, Mixed, newId, options, define, f: { str, req, num, bool, date, list, any, money, currency } };
