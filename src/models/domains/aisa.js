// AI Sales & Support SaaS layer (DIT-AISA-SRS-001, Section 7) mapped onto tenant-scoped MongoDB collections.
// Additive only: every collection is new and named "aisa_*", so no existing collection or row is touched.
// Money is whole poisha in integers (Number.isSafeInteger), never floats: *_poisha fields below.
// appendOnly = no query of the app can change or delete a row (ledgers, audit, published versions).
const { define, f } = require("../_base");
const { str, req, num, bool, date, list, any } = f;

const poisha = (d = 0) => ({ type: Number, default: d, validate: { validator: Number.isSafeInteger, message: "{PATH} must be whole poisha" } });
const poishaNN = (d = 0) => ({ type: Number, default: d, validate: { validator: (v) => Number.isSafeInteger(v) && v >= 0, message: "{PATH} must be whole poisha, not below 0" } });
const oneOf = (values, d) => ({ type: String, enum: values, default: d });
const C = (name) => ({ collection: `aisa_${name}` });

// ---------- 7.1 Identity and tenancy ----------
const AisaInboxAccess = define("AisaInboxAccess", { userId: req, channel: req }, { ...C("inbox_access"), unique: [{ userId: 1, channel: 1 }] });
// Break-glass: a Platform Admin reads one tenant's data only with an approved, unexpired, scoped grant; approver ≠ requester
const AisaSupportGrant = define("AisaSupportGrant", {
  tenantId: req, adminUserId: req, requestedBy: req, approvedBy: str(null), caseRef: req, reason: req,
  scope: list, // conversations.read, orders.read, wallet.read …
  state: oneOf(["requested", "approved", "rejected", "revoked"], "requested"), expiresAt: { type: Date, required: true }, approvedAt: date, revokedAt: date,
}, { ...C("support_grants"), global: true, index: [{ tenantId: 1, expiresAt: 1 }] });
const AisaPlatformAudit = define("AisaPlatformAudit", { actorUserId: str(null), action: req, entityRef: str(""), reason: str(""), correlationId: str(""), details: any({}) }, { ...C("platform_audit"), global: true, appendOnly: true, index: [{ createdAt: -1 }] });
const AisaAuditEvent = define("AisaAuditEvent", {
  actorType: oneOf(["user", "ai", "system", "platform"], "user"), actorId: str(null), action: req, entityType: str(""), entityId: str(null),
  reason: str(""), beforeRedacted: any(null), afterRedacted: any(null), correlationId: str(""),
}, { ...C("audit_events"), appendOnly: true, index: [{ entityType: 1, entityId: 1 }] });

// ---------- 7.2 Channels and conversations ----------
const AisaChannelTemplate = define("AisaChannelTemplate", {
  channel: req, externalId: req, locale: str("bn"), category: oneOf(["utility", "marketing", "authentication"], "utility"),
  approvalState: oneOf(["draft", "pending", "approved", "rejected", "paused"], "draft"), content: any({}),
}, { ...C("channel_templates"), unique: [{ channel: 1, externalId: 1, locale: 1 }] });
const AisaReadMarker = define("AisaReadMarker", { conversationId: req, userId: req, lastSequence: num(0), lastReadAt: date }, { ...C("read_markers"), unique: [{ conversationId: 1, userId: 1 }] });
// Internal notes: never handed to a channel adapter (AC-M06-02, AC-M17-03)
const AisaNote = define("AisaNote", { conversationId: req, authorId: req, body: req }, { ...C("notes"), index: [{ conversationId: 1, createdAt: 1 }] });
const AisaTag = define("AisaTag", { name: req, color: str("") }, { ...C("tags"), unique: [{ name: 1 }] });
const AisaEntityTag = define("AisaEntityTag", { tagId: req, entityType: oneOf(["conversation", "customer", "order", "lead"], "conversation"), entityId: req }, { ...C("entity_tags"), unique: [{ tagId: 1, entityType: 1, entityId: 1 }], index: [{ entityType: 1, entityId: 1 }] });

