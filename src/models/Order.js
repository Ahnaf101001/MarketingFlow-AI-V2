// An order. Status flow (see services/orders.js):
//   draft -> pending -> confirmed -> processing -> packed -> shipped -> delivered -> completed
//   branches: cancelled, on_hold (risk or approval), partially_fulfilled, returned
const { mongoose, Schema, newId, options, f: { money, moneyOrNull, notNegative } } = require("./_base");

const itemSchema = new Schema(
  {
    productId: String,
    variantId: String,
    name: { type: String, required: true },
    variantName: { type: String, default: "" },
    qty: { type: Number, default: 1, min: 1 },
    parts: { type: Array, default: undefined }, // bundle: the parts that leave the stock
    price: money,
    fullPrice: moneyOrNull, // price before the offer (only when there was one)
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
    subtotal: money,
    deliveryFee: money,
    discount: money,
    promoCode: { type: String, default: "" },
    tax: money,
    taxLines: { type: Array, default: [] },
    currency: { type: String, default: "BDT" },
    total: { ...money, default: undefined, required: true, validate: notNegative },

    // SRS 9.10: home delivery by a courier, collection at a branch of the shop, or a digital product sent as a link
    fulfilment: {
      mode: { type: String, default: "delivery" }, // delivery | pickup | digital
      branchId: { type: String, default: null }, pickupCode: { type: String, default: "" }, readyAt: { type: Date, default: null }, collectedAt: { type: Date, default: null },
      digitalTokenHash: { type: String, default: null }, digitalExpiresAt: { type: Date, default: null }, digitalSentAt: { type: Date, default: null },
    },
    loyaltyPointsUsed: { type: Number, default: 0 }, // SRS 9.13: points the customer paid with
    loyaltyDiscount: money,
    paymentMethod: { type: String, default: "COD" }, // COD | bKash | Nagad
    paid: { type: Boolean, default: false },
    paidAmount: money, // verified payments only (services/payments.js)
    refundedAmount: money,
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
    // Fake-order guard (services/risk.js scoreOrderFraud): { score, level LOW|MEDIUM|HIGH|FAKE, reasonFactors, screenedAt, releasedAt }
    fraud: { type: Schema.Types.Mixed, default: null },
    reasonFactors: { type: [String], default: [] },
    suspected_fake: { type: Boolean, default: false }, // HIGH / FAKE: on hold, never sent to a courier before a person releases it
    requires_verification: { type: Boolean, default: false }, // MEDIUM: call / verify before it is confirmed
    clientIp: { type: String, default: null, select: false },
    // Urgency (quoteEngine.evaluateOrderPriority): express delivery with the shop's surcharge, shown on the bill
    priority: { type: String, default: "normal" }, // normal | urgent
    deliverySpeed: { type: String, default: "standard" }, // standard | express
    expressSurcharge: money,
    urgency: { type: Schema.Types.Mixed, default: null }, // { tier, signals, reason, zoneClass }
    // Courier assignment (couriers.assignOptimalCourier / services/dispatch.js)
    assignedCourier: { type: String, default: "" },
    assignedRider: { type: String, default: "" },
    assignmentReason: { type: String, default: "" },
    assignedAt: { type: Date, default: null },
    // Order AI (src/services/orderAi.js): { risk: { score, level low|verify|hold, reasons, at }, courier: { id, name, key,
    // score, why, book, at }, holdClearedBy } and the person who approved a large order (vip threshold, ৳10,000)
    // No default on purpose: Mongoose writes a default on the next save() of a loaded order, which wiped orderAi.risk
    // that n8n's step had just set (live, 22 Dec). Missing or null is made {} by readyOrderAi() before a dotted $set.
    orderAi: { type: Schema.Types.Mixed },
    approvedBy: { type: String, default: "" },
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
    trackingTold: { type: Schema.Types.Mixed, default: undefined }, // { picked: Date, … } the courier states the customer was told about (tracking.js)
  },
  options
);
orderSchema.index({ organizationId: 1, "fulfilment.digitalTokenHash": 1 }, { sparse: true });
orderSchema.index({ organizationId: 1, orderNo: 1 }, { unique: true });
orderSchema.index({ organizationId: 1, createdAt: -1 });
orderSchema.index({ organizationId: 1, status: 1 });
orderSchema.index({ organizationId: 1, phone: 1 });
orderSchema.index({ organizationId: 1, idemKey: 1 }, { unique: true, partialFilterExpression: { idemKey: { $type: "string" } } });
orderSchema.index({ organizationId: 1, customerId: 1 });
orderSchema.index({ status: 1, reserveUntil: 1 });
orderSchema.index({ organizationId: 1, assignedCourier: 1, status: 1 });
orderSchema.index({ organizationId: 1, psid: 1, createdAt: -1 });

module.exports = mongoose.model("Order", orderSchema);
