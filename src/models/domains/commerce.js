// Support, knowledge, catalogue extras, inventory, payments, fulfilment, returns, risk, CRM
const { define, f: { str, req, num, bool, date, list, any, money, currency } } = require("../_base");
const { nameBlocks } = require("../../lib/names");

module.exports = {
  /* ---------- support ---------- */
  SlaPolicy: define("SlaPolicy", { name: req, priority: str("normal"), firstResponseMin: num(30), resolutionMin: num(1440), active: bool(true) }),
  AgentAssignment: define("AgentAssignment", { conversationId: req, userId: str(null), reason: str(), department: str(), priority: str("normal"), assignedAt: date, firstReplyAt: date, releasedAt: date, resolvedAt: date, slaDueAt: date, breached: bool(), escalatedTo: str(null), csat: num(null) }, { index: [{ conversationId: 1 }, { userId: 1, releasedAt: 1 }] }),
  CannedReply: define("CannedReply", { title: req, keywords: list, question: str(), answer: req, intent: str(), active: bool(true), uses: num() }, { setup: (s) => require("../../lib/shortCache").clearOnWrite(s, "canned") }),
  AutoReplyRule: define("AutoReplyRule", { channel: str("*"), intent: str("*"), mode: str("auto"), threshold: num(60) }, { unique: [{ channel: 1, intent: 1 }] }),

  /* ---------- knowledge ---------- */
  KnowledgeSource: define("KnowledgeSource", { kind: req, title: req, url: str(), file: str(), status: str("new"), lastSyncAt: date, syncEveryHours: num(0), hash: str(), error: str() }),
  // status: pending -> approved | rejected; approved -> outdated
  KnowledgeItem: define("KnowledgeItem", { sourceId: str(null), topic: str("general"), title: str(), text: req, language: str(), status: str("pending"), extractedAt: date, approvedBy: str(null), approvedAt: date, expiresAt: date, conflictWith: list, hash: str() }, { index: [{ status: 1, topic: 1 }, { hash: 1 }] }),
  KnowledgeChunk: define("KnowledgeChunk", { itemId: req, text: req, vector: { type: [Number], default: [] }, model: str(), terms: list, lsh: list }, { index: [{ itemId: 1 }, { terms: 1 }, { lsh: 1 }] }),
  KnowledgeConflict: define("KnowledgeConflict", { topic: str(), itemIds: list, reason: str(), status: str("open"), resolvedBy: str(null) }),

  /* ---------- catalogue extras ---------- */
  ProductAttributeValue: define("ProductAttributeValue", { productId: req, fieldKey: req, type: req, text: str(null), number: num(null), date, bool: { type: Boolean, default: null }, optionRefs: list }, { unique: [{ productId: 1, fieldKey: 1 }], index: [{ fieldKey: 1, text: 1 }, { fieldKey: 1, number: 1 }, { fieldKey: 1, optionRefs: 1 }] }),
  PriceList: define("PriceList", { name: req, kind: str("retail"), currency, rows: any([]), active: bool(true) }), // rows: [{productId, variantId, minQty, price}]
  Promotion: define("Promotion", { name: req, code: str(), kind: str("percent"), value: money, minSubtotal: money, maxDiscount: money, startsAt: date, endsAt: date, segment: str(""), usageLimit: num(0), perCustomer: num(0), uses: num(), aiMayOffer: bool(), status: str("draft"), terms: str() }, { index: [{ code: 1 }] }),
  ServicePackage: define("ServicePackage", { name: req, tier: str(), kind: str("service"), durationMin: num(60), price: money, currency, capacity: num(1), branchId: str(null), schedule: str(), documents: list, staff: list, bookingPolicy: str(), cancellationPolicy: str(), active: bool(true) }),
  // Voice calls (FlowMind brief: Voice AI calling, voice call reports): every call with the shop's customers, made by a person
  // or by a voice AI / telephone system through the API. A call can end in an appointment (Booking) or an order.
  CallLog: define("CallLog", { direction: str("inbound"), phone: req, customerId: str(null), customerName: str(), startedAt: date, durationSec: num(), outcome: str("answered"), agent: str("staff"), summary: str(), transcript: str(), recordingUrl: str(), bookingId: str(null), orderId: str(null), provider: str("manual"), providerCallId: str(null) }, { index: [{ startedAt: -1 }, { phone: 1 }, { outcome: 1 }], unique: [{ providerCallId: 1, $sparse: ["providerCallId"] }] }),
  Booking: define("Booking", { packageId: req, customerId: str(null), customerName: req, phone: str(), slot: { type: Date, required: true }, seats: num(1), status: str("pending"), total: money, notes: str() }, { index: [{ packageId: 1, slot: 1 }] }),
  CatalogueSync: define("CatalogueSync", { source: req, fieldTruth: any({}), lastRunAt: date, conflicts: any([]), status: str(), on: bool(), catalogId: str(), lastError: str(), result: any(null) }, { index: [{ source: 1 }] }),
  CatalogueConflict: define("CatalogueConflict", { source: req, productId: str(null), variantId: str(null), sku: req, label: str(), field: req, ours: str(), theirs: str(), status: str("open"), decision: str(), resolvedBy: str(null), resolvedAt: date, note: str(), seenAt: date }, { index: [{ status: 1 }, { source: 1, sku: 1, field: 1, status: 1 }] }),
  Prescription: define("Prescription", { productId: req, orderId: str(null), customerPhone: req, file: str(), status: str("pending"), reviewedBy: str(null), reviewedAt: date, note: str() }, { index: [{ customerPhone: 1, productId: 1 }] }),

  /* ---------- growth (21 Dec): cart recovery, back-in-stock waitlist, TrxID claims, daily digest ---------- */
  // one reminder per unfinished order; recovered = an order from that chat within 7 days of the reminder
  RecoveryAttempt: define("RecoveryAttempt", { conversationId: req, customerName: str(), channel: str(), items: any([]), total: money, lang: str("bn"), sentAt: date, status: str("sent"), orderId: str(null), orderNo: str(), recoveredAt: date, recoveredTotal: money }, { index: [{ conversationId: 1, sentAt: -1 }, { status: 1, sentAt: -1 }] }),
  // waiting -> notified | cancelled; "Notify me when it's back" from a chat (or the n8n notify_when_available tool)
  RestockWaitlist: define("RestockWaitlist", { productId: req, variantId: str(null), productName: str(), conversationId: str(null), customerId: str(null), customerName: str(), phone: str(), channel: str(), source: str("chat"), status: str("waiting"), notifiedAt: date, lastTriedAt: date, tries: num(0), note: str() }, { index: [{ productId: 1, status: 1 }, { status: 1, createdAt: -1 }], unique: [{ productId: 1, conversationId: 1, status: 1, $partial: { status: "waiting" } }] }),
  DailyDigest: define("DailyDigest", { day: req, data: any({}), sentAt: date }, { unique: [{ day: 1 }] }),

  /* ---------- carts + quotes ---------- */
  Cart: define("Cart", { conversationId: str(null), customerId: str(null), customerName: str(), phone: str(), items: any([]), subtotal: money, promoCode: str(), discount: money, status: str("open"), lastActiveAt: date, followedUpAt: date, orderId: str(null) }, { index: [{ status: 1, lastActiveAt: 1 }] }),
  Quotation: define("Quotation", { number: req, customerName: req, phone: str(), email: str(), items: any([]), subtotal: money, discount: money, tax: money, total: money, currency, validUntil: date, status: str("draft"), notes: str(), orderId: str(null) }, { unique: [{ number: 1 }] }),

  /* ---------- inventory ---------- */
  Warehouse: define("Warehouse", { name: req, branchId: str(null), address: str(), isDefault: bool(), active: bool(true) }, { unique: [{ name: 1 }] }),
  StockLevel: define("StockLevel", { productId: req, variantId: req, warehouseId: req, onHand: num(), reserved: num(), allocated: num(), damaged: num(), repair: num(), supplierReturn: num(), quarantine: num(), reorderPoint: num(0), reorderQty: num(0) }, { unique: [{ variantId: 1, warehouseId: 1 }], index: [{ productId: 1 }] }),
  StockReservation: define("StockReservation", { orderId: str(null), orderNo: str(), productId: req, variantId: req, warehouseId: str(null), qty: num(1), status: str("held"), expiresAt: date }, { index: [{ status: 1, expiresAt: 1 }, { orderNo: 1 }] }),
  StockTransfer: define("StockTransfer", { number: req, fromId: req, toId: req, lines: any([]), status: str("draft"), sentAt: date, receivedAt: date, note: str() }, { unique: [{ number: 1 }] }),
  Batch: define("Batch", { productId: req, variantId: req, warehouseId: str(null), batchNo: req, expiresAt: date, qty: num(), status: str("active") }, { index: [{ variantId: 1, expiresAt: 1 }], unique: [{ variantId: 1, batchNo: 1 }] }),
  SerialNumber: define("SerialNumber", { productId: req, variantId: req, serial: req, status: str("in_stock"), receivedAt: date, orderNo: str(), soldAt: date, warrantyUntil: date }, { unique: [{ serial: 1 }] }),
  Bundle: define("Bundle", { productId: req, name: str(), parts: any([]), active: bool(true) }),
  Supplier: define("Supplier", { name: req, phone: str(), email: str(), address: str(), leadDays: num(7), active: bool(true) }),
  PurchaseRequisition: define("PurchaseRequisition", { number: req, supplierId: str(null), lines: any([]), status: str("draft"), total: money, expectedAt: date, receivedAt: date, note: str() }, { unique: [{ number: 1 }] }),
  StockDiscrepancy: define("StockDiscrepancy", { productId: str(), variantId: str(), label: str(), source: str(), ours: num(), theirs: num(), status: str("open"), resolvedBy: str(null), note: str() }, { index: [{ status: 1 }] }),

  /* ---------- payments ---------- */
  Payment: define("Payment", { branchId: str(null), orderId: req, orderNo: str(), gateway: req, amount: money, currency, status: str("pending"), reference: str(), providerRef: str(null), verifiedBy: str(), verifiedAt: date, failReason: str(), refunded: money }, { index: [{ orderId: 1 }, { status: 1 }], unique: [{ gateway: 1, providerRef: 1, $sparse: ["providerRef"] }] }),
  PaymentAttempt: define("PaymentAttempt", { paymentId: req, kind: str("callback"), ok: bool(), detail: any({}) }, { index: [{ paymentId: 1 }] }),
  Refund: define("Refund", { branchId: str(null), paymentId: str(null), orderId: req, orderNo: str(), returnId: str(null), amount: money, currency, reason: str(), status: str("requested"), approvedBy: str(null), approvedAt: date, providerRef: str(), processedAt: date, error: str(), done: money }, { index: [{ status: 1 }] }),
  Reconciliation: define("Reconciliation", { gateway: req, from: date, to: date, expected: money, received: money, difference: money, rows: any([]), status: str("open") }),
  GatewayAccount: define("GatewayAccount", { gateway: req, credentials: { type: String, default: "", select: false }, mode: str("sandbox"), enabled: bool() }, { unique: [{ gateway: 1 }] }),
  TaxRule: define("TaxRule", { name: req, percent: num(), category: str(), inclusive: bool(), active: bool(true) }),

  /* ---------- fulfilment + returns ---------- */
  Courier: define("Courier", { key: req, name: req, credentials: { type: String, default: "", select: false }, zones: list, maxKg: num(20), cod: bool(true), baseCost: money, perKg: money, slaDays: num(3), rank: num(10), enabled: bool(true) }, { unique: [{ key: 1 }] }),
  Shipment: define("Shipment", { branchId: str(null), orderId: req, orderNo: str(), courierKey: req, trackingNo: str(null), status: str("created"), kind: str("delivery"), weightKg: num(0.5), cod: money, cost: money, items: any([]), pickupAt: date, lastEventAt: date, failReason: str(), providerId: str() }, { index: [{ orderId: 1 }, { trackingNo: 1 }, { status: 1 }] }),
  // Own riders / branch delivery people (couriers.assignOptimalCourier): which zones and areas they ride, same-day, how many at once
  DeliveryAgent: define("DeliveryAgent", { name: req, phone: str(), branchId: str(null), zones: list, areas: list, sameDay: bool(true), express: bool(true), maxActive: num(15), active: bool(true) }, { index: [{ active: 1 }] }),
  // One dispatch job per order (services/dispatch.js): who was picked and why, booked or waiting for a person
  DispatchJob: define("DispatchJob", { orderId: req, orderNo: str(), courierKey: str(), riderId: str(null), riderName: str(), score: num(), reason: str(), candidates: any([]), status: str("ready"), priority: str("normal"), shipmentId: str(null), error: str(), attempts: num(0) }, { unique: [{ orderId: 1 }], index: [{ status: 1 }] }),
  TrackingEvent: define("TrackingEvent", { shipmentId: req, status: req, note: str(), at: date, eventId: str(null) }, { unique: [{ shipmentId: 1, eventId: 1, $sparse: ["eventId"] }] }),
  ReturnRequest: define("ReturnRequest", { branchId: str(null), number: req, orderId: req, orderNo: str(), customerName: str(), phone: str(), kind: str("refund"), items: any([]), reason: str(), condition: str(), proof: list, eligible: bool(), eligibility: any([]), status: str("requested"), disputed: bool(), refundAmount: money, pickupAt: date, inspectedAt: date, decidedBy: str(null), exchangeOrderId: str(null), note: str() }, { unique: [{ number: 1 }], index: [{ status: 1 }, { phone: 1 }] }),
  ReturnInspection: define("ReturnInspection", { returnId: req, variantId: req, productId: str(), qty: num(1), condition: req, stockClass: req, note: str(), inspector: str() }),

  /* ---------- risk ---------- */
  RiskRule: define("RiskRule", { key: req, name: str(), weight: num(10), params: any({}), enabled: bool(true) }, { unique: [{ key: 1 }] }),
  RiskAssessment: define("RiskAssessment", { branchId: str(null), orderId: req, orderNo: str(), phone: str(), score: num(), level: str("Low"), factors: any([]), status: str("scored"), decision: str(), reviewer: str(null), reviewedAt: date, note: str() }, { index: [{ orderId: 1 }, { level: 1, status: 1 }] }),

  /* ---------- CRM ---------- */
  Customer: define("Customer", { name: str(), phone: str(null), email: str(null), language: str(), district: str(), address: str(), stage: str("lead"), source: str(), tags: list, notes: str(), assignedTo: str(null), score: num(), scoreReasons: list, pipelineStage: str("new"), orderCount: num(), totalSpent: money, lastOrderAt: date, firstOrderAt: date, returns: num(), complaints: num(), loyaltyPoints: num(), loyaltyRedeemed: num(), churnRisk: str(""), csat: num(null), mergedInto: str(null), touches: any([]), priceTier: str("retail"), nameKeys: list }, { unique: [{ phone: 1, $sparse: ["phone"] }], index: [{ email: 1 }, { stage: 1 }, { pipelineStage: 1 }, { assignedTo: 1 }, { nameKeys: 1 }], setup: nameBlocks, fast: true }),
  CustomerIdentity: define("CustomerIdentity", { customerId: req, kind: req, value: req }, { unique: [{ kind: 1, value: 1 }], fast: true }),
  Segment: define("Segment", { retention: any(null), name: req, rules: any([]), count: num(), refreshedAt: date }, { unique: [{ name: 1 }] }),
  Pipeline: define("Pipeline", { name: req, stages: list, isDefault: bool() }),
  Activity: define("Activity", { customerId: req, kind: req, text: str(), by: str(), refId: str() }, { index: [{ customerId: 1 }] }),
  FollowUp: define("FollowUp", { customerId: req, channel: str("task"), dueAt: { type: Date, required: true }, text: str(), status: str("due"), assignedTo: str(null), doneAt: date, error: str() }, { index: [{ status: 1, dueAt: 1 }] }),
  ConsentRecord: define("ConsentRecord", { customerId: str(null), address: req, channel: req, granted: bool(), source: str(), basis: str(), at: date }, { index: [{ address: 1, channel: 1 }] }),
  Feedback: define("Feedback", { customerId: str(null), orderId: str(null), conversationId: str(null), token: str(null), rating: num(null), text: str(), askedAt: date, answeredAt: date }, { unique: [{ token: 1, $sparse: ["token"] }] }),
  LeadForm: define("LeadForm", { formId: req, name: str(), pageId: str(), fieldMap: any({}), active: bool(true) }, { unique: [{ formId: 1 }] }),
  // answers are encrypted at rest (FR-MKT-LEAD-02)
  LeadSubmission: define("LeadSubmission", { leadId: req, formId: str(), pageId: str(), adId: str(), campaignId: str(), source: str("facebook"), createdTime: date, data: { type: String, default: "", select: false }, customerId: str(null), status: str("received"), score: num(), intent: str(), summary: str(), confidence: num(), assignedTo: str(null), consent: str(), error: str() }, { unique: [{ leadId: 1 }], index: [{ status: 1 }] }),
  AssignmentRule: define("AssignmentRule", { name: req, match: any({}), userIds: list, order: num(), active: bool(true), lastIndex: num(-1) }),
};