// ---------- 7.3 Agents, RAG and media ----------
const AisaModel = define("AisaModel", {
  provider: req, modelKey: req, capability: any({ text: true, tools: false, vision: false, audio: false, embeddings: false }),
  enabled: bool(false), paid: bool(false), providerKeyRef: str(""), // a reference name only, never a key
}, { ...C("models"), global: true, unique: [{ provider: 1, modelKey: 1 }] });
const AisaAgent = define("AisaAgent", { name: req, activeVersionId: str(null), enabled: bool(false), revision: num(0), draft: any({}) }, { ...C("agents"), unique: [{ name: 1 }] });
const AisaAgentVersion = define("AisaAgentVersion", {
  agentId: req, versionNo: { type: Number, required: true }, config: any({}), modelKey: str(""), status: oneOf(["published"], "published"),
  publishedAt: { type: Date, default: Date.now }, authorId: str(null), checksum: str(""),
}, { ...C("agent_versions"), appendOnly: true, unique: [{ agentId: 1, versionNo: 1 }] });
const AisaAgentChannel = define("AisaAgentChannel", { agentId: req, channel: req, enabled: bool(true) }, { ...C("agent_channels"), unique: [{ channel: 1 }] });
const AisaKnowledgeVersion = define("AisaKnowledgeVersion", {
  sourceId: req, versionNo: { type: Number, required: true }, sha256: req, locale: str("bn"), sourceUrl: str(""), bytes: num(0),
  status: oneOf(["uploaded", "scanning", "extracting", "indexing", "ready", "failed", "archived"], "uploaded"),
  approvedAt: date, approvedBy: str(null), purgeRequestedAt: date, purgedAt: date, error: str(""),
}, { ...C("knowledge_versions"), unique: [{ sourceId: 1, versionNo: 1 }], index: [{ status: 1 }] });
const AisaAiRun = define("AisaAiRun", {
  conversationId: req, agentVersionId: str(null), triggeringMessageId: req, generation: num(0),
  state: oneOf(["running", "sent", "aborted_generation", "handoff", "failed", "playground"], "running"),
  latencyMs: num(0), escalationReason: str(null), modelKey: str(""), sourceIds: list, toolRounds: num(0),
}, { ...C("ai_runs"), unique: [{ conversationId: 1, triggeringMessageId: 1, generation: 1 }] });
const AisaToolCall = define("AisaToolCall", {
  runId: str(null), conversationId: str(null), toolName: req, inputRedacted: any({}), resultRedacted: any({}), idempotencyKey: req,
  state: oneOf(["started", "ok", "refused", "failed"], "started"), code: str(""),
}, { ...C("tool_calls"), unique: [{ idempotencyKey: 1 }] });
const AisaRetrievalHit = define("AisaRetrievalHit", { runId: req, chunkId: req, score: num(0), rank: num(0) }, { ...C("retrieval_hits"), unique: [{ runId: 1, rank: 1 }] });
const AisaMediaAnalysis = define("AisaMediaAnalysis", {
  mediaRef: req, modelKey: str(""), kind: oneOf(["image_match", "transcript", "ocr"], "image_match"), transcript: str(null),
  candidates: any([]), confidence: num(0), status: oneOf(["pending", "done", "failed", "rejected"], "pending"), correctedBy: str(null),
}, { ...C("media_analysis"), index: [{ mediaRef: 1, kind: 1 }] });

// ---------- 7.4 Commerce additions ----------
const AisaQuote = define("AisaQuote", { // immutable offer the customer confirms: price_revision + expiry (FR-M08-03)
  conversationId: str(null), items: any([]), zone: str(""), subtotalPoisha: poishaNN(), deliveryPoisha: poishaNN(), totalPoisha: poishaNN(),
  revision: num(1), expiresAt: { type: Date, required: true }, state: oneOf(["open", "confirmed", "expired", "superseded"], "open"), orderId: str(null), contact: any({}),
}, { ...C("quotes"), index: [{ conversationId: 1, state: 1 }] });
const AisaCourierConnection = define("AisaCourierConnection", {
  provider: oneOf(["pathao", "steadfast", "redx"], "pathao"), accountRef: req, secretRef: str(""), // name of a secret, never the secret
  status: oneOf(["pending", "connected", "degraded", "revoked", "disconnected"], "pending"), lastTestAt: date, lastError: str(""), autoBook: bool(false), serviceArea: list,
}, { ...C("courier_connections"), unique: [{ provider: 1, accountRef: 1 }] });

