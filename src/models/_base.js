// Shared schema options: string ids and createdAt/updatedAt. Every model gets the tenant plugin (lib/tenant.js).
const mongoose = require("mongoose");
const { tenantPlugin } = require("../lib/tenant");

mongoose.plugin(tenantPlugin);

// Money is stored as DECIMAL (Decimal128, SRS FR-DATA-01) and read as a plain number with two decimals.
// Documents use the getter; lean reads and aggregations get their Decimal128 values turned into numbers here,
// so every route and the browser see the same numbers as before. All maths stays in lib/money.js (whole poisha).
const { Decimal128 } = mongoose.Types;
const isDec = (v) => v != null && typeof v === "object" && v._bsontype === "Decimal128";
const toDec = (v) => {
  if (v == null || v === "") return v === "" ? null : v;
  if (isDec(v)) return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return v; // cast error with a clear message
  return Decimal128.fromString((Math.round(Number((n * 100).toPrecision(15))) / 100).toFixed(2));
};
const fromDec = (v) => (isDec(v) ? Number(v.toString()) : v);
function plainNumbers(x, depth = 0) {
  if (!x || typeof x !== "object" || depth > 12) return x;
  const walk = (v) => (isDec(v) ? Number(v.toString()) : v && typeof v === "object" && !(v instanceof Date) && !Buffer.isBuffer(v) && !v._bsontype ? plainNumbers(v, depth + 1) : v);
  if (Array.isArray(x)) for (let i = 0; i < x.length; i++) x[i] = walk(x[i]);
  else for (const k of Object.keys(x)) x[k] = walk(x[k]);
  return x;
}
mongoose.plugin((schema) => {
  schema.set("toJSON", { getters: true, virtuals: false, versionKey: false });
  schema.set("toObject", { getters: true, virtuals: false, versionKey: false });
  schema.post(["find", "findOne", "findOneAndUpdate", "findOneAndDelete", "findOneAndReplace"], function numbers(res) { if (res && this._mongooseOptions?.lean) plainNumbers(res); });
  schema.post("aggregate", (res) => { plainNumbers(res); });
});

const newId = () => new mongoose.Types.ObjectId().toString();

// Every record is sent to the browser with its "_id" (same as in MongoDB)
const options = { timestamps: true, versionKey: false };
const { Schema } = mongoose;
const { Mixed } = Schema.Types;

// Short way to define a collection that belongs to a shop: string id, organizationId, createdBy, timestamps.
//   define("Brand", { name: req, voice: {} }, { index: [{ name: 1 }], unique: [{ code: 1 }] })
// Indexes always start with organizationId (SRS FR-DATA-02, NFR-SCALE-05). { global: true } = platform data without a shop.
// fast: written without waiting for the disk journal (w:1, j:false). On this kind of server a journaled write costs
// 0.07-0.13 s and a chat answer made 4-6 of them in a row; MongoDB still writes the journal every 0.1 s, so such a row can
// be lost only in a crash within ~0.1 s of being written. Used for the busy, re-creatable chat side (chats and their
// messages, comments, customers found in chats, AI metrics, post engagement). Orders, payments, stock, approvals and
// the audit log keep the journaled default.
const FAST_WRITES = { writeConcern: { w: 1, j: false } };
function define(name, shape, { index = [], unique = [], global: isGlobal = false, appendOnly = false, setup = null, fast = false, collection = undefined } = {}) {
  const schema = new Schema({
    _id: { type: String, default: newId },
    ...(isGlobal ? {} : { organizationId: { type: String, required: true } }),
    createdBy: { type: String, default: null },
    ...shape,
  }, { ...options, minimize: false, ...(fast ? FAST_WRITES : {}), ...(collection ? { collection } : {}) });
  // no query of the app can change or delete a row
  if (appendOnly) schema.appendOnly = true;
  if (appendOnly) schema.pre(["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], { query: true, document: false }, () => { throw new Error(`${name}: rows can't be changed`); });
  // a record about an order belongs to the branch of the order (FR-ROLE-01)
  if (shape.branchId && shape.orderId) schema.pre("validate", async function branchOfOrder() { if (this.isNew && this.orderId && !this.branchId) this.branchId = (await mongoose.model("Order").findOne({ _id: this.orderId, organizationId: this.organizationId }).select("branchId").lean())?.branchId || null; });
  if (setup) setup(schema); // own hooks of a collection
  const lead = isGlobal ? {} : { organizationId: 1 };
  if (!isGlobal) schema.index({ organizationId: 1, createdAt: -1 });
  for (const i of index) schema.index({ ...lead, ...i });
  for (const u of unique) {
    const { $sparse, $partial, ...keys } = u; // unique: [{}] = one row per shop; $partial: only rows that match it
    schema.index({ ...lead, ...keys }, { unique: true, ...($sparse ? { partialFilterExpression: Object.fromEntries($sparse.map((k) => [k, { $type: "string" }])) } : $partial ? { partialFilterExpression: $partial } : {}) });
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
const money = { type: Schema.Types.Decimal128, default: 0, set: toDec, get: fromDec }; // DECIMAL with two places; maths in lib/money.js
const moneyOrNull = { ...money, default: null };
const notNegative = { validator: (v) => v == null || Number(v.toString()) >= 0, message: "{PATH} can't be below 0" };
const currency = { type: String, default: "BDT" };

module.exports = { mongoose, Schema, Mixed, newId, options, FAST_WRITES, define, plainNumbers, isDec, f: { str, req, num, bool, date, list, any, money, moneyOrNull, notNegative, currency } };
