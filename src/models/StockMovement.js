// One row for every stock change, so you can always see why a number changed.
const { mongoose, Schema, newId, options } = require("./_base");

const stockMovementSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    productId: { type: String, required: true },
    variantId: String,
    label: String, // "Panjabi · M"
    onHandChange: { type: Number, default: 0 },
    reservedChange: { type: Number, default: 0 },
    // order_reserve | order_release | order_ship | return | restock | damage | correction | initial
    reason: String,
    warehouseId: { type: String, default: null },
    refId: { type: String, default: null },
    by: { type: String, default: "" },
    orderNo: { type: String, default: null },
    note: { type: String, default: "" },
  },
  options
);
stockMovementSchema.index({ organizationId: 1, productId: 1, createdAt: -1 });

// Append only (FR-COM-INV-01): rows are never changed
stockMovementSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne"], function () { throw new Error("The stock ledger can't be changed"); });

module.exports = mongoose.model("StockMovement", stockMovementSchema);
