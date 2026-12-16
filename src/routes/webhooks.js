// Meta webhooks: Messenger + Instagram messages, and Facebook + Instagram comments arrive here.
// The callback URL is registered automatically when the server starts (services/webhookSetup.js).
const router = require("express").Router();
const crypto = require("crypto");
const { runSystem, runTenant } = require("../lib/tenant");
const { SocialAccount, Conversation, ProcessedEvent, WebhookEvent } = require("../models");
const { graph } = require("../lib/graph");
const { decrypt } = require("../lib/crypto");
const { META } = require("../config");
const messenger = require("../services/messenger");
const { allSecrets, ourAppIds } = require("../services/metaApp");
const agent = require("../services/agent");
const comments = require("../services/comments");

// Meta checks the URL once when you save it in the dashboard
router.get("/", (req, res) => {
  const ok = req.query["hub.mode"] === "subscribe" && META.VERIFY_TOKEN && req.query["hub.verify_token"] === META.VERIFY_TOKEN;
  ok ? res.send(req.query["hub.challenge"]) : res.sendStatus(403);
});

router.post("/", async (req, res) => {
  // Only accept events signed with the secret of the shared app or of a shop's own app
  const secrets = await allSecrets().catch(() => [META.APP_SECRET].filter(Boolean));
  const got = Buffer.from(String(req.headers["x-hub-signature-256"] || ""));
  const signedBy = secrets.some((secret) => {
    const expected = Buffer.from("sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex"));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
  if (!signedBy) return res.sendStatus(401); // no known app signed it (or no app is set up at all)
  try { await require("../services/webhookEvents").accept(req.body); } catch (e) { console.error("Webhook:", e.message); return res.sendStatus(500); } // Meta sends it again
  res.sendStatus(200); // saved; the queue works on it
});

// Runs only once per event id (Meta sometimes sends the same event again)
async function firstTime(id) {
  try { await ProcessedEvent.create({ _id: id }); return true; }
  catch (e) { if (e.code === 11000) return false; throw e; }
}

const handleEvents = (body) => runSystem(() => eachEvent(body));
async function eachEvent(body) {
  for (const entry of body.entry || []) {
    if (body.object === "page") {
      const page = await SocialAccount.findOne({ platform: "Facebook", accountId: String(entry.id) }).select("+accessToken");
      if (!page) continue;
      await SocialAccount.updateOne({ _id: page._id }, { lastWebhookAt: new Date() });
      // from here on only this shop's data can be touched
      await runTenant(page.organizationId, async () => {
        for (const event of entry.messaging || []) await onMessage(page, event);
        for (const change of entry.changes || []) {
          if (change.field === "feed") await onFeedChange(page, change.value || {});
          if (change.field === "mention") await onPageMention(page, change.value || {});
        }
      });
    }
    if (body.object === "instagram") {
      // entry.id = the Instagram account. Replies go out through its Facebook Page, so we need the Page too.
      const ig = await SocialAccount.findOne({ platform: "Instagram", accountId: String(entry.id) });
      if (!ig) continue;
      const page = await SocialAccount.findOne({ organizationId: ig.organizationId, platform: "Facebook", accountId: ig.pageId }).select("+accessToken");
      if (!page) continue;
      await SocialAccount.updateOne({ _id: ig._id }, { lastWebhookAt: new Date() });
      await runTenant(page.organizationId, async () => {
        for (const event of entry.messaging || []) await onMessage(page, event, { channel: "Instagram", ownId: ig.accountId });
        for (const change of entry.changes || []) {
          if (change.field === "comments") await onInstagramComment(ig, change.value || {});
          if (change.field === "mentions") await onInstagramMention(ig, page, change.value || {});
        }
      });
    }
  }
}

// Somebody named the Page in their own post or comment (FR-MKT-COM-01)
async function onPageMention(page, v) {
  if (v.verb && v.verb !== "add") return;
  if (String(v.sender_id || "") === String(page.accountId)) return;
  const id = String(v.comment_id || v.post_id || "");
  if (!id || !(await firstTime(`mention:${id}`))) return;
  const info = v.message ? null : await graph(`/${id}`, { token: decrypt(page.accessToken), params: { fields: "message,permalink_url,from" } }).catch(() => null);
  await comments.handleMention(page.organizationId, { platform: "Facebook", pageId: page.accountId, commentId: id, postId: v.post_id ? String(v.post_id) : null, fromName: v.sender_name || info?.from?.name, message: v.message || info?.message || "", permalink: info?.permalink_url || "" });
}
// @shop in a caption or a comment on Instagram: Meta sends only ids, the text is asked for
async function onInstagramMention(ig, page, v) {
  const id = String(v.comment_id || v.media_id || "");
  if (!id || !(await firstTime(`mention:${id}`))) return;
  const field = v.comment_id ? `mentioned_comment.comment_id(${v.comment_id}){id,text,username,media{id,permalink}}` : `mentioned_media.media_id(${v.media_id}){id,caption,username,permalink}`;
  const r = await graph(`/${ig.accountId}`, { token: decrypt(page.accessToken), params: { fields: field } }).catch((e) => { console.warn("mention:", e.message); return {}; });
  const x = r.mentioned_comment || r.mentioned_media || {};
  await comments.handleMention(ig.organizationId, { platform: "Instagram", pageId: page.accountId, commentId: id, postId: String(v.media_id || x.media?.id || ""), mediaId: String(v.media_id || x.media?.id || ""), accountId: ig.accountId, fromName: x.username ? `@${x.username}` : "", message: x.text || x.caption || "", permalink: x.permalink || x.media?.permalink || "", isComment: !!v.comment_id });
}

// Name + photo of the person. Facebook gives them only to apps with "Business Asset User Profile Access"
// (App Review); before that it says no, and the chat shows "Customer 4821" until the customer tells their name.
async function customerProfile(page, psid, channel) {
  try {
    if (channel === "Instagram") {
      const p = await graph(`/${psid}`, { token: decrypt(page.accessToken), params: { fields: "name,username,profile_pic" } });
      return { name: p.name || (p.username ? `@${p.username}` : null), avatar: p.profile_pic || null };
    }
    const p = await graph(`/${psid}`, { token: decrypt(page.accessToken), params: { fields: "first_name,last_name,profile_pic" } });
    return { name: [p.first_name, p.last_name].filter(Boolean).join(" ") || null, avatar: p.profile_pic || null };
  } catch (e) {
    console.warn(`customer name (${channel}):`, e.message); // usually: App Review not done yet
    return { name: null, avatar: null };
  }
}

// Ask again at most once a day while we only have "Customer"
async function fillProfile(page, conv, channel) {
  if (conv.customerName && conv.customerName !== "Customer" && conv.avatar) return;
  if (conv.profileTriedAt && Date.now() - new Date(conv.profileTriedAt).getTime() < 24 * 3600 * 1000) return;
  conv.profileTriedAt = new Date();
  const p = await customerProfile(page, conv.psid, channel);
  if (p.name && (!conv.customerName || conv.customerName === "Customer")) conv.customerName = p.name;
  if (p.avatar) conv.avatar = p.avatar;
}

// The ad shows in the chat for the shop, and the AI uses it to know which product the customer means
function rememberAd(conv, ad) {
  conv.adContext = { ...ad, at: new Date(), used: false };
  conv.markModified?.("adContext");
  messenger.addMessage(conv, "system", `📣 Came from your ad${ad.title ? `: "${ad.title}"` : ""}`, ad.photoUrl ? { image: ad.photoUrl } : {});
}

// channel = "Messenger" or "Instagram"; ownId = the Page id or the Instagram account id (to skip our own messages)
async function onMessage(page, event, { channel = "Messenger", ownId = page.accountId } = {}) {
  const org = page.organizationId;
  const msg = event.message;

  // "Echo" = Facebook's copy of a message the Page sent. Our own replies (AI or the Inbox) come back
  // too: skip those. If a person answered from Business Suite / the Page inbox, show it and pause the AI.
  if (msg?.is_echo) {
    if (msg.app_id && (await ourAppIds(org)).includes(String(msg.app_id))) return; // sent by MarketingFlow
    const psid = String(event.recipient?.id);
    await messenger.oneAtATime(`${org}:${psid}`, async () => {
      const conv = await Conversation.findOne({ organizationId: org, psid });
      if (!conv) return;
      if (msg.mid && conv.messages.some((m) => m.mid === msg.mid)) return; // we sent it (we keep the id of every message we send)
      const photo = (msg.attachments || []).find((a) => a.type === "image" && a.payload?.url)?.payload.url;
      const other = (msg.attachments || []).find((a) => a.type !== "image")?.type;
      // A reply within seconds of the customer is automatic (Business Suite instant reply / away message,
      // Meta's own AI): show it, but keep our AI on. A person typing takes longer: then the AI pauses.
      const lastCustomer = [...conv.messages].reverse().find((m) => m.from === "customer");
      const sentAt = Number(event.timestamp) || Date.now();
      const automatic = lastCustomer?.at && sentAt - new Date(lastCustomer.at).getTime() < 15000;
      messenger.addMessage(conv, "agent", msg.text || (photo ? "📷 Photo" : `📎 ${other || "attachment"}`), { mid: msg.mid, ...(photo ? { image: photo } : {}) });
      if (!automatic) {
        if (!conv.aiPaused) { const gen = require("../aisa/generation"); const g = await gen.bump(org, conv._id, "HUMAN_ACTIVE"); if (g !== null) conv.generation = g; }
        conv.aiPaused = true;
      }
      await conv.save();
    });
    return;
  }

  const psid = String(event.sender?.id || "");
  if (!psid || psid === String(ownId)) return;
  // Came from a "Send message" ad: Facebook tells which ad (title, photo, post). With the first message,
  // or alone when the customer already had a chat with the shop.
  const ref = msg?.referral || event.referral || event.postback?.referral;
  const ad = ref && (ref.source === "ADS" || ref.ads_context_data) ? {
    adId: ref.ad_id ? String(ref.ad_id) : null, title: String(ref.ads_context_data?.ad_title || "").slice(0, 200),
    photoUrl: ref.ads_context_data?.photo_url || ref.ads_context_data?.video_url || null, postId: ref.ads_context_data?.post_id ? String(ref.ads_context_data.post_id) : null,
  } : null;
  if (ad && !msg && !event.postback) { // only the ad click, nothing written yet: remember it for their next message
    await messenger.oneAtATime(`${org}:${psid}`, async () => {
      const conv = (await Conversation.findOne({ organizationId: org, psid })) || new Conversation({ organizationId: org, psid, channel, pageId: page.accountId });
      rememberAd(conv, ad);
      await conv.save();
    });
    return;
  }
  // the 👍 like and stickers come as "image" with a sticker_id: they are stickers, not photos
  const kind = (a) => (a.payload?.sticker_id || msg?.sticker_id ? "sticker" : a.type);
  let text = msg?.quick_reply?.payload || msg?.text || event.postback?.title || (msg?.attachments?.length ? `[${[...new Set(msg.attachments.map(kind))].join(", ")}]` : "");
  if (!text) return;
  const eventKey = `msg:${msg?.mid || `${event.timestamp}:${psid}`}`;
  if (!(await firstTime(eventKey))) return;
  const images = (msg?.attachments || []).filter((a) => kind(a) === "image" && a.payload?.url).map((a) => a.payload.url); // the AI can look at photos
  const captions = (msg?.attachments || []).map((a) => a.payload?.title || a.title).filter(Boolean); // caption of a shared post / reel
  const audios = (msg?.attachments || []).filter((a) => a.type === "audio" && a.payload?.url).map((a) => a.payload.url); // voice messages: turned into text
  // a shared post / reel (often the shop's own): its id and caption, so the AI can tell which product it shows
  const shared = (msg?.attachments || []).filter((a) => ["share", "post", "ig_post", "reel", "ig_reel"].includes(a.type))
    .map((a) => ({ type: a.type, id: a.payload?.ig_post_media_id || a.payload?.reel_video_id || a.payload?.id || null, title: a.payload?.title || a.title || "" }));

  const work = () => messenger.oneAtATime(`${org}:${psid}`, async () => {
    let conv = await Conversation.findOne({ organizationId: org, psid });
    // a picture already answered together with the words sent just before it (see picturesComing below)
    if (msg?.mid && conv?.messages?.some((m) => m.mid === msg.mid)) return;
    if (!conv) conv = new Conversation({ organizationId: org, psid, channel, pageId: page.accountId });
    if (channel !== "Simulator") await fillProfile(page, conv, channel);
    if (ad) rememberAd(conv, ad);
    const said = messenger.addMessage(conv, "customer", text, { mid: msg?.mid || null, image: images[0] || null });
    // A message flood (Intent Spec v3 §5): "dam koto" / "XL ase?" / "ctg te delivery?" sent a second apart is ONE
    // question. A short text waits ~2 s; when the same person wrote again meanwhile, this one is kept unanswered and the
    // newest turn answers all of them together (below).
    if (channel !== "Simulator" && !images.length && !audios.length && String(msg?.text || "").trim() && String(msg.text).length <= 120) {
      if (await textsComing(org, psid, event.timestamp, FLOOD_MS)) {
        said.meta = { batched: true };
        if (!conv.isNew) require("../aisa/followups").cancelForConversation(org, conv._id, "customer replied").catch(() => {});
        await conv.save();
        return;
      }
    }
    // the short messages kept unanswered just before this one (a flood) are read together with it
    const kept = [];
    for (let i = conv.messages.length - 2; i >= 0; i--) {
      const m = conv.messages[i];
      if (m.from === "system") continue;
      if (m.from !== "customer" || !m.meta?.batched || Date.now() - new Date(m.at).getTime() > 30000) break;
      kept.unshift(m.text); m.meta = { ...m.meta, batched: false, joined: true };
    }
    if (kept.length) text = [...kept, text].join("\n");
    // "And this one?" + a pasted picture are two events: the words come first, the picture ~0.5 s later at Meta (~2 s
    // here). Answered alone, the words got the PREVIOUS product's summary card and the picture was matched afterwards.
    // A short question that points at a picture waits a moment for it, and both are answered as one turn.
    let photos = images;
    if (!images.length && !audios.length && channel !== "Simulator" && pointsAtPicture(msg?.text)) {
      const next = await picturesComing(org, psid, event.timestamp, POINTS_AT_PICTURE.test(msg.text) ? 6000 : 4000);
      if (next.length) {
        messenger.addMessage(conv, "customer", "[image]", { mid: next[0].mid, image: next[0].url });
        photos = next.map((x) => x.url);
      }
    }
    if (!conv.isNew) require("../aisa/followups").cancelForConversation(org, conv._id, "customer replied").catch((e) => console.warn("followups:", e.message));
    await agent.handleCustomerMessage(org, conv, text, { images: photos, captions, audios, shared });
    await conv.save();
  });
  await work().catch(async (e) => { await ProcessedEvent.deleteOne({ _id: eventKey }); throw e; });
}

// Words that point at a picture ("this one", "eta koto?", "এটার দাম"), and short price questions that name nothing
// ("price?", "dam koto", "how much?"): a picture may be on its way
const POINTS_AT_PICTURE = /\b(?:this|that|these|those)\s+(?:one|product|item|piece|model|pic|picture|photo|image)\b|\b(?:eta|eita|etar|eitar|etay|eitay|eti|ota|oita|otar|ei\s*(?:product|ta|ti|item|model|pic|chobi|ছবি))\b|এটা|এইটা|এটার|এইটার|এটি|এটির|এই\s*(?:পণ্য|প্রোডাক্ট|টা|টি|ছবি)|ওটা|ঐটা/i;
const PRICE_ONLY = /\b(?:price|prize|dam|daam|rate|koto|how much|cost)\b|দাম|কত/i;
function pointsAtPicture(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 60 || /\d{2,}/.test(t)) return false; // a code or a quantity names the product already
  return POINTS_AT_PICTURE.test(t) || (/\b(?:this|that)\b/i.test(t) && /[?？]/.test(t)) || (t.split(/\s+/).length <= 4 && PRICE_ONLY.test(t));
}
// The picture(s) the same person sent right after these words, from the saved webhook events (any worker saved them):
// looked for until `wait` ms after the words were sent. Not handled yet: the picture's own turn sees its mid and stops.
// Another text from the same person within `wait` ms after this one (the saved webhook events): a message flood
const FLOOD_MS = 2000;
async function textsComing(org, psid, sentAt, wait) {
  const ts = Number(sentAt) || Date.now();
  const end = Math.min(Date.now() + wait, Math.max(Date.now() + 800, ts + wait));
  for (;;) {
    const rows = await WebhookEvent.find({ organizationId: org, createdAt: { $gte: new Date(ts - 2000) }, "payload.entry.messaging.sender.id": psid, "payload.entry.messaging.message.text": { $exists: true } }).select("payload").lean().catch(() => []);
    for (const r of rows) for (const e of r.payload?.entry || []) for (const ev of e.messaging || []) {
      if (String(ev.sender?.id) === psid && !ev.message?.is_echo && ev.message?.text && Number(ev.timestamp) > ts && Number(ev.timestamp) <= ts + wait + 1000) return true;
    }
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}
async function picturesComing(org, psid, sentAt, wait) {
  const ts = Number(sentAt) || Date.now();
  const end = Math.min(Date.now() + wait, Math.max(Date.now() + 1500, ts + wait));
  for (;;) {
    const rows = await WebhookEvent.find({ organizationId: org, createdAt: { $gte: new Date(ts - 5000) }, status: { $ne: "done" }, "payload.entry.messaging.sender.id": psid, "payload.entry.messaging.message.attachments.type": "image" }).select("payload").lean().catch(() => []);
    const found = [];
    for (const r of rows) for (const e of r.payload?.entry || []) for (const ev of e.messaging || []) {
      const at = Number(ev.timestamp) || 0;
      if (String(ev.sender?.id) !== psid || ev.message?.is_echo || at < ts || at > ts + wait) continue;
      for (const a of ev.message?.attachments || []) if (a.type === "image" && a.payload?.url && !a.payload?.sticker_id) found.push({ mid: ev.message.mid, url: a.payload.url, at });
    }
    if (found.length) { found.sort((a, b) => a.at - b.at); return found.filter((f) => f.mid === found[0].mid); }
    if (Date.now() >= end) return [];
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function onFeedChange(page, v) {
  // a comment with words, a photo, or both (a photo alone: "which product is this?", services/imageMatch.js)
  if (v.item !== "comment" || v.verb !== "add" || (!v.message && !v.photo)) return;
  if (String(v.from?.id) === String(page.accountId)) return; // the Page's own comment
  if (v.parent_id && v.parent_id !== v.post_id) return; // only top-level comments, not replies
  await comments.handleNewComment(page.organizationId, { pageId: page.accountId, commentId: v.comment_id, postId: v.post_id, fromName: v.from?.name, message: v.message || "", photo: v.photo || "" });
}

// Instagram sends: { id (comment), text, from: { id, username }, media: { id }, parent_id }
async function onInstagramComment(ig, v) {
  if (!v.id || !v.text) return;
  if (String(v.from?.id) === String(ig.accountId)) return; // the shop's own comment
  if (v.parent_id) return; // only top-level comments, not replies
  if (!(await firstTime(`igc:${v.id}`))) return;
  await comments.handleNewComment(ig.organizationId, {
    platform: "Instagram", pageId: ig.pageId, commentId: v.id, postId: v.media?.id || null,
    fromName: v.from?.username ? `@${v.from.username}` : "Someone", message: v.text,
  });
}

module.exports = router;
module.exports.handleEvents = handleEvents;
module.exports._test = { pointsAtPicture, picturesComing };
