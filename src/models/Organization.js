// A workspace = one business. All other data belongs to an organization.
const { mongoose, Schema, newId, options } = require("./_base");

const zoneSchema = new Schema(
  { name: String, fee: Number, districts: [String], areas: [String], isDefault: Boolean, freeOver: { type: Number, default: 0 } },
  { _id: false }
);

const organizationSchema = new Schema(
  {
    _id: { type: String, default: newId },
    name: { type: String, required: true },
    phone: { type: String, default: "" },
    website: { type: String, default: "" }, // read by "AI Training"

    // Set by the Super Admin (routes/admin.js). A suspended or expired shop can't open the
    // dashboard and its AI stops answering customers.
    plan: { type: String, default: "trial" }, // a Plan's key
    expiresAt: { type: Date, default: null }, // null = no end date
    suspended: { type: Boolean, default: false },
    suspendReason: { type: String, default: "" },
    graceDays: { type: Number, default: null }, // days it still works after expiresAt; null = the platform setting
    limits: { type: Schema.Types.Mixed, default: null }, // instead of the plan's own limits, e.g. { pages: 5 }

    // The shop's own Meta app (optional, services/metaApp.js). Empty = use the shared app from .env.
    // { appId, appSecret (encrypted), configId, name, savedAt, webhookOk, webhookNote }
    metaApp: { type: Schema.Types.Mixed, default: null },
    // "Scan your Meta app / Page for products?" (services/metaProductScan.js): { pending, reason, askedAt, decision, decidedAt,
    // decidedBy, approval: { id, by, at, used }, lastRun: { at, mode, found, created, updated, skipped, drafts, errors } }
    productDiscovery: { type: Schema.Types.Mixed, default: null },
    // Product popularity settings (services/productPopularity.js): { topN, minScore, days }
    popularity: { type: Schema.Types.Mixed, default: null },
    logoUrl: { type: String, default: "" },
    returnPolicy: { type: String, default: "" }, // printed on invoices
    orderPrefix: { type: String, default: "ORD-" },
    zones: { type: [zoneSchema], default: [] }, // empty = built-in Dhaka zones

    // Where the shop works (SRS 22.1: Bangladesh by default)
    timezone: { type: String, default: "Asia/Dhaka" },
    currency: { type: String, default: "BDT" },
    country: { type: String, default: "BD" },
    uiLanguage: { type: String, default: "en" }, // en | bn
    kind: { type: String, default: "business" }, // business | agency
    agencyOrgId: { type: String, default: null }, // a client workspace: the agency that owns it
    onboarded: { type: Boolean, default: false },
    disconnectedAt: { type: Date, default: null },

    // Order, stock, payment and return policies (SRS 9.7 - 9.11)
    commerce: {
      reserveMinutes: { type: Number, default: 2880 }, // a pending order holds stock this long
      // the shop's own order pricing for the chat quote (services/quoteEngine.js): { bulkTiers: [[minQty, pct]], coupons:
      // { CODE: { kind, value, cap, minSubtotal } }, freeDeliveryMin, advanceOver: [minTotal, pct], advanceOutsideDelivery }.
      // null = no tier, coupon or advance (the Intent Spec's sample values are never applied to a real shop)
      quote: { type: Schema.Types.Mixed, default: null },
      deductAt: { type: String, default: "confirm" }, // confirm | paid | ship
      highValueOver: { type: Number, default: 20000 }, // order needs approval above this (0 = never)
      codVerify: { type: Boolean, default: false },
      duplicateHours: { type: Number, default: 48 },
      returnDays: { type: Number, default: 7 },
      returnNeedsProof: { type: Boolean, default: false },
      returnConditions: { type: [String], default: ["unopened", "opened", "damaged", "wrong item"] }, // in what state an item may come back
      refundApproval: { type: Boolean, default: true },
      refundMfaOver: { type: Number, default: 5000 },
      riskHold: { type: [String], default: ["High", "Critical"] },
      // Urgent / express delivery (quoteEngine.evaluateOrderPriority): the surcharge per zone class, added on top of the zone fee
      expressEnabled: { type: Boolean, default: true },
      expressInside: { type: Number, default: 100 },
      expressSub: { type: Number, default: 150 },
      expressOutside: { type: Number, default: 200 },
      expressChargeVip: { type: Boolean, default: false }, // a VIP total makes the order urgent; charge the surcharge only if the customer asked for speed
      vipThreshold: { type: Number, default: 20000 }, // orders at or above: urgent priority; unverified COD at or above: a fraud factor
      // Courier assignment (services/dispatch.js): pick the best courier / rider by itself; book it by itself (needs keys)
      autoAssignCourier: { type: Boolean, default: true },
      autoBookCourier: { type: Boolean, default: false },
    },
    // Who has to approve what (SRS 1.3 no. 5)
    approvals: {
      content: { type: Boolean, default: false },
      adActivation: { type: Boolean, default: true },
      adChange: { type: Boolean, default: true },
      adSpendOver: { type: Number, default: 0 },
      regulatedClaims: { type: Boolean, default: true },
    },
    support: {
      slaMinutes: { type: Number, default: 30 },
      failedAnswers: { type: Number, default: 2 },
      departments: { type: [String], default: ["Sales", "Support", "Delivery", "Accounts"] },
      escalateMinutes: { type: Number, default: 60 },
    },

    // AI sales agent (inbox)
    widgetKey: { type: String, default: null, index: true }, // the website chat's public id (in the code the shop pastes)
    widgetOn: { type: Boolean, default: true },
    widgetColor: { type: String, default: "#5b47e0" },
    widgetGreeting: { type: String, default: "" }, // the website chat's first line; empty = a welcome with the shop's name
    // Numbers and limits the shop may choose
    crm: {
      dedupThreshold: { type: Number, default: 0.82 }, // how alike two names are before they are shown as duplicates (0.5 - 1)
    },
    analytics: {
      engagement: { type: Schema.Types.Mixed, default: () => ({ parts: ["reactions", "comments", "shares", "saves"], per: "reach" }) },
    },
    // SRS 9.13: what one loyalty point is worth when it is used, and how much of an order points may pay
    loyalty: { type: Schema.Types.Mixed, default: () => ({ pointValue: 1, maxPercent: 20, enabled: true }) },
    security: {
      // off | admins | everyone: who needs two-step login here. Privileged people (owner, admins) need it by default (SRS 15);
      // only the sandbox, whose demo logins have a known password anyway, starts with it off.
      requireMfa: { type: String, default: () => (require("../config").SANDBOX ? "off" : "admins") },
    },
    ai: {
      enabled: { type: Boolean, default: true },
      autoConfirm: { type: Boolean, default: true }, // AI orders start as "confirmed" instead of "pending"
      tone: { type: String, default: "friendly" },
      handoffBelow: { type: Number, default: 60 }, // hand chat to a human when AI confidence is below this %
      knowledge: { type: String, default: "" }, // policies, FAQ, size chart: the only facts the AI may use
      deliveryTime: { type: String, default: "24-48 hours inside Dhaka, 3-5 days outside" },
      handoffMessage: { type: String, default: "ধন্যবাদ! আমাদের টিমের একজন শীঘ্রই আপনাকে উত্তর দেবেন 🙏" },
      followUp: { type: Boolean, default: true }, // remind a customer once who stopped in the middle of an order
      recoveryMinutes: { type: Number, default: 120 }, // cartRecovery.js: how long a chat with an unfinished order waits (30 … 1200)
      viaN8n: { type: Boolean, default: false }, // the n8n AI Agent writes the answers (through our AI Gateway)
      introOn: { type: Boolean, default: true }, // the AI says once, at the start of a new chat, that it is an AI
      introText: { type: String, default: "" }, // empty = the built-in text ({shop} = shop name)
    },

    // Facebook comment engine
    comments: {
      autoReply: { type: Boolean, default: true }, // public reply under the comment
      sendDm: { type: Boolean, default: true }, // one private reply (Messenger) when a commenter wants to order or asks for inbox / DM
      delaySec: { type: Number, default: 30 },
      needApproval: { type: Boolean, default: false }, // replies wait in "Approval" until you send them
      hideSpam: { type: Boolean, default: false },
      blockedWords: { type: [String], default: [] },
    },
  },
  options
);

// the AI settings read on each chat message are kept a few seconds (lib/shortCache): a write clears them at once
require("../lib/shortCache").clearOnWrite(organizationSchema, "org", (x) => { const id = x.getFilter ? x.getFilter()._id : x._id; return typeof id === "string" ? id : undefined; });
module.exports = mongoose.model("Organization", organizationSchema);
