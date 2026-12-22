// The steps of the workflows (data/workflows.js) and the actions of the shop's own automation rules.
// step(org, state, run): state = the event's data + the output of the steps before + input from n8n (aiText).
// Every step can run twice without harm. Steps with an AI node before them use its text (checked here), or ask the
// AI Gateway themselves when n8n is not used.
const models = require("../models");
const { Order, Product, Conversation, Cart, Customer, Approval, Supplier, PurchaseRequisition, StockDiscrepancy, LeadSubmission, Comment, ContentItem, FollowUp, Segment, WebhookEvent, Organization, Campaign, StoreLink, Shipment, PublishingAttempt } = models;
const { notify } = require("../lib/notify");
const { taka, DAY } = require("../lib/utils");
const { nextNumber } = require("../lib/tx");
const { isIntro } = require("../lib/intro");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const { PUBLIC_BASE_URL } = require("../config");
const notifications = require("../platform/notifications");
const approvals = require("../platform/approvals");
const { emit } = require("../platform/events");

const S = (name) => require(`./${name}`); // loaded when used (the services use events, events use these steps)
const site = () => PUBLIC_BASE_URL || `http://localhost:${process.env.WEB_PORT || 3100}`;

// A message to the customer of an order: the chat when it is open, otherwise WhatsApp (approved template) or nothing
async function tellCustomer(org, { conversationId, phone, text, template, params }) {
  const messenger = S("messenger");
  if (conversationId) {
    const conv = await Conversation.findOne({ _id: conversationId, organizationId: org });
    if (conv && messenger.canReply(conv)) {
      const m = await messenger.reply(org, conv, "ai", text);
      await conv.save();
      return { sent: !m.error, via: conv.channel, error: m.error };
    }
  }
  if (phone && template && (await models.WhatsAppNumber.exists({ organizationId: org, status: "Connected" }))) { await notifications.send(org, { channel: "whatsapp", to: phone, body: text, template, params, audience: "customer_service" }); return { sent: true, via: "whatsapp template" }; }
  return { sent: false, via: "none" };
}

