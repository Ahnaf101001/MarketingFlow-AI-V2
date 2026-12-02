// Data rights and cleaning (SRS 15): export, deletion, retention, leaving the platform, Meta's deletion callbacks.
const models = require("../models");
const { ExportJob, DeletionRequest, DataRetentionPolicy, Customer, CustomerIdentity, Conversation, Order, LeadSubmission, Activity, FollowUp, ConsentRecord, Feedback, SupportTicket, Comment, MetaConnection, SocialAccount, AdAccount, ReturnRequest, Cart, Booking } = models;
const { fail } = require("../lib/errors");
const { audit } = require("../platform/audit");
const storage = require("../platform/storage");
const { runSystem, runTenant } = require("../lib/tenant");
const reports = require("./reports");
const queue = require("../platform/queue");

const SECRET = /token|secret|password|credential|apiKey|accessToken|^data$|capiToken/i;
const clean = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET.test(k) && k !== "organizationId")));
// What a shop may export, and the permission it needs
const KINDS = { orders: ["Order", "orders.view"], customers: ["Customer", "customers.view"], leads: ["LeadSubmission", "leads.view"], products: ["Product", "catalogue.view"], conversations: ["Conversation", "inbox.view"], messages: ["Message", "inbox.view"], comments: ["Comment", "comments.view"], content: ["ContentItem", "content.view"], payments: ["Payment", "payments.view"], refunds: ["Refund", "payments.view"], stock: ["StockMovement", "inventory.view"], returns: ["ReturnRequest", "returns.view"], campaigns: ["Campaign", "ads.view"], insights: ["InsightSnapshot", "analytics.view"], knowledge: ["KnowledgeItem", "knowledge.view"], audit: ["AuditLog", "audit.view"], consents: ["ConsentRecord", "customers.view"] };

async function startExport(org, { kind, format = "xlsx" }, user) {
  if (kind !== "everything" && !KINDS[kind]) throw fail(400, "Unknown export");
  const job = await ExportJob.create({ organizationId: org, kind: `${kind}:${format}`, createdBy: user.id, expiresAt: new Date(Date.now() + 7 * 86400e3) });
  await audit(org, "export.started", { entity: "ExportJob", entityId: job._id, summary: kind, actor: user });
  await queue.enqueue("reports", "export", { org, id: job._id }, { id: `export:${job._id}` });
  return job.toObject();
}
async function runExport({ org, id }) {
  const job = await ExportJob.findOne({ _id: id, organizationId: org });
  if (!job || job.status === "ready") return;
  try { await makeExport(org, job); } catch (e) { job.status = "failed"; job.error = e.message.slice(0, 300); await job.save(); throw e; }
}
async function makeExport(org, job) {
  const [kind, format] = job.kind.split(":");
  const sheets = {};
  let n = 0;
  for (const k of kind === "everything" ? Object.keys(KINDS) : [kind]) {
    const rows = clean(await models[KINDS[k][0]].find({ organizationId: org }).sort(k === "messages" ? { at: -1 } : { createdAt: -1 }).limit(50000).lean());
    sheets[k] = rows;
    n += rows.length;
  }
  const [body, type] = format === "csv" && kind !== "everything" ? [Buffer.from(reports.csv(sheets[kind])), "text/csv"] : format === "json" ? [Buffer.from(JSON.stringify(sheets)), "application/json"] : [await reports.xlsx(sheets), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];
  Object.assign(job, { status: "ready", file: await storage.put(org, "exports", body, type), rows: n });
  await job.save();
  await require("../lib/notify").notify(org, "Your export is ready", `${n} rows`, "governance", { push: false });
}
queue.handle("reports", "export", runExport);

