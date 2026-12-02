// Notification centre (SRS FR-SHR-02): staff and customer messages with templates, quiet hours, preferences and a digest.
// A staff alert is never a permission to write to a customer: customer messages need consent (marketing) or an order.
const { OutboundMessage, NotificationTemplate, NotificationPreference, Notification, User, Membership, Organization, WhatsAppNumber } = require("../models");
const { SMTP, META } = require("../config");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { refuseDemo } = require("../lib/graph");
const { runSystem, runTenant } = require("../lib/tenant");
const queue = require("./queue");
const outbound = require("../lib/outbound");
const time = require("../lib/time");

let mailer = null;
function mail() {
  if (!SMTP.HOST) return null;
  mailer ||= require("nodemailer").createTransport({ host: SMTP.HOST, port: SMTP.PORT, secure: SMTP.PORT === 465, auth: SMTP.USER ? { user: SMTP.USER, pass: SMTP.PASS } : undefined });
  return mailer;
}
const fill = (text, data) => String(text || "").replace(/\{\{?(\w+)\}?\}/g, (m, k) => (data[k] === undefined ? "" : String(data[k])));

// WhatsApp Cloud API. Inside 24 hours: text. Outside: only an approved template (FR-COM-CH-02).
async function whatsapp(org, { to, body, template, params = [], language = "bn" }) {
  const n = await WhatsAppNumber.findOne({ organizationId: org, status: "Connected" }).select("+token").lean();
  if (!n) throw fail(400, "WhatsApp is not connected");
  refuseDemo(n.phoneNumberId);
  await outbound.take("whatsapp", { org });
  const number = String(to).replace(/\D/g, "").replace(/^0(1\d{9})$/, "880$1");
  const message = template ? { type: "template", template: { name: template, language: { code: language }, components: params.length ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text: String(text) })) }] : [] } } : { type: "text", text: { body: String(body).slice(0, 4000) } };
  const res = await fetch(`${process.env.FB_GRAPH_URL || "https://graph.facebook.com"}/${META.GRAPH_VERSION}/${n.phoneNumberId}/messages`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${decrypt(n.token)}` }, body: JSON.stringify({ messaging_product: "whatsapp", to: number, ...message }), signal: AbortSignal.timeout(20000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw fail(502, json.error?.message || `WhatsApp error ${res.status}`);
  return { message_id: json.messages?.[0]?.id };
}

// What Meta charges for one message. Replies in the 24-hour window are cheap or free, but they are counted as well (FR-COM-CH-04).
const WA = { template: Number(process.env.WHATSAPP_MESSAGE_COST) || 1.5, service: Number(process.env.WHATSAPP_SERVICE_COST) || 0 };
async function recordChatCost(org, conv, body, providerId = "") {
  await OutboundMessage.create({ organizationId: org, channel: "whatsapp", to: conv.psid, body: String(body).slice(0, 500), audience: "customer_service", status: "sent", providerId: providerId || "", cost: WA.service, refId: `chat:${conv._id}` }).catch((e) => console.warn("chat cost:", e.message));
}

// Queue a message. audience: staff | customer_service (about their order) | customer_marketing (needs consent)
async function send(org, { channel, to, subject = "", body = "", template = "", audience = "staff", sendAfter = null, refId = "", params = [] }) {
  if (!to) return null;
  if (audience === "customer_marketing" && !(await require("../services/crm").hasConsent(org, to, channel))) return OutboundMessage.create({ organizationId: org, channel, to, subject, body, template, audience, status: "blocked", error: "no consent", refId });
  const m = await OutboundMessage.create({ organizationId: org, channel, to, subject, body, template, audience, sendAfter, refId });
  await queue.enqueue("notify", "send", { org, id: m._id, params }, { id: `out:${m._id}`, delay: sendAfter ? Math.max(0, new Date(sendAfter) - Date.now()) : 0 });
  return m.toObject();
}
async function deliver({ org, id, params = [] }) {
  const m = await OutboundMessage.findOneAndUpdate({ _id: id, organizationId: org, status: { $in: ["queued", "retry"] } }, { status: "sending" }, { new: true });
  if (!m) return;
  try {
    if (m.channel === "email") {
      const t = mail();
      if (!t) { m.status = "not_set_up"; m.error = "Email is not set up (SMTP_HOST in .env)"; await m.save(); return; }
      const shop = await Organization.findById(org).select("name").lean();
      await t.sendMail({ from: SMTP.FROM || SMTP.USER, to: m.to, subject: m.subject || shop?.name, text: m.body });
    } else if (m.channel === "whatsapp") {
      m.providerId = (await whatsapp(org, { to: m.to, body: m.body, template: m.template, params })).message_id || "";
      m.cost = WA.template; // Meta's charge: a channel cost, not an AI cost (FR-COM-CH-04)
    } else throw fail(400, `Unknown channel ${m.channel}`);
    m.status = "sent"; m.error = "";
  } catch (e) {
    m.status = e.status && e.status < 500 && e.status !== 429 ? "failed" : "retry";
    m.error = e.message;
    await m.save();
    if (m.status === "retry") throw e;
    return;
  }
  await m.save();
}
queue.handle("notify", "send", deliver);

/* ---------- staff ---------- */
const inQuiet = (p, now = new Date(), tz = time.DEFAULT) => {
  if (!p?.quietFrom || !p?.quietTo) return false;
  const t = time.parts(now, tz).hm;
  return p.quietFrom < p.quietTo ? t >= p.quietFrom && t < p.quietTo : t >= p.quietFrom || t < p.quietTo;
};
// After a bell notification: emails for the people who want them, outside their quiet hours and not in the digest
async function staffEmail(org, title, message, view) {
  if (!SMTP.HOST) return;
  const tz = await time.tzOf(org);
  const prefs = await NotificationPreference.find({ organizationId: org, "channels.email": true, digest: false }).lean();
  for (const p of prefs) {
    if (p.muted?.includes(view) || inQuiet(p, new Date(), tz)) continue;
    const u = await runSystem(() => User.findById(p.userId).select("email").lean());
    if (u) await send(org, { channel: "email", to: u.email, subject: title, body: message || title });
  }
}
async function digests() {
  const prefs = await runSystem(() => NotificationPreference.find({ digest: true }).lean());
  for (const p of prefs) await runTenant(p.organizationId, async () => {
    const rows = await Notification.find({ organizationId: p.organizationId, createdAt: { $gte: new Date(Date.now() - 86400e3) } }).sort({ createdAt: -1 }).limit(60).lean();
    const u = await runSystem(() => User.findById(p.userId).select("email name").lean());
    if (rows.length && u) await send(p.organizationId, { channel: "email", to: u.email, subject: `Daily summary: ${rows.length} notifications`, body: rows.map((r) => `• ${r.title}${r.message ? `: ${r.message}` : ""}`).join("\n") });
  }).catch((e) => console.warn("digest:", e.message));
}

async function fromTemplate(org, event, channel, data, language = "en") {
  const t = (await NotificationTemplate.findOne({ organizationId: org, event, channel, language, active: true }).lean()) || (await NotificationTemplate.findOne({ organizationId: org, event, channel, active: true }).lean());
  return t ? { subject: fill(t.subject, data), body: fill(t.body, data) } : null;
}
const team = (org) => Membership.find({ organizationId: org, status: "active" }).lean();

module.exports = { send, deliver, whatsapp, recordChatCost, fill, inQuiet, staffEmail, digests, fromTemplate, team, emailReady: () => !!SMTP.HOST };
