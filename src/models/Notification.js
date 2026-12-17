// Bell notifications in the dashboard
const { mongoose, Schema, newId, options } = require("./_base");

const notificationSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    title: String,
    message: String,
    view: { type: String, default: null }, // page to open when clicked
    read: { type: Boolean, default: false },
    kind: { type: String, default: "" }, // "" (plain) | urgent_order | low_stock
    priority: { type: String, default: "normal" }, // normal | high
    data: { type: Schema.Types.Mixed, default: null }, // urgent_order: { orderId, orderNo, courier }; low_stock: { items: [{ productId, sku, name, available, threshold }] }
    dedupeKey: { type: String, default: null }, // one live card per key (low stock, urgent order)
  },
  options
);
notificationSchema.index({ organizationId: 1, createdAt: -1 });
notificationSchema.index({ organizationId: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } });
notificationSchema.index({ organizationId: 1, kind: 1, read: 1 });

module.exports = mongoose.model("Notification", notificationSchema);