// A person asks to be deleted: personal data goes, the numbers the law needs (orders, payments) stay without a name
async function erase(org, subjectRef, { by = null, source = "shop" } = {}) {
  const ref = String(subjectRef).trim();
  const c = await Customer.findOne({ organizationId: org, $or: [{ _id: ref }, { phone: ref }, { email: ref.toLowerCase() }] });
  const ids = c ? await CustomerIdentity.find({ organizationId: org, customerId: c._id }).lean() : [];
  const psids = [...ids.map((i) => i.value), ref];
  const phone = c?.phone || ref;
  const req = await DeletionRequest.create({ organizationId: org, subject: "customer", subjectRef: ref.slice(0, 4) + "…", source, status: "running", createdBy: by?.id || null });
  await Conversation.deleteMany({ organizationId: org, $or: [{ psid: { $in: psids } }, { "draft.phone": phone }, ...(c ? [{ customerId: c._id }] : [])] });
  await Order.updateMany({ organizationId: org, phone }, { customerName: "Deleted", address: "Deleted", phone: `deleted-${req._id.slice(-6)}`, psid: null, conversationId: null, notes: "" });
  await ReturnRequest.updateMany({ organizationId: org, phone }, { customerName: "Deleted", phone: "deleted", proof: [] });
  await Cart.deleteMany({ organizationId: org, phone });
  await Booking.updateMany({ organizationId: org, phone }, { customerName: "Deleted", phone: "" });
  if (c) {
    for (const m of [LeadSubmission, Activity, FollowUp, Feedback, SupportTicket, CustomerIdentity]) await m.deleteMany({ organizationId: org, customerId: c._id });
    if (c.name && !/^(customer|someone)\b/i.test(c.name)) await Comment.updateMany({ organizationId: org, fromName: c.name }, { fromName: "Deleted", message: "Deleted" });
    await Customer.deleteOne({ _id: c._id, organizationId: org });
  }
  // the "no" stays, so nobody is written to again
  await ConsentRecord.updateMany({ organizationId: org, $or: [{ address: phone }, ...(c ? [{ customerId: c._id }] : [])] }, { granted: false, customerId: null });
  Object.assign(req, { status: "done", doneAt: new Date(), note: c ? "found and erased" : "no customer record; chats and orders checked" });
  await req.save();
  await audit(org, "data.erased", { entity: "DeletionRequest", entityId: req._id, summary: source, actor: by });
  return req.toObject();
}

// Meta: "delete this person's data" and "the person removed the app"
async function metaDeletion(userId, code) {
  await runSystem(async () => {
    for (const c of await MetaConnection.find({ metaUserId: String(userId) }).lean()) await runTenant(c.organizationId, () => disconnectMeta(c.organizationId, c, "Meta data deletion"));
    for (const i of await CustomerIdentity.find({ value: String(userId) }).lean()) await runTenant(i.organizationId, () => erase(i.organizationId, i.customerId, { source: `meta:${code}` }));
    await DeletionRequest.create({ organizationId: "platform", subject: "meta_user", subjectRef: String(userId).slice(0, 4) + "…", source: "meta", status: "done", doneAt: new Date(), note: code });
  });
}
async function metaDeauthorise(userId) {
  await runSystem(async () => { for (const c of await MetaConnection.find({ metaUserId: String(userId) }).lean()) await runTenant(c.organizationId, () => disconnectMeta(c.organizationId, c, "the person removed the app")); });
}
async function disconnectMeta(org, c, why) {
  await MetaConnection.updateOne({ _id: c._id, organizationId: org }, { token: "", status: "Disconnected", lastError: why });
  await AdAccount.updateMany({ organizationId: org, connectionId: c._id }, { state: "Disconnected", lastError: why });
  const who = c.userId ? await runSystem(() => models.User.findById(c.userId).select("name").lean()) : null;
  await SocialAccount.updateMany({ organizationId: org, connectedBy: { $in: [c.name, who?.name].filter(Boolean) } }, { health: "Disconnected", status: "needs_reconnect", statusNote: why });
  await audit(org, "meta.disconnected", { entity: "MetaConnection", entityId: c._id, summary: why });
  await require("../lib/notify").notify(org, "Facebook was disconnected", why, "accounts");
}

