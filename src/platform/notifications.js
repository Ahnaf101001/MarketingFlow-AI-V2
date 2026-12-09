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
// Real email needs SMTP_HOST (… SMTP_FROM) in .env. Without it, a development / test server keeps emails as previews
// (written to the log, nothing leaves the computer); production says "not set up" instead of pretending.
const PREVIEW = !SMTP.HOST && process.env.NODE_ENV !== "production";
function mail() {
  if (!SMTP.HOST && !PREVIEW) return null;
  mailer ||= SMTP.HOST
    ? require("nodemailer").createTransport({ host: SMTP.HOST, port: SMTP.PORT, secure: SMTP.PORT === 465, auth: SMTP.USER ? { user: SMTP.USER, pass: SMTP.PASS } : undefined, connectionTimeout: 15000, greetingTimeout: 15000 })
    : require("nodemailer").createTransport({ jsonTransport: true });
  return mailer;
}
const emailStatus = () => ({ mode: SMTP.HOST ? "smtp" : PREVIEW ? "preview" : "off", host: SMTP.HOST || "", from: SMTP.FROM || SMTP.USER || "",
  note: SMTP.HOST ? "" : PREVIEW ? "Development: emails are only previewed in the log" : "Email is not set up: add SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_FROM to .env.prod and restart" });
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// The same message as simple HTML (with a button to open the dashboard) and as plain text
function emailHtml(subject, body, url = "") {
  const link = url ? `<p style="margin:24px 0 0"><a href="${escHtml(url)}" style="background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;display:inline-block;font-weight:600">Open MarketingFlow</a></p>` : "";
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#111827"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:14px;border:1px solid #e7e9ee"><tr><td style="padding:22px 26px;border-bottom:1px solid #e7e9ee;font-weight:700;font-size:16px">MarketingFlow AI</td></tr>
<tr><td style="padding:22px 26px"><h1 style="font-size:18px;margin:0 0 12px">${escHtml(subject)}</h1><div style="font-size:14px;line-height:1.6;white-space:pre-line">${escHtml(body)}</div>${link}</td></tr>
<tr><td style="padding:14px 26px;border-top:1px solid #e7e9ee;font-size:12px;color:#667085">You get this because email notifications are on (Workspace → Security → My notifications).</td></tr></table></td></tr></table></body></html>`;
}
// Sends one email now (test buttons): { ok, mode, error }
async function sendEmailNow(to, subject, body, url = "") {
  const t = mail();
  if (!t) return { ok: false, mode: "off", error: emailStatus().note };
  try {
    const info = await t.sendMail({ from: SMTP.FROM || SMTP.USER || "MarketingFlow <no-reply@localhost>", to, subject, text: body, html: emailHtml(subject, body, url) });
    if (!SMTP.HOST) console.log("📧 email preview:", JSON.stringify({ to, subject }));
    return { ok: true, mode: emailStatus().mode, id: info.messageId || "" };
  } catch (e) {
    return { ok: false, mode: "smtp", error: `The mail server refused it: ${String(e.response || e.message).slice(0, 200)}. Check SMTP_* in .env.prod.` };
  }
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
      const subject = m.subject || shop?.name || "MarketingFlow";
      const url = m.audience === "staff" ? require("../config").PUBLIC_BASE_URL || "" : "";
      await t.sendMail({ from: SMTP.FROM || SMTP.USER || "MarketingFlow <no-reply@localhost>", to: m.to, subject, text: m.body, html: emailHtml(subject, m.body, url) });
      if (!SMTP.HOST) m.error = "preview only (no SMTP_HOST)";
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
  if (!mail()) return 0;
  let queued = 0;
  const tz = await time.tzOf(org);
  const prefs = await NotificationPreference.find({ organizationId: org, "channels.email": true, digest: false }).lean();
  for (const p of prefs) {
    if (p.muted?.includes(view) || inQuiet(p, new Date(), tz)) continue;
    const u = await runSystem(() => User.findById(p.userId).select("email").lean());
    if (u) { await send(org, { channel: "email", to: u.email, subject: title, body: message || title }); queued++; }
  }
  return queued;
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

module.exports = { send, deliver, whatsapp, recordChatCost, fill, inQuiet, staffEmail, digests, fromTemplate, team, emailReady: () => !!SMTP.HOST, emailStatus, sendEmailNow, emailHtml };
