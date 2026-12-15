// Sending Messenger and Instagram messages to customers. Both go through the connected Facebook Page
// (an Instagram chat keeps its Page id in conv.pageId).
// Two kinds of chats never go through Facebook: test chats ("sim_…") and the chat on the shop's own website
// ("web_…", js widget.js): their messages are only saved here, and the website asks for them.
const { SocialAccount } = require("../models");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");

const REPLY_WINDOW = 24 * 3600e3; // Meta only allows replies within 24h of the customer's last message

const isSimulator = (conv) => String(conv.psid).startsWith("sim_");
const isWhatsApp = (conv) => String(conv.psid).startsWith("wa_"); // wa_8801712345678
const isWebsite = (conv) => String(conv.psid).startsWith("web_");
const offFacebook = (conv) => isSimulator(conv) || isWebsite(conv); // nothing to send to Meta
const HUMAN_WINDOW = 7 * 24 * 3600e3; // a person may answer up to 7 days later with Meta's "Human Agent" tag (FR-COM-CH-02); never a bot, never promotion
const within = (conv, ms) => !!conv.lastCustomerAt && Date.now() - new Date(conv.lastCustomerAt) < ms;
const canReply = (conv, { human = false } = {}) => offFacebook(conv) || within(conv, REPLY_WINDOW) || (human && !isWhatsApp(conv) && within(conv, HUMAN_WINDOW));
// open = everybody may answer, human_agent = only a person, closed = only after the customer writes again
const replyWindow = (conv) => (canReply(conv) ? "open" : canReply(conv, { human: true }) ? "human_agent" : "closed");
const envelope = (conv, message) => ({ recipient: { id: conv.psid }, ...(within(conv, REPLY_WINDOW) ? { messaging_type: "RESPONSE" } : { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" }), message });

// Adds a message to the conversation (keeps the last 300)
function addMessage(conv, from, text, extra = {}) {
  conv.messages.push({ from, text: String(text || "").slice(0, 4000) || "(empty)", at: new Date(), ...extra });
  if (conv.messages.length > 300) conv.messages.splice(0, conv.messages.length - 300);
  if (from !== "system") conv.lastMessage = String(text).slice(0, 200);
  return conv.messages[conv.messages.length - 1];
}

async function pageOf(org, pageId) {
  const page = await SocialAccount.findOne({ organizationId: org, platform: "Facebook", ...(pageId ? { accountId: pageId } : {}) }).select("+accessToken");
  if (!page) throw fail(400, "Facebook Page is not connected");
  return page;
}

// Sends text. quickReplies = ["✅ Confirm", "✏️ Change"] shows buttons under the message.
async function sendText(org, conv, text, quickReplies = [], { human = false } = {}) {
  if (offFacebook(conv)) return {};
  if (!canReply(conv, { human })) throw fail(400, "The 24-hour reply window is closed. Meta only lets you answer after the customer messages again.");
  if (isWhatsApp(conv)) {
    const n = require("../platform/notifications");
    const body = [text, ...quickReplies.map((q) => `▫️ ${q}`)].join("\n");
    const r = await n.whatsapp(org, { to: conv.psid.slice(3), body });
    await n.recordChatCost(org, conv, body, r.message_id);
    return r;
  }
  const page = await pageOf(org, conv.pageId);
  // Meta refuses longer texts (Instagram 1000, Messenger 2000 characters): a long answer goes in parts instead of losing
  // its end (often the question to the customer). The buttons come with the last part.
  const parts = splitText(text, conv.channel === "Instagram" ? 1000 : 2000);
  let res;
  for (const [i, part] of parts.entries()) {
    const message = { text: part };
    if (i === parts.length - 1 && quickReplies.length) message.quick_replies = quickReplies.map((t) => ({ content_type: "text", title: t.slice(0, 20), payload: t }));
    res = await graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: envelope(conv, message) });
  }
  return res;
}

// Parts of at most `limit` characters, cut at a paragraph, then a line, then a space (a word is never cut unless it is longer)
function splitText(text, limit) {
  const parts = [];
  let rest = String(text ?? "").trim();
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    let at = Math.max(head.lastIndexOf("\n\n"), 0);
    if (at < limit * 0.5) at = Math.max(head.lastIndexOf("\n"), at);
    if (at < limit * 0.5) at = Math.max(head.lastIndexOf(" "), at);
    if (at < limit * 0.3) at = limit;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest || !parts.length) parts.push(rest);
  return parts;
}

// Sends a photo. url must be a public https address (Facebook / Instagram download it from there).
async function sendImage(org, conv, url, { human = false } = {}) {
  if (offFacebook(conv)) return {};
  if (!canReply(conv, { human })) throw fail(400, "The 24-hour reply window is closed. Meta only lets you answer after the customer messages again.");
  if (!/^https:\/\//.test(url || "")) throw fail(400, "Photos can only be sent when the site has a public https address (PUBLIC_BASE_URL in .env)");
  const page = await pageOf(org, conv.pageId);
  const message = { attachment: { type: "image", payload: { url, ...(conv.channel === "Instagram" ? {} : { is_reusable: true }) } } };
  return graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: envelope(conv, message) });
}

