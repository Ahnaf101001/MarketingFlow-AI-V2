// An order. Status flow (see services/orders.js):
//   draft -> pending -> confirmed -> processing -> packed -> shipped -> delivered -> completed
//   branches: cancelled, on_hold (risk or approval), partially_fulfilled, returned
const { mongoose, Schema, newId, options } = require("./_base");

const itemSchema = new Schema(
  {
    productId: String,
    variantId: String,
    name: { type: String, required: true },
    variantName: { type: String, default: "" },
    qty: { type: Number, default: 1, min: 1 },
    parts: { type: Array, default: undefined }, // bundle: the parts that leave the stock
    price: { type: Number, default: 0 },
    fullPrice: { type: Number, default: null }, // price before the offer (only when there was one)
  },
  { _id: false }
);

const historySchema = new Schema(
  { status: String, note: String, by: String, at: { type: Date, default: Date.now } },
  { _id: false }
);

const orderSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    orderNo: { type: String, required: true },
    status: { type: String, default: "pending" },

    customerName: { type: String, required: true },
    phone: { type: String, required: true },
    address: { type: String, required: true },
    district: { type: String, default: null },
    zone: { type: String, default: null },

    items: { type: [itemSchema], default: [] },
    subtotal: { type: Number, default: 0 },
    deliveryFee: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    promoCode: { type: String, default: "" },
    tax: { type: Number, default: 0 },
    taxLines: { type: Array, default: [] },
    currency: { type: String, default: "BDT" },
    total: { type: Number, required: true, min: 0 },

    paymentMethod: { type: String, default: "COD" }, // COD | bKash | Nagad
    paid: { type: Boolean, default: false },
    paidAmount: { type: Number, default: 0 }, // verified payments only (services/payments.js)
    refundedAmount: { type: Number, default: 0 },
    paymentStatus: { type: String, default: "unpaid" }, // unpaid | partial | paid | refunded | part_refunded
    invoiceNo: { type: String, default: "" },

    customerId: { type: String, default: null }, // CRM record
    branchId: { type: String, default: null },
    warehouseId: { type: String, default: null },
    stockState: { type: String, default: "reserved" }, // reserved | deducted | released | none
    reserveUntil: { type: Date, default: null },
    codVerified: { type: Boolean, default: false },
    approvalId: { type: String, default: null }, // high-value order waiting for approval
    holdReason: { type: String, default: "" },
    risk: { type: Schema.Types.Mixed, default: null }, // { score, level, factors, assessmentId }
    attribution: { type: Schema.Types.Mixed, default: null }, // { source, campaignId, adId, leadId, utm }
    weightKg: { type: Number, default: 0.5 },
    completedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },

    source: { type: String, default: "manual" }, // manual | ai_chat | comment
    conversationId: { type: String, default: null },
    psid: { type: String, default: null },
    idemKey: { type: String, default: null }, // stops the same AI draft creating two orders
    duplicateOf: { type: String, default: null }, // order no. of an active order with the same phone + products (maybe ordered twice)
    duplicateOfId: { type: String, default: null },


    courierName: { type: String, default: "" }, // free text: Steadfast, Pathao, own rider...
    trackingNo: { type: String, default: "" },
    notes: { type: String, default: "" },
    fulfilled: { type: Array, default: [] }, // partial deliveries: [{ variantId, qty }]
    storeOrderId: { type: String, default: null }, // order no. on the shop's website, once sent there
    storeTries: { type: Number, default: 0 },
    callTries: { type: Number, default: 0 }, // "No answer" presses while the order waits for a call
    lastCallAt: { type: Date, default: null },
    history: { type: [historySchema], default: [] },
  },
  options
);
orderSchema.index({ organizationId: 1, orderNo: 1 }, { unique: true });
orderSchema.index({ organizationId: 1, createdAt: -1 });
orderSchema.index({ organizationId: 1, status: 1 });
orderSchema.index({ organizationId: 1, phone: 1 });
orderSchema.index({ organizationId: 1, idemKey: 1 }, { unique: true, partialFilterExpression: { idemKey: { $type: "string" } } });
orderSchema.index({ organizationId: 1, customerId: 1 });
orderSchema.index({ status: 1, reserveUntil: 1 });

module.exports = mongoose.model("Order", orderSchema);