// ---------- 7.5 Leads, booking and messaging automation ----------
const AisaCommentRule = define("AisaCommentRule", {
  channel: str("facebook"), postRef: str(null), name: req, trigger: any({ keywords: [], locale: "any", hours: null, classes: ["product_inquiry"] }),
  response: any({ publicReply: "", privateReply: "", handoff: false }), enabled: bool(false), version: num(1),
}, { ...C("comment_rules"), index: [{ channel: 1, enabled: 1 }] });
const AisaCommentAction = define("AisaCommentAction", {
  commentId: req, ruleId: req, actionType: oneOf(["public_reply", "private_reply", "handoff", "hide"], "public_reply"),
  state: oneOf(["pending", "done", "skipped", "failed"], "pending"), providerRef: str(null), reason: str(""),
}, { ...C("comment_actions"), unique: [{ commentId: 1, ruleId: 1, actionType: 1 }] });
// one active lead per opportunity (AC-M15-01); won needs evidence (AC-M15-02)
const AisaLead = define("AisaLead", {
  customerId: str(null), conversationId: str(null), opportunityKey: req, intent: str(""), stage: oneOf(["new", "qualified", "interested", "won", "lost"], "new"),
  scoreBand: oneOf(["hot", "warm", "cold", null], null), assigneeId: str(null), outcomeRef: str(null), outcomeNote: str(""), dueAt: date,
  history: any([]),
}, { ...C("leads"), unique: [{ opportunityKey: 1 }], index: [{ stage: 1 }] });
const AisaFollowupRule = define("AisaFollowupRule", {
  name: req, triggerType: oneOf(["no_reply_after_quote", "booking_reminder", "post_delivery_review"], "no_reply_after_quote"),
  config: any({ delayMinutes: 120, maxAttempts: 1, quietHours: { start: 22, end: 8 }, windowHours: 24, message: "" }), enabled: bool(false), version: num(1),
}, { ...C("followup_rules"), index: [{ enabled: 1 }] });
const AisaFollowup = define("AisaFollowup", {
  ruleId: req, conversationId: req, triggerKey: req, runAt: { type: Date, required: true }, expiresAt: { type: Date, required: true },
  state: oneOf(["scheduled", "sent", "skipped", "canceled", "failed"], "scheduled"), attempts: num(0), reason: str(""),
}, { ...C("followups"), unique: [{ ruleId: 1, triggerKey: 1 }], index: [{ state: 1, runAt: 1 }, { conversationId: 1, state: 1 }] });
const AisaService = define("AisaService", {
  name: req, durationMin: num(30), pricePoisha: poishaNN(), capacity: num(1), leadTimeMin: num(60), cancelPolicy: str(""),
  schedule: any({ timezone: "Asia/Dhaka", days: [0, 1, 2, 3, 4, 6], open: "10:00", close: "20:00", closures: [] }), active: bool(true),
}, { ...C("services"), index: [{ active: 1 }] });
const AisaResource = define("AisaResource", { serviceId: req, name: req, capacity: num(1), active: bool(true) }, { ...C("resources"), index: [{ serviceId: 1 }] });
const AisaBooking = define("AisaBooking", {
  serviceId: req, resourceId: req, conversationId: str(null), contact: any({}), startsAt: { type: Date, required: true }, endsAt: { type: Date, required: true },
  expiresAt: date, status: oneOf(["hold", "confirmed", "checked_in", "completed", "canceled", "no_show", "expired"], "hold"), confirmKey: str(null), revision: num(1),
}, { ...C("bookings"), unique: [{ confirmKey: 1, $sparse: ["confirmKey"] }], index: [{ resourceId: 1, startsAt: 1 }, { status: 1, expiresAt: 1 }] });
// one row per resource × slot start × capacity unit: the unique index makes double booking impossible (AC-M18-01)
const AisaBookingSlot = define("AisaBookingSlot", { resourceId: req, slotStart: { type: Date, required: true }, capacityUnit: num(0), bookingId: req }, { ...C("booking_slots"), unique: [{ resourceId: 1, slotStart: 1, capacityUnit: 1 }], index: [{ bookingId: 1 }] });

