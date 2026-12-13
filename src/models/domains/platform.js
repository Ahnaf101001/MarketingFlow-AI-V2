// Access, taxonomy, dynamic fields, AI gateway, billing, automation, governance
const { define, f: { str, req, num, bool, date, list, any, money, currency } } = require("../_base");

module.exports = {
  /* ---------- access ---------- */
  // A person in a workspace. The owner of a shop needs no row (User.organizationId).
  Membership: define("Membership", { userId: req, role: str("analyst"), customRoleId: str(null), brandIds: list, branchIds: list, assetIds: list, departments: list, languages: list, capacity: num(20), online: bool(true), status: str("active") }, { unique: [{ userId: 1 }] }),
  Role: define("Role", { name: req, permissions: list }, { unique: [{ name: 1 }] }),
  Branch: define("Branch", { name: req, address: str(), district: str(), phone: str(), hours: str(), active: bool(true) }),
  // secret is encrypted; recovery codes are hashes
  MfaFactor: define("MfaFactor", { userId: req, secret: req, confirmedAt: date, recovery: list, lastStep: num() }, { global: true, unique: [{ userId: 1 }] }),

  /* ---------- taxonomy (platform data, edited by the Super Admin) ---------- */
  BusinessCategory: define("BusinessCategory", { key: req, name: req, order: num(), active: bool(true) }, { global: true, unique: [{ key: 1 }] }),
  BusinessSubcategory: define("BusinessSubcategory", { key: req, name: req, categoryKeys: list, businessTypeKey: str(null), active: bool(true) }, { global: true, unique: [{ key: 1 }], index: [{ categoryKeys: 1 }] }),
  BusinessType: define("BusinessType", { key: req, name: req, kind: str("product"), active: bool(true) }, { global: true, unique: [{ key: 1 }] }),
  BusinessModel: define("BusinessModel", { key: req, name: req, order: num(), active: bool(true) }, { global: true, unique: [{ key: 1 }] }),
  // layer = ai_workflow | marketing | integration; scope = a category key, or "default"
  ConfigTemplate: define("ConfigTemplate", { layer: req, scope: req, data: any({}), version: num(1) }, { global: true, unique: [{ layer: 1, scope: 1 }] }),
  ProductFieldTemplate: define("ProductFieldTemplate", { businessTypeKey: req, key: req, name: req, type: str("text"), required: bool(), multiple: bool(), validation: any({}), defaultValue: any(null), options: list, variantAxis: bool(), aiUsage: bool(true), filterable: bool(), searchable: bool(true), orderBlocking: str(""), order: num(), active: bool(true) }, { global: true, unique: [{ businessTypeKey: 1, key: 1 }] }),
  // the shop's own, editable copy of everything above (FR-ONB-04)
  TenantConfiguration: define("TenantConfiguration", { single: str("one"), categoryKey: str(), subcategoryKey: str(), businessModels: list, businessTypeKey: str(), fields: any([]), aiWorkflow: any({}), marketing: any({}), integration: any({}), templateVersions: any({}), edited: list }, { unique: [{ single: 1 }] }),

  /* ---------- AI gateway ---------- */
  AiProvider: define("AiProvider", { key: req, kind: req, baseUrl: str(), apiKey: { type: String, default: "", select: false }, paid: bool(), enabled: bool() }, { global: true, unique: [{ key: 1 }] }),
  AiModel: define("AiModel", { providerKey: req, name: req, version: str(), licence: any({ name: "", commercial: false, checkedBy: "", checkedAt: null, url: "" }), capabilities: list, languages: list, contextLength: num(8192), tier: str("small"), priority: num(100), enabled: bool(), costPer1k: num(), maxConcurrency: num(2), timeoutMs: num(60000) }, { global: true, unique: [{ providerKey: 1, name: 1 }] }),
  // per task: which models, in which order (AI-GW-05). Empty = by capability and priority
  AiTaskRoute: define("AiTaskRoute", { task: req, modelIds: list, passed: bool(false), passedBy: str(), note: str() }, { global: true, unique: [{ task: 1 }] }),
  PromptTemplate: define("PromptTemplate", { task: req, language: str("any"), version: num(1), system: str(), active: bool(true) }, { global: true, unique: [{ task: 1, language: 1, version: 1 }] }),
  AiUsageRecord: define("AiUsageRecord", { userId: str(null), task: req, providerKey: str(), model: str(), modelVersion: str(), costType: str("self_hosted"), inputTokens: num(), outputTokens: num(), ms: num(), firstTokenMs: num(), cache: str("miss"), success: bool(), error: str(), credits: num(), estimatedCost: num(), actualCost: num(), month: str(), refId: str(null) }, { index: [{ month: 1, task: 1 }], fast: true }),
  AiCostAllocation: define("AiCostAllocation", { month: req, servers: num(), storage: num(), bandwidth: num(), engineering: num(), note: str() }, { global: true, unique: [{ month: 1 }] }),
  PaidApiAuthorisation: define("PaidApiAuthorisation", { providerKey: req, reason: req, tasks: list, orgs: list, plans: list, monthlyCap: num(), spent: any({}), expiresAt: { type: Date, required: true }, revokedAt: date, revokedBy: str(null) }, { global: true, index: [{ expiresAt: 1 }] }),
  BenchmarkRun: define("BenchmarkRun", { model: req, providerKey: str(), runtime: str(), hardware: str(), licence: str(), requests: num(), concurrency: num(1), status: str("running"), summary: any({}), gates: any({}), passed: any({}), finishedAt: date }, { global: true }),
  BenchmarkResult: define("BenchmarkResult", { runId: req, caseId: req, family: req, language: str(), ms: num(), firstTokenMs: num(), tokensPerSec: num(), ok: bool(), valid: bool(), score: any({}), output: str(), error: str(), humanRating: num(null) }, { global: true, index: [{ runId: 1 }] }),

  /* ---------- billing + credits ---------- */
  Plan: define("Plan", { key: req, name: req, price: money, currency, period: str("month"), limits: any({}), features: list, active: bool(true), description: str(), order: num() }, { global: true, unique: [{ key: 1 }] }),
  // status: trial | active | cancelled. The end of the paid time is Organization.expiresAt; renewsAt is the next credit date.
  // customPrice (per month) and discountPercent were agreed with this customer.
  Subscription: define("Subscription", { single: str("one"), planKey: req, status: str("active"), startedAt: date, renewsAt: date, cancelAtEnd: bool(), credits: num(), reserved: num(), customPrice: num(null), discountPercent: num(), notes: str() }, { unique: [{ single: 1 }] }),
  SubscriptionInvoice: define("SubscriptionInvoice", { number: req, customerName: str(), planKey: str(), months: num(1), amount: money, discount: money, currency, status: str("due"), dueAt: date, paidAt: date, method: str(), paymentId: str(null), periodStart: date, periodEnd: date, note: str() }, { unique: [{ number: 1 }] }),
  // Money a customer paid to the platform. Only "paid" gives time and credits (services/subscriptions.js).
  // status: pending (waiting for verification) | paid | failed | refunded; source: admin | customer | gateway
  SubscriptionPayment: define("SubscriptionPayment", { customerName: str(), planKey: str(), months: num(1), amount: money, expected: money, discount: money, currency, method: req, reference: str(), status: str("pending"), source: str("admin"), invoiceId: str(null), receiptNumber: str(null), paidAt: date, periodStart: date, periodEnd: date, creditsGiven: num(), recordedBy: str(), verifiedBy: str(), verifiedAt: date, refundedAt: date, refundedBy: str(), note: str(), idemKey: str(null) }, { index: [{ status: 1 }], unique: [{ idemKey: 1, $sparse: ["idemKey"] }] }),
  // What the Super Admin has to look at. key = once per event; status: open | acknowledged | resolved
  PlatformAlert: define("PlatformAlert", { key: req, kind: req, severity: str("warning"), title: req, message: str(), orgId: str(null), view: str(), status: str("open"), read: bool(), auto: bool(true), resolvedAt: date, resolvedBy: str() }, { global: true, unique: [{ key: 1 }], index: [{ status: 1, createdAt: -1 }] }),
  CreditLedger: define("CreditLedger", { kind: req, amount: num(), balance: num(), task: str(), refId: str(null), note: str() }),
  CreditReservation: define("CreditReservation", { amount: num(), task: str(), status: str("held"), expiresAt: date }, { index: [{ status: 1 }] }),

  /* ---------- automation ---------- */
  WorkflowDefinition: define("WorkflowDefinition", { key: req, name: req, engine: req, event: str(), steps: list, version: num(1), schedule: str(), enabled: bool(true) }, { global: true, unique: [{ key: 1 }] }),
  WorkflowRun: define("WorkflowRun", { workflowKey: req, event: str(), idemKey: str(null), payload: any({}), status: str("queued"), steps: any([]), output: any(null), error: str(), attempts: num(), engine: str("n8n"), n8nExecutionId: str(), finishedAt: date }, { index: [{ workflowKey: 1, status: 1 }], unique: [{ idemKey: 1, $sparse: ["idemKey"] }] }),
  AutomationRule: define("AutomationRule", { name: req, event: req, conditions: any([]), actions: any([]), enabled: bool(true), order: num(), runs: num(), lastRunAt: date }, { index: [{ event: 1, enabled: 1 }] }),
  DeadLetter: define("DeadLetter", { source: req, refId: str(), payload: any({}), error: str(), attempts: num(), status: str("open") }, { index: [{ status: 1 }] }),
  WebhookEvent: define("WebhookEvent", { provider: req, eventId: req, signatureOk: bool(), payload: any({}), status: str("received"), error: str() }, { unique: [{ provider: 1, eventId: 1 }] }),
  NotificationTemplate: define("NotificationTemplate", { event: req, channel: str("in_app"), language: str("en"), subject: str(), body: str(), active: bool(true) }),
  NotificationPreference: define("NotificationPreference", { userId: req, channels: any({ in_app: true, email: true, push: true, whatsapp: false }), quietFrom: str(""), quietTo: str(""), digest: bool(), muted: list }, { unique: [{ userId: 1 }] }),
  OutboundMessage: define("OutboundMessage", { channel: req, to: str(), subject: str(), body: str(), status: str("queued"), error: str(), template: str(), audience: str("staff"), sendAfter: date, cost: num(), refId: str(), providerId: str() }, { index: [{ status: 1 }, { providerId: 1 }] }),

  /* ---------- governance ---------- */
  AuditLog: define("AuditLog", { actorId: str(null), actorName: str(), actorType: str("user"), action: req, entity: str(), entityId: str(), summary: str(), before: any(null), after: any(null), ip: str(), requestId: str() }, { index: [{ action: 1 }, { entity: 1, entityId: 1 }], appendOnly: true }), // SRS 15: rows are only added
  DataRetentionPolicy: define("DataRetentionPolicy", { entity: req, days: num(365) }, { unique: [{ entity: 1 }] }),
  ExportJob: define("ExportJob", { kind: req, status: str("queued"), file: str(), rows: num(), error: str(), expiresAt: date }),
  DeletionRequest: define("DeletionRequest", { subject: req, subjectRef: str(), source: str("shop"), status: str("pending"), doneAt: date, note: str() }),
  SupportTicket: define("SupportTicket", { subject: req, body: str(), kind: str("support"), priority: str("normal"), department: str(), status: str("open"), conversationId: str(null), customerId: str(null), orderId: str(null), assignedTo: str(null), dueAt: date, firstResponseAt: date, resolvedAt: date, escalated: bool(), csat: num(null), notes: any([]) }, { index: [{ status: 1, dueAt: 1 }] }),
};
