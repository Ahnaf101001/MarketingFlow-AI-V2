// The reusable workflows of SRS 12.2. event = what starts it; schedule = it starts for every active shop on a timer.
// steps are functions in services/workflowSteps.js. n8n calls them one after another ("MarketingFlow AI V2");
// scripts/build-n8n.js makes the n8n workflow from this list.
// ai = before that step an n8n AI node (LLM chain or Agent) asks OUR AI Gateway (never a provider); its text goes into the step
const WORKFLOWS = [
  { key: "WF-MKT-001", name: "Account Health", schedule: "6h", steps: ["accounts.check", "accounts.notify"] },
  { key: "WF-MKT-002", name: "Content Brief", event: "brief.created", steps: ["content.plan", "content.tasks"] },
  { key: "WF-MKT-003", name: "Content Generation", event: "brief.approved", steps: ["content.generate", "creative.variants"] },
  { key: "WF-MKT-004", name: "Approval Routing", event: "approval.requested", schedule: "1h", steps: ["approval.route", "approval.remind"] },
  { key: "WF-MKT-005", name: "Social Media Scheduling", event: "post.due", steps: ["post.validate", "post.publish", "post.status"] },
  { key: "WF-MKT-006", name: "Publish Failure", event: "post.failed", steps: ["post.classify_failure", "post.notify_failure"] },
  { key: "WF-MKT-007", name: "Comment Moderation", event: "comment.unclear", steps: ["comment.prepare", "comment.classify", "comment.reply"], ai: { before: "comment.classify", task: "classify.intent" } },
  { key: "WF-MKT-008", name: "Facebook Lead Collection", event: "lead.received", steps: ["lead.retrieve", "lead.crm", "lead.score_rules", "lead.assign", "lead.notify"] },
  { key: "WF-MKT-009", name: "Lead Qualification", event: "lead.scored", steps: ["lead.prepare", "lead.ai_intent", "lead.stage"], ai: { before: "lead.ai_intent", task: "lead.qualify" } },
  { key: "WF-MKT-010", name: "Automated Follow-up", schedule: "1h", steps: ["followup.send"] },
  { key: "WF-MKT-011", name: "Spend Alert", event: "spend.synced", steps: ["budget.thresholds"] },
  { key: "WF-MKT-012", name: "Pacing Monitor", event: "insights.synced", steps: ["budget.pacing"] },
  { key: "WF-MKT-013", name: "Campaign Reporting", schedule: "daily", steps: ["report.build", "report.narrative", "report.send"], ai: { before: "report.narrative", task: "report.narrative" } },
  { key: "WF-MKT-014", name: "Optimisation Digest", schedule: "daily", steps: ["ads.detect", "ads.digest"] },
  { key: "WF-MKT-015", name: "Campaign End", event: "campaign.ended", steps: ["campaign.notify_end", "campaign.final_report"] },
  { key: "WF-MKT-016", name: "A/B Review", event: "experiment.ready", steps: ["experiment.statistics", "experiment.summary"] },
  { key: "WF-MKT-017", name: "Agency Approval", event: "approval.client", steps: ["approval.client_notify"] },
  { key: "WF-MKT-018", name: "Marketing Performance Monitoring", schedule: "daily", steps: ["analytics.anomalies"] },
  { key: "WF-COM-001", name: "CRM Data Processing", event: "customer.created", steps: ["crm.normalise", "crm.segment"] },
  { key: "WF-COM-002", name: "Email Notifications", event: "notify.email", steps: ["notify.email"] },
  { key: "WF-COM-003", name: "WhatsApp Notifications", event: "notify.whatsapp", steps: ["notify.whatsapp"] },
  { key: "WF-COM-004", name: "Order Confirmation", event: "order.confirmed", steps: ["order.check_stock", "order.invoice", "order.notify", "courier.assign"] },
  { key: "WF-COM-005", name: "Reservation Expiry", event: "order.reservation_expired", steps: ["order.notify_expired"] },
  { key: "WF-COM-006", name: "Payment Confirmation", event: "payment.confirmed", steps: ["payment.verify", "payment.fulfil"] },
  { key: "WF-COM-007", name: "Shipment & Tracking", event: "order.shipped", steps: ["shipment.tracking", "shipment.notify"] },
  { key: "WF-COM-008", name: "Delivery Feedback", event: "order.delivered", steps: ["feedback.ask"] },
  { key: "WF-COM-009", name: "Return Processing", event: "return.requested", steps: ["return.eligibility", "return.route"] },
  { key: "WF-COM-010", name: "Low Stock / Reorder", event: "stock.low", steps: ["stock.alert", "stock.requisition"] },
  { key: "WF-COM-011", name: "Inventory Sync & Discrepancy", schedule: "2h", steps: ["inventory.sync", "inventory.discrepancy"] },
  { key: "WF-COM-012", name: "Risk Review", event: "order.held", steps: ["risk.task"] },
  { key: "WF-COM-013", name: "Unanswered Message", event: "message.unanswered", steps: ["support.alert"] },
  // Zone 5 timer: one reminder to a chat whose order waited past the shop's idle window (cartRecovery.js, 24-h rule, opt-out)
  { key: "WF-COM-014", name: "Abandoned Cart", schedule: "15m", steps: ["cart.followup"] },
  { key: "WF-COM-015", name: "Customer Re-engagement", schedule: "daily", steps: ["retention.run"] },
  // a person pressed "Scan & add automatically": the step adds nothing without that one-time approval
  { key: "WF-COM-017", name: "Meta Product Discovery", event: "meta.products_scan", steps: ["products.discover_meta", "products.popularity"] },
  { key: "WF-COM-018", name: "Product Popularity", event: "products.popularity_refresh", schedule: "daily", steps: ["products.popularity"] },
  // every new order: fake-order guard -> urgency -> best courier / rider -> urgent alert -> refill check (all in code, no AI)
  { key: "WF-COM-019", name: "Order Screening & Dispatch", event: "order.created", steps: ["fraud.screen", "order.prioritize", "courier.assign", "notify.urgent_order", "inventory.check_refill"] },
  // Zone 5 timer: the low-stock card rebuilt, and orders that wait too long (to call, on hold, packed but not sent) raised
  { key: "WF-COM-020", name: "Low Stock & Stale Order Sweep", schedule: "1h", steps: ["inventory.sweep_low", "orders.sweep_stale", "orderai.stock_alerts"] },
  // Zone 5 timer: yesterday in numbers (dailyDigest.js), saved, on the Overview, one in-app card + staff email
  { key: "WF-COM-021", name: "Daily Business Digest", schedule: "daily", steps: ["digest.daily"] },
  // courier webhook / poll -> parcel + order updated (couriers.update) -> the customer hears it in their chat (tracking.js)
  { key: "WF-COM-022", name: "Courier Status Sync", event: "shipment.status_changed", steps: ["shipment.status_update"] },
  // stock came back for a product people wait for (stock.afterChange), plus a 15-minute sweep: the waitlist is told
  { key: "WF-COM-023", name: "Back-in-Stock Alerts", event: "stock.back_in_stock", schedule: "15m", steps: ["restock.notify"] },
  // Order AI (spec section 10 steps 5, 7 and 8): risk score with reasons, the suggested courier (never booked by itself),
  // then the dashboard notifications: Fast delivery / Order to check / Needs a courier / Refill now / Low stock
  { key: "WF-COM-024", name: "Order AI Review", event: "order.created", steps: ["orderai.risk", "orderai.courier", "orderai.alerts"] },
  { key: "WF-COM-016", name: "AI Support Reply", event: "message.needs_reply", steps: ["support.context", "support.answer"], ai: { before: "support.answer", task: "agent.chat", agent: true } },
  { key: "WF-SYS-001", name: "Webhook Recovery", schedule: "15m", steps: ["webhooks.recover"] },
  { key: "WF-SYS-002", name: "Knowledge Sync", schedule: "6h", steps: ["knowledge.sync"] },
];
const CADENCES = { "15m": 15 * 60e3, "1h": 3600e3, "2h": 2 * 3600e3, "6h": 6 * 3600e3, daily: 86400e3 };

module.exports = { WORKFLOWS, CADENCES };