// ---------- 7.6 Campaigns, workflows and operational events ----------
const AisaCampaign = define("AisaCampaign", {
  name: req, channel: str("messenger"), templateId: str(null), segment: any({}), audienceVersion: num(0), audienceSize: num(0),
  scheduledAt: date, budgetPoisha: poishaNN(), state: oneOf(["draft", "scheduled", "running", "paused", "completed", "canceled"], "draft"), approvedBy: str(null), estimatedPoisha: poishaNN(),
}, { ...C("campaigns"), index: [{ state: 1, scheduledAt: 1 }] });
const AisaCampaignDelivery = define("AisaCampaignDelivery", {
  campaignId: req, customerId: str(null), recipientKey: req, state: oneOf(["queued", "sent", "delivered", "failed", "skipped"], "queued"),
  attempts: num(0), providerMessageId: str(null), skipReason: str(""),
}, { ...C("campaign_deliveries"), unique: [{ campaignId: 1, recipientKey: 1 }], index: [{ campaignId: 1, state: 1 }] });
const AisaWorkflow = define("AisaWorkflow", { name: req, activeVersionId: str(null), enabled: bool(false), draft: any({ nodes: [], edges: [] }), revision: num(0) }, { ...C("workflows"), unique: [{ name: 1 }] });
const AisaWorkflowVersion = define("AisaWorkflowVersion", { workflowId: req, versionNo: { type: Number, required: true }, graph: any({}), trigger: str(""), publishedAt: { type: Date, default: Date.now } }, { ...C("workflow_versions"), appendOnly: true, unique: [{ workflowId: 1, versionNo: 1 }] });
const AisaWorkflowRun = define("AisaWorkflowRun", {
  workflowVersionId: req, eventKey: req, state: oneOf(["running", "completed", "failed", "stopped", "dry_run"], "running"), cursor: any({}), trace: any([]), nextRunAt: date,
}, { ...C("workflow_runs"), unique: [{ workflowVersionId: 1, eventKey: 1 }], index: [{ state: 1, nextRunAt: 1 }] });
const AisaWorkflowStep = define("AisaWorkflowStep", { workflowRunId: req, nodeId: req, attempt: num(1), state: oneOf(["done", "failed", "skipped"], "done"), output: any({}), operationKey: req }, { ...C("workflow_steps"), unique: [{ operationKey: 1 }] });
const AisaOutbox = define("AisaOutbox", {
  eventType: req, aggregateType: str(""), aggregateId: str(null), payload: any({}), operationKey: req,
  state: oneOf(["pending", "sent", "failed", "dead"], "pending"), attempts: num(0), nextRunAt: { type: Date, default: Date.now }, sequence: num(0),
}, { ...C("outbox"), unique: [{ operationKey: 1 }], index: [{ state: 1, nextRunAt: 1 }, { sequence: 1 }] });
const AisaIdempotencyKey = define("AisaIdempotencyKey", {
  actorKey: req, routeKey: req, requestKey: req, bodyHash: req, status: num(0), result: any(null), state: oneOf(["started", "done"], "started"),
  expiresAt: { type: Date, default: () => new Date(Date.now() + 24 * 3600e3) },
}, { ...C("idempotency_keys"), unique: [{ actorKey: 1, routeKey: 1, requestKey: 1 }] });
const AisaReportFact = define("AisaReportFact", { eventKey: req, factType: req, occurredAt: { type: Date, required: true }, dimensions: any({}), metrics: any({}) }, { ...C("report_facts"), unique: [{ eventKey: 1 }], index: [{ occurredAt: 1 }] });
const AisaPrivacyRequest = define("AisaPrivacyRequest", {
  customerId: str(null), requestedBy: req, type: oneOf(["access", "export", "correction", "deletion"], "access"),
  verificationState: oneOf(["unverified", "verified", "failed"], "unverified"), status: oneOf(["open", "in_review", "completed", "rejected"], "open"), completedAt: date, notes: str(""),
}, { ...C("privacy_requests"), index: [{ status: 1 }] });