// Shows "seen" + the typing dots to the customer while the AI thinks. Never throws.
function showTyping(org, conv) {
  if (offFacebook(conv) || isWhatsApp(conv)) return;
  pageOf(org, conv.pageId)
    .then(async (page) => {
      const send = (sender_action) => graph(`/${page.accountId}/messages`, { token: decrypt(page.accessToken), method: "POST", body: { recipient: { id: conv.psid }, sender_action } });
      await send("mark_seen");
      await send("typing_on");
    })
    .catch(() => {});
}

// DIT-AISA-SRS-001 AC-M17-01: an AI message is dropped (not saved, not sent) when a person took over since this copy of the
// chat was loaded: the live conversation.generation is newer than the copy's. Callers get a plain object back.
async function aiStale(org, conv, from, text) {
  if (from !== "ai" || !conv?._id || conv.isNew) return null;
  const gen = require("../aisa/generation");
  if (await gen.stillCurrent(org, conv._id, gen.genOf(conv)).catch(() => true)) return null;
  console.log(`AI reply dropped for ${conv._id}: a person took over`);
  return { from, text: String(text || ""), suppressed: true, error: "Not sent: a person took over this chat" };
}

// Bot/agent message: saved in the chat even if sending fails (the error is shown in the inbox)
async function reply(org, conv, from, text, quickReplies = []) {
  const stale = await aiStale(org, conv, from, text);
  if (stale) return stale;
  const msg = addMessage(conv, from, text, quickReplies.length ? { buttons: quickReplies.slice(0, 13) } : {});
  try {
    const r = await sendText(org, conv, text, quickReplies, { human: from === "agent" });
    msg.mid = r.message_id || null;
  } catch (e) {
    msg.error = e.message;
  }
  return msg;
}

// A photo from the AI or the shop: saved in the chat even if sending fails (the error is shown in the inbox).
// image = the path the Inbox shows ("/photos/x"), publicUrl = the address Facebook downloads.
async function replyPhoto(org, conv, from, { image, publicUrl, caption = "📷 Photo" }) {
  const stale = await aiStale(org, conv, from, caption);
  if (stale) return stale;
  const msg = addMessage(conv, from, caption, { image });
  try {
    const r = await sendImage(org, conv, publicUrl, { human: from === "agent" });
    msg.mid = r.message_id || null;
  } catch (e) {
    msg.error = e.message;
  }
  return msg;
}

// Messages from the same customer are handled one at a time (no double replies)
const queues = new Map();
function oneAtATime(key, task) {
  const run = (queues.get(key) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(key, run);
  run.finally(() => queues.get(key) === run && queues.delete(key)).catch(() => {});
  return run;
}

module.exports = { isWhatsApp, isSimulator, isWebsite, offFacebook, replyWindow, canReply, addMessage, pageOf, sendText, sendImage, reply, replyPhoto, showTyping, oneAtATime, splitText };
