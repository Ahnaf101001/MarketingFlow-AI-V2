// The chat bubble on the shop's own website (public/widget.js). No login: the shop's public key is in the
// code it pastes on its website. Visitors are told apart by a random id their browser keeps.
//   GET  /api/widget/:key                      -> shop name, colour
//   GET  /api/widget/:key/messages?v=&after=   -> the chat (new messages since `after`)
//   POST /api/widget/:key/messages {v, text}   -> a visitor's message; the AI answers it like a Messenger chat
// Chats show in the Inbox as "Website"; the shop can take over and answer from there.
const router = require("express").Router();
const { Organization, Conversation } = require("../models");
const { handle, fail } = require("../lib/errors");
const messenger = require("../services/messenger");
const agent = require("../services/agent");
const { notify } = require("../lib/notify");
const { runTenant } = require("../lib/tenant");
const { rateLimit } = require("../platform/queue");
const { PUBLIC_BASE_URL } = require("../config");

// any website may call these (the shop's own domain)
router.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  // ngrok-skip-browser-warning: a free ngrok address shows its warning page instead of the answer without it
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, ngrok-skip-browser-warning");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  next();
});

async function shopOf(key) {
  const org = /^[a-z0-9]{10,40}$/i.test(String(key || "")) ? await Organization.findOne({ widgetKey: key }).select("name logoUrl widgetOn widgetColor widgetGreeting").lean() : null;
  if (!org || org.widgetOn === false) throw fail(404, "This chat is not available");
  return org;
}
const visitor = (v) => { if (!/^[a-zA-Z0-9_-]{8,64}$/.test(String(v || ""))) throw fail(400, "Missing visitor id"); return `web_${v}`; };

// A visitor can't flood the chat (and the shop's AI plan): 12 messages a minute, 150 a day
const hits = new Map();
function tooMany(id) {
  const now = Date.now();
  const list = (hits.get(id) || []).filter((t) => now - t < 24 * 3600e3);
  list.push(now);
  hits.set(id, list);
  if (hits.size > 20000) hits.clear();
  return list.filter((t) => now - t < 60e3).length > 12 || list.length > 150;
}

// what the website shows: the visitor's and the shop's messages (the shop's notes stay hidden)
const base = (req) => (/^https:\/\//.test(PUBLIC_BASE_URL) ? PUBLIC_BASE_URL.replace(/\/+$/, "") : `${req.protocol || String(req.headers["x-forwarded-proto"] || "http").split(",")[0]}://${req.headers.host}`);
const shown = (req, list, after) => list
  .filter((m) => m.from !== "system" && (!after || new Date(m.at) > after))
  .map((m) => ({ from: m.from === "customer" ? "me" : "shop", text: m.image && /^📷/.test(m.text) ? "" : m.text, image: m.image ? (m.image.startsWith("/") ? base(req) + m.image : m.image) : null, buttons: m.buttons || [], at: m.at }));

router.get("/:key", handle(async (req, res) => {
  const org = await shopOf(req.params.key);
  const logo = org.logoUrl && /^(https?:\/\/|\/)/.test(org.logoUrl) ? (org.logoUrl.startsWith("/") ? base(req) + org.logoUrl : org.logoUrl) : null;
  res.json({ name: org.name || "Shop", color: org.widgetColor || "#5b47e0", logo, greeting: widgetGreeting(org) });
}));

// SRS 6.2: the shop's catalogue for visitors, with its customer-facing filters (the shop page /shop/:key uses it)
router.get("/:key/catalogue", handle(async (req, res) => {
  const org = await shopOf(req.params.key);
  const cs = require("../services/catalogueSearch");
  const r = await runTenant(org._id, () => cs.search(org._id, req.query, { limit: 120 }));
  res.json({ shop: org.name, filters: r.filters, rows: r.rows.map(cs.publicRow) });
}));
router.get("/:key/messages", handle(async (req, res) => {
  const org = await shopOf(req.params.key);
  const conv = await Conversation.findOne({ organizationId: org._id, psid: visitor(req.query.v) }).select("messages").lean();
  const after = req.query.after ? new Date(req.query.after) : null;
  res.json({ messages: conv ? shown(req, conv.messages, after && !isNaN(after) ? after : null) : [] });
}));

router.post("/:key/messages", handle(async (req, res) => {
  const org = await shopOf(req.params.key);
  const psid = visitor(req.body.v);
  const text = String(req.body.text || "").trim().slice(0, 1000);
  if (!text) throw fail(400, "Write a message");
  // the visitor id is the browser's own choice, so the address counts too
  if (tooMany(psid) || !(await rateLimit(`widget:${req.ip}`, 40, 60)).ok) throw fail(429, "Too many messages. Please wait a minute.");
  const sentAt = new Date();
  let firstTime = false;
  await runTenant(org._id, () => messenger.oneAtATime(`${org._id}:${psid}`, async () => {
    let conv = await Conversation.findOne({ organizationId: org._id, psid });
    if (!conv) {
      firstTime = true;
      conv = new Conversation({ organizationId: org._id, psid, channel: "Website", customerName: "Customer" });
    }
    conv.status = conv.status === "closed" ? "open" : conv.status;
    messenger.addMessage(conv, "customer", text);
    await agent.handleCustomerMessage(org._id, conv, text, {});
    await conv.save();
  }));
  if (firstTime) notify(org._id, "New chat on your website", text.slice(0, 120), "inbox", { push: false }).catch(() => {});
  const conv = await Conversation.findOne({ organizationId: org._id, psid }).select("messages").lean();
  res.json({ messages: shown(req, conv.messages, new Date(sentAt.getTime() - 1)) });
}));

// The shop's own welcome line (Setup → Connections → Chat on your website), or one with its name
const widgetGreeting = (org) => String(org.widgetGreeting || "").trim()
  || `আসসালামু আলাইকুম 👋 ${org.name || "আমাদের দোকান"}-এ স্বাগতম! দাম, সাইজ, ছবি, ডেলিভারি বা অর্ডার, যা জানতে চান লিখুন।`;

// The code a shop pastes on its website. A free ngrok address (no own domain yet) answers a plain <script src> from
// another website with its warning page, so there the code fetches widget.js with ngrok's skip header instead.
const NGROK_FREE = /\.ngrok(-free)?\.(app|dev)$|\.ngrok\.io$/i;
function widgetSnippet(site, key) {
  if (!NGROK_FREE.test(new URL(site).hostname)) return `<script src="${site}/widget.js" data-shop="${key}" async></script>`;
  return `<script>(function(u,k){fetch(u+"/widget.js",{headers:{"ngrok-skip-browser-warning":"1"}}).then(function(r){return r.text()}).then(function(t){var s=document.createElement("script");s.setAttribute("data-shop",k);s.setAttribute("data-api",u);s.text=t;document.body.appendChild(s)})})(${JSON.stringify(site)},${JSON.stringify(key)});</script>`;
}

module.exports = router;
module.exports.widgetGreeting = widgetGreeting;
module.exports.widgetSnippet = widgetSnippet;