// ---------- 7.7 Usage and prepaid BDT wallet ----------
// Invariant: posted ≥ held ≥ 0, so available = posted − held never goes below 0 (AC-M23-02)
const AisaWallet = define("AisaWallet", {
  currency: { type: String, default: "BDT" }, postedPoisha: poishaNN(), heldPoisha: poishaNN(), revision: num(0),
  lowBalancePoisha: poishaNN(20000), dailyBudgetPoisha: poishaNN(0), paidCallsSuspended: bool(false),
}, {
  ...C("wallets"), unique: [{ currency: 1 }],
  setup: (s) => s.pre("validate", function inv() { if (this.heldPoisha > this.postedPoisha) this.invalidate("heldPoisha", "held can't exceed posted"); }),
});
const AisaWalletEntry = define("AisaWalletEntry", {
  walletId: req, entryType: oneOf(["credit", "debit", "refund", "adjustment_credit", "adjustment_debit", "reversal"], "credit"),
  amountPoisha: poishaNN(), referenceKey: req, priceBookId: str(null), actorId: str(null), reason: str(""), balanceAfterPoisha: poisha(),
}, { ...C("wallet_entries"), appendOnly: true, unique: [{ referenceKey: 1 }], index: [{ walletId: 1, createdAt: -1 }] });
const AisaWalletHold = define("AisaWalletHold", {
  walletId: req, usageEventId: req, amountPoisha: poishaNN(), state: oneOf(["held", "settled", "released", "pending_reconciliation"], "held"),
  expiresAt: { type: Date, default: () => new Date(Date.now() + 15 * 60e3) },
}, { ...C("wallet_holds"), unique: [{ usageEventId: 1 }], index: [{ state: 1, expiresAt: 1 }] });
const AisaUsageEvent = define("AisaUsageEvent", {
  runId: str(null), modelKey: str(""), provider: str(""), providerRequestId: str(null), kind: oneOf(["text", "vision", "speech", "embedding", "channel"], "text"),
  inputTokens: num(0), outputTokens: num(0), cachedTokens: num(0), costUsd: str("0"), reservedPoisha: poishaNN(), chargePoisha: poishaNN(),
  priceBookId: str(null), status: oneOf(["reserved", "settled", "released", "pending_reconciliation"], "reserved"), operationKey: req,
}, { ...C("usage_events"), unique: [{ operationKey: 1 }, { provider: 1, providerRequestId: 1, $sparse: ["providerRequestId"] }], index: [{ status: 1 }] });
const AisaTopup = define("AisaTopup", {
  walletId: req, gateway: oneOf(["sslcommerz", "bkash", "nagad", "manual"], "sslcommerz"), gatewayOrderRef: req, gatewayTxnId: str(null),
  amountPoisha: poishaNN(), currency: str("BDT"), state: oneOf(["pending", "verified", "failed"], "pending"), verifiedAt: date,
}, { ...C("topups"), unique: [{ gateway: 1, gatewayOrderRef: 1 }, { gateway: 1, gatewayTxnId: 1, $sparse: ["gatewayTxnId"] }] });
const AisaAdjustment = define("AisaAdjustment", {
  walletId: req, amountPoisha: poisha(), reason: req, requestedBy: req, approvedBy: str(null),
  state: oneOf(["pending", "applied", "rejected"], "pending"), needsSecondApprover: bool(false),
}, { ...C("adjustments"), index: [{ state: 1 }] });
// Immutable once effective: a new revision is a new row (AC-M01-03)
const AisaPriceBook = define("AisaPriceBook", {
  version: { type: Number, required: true }, effectiveAt: { type: Date, required: true }, fxRate: str("125"), markup: str("0.30"),
  config: any({ fixedSurchargePoisha: 0, taxRate: "0", models: {} }), state: oneOf(["draft", "effective"], "draft"), authorId: str(null),
}, { ...C("price_books"), global: true, unique: [{ version: 1 }], index: [{ state: 1, effectiveAt: -1 }] });

module.exports = {
  AisaInboxAccess, AisaSupportGrant, AisaPlatformAudit, AisaAuditEvent, AisaChannelTemplate, AisaReadMarker, AisaNote, AisaTag, AisaEntityTag,
  AisaModel, AisaAgent, AisaAgentVersion, AisaAgentChannel, AisaKnowledgeVersion, AisaAiRun, AisaToolCall, AisaRetrievalHit, AisaMediaAnalysis,
  AisaQuote, AisaCourierConnection, AisaLead, AisaCommentRule, AisaCommentAction, AisaFollowupRule, AisaFollowup, AisaService, AisaResource, AisaBooking, AisaBookingSlot,
  AisaCampaign, AisaCampaignDelivery, AisaWorkflow, AisaWorkflowVersion, AisaWorkflowRun, AisaWorkflowStep, AisaOutbox, AisaIdempotencyKey, AisaReportFact, AisaPrivacyRequest,
  AisaWallet, AisaWalletEntry, AisaWalletHold, AisaUsageEvent, AisaTopup, AisaAdjustment, AisaPriceBook,
};