const STEPS = {
  /* ----- marketing ----- */
  // a demo account ("Demo") is never connected on purpose: nothing for the owner to fix
  "accounts.check": async (org) => { const h = await S("social").checkAll(org); return { bad: [...h.pages, ...h.adAccounts, ...h.whatsapp].filter((x) => !["Connected", "Demo"].includes(x.state)).map((x) => ({ name: x.name, state: x.state, fix: x.fix })) }; },
  "accounts.notify": async (org, s) => { if (s.bad?.length) await notify(org, `${s.bad.length} connected accounts need you`, s.bad.map((b) => `${b.name}: ${b.state}`).join(", "), "accounts"); return { told: s.bad?.length || 0 }; },
  "content.plan": async (org, s) => { const b = await models.ContentBrief.findOne({ _id: s.briefId, organizationId: org }).lean(); if (!b) return { stop: true }; const days = b.from && b.to ? Math.max(1, Math.min(60, Math.round((b.to - b.from) / DAY))) : 7; const p = await S("studio").plan(org, { brandId: b.brandId, briefId: b._id, from: b.from, days, goal: b.goal || "sales", platforms: b.platforms.length ? b.platforms : ["Facebook"], language: b.language, productIds: b.productIds }); return { ideas: p.ideas.length }; },
  "content.tasks": async (org, s) => { await notify(org, "Content plan is ready", `${s.ideas} ideas are waiting for your review`, "plan"); return {}; },
  "content.generate": async (org, s) => { const b = await models.ContentBrief.findOne({ _id: s.briefId, organizationId: org }).lean(); if (!b) return { stop: true }; const out = []; for (const platform of b.platforms.length ? b.platforms : ["Facebook"]) out.push((await S("studio").generate(org, { kind: "caption", brandId: b.brandId, briefId: b._id, productIds: b.productIds, offerId: b.offerId, platform, language: b.language, goal: b.goal, audience: b.audience, cta: b.cta, tone: b.tone, topic: b.title })).id);
    // the ad texts of the same brief: several to test against each other, each one waits for approval
    const ads = b.productIds.length ? await S("studio").adVariants(org, { brandId: b.brandId, productIds: b.productIds, offerId: b.offerId, language: b.language, goal: b.goal, campaignId: b.campaignId, label: b.title, hypothesis: "different hooks" }, { id: "workflow" }).catch((e) => { console.warn("ad variants:", e.message); return null; }) : null;
    return { variants: out, adVariants: ads?.variants.length || 0, group: ads?.group || "" }; },
  "creative.variants": async (org, s) => { const b = await models.ContentBrief.findOne({ _id: s.briefId, organizationId: org }).lean(); if (!b?.productIds?.length) return { creatives: 0 }; let n = 0; for (const templateKey of ["product_focus", "new_arrival"]) n += (await S("creative").make(org, { templateKey, presets: ["square"], brandId: b.brandId, productId: b.productIds[0], label: b.title, campaignId: b.campaignId, group: s.group || b.title, hypothesis: "different designs" }, { id: "workflow" })).length; if (n + (s.adVariants || 0)) await notify(org, "Variants wait for approval", `${b.title}: ${s.adVariants || 0} texts, ${n} designs`, "variants", { push: false }); return { creatives: n }; },
  "approval.route": async (org, s) => { const a = s.approvalId && (await Approval.findOne({ _id: s.approvalId, organizationId: org }).lean()); return { waiting: a?.status === "pending" }; },
  "approval.remind": async (org) => ({ reminded: await approvals.remind(org) }),
  "post.validate": async (org, s) => { const c = await ContentItem.findOne({ _id: s.contentId, organizationId: org }).lean(); if (!c) return { stop: true }; const problems = await S("publisher").checkItem(c); return { problems }; },
  "post.publish": async (org, s) => { await S("publisher").publishDuePosts(); return { contentId: s.contentId }; },
  "post.status": async (org, s) => { const c = await ContentItem.findOne({ _id: s.contentId, organizationId: org }).lean(); return { status: c?.status }; },
  "post.classify_failure": async (org, s) => ({ failure: S("publisher").classifyFailure(s.error || "") }),
  "post.notify_failure": async (org, s) => { await notify(org, `Post failed: ${s.title || ""}`, `${s.error}. ${s.failure?.nextAction || ""}`, "content"); await PublishingAttempt.create({ organizationId: org, contentId: s.contentId || "?", target: s.target || "", ok: false, error: s.error, errorClass: s.failure?.kind, nextAction: s.failure?.nextAction }); return {}; },
  "comment.prepare": async (org, s) => { const c = await Comment.findOne({ _id: s.commentId, organizationId: org }).lean(); if (!c || c.status !== "needs_human") return { stop: true }; const about = await S("catalogue").context(org, [c.productName, c.message, c.postText].filter(Boolean).join("\n")).catch(() => null); return { aiUser: `${about?.products?.length ? `PRODUCTS THE POST / COMMENT NAMES (live):\n${about.text}\n\n` : ""}${V.untrusted(V.maskPII(c.message), "comment")}` }; },
  "comment.classify": async (org, s) => { const c = await Comment.findOne({ _id: s.commentId, organizationId: org }); if (!c) return { stop: true }; let d = s.aiText ? V.parseJSON(s.aiText) : null; const { TASKS } = require("../ai/tasks"); if (!d || V.checkSchema(d, TASKS["classify.intent"].schema).length) d = (await gateway.run({ org, task: "classify.intent", user: V.untrusted(V.maskPII(c.message), "comment"), degraded: () => ({ intent: "generic", sentiment: "neutral", language: "bn", confidence: 0 }) })).data; return { ...(await S("comments").applyModel(org, c, d)), stopReason: "" }; },
  "comment.reply": async (org, s) => ({ outcome: s.outcome || "needs_human" }),

  /* ----- leads ----- */
  "lead.retrieve": async (org, s) => { const r = await S("leads").retrieve(org, s.submissionId); return { status: r.status }; },
  "lead.crm": async (org, s) => { const r = await S("leads").toCrm(org, s.submissionId); return { customerId: r.customer._id }; },
  "lead.score_rules": async (org, s) => { const r = await S("leads").score(org, s.submissionId, { ai: false }); await emit(org, "lead.scored", { submissionId: s.submissionId, customerId: r.customerId, score: r.score }, { id: `scored:${s.submissionId}` }); return { score: r.score }; },
  "lead.assign": async (org, s) => ({ assignedTo: await S("leads").assign(org, s.customerId, { source: s.source }) }),
  "lead.notify": async (org, s) => { await S("leads").notifySales(org, s.submissionId); return {}; },
  "lead.prepare": async (org, s) => { const row = await LeadSubmission.findOne({ _id: s.submissionId, organizationId: org }).select("+data"); if (!row) return { stop: true }; const f = await S("leads").fieldsOf(org, row); const text = [f.message, ...Object.entries(f.extra || {}).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join("\n"); if (text.length < 8) return { stop: true, reason: "nothing written" }; return { aiUser: V.untrusted(V.maskPII(text), "lead answers") }; },
  "lead.ai_intent": async (org, s) => { const { TASKS } = require("../ai/tasks"); let d = s.aiText ? V.parseJSON(s.aiText) : null; if (!d || V.checkSchema(d, TASKS["lead.qualify"].schema).length) d = (await gateway.run({ org, task: "lead.qualify", user: s.aiUser, degraded: () => null })).data; if (!d) return { intent: "" }; await LeadSubmission.updateOne({ _id: s.submissionId, organizationId: org }, { intent: d.intent, summary: `${d.summary} (${d.reason})`.slice(0, 400), confidence: Math.round(d.confidence > 1 ? d.confidence : d.confidence * 100) }); return { intent: d.intent }; },
  "lead.stage": async (org, s) => { if (s.customerId && (s.score >= 60 || s.intent === "hot")) { await Customer.updateOne({ _id: s.customerId, organizationId: org, pipelineStage: { $in: ["new", "contacted"] } }, { pipelineStage: "qualified" }); await emit(org, "lead.qualified", { customerId: s.customerId, score: s.score }, { id: `qualified:${s.customerId}` }); return { stage: "qualified" }; } return { stage: "kept" }; },
  "followup.send": async (org) => {
    const due = await FollowUp.find({ organizationId: org, status: "due", dueAt: { $lte: new Date() } }).limit(100);
    let sent = 0;
    for (const f of due) {
      const c = await Customer.findOne({ _id: f.customerId, organizationId: org }).lean();
      if (f.channel === "task") { if (!f.error) { f.error = "told"; await f.save(); await notify(org, `📞 Follow up: ${c?.name || c?.phone || ""}`, f.text, "customers"); } continue; }
      const to = f.channel === "email" ? c?.email : c?.phone;
      const m = to ? await notifications.send(org, { channel: f.channel, to, subject: "Message from us", body: f.text, audience: "customer_marketing", refId: f._id }) : null;
      Object.assign(f, { status: m && m.status !== "blocked" ? "sent" : "blocked", doneAt: new Date(), error: m ? m.error : "no address" });
      await f.save();
      if (f.status === "sent") sent++;
    }
    await S("leads").delayed(org);
    return { sent };
  },

  /* ----- ads + reports ----- */
  "budget.thresholds": async (org) => ({ crossed: (await S("ads").checkBudgets(org)).length }),
  "budget.pacing": async (org) => { const out = []; for (const p of await models.BudgetPlan.find({ organizationId: org, active: true }).lean()) { const r = await S("ads").pacing(org, p); if (r.pacing && (r.pacing > 130 || r.pacing < 50) && r.elapsed > 10) { out.push({ plan: p.name, pacing: r.pacing }); } } if (out.length) await notify(org, "Budget pacing", out.map((o) => `${o.plan}: ${o.pacing}% of plan`).join(", "), "budget", { push: false }); return { off: out }; },
  "report.build": async (org) => { const r = await S("reports").build(org, { days: 1 }); if (!r.data.totals.orders && !r.data.totals.adSpend && !r.data.totals.leads) return { stop: true, reason: "quiet day" }; const row = await models.Report.create({ organizationId: org, ...r, schedule: "daily" }); return { reportId: row._id, aiUser: S("reports").promptFor(r).user }; },
  "report.narrative": async (org, s) => { const r = await models.Report.findOne({ _id: s.reportId, organizationId: org }).lean(); if (!r) return { stop: true }; const narrative = await S("reports").narrate(org, r, s.aiText || null); await models.Report.updateOne({ _id: r._id, organizationId: org }, { narrative }); return { narrative: narrative.slice(0, 300) }; },
  "report.send": async (org, s) => { await notify(org, "📊 Daily report", String(s.narrative || "").slice(0, 160), "analytics", { push: false }); await S("reports").sendDue(); return {}; },
  "ads.detect": async (org) => ({ findings: (await S("ads").detect(org)).length }),
  "ads.digest": async (org, s) => { if (s.findings) await notify(org, `${s.findings} new advertising findings`, "Look at them in Optimise", "optimise", { push: false }); return {}; },
  "campaign.notify_end": async (org, s) => { await notify(org, `Campaign ended: ${s.name}`, "", "ads"); return {}; },
  "campaign.final_report": async (org, s) => { const c = await Campaign.findOne({ _id: s.campaignId, organizationId: org }).lean(); const r = await S("reports").create(org, { kind: "campaign", from: c?.startAt || c?.createdAt || new Date(Date.now() - 30 * DAY), to: new Date() }); return { reportId: r._id }; },
  "experiment.statistics": async (org, s) => { const e = await S("experiments").evaluate(org, s.experimentId); return { winner: e.result.winner, conclusion: e.result.conclusion }; },
  "experiment.summary": async (org, s) => { await notify(org, "A/B test result", s.conclusion, "experiments", { push: false }); return {}; },
  "approval.client_notify": async (org, s) => { await notify(org, "Your approval is needed", s.title || "", "approvals"); return {}; },
  "analytics.anomalies": async (org) => { const m = S("metrics2"); const p = m.period(16); const days = await m.paid(org, { ...p, groupBy: "day" }); const sales = await m.sales(org, p); const found = [...m.anomalies(days, ["spend", "clicks", "leads", "ctr"]), ...m.anomalies(sales.days, ["orders", "revenue"])]; if (found.length) await notify(org, "Unusual numbers", found.map((f) => `${f.metric}: ${f.value} (usual ${f.usual})`).join(", "), "analytics"); return { found }; },

  /* ----- commerce ----- */
  "crm.normalise": async (org, s) => { const c = await Customer.findOne({ _id: s.customerId, organizationId: org }).lean(); if (c?.phone) await S("crm").recount(org, c.phone); return { phone: !!c?.phone }; },
  "crm.segment": async (org) => { await S("crm").refreshSegments(org); return {}; },
  "notify.email": async (org, s) => { const t = s.event ? await notifications.fromTemplate(org, s.event, "email", s) : null; const m = await notifications.send(org, { channel: "email", to: s.to, subject: t?.subject || s.subject, body: t?.body || s.body, audience: s.audience || "customer_service" }); return { status: m?.status }; },
  "notify.whatsapp": async (org, s) => { const m = await notifications.send(org, { channel: "whatsapp", to: s.to, body: s.body, template: s.template, params: s.params || [], audience: s.audience || "customer_marketing" }); return { status: m?.status }; },
  "order.check_stock": async (org, s) => { const o = await Order.findOne({ _id: s.orderId, organizationId: org }); if (!o) return { stop: true }; const orders = S("orders"); await orders.deductIfDue(org, o, "confirm", await orders.policy(org)); return { stockState: o.stockState }; },
  "order.invoice": async (org, s) => { const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean(); return { invoiceNo: await S("orders").invoiceNo(org, o) }; },
  "order.notify": async (org, s) => { await notify(org, `✅ Order #${s.orderNo} confirmed`, `${taka(s.total)} · invoice ${s.invoiceNo || ""}`, "orders", { push: false }); const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean(); await S("ads").sendConversion(org, { order: o }).catch((e) => console.warn("capi:", e.message)); return {}; },
  "order.notify_expired": async (org, s) => { await notify(org, `⌛ Order #${s.orderNo} expired`, "Nobody confirmed it in time; the stock is free again", "orders"); return tellCustomer(org, { conversationId: s.conversationId, text: `আপনার অর্ডার #${s.orderNo} সময়মতো কনফার্ম হয়নি, তাই বাতিল হয়েছে। আবার অর্ডার করতে চাইলে এখানেই লিখুন 🙏` }); },
  "payment.verify": async (org, s) => { const p = await models.Payment.findOne({ _id: s.paymentId, organizationId: org }).lean(); if (p?.status !== "paid") return { stop: true, reason: "not verified" }; return { verifiedBy: p.verifiedBy }; },
  "payment.fulfil": async (org, s) => { const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean(); await notify(org, `💰 Payment received: #${s.orderNo}`, taka(s.amount), "payments"); if (o?.paid && o.status === "pending") await S("orders").changeStatus(org, o._id, "confirmed", { by: "payment" }).catch((e) => notify(org, `#${s.orderNo} is paid but can't be confirmed`, e.message, "orders")); return { paid: !!o?.paid }; },
  "shipment.tracking": async (org, s) => { const sh = await Shipment.findOne({ organizationId: org, orderId: s.orderId, kind: "delivery" }).sort({ createdAt: -1 }).lean(); return { trackingNo: sh?.trackingNo || "", courier: sh?.courierKey || "" }; },
  "shipment.notify": async (org, s) => { if (s.told) return { sent: true, via: "status message" }; const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean(); return tellCustomer(org, { conversationId: null, phone: o?.phone, text: `Order ${s.orderNo} shipped`, template: "order_shipped", params: [s.orderNo, s.trackingNo || "-"] }); },
  "feedback.ask": async (org, s) => { const f = await S("crm").askFeedback(org, { orderId: s.orderId, conversationId: s.conversationId, customerId: (await Order.findOne({ _id: s.orderId, organizationId: org }).lean())?.customerId }); if (!f) return { asked: false }; return tellCustomer(org, { conversationId: s.conversationId, text: `আপনার অর্ডার #${s.orderNo} কেমন লাগলো? ১ থেকে ৫ রেটিং দিন: ${site()}/feedback/${f.token}` }); },
  "return.eligibility": async (org, s) => { const r = await models.ReturnRequest.findOne({ _id: s.returnId, organizationId: org }).lean(); return { eligible: !!r?.eligible, checks: r?.eligibility }; },
  "return.route": async (org, s) => { await notify(org, `Return ${s.number} waits for you`, s.eligible ? "It fits the policy" : "It doesn't fit the policy: decide by hand", "returns", { push: false }); return {}; },
  "stock.alert": async (org, s) => { const r = await S("inventory").checkLowStock(org, [s.productId], { moment: "event" }); return { lowStock: r.count }; }, // the one "Low Stock & Urgent Refill" card, not a bell per product
  "stock.requisition": async (org, s) => {
    const p = await Product.findOne({ _id: s.productId, organizationId: org }).lean();
    const open = await PurchaseRequisition.exists({ organizationId: org, status: { $in: ["draft", "approved", "ordered"] }, "lines.productId": s.productId });
    const supplier = await Supplier.findOne({ organizationId: org, active: true }).lean();
    if (!p || open) return { draft: false };
    const f = await S("metrics2").demand(org, s.productId);
    const lines = p.variants.filter((v) => v.available <= (p.lowStockAt ?? 5)).map((v) => { const d = f.find((x) => x.variantId === v._id); return { productId: p._id, variantId: v._id, name: `${p.name} ${v.name}`, qty: Math.max(p.lowStockAt || 5, Math.ceil((d?.perDay || 0) * ((supplier?.leadDays || 7) + 14)) - v.available), cost: p.costPrice || 0 }; });
    if (!lines.length) return { draft: false };
    const pr = await PurchaseRequisition.create({ organizationId: org, number: await nextNumber("pr", "PR-", 5, org), supplierId: supplier?._id || null, lines, total: lines.reduce((t, l) => t + l.qty * l.cost, 0), note: "Made automatically from low stock: check the quantities" });
    return { draft: pr.number };
  },
  "inventory.sync": async (org) => { const link = await StoreLink.findOne({ organizationId: org }); if (!link) return { synced: false }; await S("storeSync").syncProducts(org); return { synced: true }; },
  "inventory.discrepancy": async (org) => { const n = await StockDiscrepancy.countDocuments({ organizationId: org, status: "open", createdAt: { $gte: new Date(Date.now() - 2 * 3600e3) } }); if (n) await notify(org, `${n} stock differences`, "The website and MarketingFlow don't agree", "inventory"); return { open: n }; },
  // WF-COM-019 Order Screening & Dispatch: each step reads the order again and can run twice without harm
  "fraud.screen": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org });
    if (!o) return { stop: true, reason: "order not found" };
    if (!o.fraud) { const R = S("risk"); await R.applyFraud(org, o, await R.scoreOrderFraud(org, o), { assessmentId: o.risk?.assessmentId || null }); await o.save(); }
    return { fraudScore: o.fraud.score, fraudLevel: o.fraud.level, suspectedFake: !!o.suspected_fake, requiresVerification: !!o.requires_verification, reasonFactors: (o.reasonFactors || []).slice(0, 5) };
  },
  "order.prioritize": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
    if (!o) return { stop: true };
    // the priority was set when the order was priced (quoteEngine.evaluateOrderPriority); a VIP total found later still counts
    const u = S("quoteEngine").evaluateOrderPriority({ total: o.total, zone: o.zone, district: o.district, address: o.address, asked: o.deliverySpeed === "express" }, await Organization.findById(org).select("commerce").lean());
    if (u.priority === "urgent" && o.priority !== "urgent") await Order.updateOne({ _id: o._id, organizationId: org }, { $set: { priority: "urgent", urgency: { tier: u.tier, signals: u.signals, reason: u.reason, zoneClass: u.zoneClass, vip: u.vip } } });
    return { priority: u.priority === "urgent" ? "urgent" : o.priority, deliverySpeed: o.deliverySpeed, surcharge: o.expressSurcharge || 0, zoneClass: u.zoneClass };
  },
  "courier.assign": async (org, s) => {
    const o = await Order.exists({ _id: s.orderId, organizationId: org });
    if (!o) return { stop: true };
    const c = (await Organization.findById(org).select("commerce").lean())?.commerce || {};
    if (c.autoAssignCourier === false) return { assigned: false, reason: "automatic courier choice is off" };
    const r = await S("dispatch").dispatchOrder(org, s.orderId, { by: "workflow" });
    return r.ok ? { assigned: true, courier: r.pick?.name || "", courierKey: r.pick?.key || "", job: r.job?.status } : { assigned: false, reason: r.blocked };
  },
  "notify.urgent_order": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
    if (!o || o.priority !== "urgent" || o.suspected_fake) return { urgent: false };
    const r = await S("notifications").urgentOrder(org, o);
    return { urgent: true, notified: !!r, created: !!r?.created };
  },
  "inventory.check_refill": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).select("items").lean();
    if (!o) return { stop: true };
    const ids = [...new Set((o.items || []).flatMap((i) => [i.productId, ...(i.parts || []).map((p) => p.productId)]).filter(Boolean))];
    const r = await S("inventory").checkLowStock(org, ids, { moment: "order" });
    return { lowStock: r.count, changed: !!r.changed };
  },
  // WF-COM-024 Order AI Review (orderAi.js): each step reads the order again and can run twice without harm
  "orderai.risk": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
    if (!o) return { stop: true, reason: "order not found" };
    const settings = await Organization.findById(org).select("commerce").lean();
    const r = await S("orderAi").riskOf(org, settings, o);
    await require("./orderAi").readyOrderAi(org, o._id);
    await Order.updateOne({ _id: o._id, organizationId: org }, { $set: { "orderAi.risk": { ...r, at: new Date() } } });
    return { riskScore: r.score, riskLevel: r.level, reasons: r.reasons, needsApproval: o.total >= S("orderAi").settingsOf(settings).approvalFrom };
  },
  "orderai.courier": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
    if (!o) return { stop: true };
    if (["cancelled", "returned", "delivered", "completed"].includes(o.status)) return { suggested: false, reason: `the order is ${o.status}` };
    const settings = await Organization.findById(org).select("commerce").lean();
    const r = await S("orderAi").suggestCourier(org, o, settings);
    const c = r.choice.courierId ? { id: r.choice.courierId, name: r.pick.name, key: r.pick.key, kind: r.pick.kind, riderId: r.pick.riderId ? String(r.pick.riderId) : "", score: r.choice.score, why: r.choice.why, book: !!r.choice.book } : { id: null, why: r.choice.why };
    await require("./orderAi").readyOrderAi(org, o._id);
    await Order.updateOne({ _id: o._id, organizationId: org }, { $set: { "orderAi.courier": { ...c, at: new Date() }, ...(o.assignedAt ? {} : { assignmentReason: r.reason.slice(0, 400) }) } });
    return { suggested: !!c.id, courier: c.name || "", score: c.score || 0, why: (c.why || []).join("; ").slice(0, 300), book: !!c.book };
  },
  "orderai.alerts": async (org, s) => {
    const o = await Order.findOne({ _id: s.orderId, organizationId: org }).lean();
    if (!o) return { stop: true };
    const c = o.orderAi?.courier;
    const choice = c ? (c.id ? { courierId: c.name || c.id, score: c.score, why: c.why || [], book: !!c.book } : { courierId: null, why: c.why || [] }) : undefined;
    const settings = await Organization.findById(org).select("commerce").lean();
    const a = await S("orderAi").syncOrderAlerts(org, o, choice, settings);
    const ids = [...new Set((o.items || []).flatMap((i) => [i.productId, ...(i.parts || []).map((p) => p.productId)]).filter(Boolean).map(String))];
    const st = ids.length ? await S("orderAi").syncStockAlerts(org, ids) : { posted: 0, updated: 0, closed: 0 };
    return { orderAlerts: a, stockAlerts: st };
  },
  "orderai.stock_alerts": async (org) => ({ stockAlerts: await S("orderAi").syncStockAlerts(org) }),
  // WF-COM-020 (hourly): the low-stock card rebuilt; orders waiting too long raised once a day each
  "inventory.sweep_low": async (org) => { const r = await S("inventory").sweepLowStock(org); return { lowStock: r.count, changed: !!r.changed }; },
  "orders.sweep_stale": async (org) => {
    const now = Date.now();
    const [toCall, held, packed] = await Promise.all([
      Order.countDocuments({ organizationId: org, status: "pending", createdAt: { $lte: new Date(now - 24 * 3600e3) } }),
      Order.countDocuments({ organizationId: org, status: "on_hold", updatedAt: { $lte: new Date(now - 24 * 3600e3) } }),
      Order.countDocuments({ organizationId: org, status: { $in: ["confirmed", "processing", "packed"] }, updatedAt: { $lte: new Date(now - 48 * 3600e3) } }),
    ]);
    const urgentLate = await Order.countDocuments({ organizationId: org, priority: "urgent", status: { $in: ["pending", "confirmed", "processing", "packed"] }, createdAt: { $lte: new Date(now - 6 * 3600e3) } });
    const total = toCall + held + packed + urgentLate;
    if (total) await S("notifications").upsertAlert(org, { dedupeKey: `stale:${new Date().toISOString().slice(0, 10)}`, kind: "stale_orders", priority: urgentLate ? "high" : "normal", title: `⏳ ${total} order${total === 1 ? "" : "s"} waiting too long`, message: [toCall && `${toCall} to call (over 24 h)`, held && `${held} on hold (over 24 h)`, packed && `${packed} not sent (over 48 h)`, urgentLate && `${urgentLate} urgent not sent (over 6 h)`].filter(Boolean).join(" · "), view: "orders", data: { toCall, held, packed, urgentLate }, push: !!urgentLate });
    return { toCall, held, packed, urgentLate };
  },
  "risk.task": async (org, s) => { await notify(org, `🛡 Order #${s.orderNo} needs a review`, s.reason, "risk"); return {}; },
  "support.alert": async (org, s) => { const conv = await Conversation.findOne({ _id: s.conversationId, organizationId: org }); if (!conv) return { stop: true }; if (!conv.assignedTo) { conv.assignedTo = await S("support").pickAgent(org, conv); await conv.save(); } return { assignedTo: conv.assignedTo }; },
  // WF-COM-014 (every 15 min): the abandoned cart / unconfirmed quote reminder (services/cartRecovery.js). The same chat
  // is claimed atomically, so this and the BullMQ timer never both send it.
  "cart.followup": async (org) => {
    const r = await S("cartRecovery").sweep(org);
    await Cart.updateMany({ organizationId: org, status: "open", followedUpAt: null, lastActiveAt: { $lt: new Date(Date.now() - 22 * 3600e3) } }, { followedUpAt: new Date() }).catch(() => {});
    return r;
  },
  "digest.daily": async (org) => { const r = await S("dailyDigest").run(org); return { day: r.digest.data.day, sent: r.sent, quiet: r.quiet, orders: r.digest.data.orders, revenue: r.digest.data.confirmedRevenue }; },
  "shipment.status_update": async (org, s) => S("tracking").tellCustomer(org, { orderId: s.orderId, status: s.status }),
  "restock.notify": async (org, s) => (s.productIds?.length ? S("restockNotify").onRestock(org, s.productIds) : S("restockNotify").sweep(org)),
  "retention.run": async (org) => {
    const crm = S("crm");
    await crm.recountAll(org);
    await crm.refreshSegments(org); // who belongs to a segment is counted new every time
    // every segment with its retention message switched on (a segment called "Win back" always was one)
    const rows = (await Segment.find({ organizationId: org }).lean()).filter((x) => x.retention?.on || (!x.retention && /re-?engage|inactive|win ?back/i.test(x.name)));
    if (!rows.length) return { sent: 0, note: "Switch on the retention message of a segment (CRM → Segments)" };
    let sent = 0;
    const per = {};
    for (const s of rows) {
      const r = { channel: "whatsapp", template: "win_back", text: "আপনার জন্য নতুন কালেকশন এসেছে, {name}!", everyDays: 60, ...(s.retention || {}) };
      for (const c of await crm.segmentMembers(org, s.rules, 200)) {
        const to = r.channel === "email" ? c.email : c.phone;
        if (!to) continue;
        // not again before everyDays, and at most one retention message of any segment per week
        const since = (days) => ({ createdAt: { $gte: new Date(Date.now() - days * DAY) } });
        if (await models.OutboundMessage.exists({ organizationId: org, to, refId: `retention:${s._id}`, ...since(Number(r.everyDays) || 60) })) continue;
        if (await models.OutboundMessage.exists({ organizationId: org, to, refId: /^retention:/, ...since(7) })) continue;
        const last = await Order.findOne({ organizationId: org, phone: c.phone || "-" }).sort({ createdAt: -1 }).select("items.name").lean();
        const data = { name: c.name || "", product: last?.items?.[0]?.name || "", points: c.loyaltyPoints || 0 };
        const m = await notifications.send(org, { channel: r.channel, to, subject: notifications.fill(r.subject || "For you", data), body: notifications.fill(r.text, data), template: r.channel === "whatsapp" ? r.template : "", params: [data.name], audience: "customer_marketing", refId: `retention:${s._id}` });
        if (m?.status === "queued") { sent++; per[s.name] = (per[s.name] || 0) + 1; }
      }
    }
    if (sent) await emit(org, "retention.sent", { sent, segments: per });
    return { sent, segments: per };
  },

  // Products on the shop's own Meta assets (services/metaProductScan.js): only with the approval a person made just now
  "products.discover_meta": async (org, s) => S("metaProductScan").addApproved(org, { approvalId: s.approvalId, accountIds: Array.isArray(s.accountIds) ? s.accountIds : null }),
  // Popularity counted in code (services/productPopularity.js): the same counts with n8n and with BullMQ
  "products.popularity": async (org) => { const r = await S("productPopularity").refresh(org, { by: { id: null, name: "workflow" } }); return { popular: r.popular, trending: r.trending, products: r.products }; },

  /* ----- AI support (n8n AI Agent) ----- */
  "support.context": async (org, s) => {
    const conv = await Conversation.findOne({ _id: s.conversationId, organizationId: org }).lean();
    if (!conv || conv.aiPaused) return { stop: true };
    const last = [...conv.messages].reverse().find((m) => m.from === "customer");
    const k = await S("knowledge").search(org, last?.text || "");
    const agent = S("agent");
    const facts = await agent.liveFacts(org, last?.text || "");
    // the products the chat is about (the last thing asked, or the photo the customer sent), with exact stock
    const photo = [...conv.messages].reverse().find((m) => m.from === "system" && /^📷/.test(m.text || ""));
    const about = await S("catalogue").context(org, [last?.text, photo?.text].filter(Boolean).join("\n")).catch(() => null);
    return { question: last?.text || "", facts: k.facts.map((f) => f.text), aiUser: `SHOP FACTS (approved):\n${k.facts.map((f) => `- ${f.text}`).join("\n") || "(none)"}\n\nLIVE PRICES AND STOCK:\n${facts.text || "(none)"}\n\nPRODUCTS ASKED ABOUT (live, exact stock; "limited" means say how many are left):\n${about?.text || "(none)"}${photo ? `\n\nCUSTOMER PHOTO: ${photo.text}` : ""}\n\nCHAT:\n${conv.messages.filter((m) => m.from !== "system" && !isIntro(m)).slice(-8).map((m) => `${m.from === "customer" ? "CUSTOMER" : "YOU"}: ${m.text}`).join("\n")}\n\n${V.untrusted(last?.text || "", "customer message")}` };
  },
  "support.answer": async (org, s) => {
    const conv = await Conversation.findOne({ _id: s.conversationId, organizationId: org });
    if (!conv || conv.aiPaused) return { stop: true };
    const agent = S("agent");
    if (!s.aiText) { await agent.answerNow(org, conv, s.question); await conv.save(); return { by: "backend" }; }
    const r = await agent.checkAndSend(org, conv, s.aiText, s.question);
    await conv.save();
    return { by: "n8n agent", ...r };
  },

  /* ----- system ----- */
  "webhooks.recover": async (org) => {
    const rows = await WebhookEvent.find({ organizationId: org, createdAt: { $gte: new Date(Date.now() - DAY) }, $or: [{ status: "failed" }, { status: "received", createdAt: { $lt: new Date(Date.now() - 5 * 60e3) } }] }).limit(50);
    let fixed = 0;
    for (const w of rows) { try { await S("webhookEvents").process(w); w.status = "done"; w.error = ""; fixed++; } catch (e) { w.error = e.message; if (Date.now() - w.createdAt > 12 * 3600e3) w.status = "dead"; } await w.save(); }
    const dead = await models.DeadLetter.countDocuments({ organizationId: org, status: "open" });
    if (dead) await notify(org, `${dead} automations stopped`, "Look at Automation → Problems", "automation", { push: false });
    return { fixed, dead };
  },
  "knowledge.sync": async (org) => { const rows = await models.KnowledgeSource.find({ organizationId: org, syncEveryHours: { $gt: 0 } }).lean(); let added = 0; for (const s of rows) if (!s.lastSyncAt || Date.now() - s.lastSyncAt > s.syncEveryHours * 3600e3) added += (await S("knowledge").sync(org, s._id).catch(() => ({ added: 0 }))).added || 0; return { added }; },
};