// Retention: how long things are kept (days). Raw provider payloads are short-lived by default.
const DEFAULTS = { WebhookEvent: 14, PaymentAttempt: 180, AiUsageRecord: 400, WorkflowRun: 90, OutboundMessage: 180, Notification: 90, CompetitorCapture: 180, DeadLetter: 180, ExportJob: 8, Conversation: 0, Message: 0, AdAccountSnapshot: 0 }; // the audit log is always kept (SRS 15)
async function retention() {
  const orgs = await runSystem(() => models.Organization.find({}).select("_id").lean());
  let n = 0;
  for (const o of [...orgs, { _id: "platform" }]) await runTenant(o._id, async () => {
    const own = await DataRetentionPolicy.find({ organizationId: o._id }).lean();
    for (const [name, d] of Object.entries(DEFAULTS)) {
      const days = own.find((x) => x.entity === name)?.days ?? d;
      if (!days || !models[name]) continue;
      const old = { organizationId: o._id, [name === "Message" ? "at" : "createdAt"]: { $lt: new Date(Date.now() - days * 86400e3) } };
      if (name === "ExportJob") for (const j of await ExportJob.find(old).lean()) if (j.file) await storage.remove(j.file, o._id);
      n += (await models[name].deleteMany(old)).deletedCount;
    }
  }).catch((e) => console.warn("retention:", e.message));
  return n;
}

// Cold archive (FR-DATA-02): big tables keep only recent rows. Older chat messages and AI usage rows move,
// month by month, into "<collection>_archive" (same fields, same indexes by shop and time) and leave the hot table.
// Nothing is lost: the archive is a copy that is written first; a row leaves the hot table only once it is in the archive.
// The audit log is never moved: no query may change or delete an audit row (models/_base.js appendOnly, SRS 15).
const ARCHIVE = { Message: { field: "at", days: Number(process.env.ARCHIVE_MESSAGES_DAYS) || 365 }, AiUsageRecord: { field: "createdAt", days: Number(process.env.ARCHIVE_AI_USAGE_DAYS) || 180 } };
async function archive({ now = Date.now(), batch = 5000 } = {}) {
  const db = models.Message.db.db, moved = {};
  for (const [name, { field, days }] of Object.entries(ARCHIVE)) {
    const hot = db.collection(models[name].collection.collectionName), cold = db.collection(`${models[name].collection.collectionName}_archive`);
    await cold.createIndex({ organizationId: 1, [field]: -1 }).catch(() => {});
    const before = new Date(now - days * 86400e3);
    moved[name] = 0;
    for (;;) {
      const rows = await hot.find({ [field]: { $lt: before } }).sort({ [field]: 1 }).limit(batch).toArray();
      if (!rows.length) break;
      await cold.bulkWrite(rows.map((r) => ({ replaceOne: { filter: { _id: r._id }, replacement: { ...r, archivedAt: new Date(now) }, upsert: true } })), { ordered: false });
      const ids = rows.map((r) => r._id);
      if ((await cold.countDocuments({ _id: { $in: ids } })) !== ids.length) throw new Error(`archive ${name}: not every row was copied`);
      moved[name] += (await hot.deleteMany({ _id: { $in: ids } })).deletedCount;
      if (rows.length < batch) break;
    }
  }
  return moved;
}
// One shop's archived rows (support, export): read-only
async function archived(org, name, { from, to, limit = 500 } = {}) {
  const a = ARCHIVE[name];
  if (!a) throw fail(400, "Nothing of this kind is archived");
  const q = { organizationId: org };
  if (from || to) q[a.field] = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lt: new Date(to) } : {}) };
  return models[name].db.db.collection(`${models[name].collection.collectionName}_archive`).find(q).sort({ [a.field]: -1 }).limit(Math.min(5000, limit)).toArray();
}

module.exports = { KINDS, startExport, runExport, erase, metaDeletion, metaDeauthorise, disconnectMeta, retention, archive, archived, ARCHIVE, RETENTION_DEFAULTS: DEFAULTS };
