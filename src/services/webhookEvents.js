// Verified webhook events are saved first, answered quickly, and worked on by the queue (SRS FR-COM-CH-03, FR-API-02).
// The same event twice is saved once. A failed one is tried again (WF-SYS-001).
const { WebhookEvent, WhatsAppNumber, SocialAccount, Conversation, OutboundMessage } = require("../models");
const queue = require("../platform/queue");
const { runSystem, runTenant } = require("../lib/tenant");
const crypto = require("crypto");

const digest = (v) => crypto.createHash("sha1").update(JSON.stringify(v)).digest("hex");

// Which shop is an entry for?
async function ownerOf(provider, entry) {
  if (provider === "whatsapp") { const id = entry.changes?.[0]?.value?.metadata?.phone_number_id; return id ? (await WhatsAppNumber.findOne({ phoneNumberId: String(id) }).lean())?.organizationId : null; }
  return (await SocialAccount.findOne({ accountId: String(entry.id), platform: provider === "instagram" ? "Instagram" : "Facebook" }).lean())?.organizationId || null;
}

async function accept(body) {
  return runSystem(async () => {
    const provider = { page: "facebook", instagram: "instagram", whatsapp_business_account: "whatsapp" }[body.object];
    if (!provider) return 0;
    let n = 0;
    for (const entry of body.entry || []) {
      const org = await ownerOf(provider, entry);
      if (!org) continue;
      try {
        const row = await WebhookEvent.create({ organizationId: org, provider, eventId: digest(entry), signatureOk: true, payload: { object: body.object, entry: [entry] } });
        await queue.enqueue("webhooks", "process", { org, id: row._id }, { id: `wh:${row._id}` });
        n++;
      } catch (e) { if (e.code !== 11000) throw e; }
    }
    return n;
  });
}

async function process(row) {
  const org = row.organizationId;
  if (row.provider === "whatsapp") return whatsapp(org, row.payload.entry[0]);
  // lead ads
  for (const ch of row.payload.entry[0].changes || []) {
    if (ch.field !== "leadgen") continue;
    const v = ch.value || {};
    await require("./leads").receive(org, { leadId: v.leadgen_id, formId: v.form_id ? String(v.form_id) : "", pageId: String(v.page_id || row.payload.entry[0].id), adId: v.ad_id ? String(v.ad_id) : "", createdTime: v.created_time ? v.created_time * 1000 : null });
  }
  return require("../routes/webhooks").handleEvents(row.payload); // messages and comments (the shop's context is opened inside)
}

async function whatsapp(org, entry) {
  const messenger = require("./messenger"), agent = require("./agent");
  for (const ch of entry.changes || []) {
    const v = ch.value || {};
    await WhatsAppNumber.updateOne({ organizationId: org, phoneNumberId: String(v.metadata?.phone_number_id || "") }, { lastWebhookAt: new Date() });
    for (const st of v.statuses || []) if (st.status === "failed" && st.id) await OutboundMessage.updateMany({ organizationId: org, providerId: st.id }, { status: "failed", error: st.errors?.[0]?.title || "failed" });
    for (const m of v.messages || []) {
      const psid = `wa_${m.from}`;
      const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || (m.type ? `[${m.type === "voice" ? "audio" : m.type}]` : "");
      if (!text) continue;
      await messenger.oneAtATime(`${org}:${psid}`, () => runTenant(org, async () => {
        let conv = await Conversation.findOne({ organizationId: org, psid });
        if (!conv) conv = new Conversation({ organizationId: org, psid, channel: "WhatsApp", pageId: String(v.metadata?.phone_number_id || ""), customerName: v.contacts?.find((c) => c.wa_id === m.from)?.profile?.name || "Customer" });
        if (conv.messages.some((x) => x.mid === m.id)) return; // the same message again
        const p = m.from.replace(/^88/, "");
        if (/^01[3-9]\d{8}$/.test(p) && !conv.draft?.phone) { conv.draft = { ...(conv.draft || { items: [], status: "collecting" }), phone: p }; conv.markModified("draft"); }
        messenger.addMessage(conv, "customer", text, { mid: m.id });
        await agent.handleCustomerMessage(org, conv, text, {});
        await conv.save();
      }));
    }
  }
}

queue.handle("webhooks", "process", async ({ org, id }) => {
  const row = await WebhookEvent.findOne({ _id: id, organizationId: org });
  if (!row || row.status === "done") return;
  try { await process(row); row.status = "done"; row.error = ""; await row.save(); } catch (e) { row.status = "failed"; row.error = e.message; await row.save(); throw e; }
});

module.exports = { accept, process, whatsapp };