// Actions of the shop's own rules (no code, no AI)
const ACTIONS = {
  notify: (org, p, a) => notify(org, notifications.fill(a.title || "Automation", p), notifications.fill(a.message || "", p), a.view || "overview"),
  email: (org, p, a) => notifications.send(org, { channel: "email", to: notifications.fill(a.to, p), subject: notifications.fill(a.subject, p), body: notifications.fill(a.body, p), audience: a.audience || "staff" }),
  whatsapp: (org, p, a) => notifications.send(org, { channel: "whatsapp", to: notifications.fill(a.to, p), body: notifications.fill(a.body, p), template: a.template || "", audience: "customer_marketing" }),
  tag_customer: (org, p, a) => p.customerId && Customer.updateOne({ _id: p.customerId, organizationId: org }, { $addToSet: { tags: String(a.tag) } }),
  assign_lead: (org, p) => p.customerId && S("leads").assign(org, p.customerId),
  follow_up: (org, p, a) => p.customerId && FollowUp.create({ organizationId: org, customerId: p.customerId, channel: a.channel || "task", dueAt: new Date(Date.now() + (Number(a.hours) || 24) * 3600e3), text: notifications.fill(a.text || "Follow up", p) }),
  hold_order: (org, p, a) => p.orderId && S("orders").changeStatus(org, p.orderId, "on_hold", { by: "automation rule", note: a.note || "Rule" }).catch(() => {}),
  ticket: (org, p, a) => S("support").openTicket(org, { subject: notifications.fill(a.subject || "Automation", p), body: JSON.stringify(p).slice(0, 500), priority: a.priority || "normal", department: a.department || "Support" }),
};

module.exports = { STEPS, ACTIONS, tellCustomer };
