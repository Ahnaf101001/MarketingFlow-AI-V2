// Connected accounts: what each one may do (checked one by one), its health, and its organic numbers (SRS 7.2, 7.13).
const { SocialAccount, CapabilityMatrix, MetaConnection, AdAccount, ContentItem, InsightSnapshot, WhatsAppNumber, BusinessPortfolio } = require("../models");
const { graph, graphAll, isDemo } = require("../lib/graph");
const { encrypt, decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { META } = require("../config");
const { notify } = require("../lib/notify");
const { audit } = require("../platform/audit");
const { runSystem, runTenant } = require("../lib/tenant");
const metaApp = require("./metaApp");

const STATES = ["Connected", "Action Required", "Token Expired", "Permission Missing", "Restricted", "Rate Limited", "Provider Error", "Disconnected"];
const FIX = {
  "Action Required": "Open the account at Meta and finish what it asks, then press Check.", "Token Expired": "Press Connect Facebook again.", "Permission Missing": "Press Connect again and allow the missing permission.",
  Restricted: "Meta restricted this account. Open Meta Business Support; automatic actions are stopped.", "Rate Limited": "Meta asked to slow down. It works again by itself.", "Provider Error": "Meta answered with an error. It is tried again by itself.", Disconnected: "Connect it again.",
};
const stateOf = (message) => /expired|session|OAuthException.*190|access token/i.test(message) ? "Token Expired" : /permission|\(#?(10|200|299)\)/i.test(message) ? "Permission Missing" : /limit|#4\b|#17\b|#32\b|#613/i.test(message) ? "Rate Limited" : /restrict|disabled|blocked/i.test(message) ? "Restricted" : "Provider Error";

// What the login really granted -> yes / no for each ability (FR-MKT-ACC-03)
async function capabilitiesFor(org, platform, scopes) {
  const rows = await CapabilityMatrix.find({ assetType: platform }).lean();
  return Object.fromEntries(rows.map((r) => [r.capability, { ok: r.supported && r.permission.every((p) => scopes.includes(p)), supported: r.supported, missing: r.permission.filter((p) => !scopes.includes(p)), note: r.note }]));
}
async function scopesOf(org, token) {
  const app = await metaApp.appFor(org).catch(() => null);
  if (!app) return null;
  const r = await graph("/debug_token", { token: `${app.appId}|${app.appSecret}`, params: { input_token: token } }).catch(() => null);
  return r?.data ? { scopes: r.data.scopes || [], valid: r.data.is_valid, expiresAt: r.data.expires_at ? new Date(r.data.expires_at * 1000) : null } : null;
}

// One asset: token, permissions, abilities
async function checkAccount(org, a) {
  if (isDemo(a.accountId)) return a;
  if (a.health === "Disconnected") return a; // only connecting again ends this
  const before = a.health;
  try {
    const token = decrypt(a.accessToken);
    await graph(`/${a.accountId}`, { token, params: { fields: "id" } });
    const s = await scopesOf(org, token);
    if (s && !s.valid) throw new Error("access token expired");
    if (s) { a.scopes = s.scopes; a.capabilities = await capabilitiesFor(org, a.platform, s.scopes); a.markModified("capabilities"); }
    const missing = s ? Object.values(a.capabilities || {}).some((c) => c.supported && !c.ok) : false;
    Object.assign(a, { health: missing ? "Permission Missing" : "Connected", status: "active", lastSyncAt: new Date(), lastError: "" });
  } catch (e) {
    Object.assign(a, { health: stateOf(e.message), lastError: e.message });
    if (["Token Expired", "Restricted"].includes(a.health)) Object.assign(a, { status: "needs_reconnect", statusNote: e.message });
  }
  await a.save();
  if (before !== a.health && a.health !== "Connected") await notify(org, `${a.accountName}: ${a.health}`, FIX[a.health] || a.lastError, "accounts");
  return a;
}
async function checkAll(org) {
  const rows = await SocialAccount.find({ organizationId: org, platform: { $in: ["Facebook", "Instagram"] } }).select("+accessToken");
  for (const a of rows) await checkAccount(org, a);
  for (const w of await WhatsAppNumber.find({ organizationId: org }).select("+token")) {
    if (isDemo(w.phoneNumberId)) continue;
    try { const r = await graph(`/${w.phoneNumberId}`, { token: decrypt(w.token), params: { fields: "display_phone_number,verified_name,quality_rating" } }); Object.assign(w, { status: "Connected", display: r.display_phone_number || w.display, name: r.verified_name || w.name, lastError: "" }); } catch (e) { Object.assign(w, { status: stateOf(e.message), lastError: e.message }); }
    await w.save();
  }
  return health(org);
}

// The Connection Health Center (FR-MKT-ACC-06)
async function health(org) {
  const [social, ads, connections, wa, portfolios] = await Promise.all([SocialAccount.find({ organizationId: org }).lean(), AdAccount.find({ organizationId: org }).lean(), MetaConnection.find({ organizationId: org }).lean(), WhatsAppNumber.find({ organizationId: org }).lean(), BusinessPortfolio.find({ organizationId: org }).lean()]);
  const row = (o) => ({ ...o, fix: FIX[o.state] || "" });
  return {
    states: STATES, connections: connections.map((c) => ({ _id: c._id, name: c.name, scopes: c.scopes, declined: c.declined, expiresAt: c.expiresAt, status: c.status })), portfolios,
    pages: social.map((a) => row({ _id: a._id, kind: a.platform, id: a.accountId, name: a.accountName, category: a.category, owner: a.connectedBy, scopes: a.scopes, capabilities: a.capabilities, state: a.health || "Connected", lastSync: a.lastSyncAt, lastWebhook: a.lastWebhookAt, lastError: a.lastError })),
    adAccounts: ads.map((a) => row({ _id: a._id, kind: "Ad account", id: a.accountId, name: a.name, currency: a.currency, timezone: a.timezone, access: a.access, selected: a.selected, state: a.state, lastSync: a.lastSyncAt, lastError: a.lastError || a.disableReason })),
    whatsapp: wa.map((w) => row({ _id: w._id, kind: "WhatsApp", id: w.phoneNumberId, name: w.name || w.display, state: w.status, lastWebhook: w.lastWebhookAt, lastError: w.lastError })),
  };
}

/* ---------- after "Connect": the person's own token is needed for ads and leads ---------- */
async function saveConnection(org, { token, expiresIn, user }) {
  const me = await graph("/me", { token, params: { fields: "id,name" } });
  const perms = await graph("/me/permissions", { token }).catch(() => ({ data: [] }));
  const scopes = perms.data.filter((p) => p.status === "granted").map((p) => p.permission), declined = perms.data.filter((p) => p.status !== "granted").map((p) => p.permission);
  const c = await MetaConnection.findOneAndUpdate({ organizationId: org, metaUserId: me.id }, { name: me.name, userId: user?.id || "", token: encrypt(token), scopes, declined, expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null, status: "Connected", lastCheckAt: new Date(), lastError: "" }, { upsert: true, new: true });
  await audit(org, "meta.connected", { entity: "MetaConnection", entityId: c._id, summary: `${me.name}: ${scopes.length} permissions`, after: { scopes, declined }, actor: user });
  if (scopes.includes("ads_read") || scopes.includes("ads_management")) await require("./ads").discover(org, c, token).catch((e) => console.warn("ad accounts:", e.message));
  if (scopes.includes("business_management")) for (const b of await graphAll("/me/businesses", { token, params: { fields: "id,name,verification_status" } }).catch(() => [])) await BusinessPortfolio.updateOne({ organizationId: org, businessId: b.id }, { name: b.name, verification: b.verification_status || "" }, { upsert: true });
  return { scopes, declined };
}

async function connectWhatsApp(org, { phoneNumberId, wabaId, token }, user) {
  if (!/^\d{6,}$/.test(String(phoneNumberId || ""))) throw fail(400, "Write the Phone number ID from WhatsApp Manager");
  if (!String(token || "").trim()) throw fail(400, "Paste the access token");
  if (await runSystem(() => WhatsAppNumber.exists({ phoneNumberId, organizationId: { $ne: org } }))) throw fail(409, "This number is connected to another workspace");
  const r = await graph(`/${phoneNumberId}`, { token, params: { fields: "display_phone_number,verified_name" } }).catch((e) => { throw e.refused ? fail(400, `Meta did not accept this: ${e.message}`) : e; });
  await WhatsAppNumber.findOneAndUpdate({ organizationId: org, phoneNumberId }, { wabaId: wabaId || "", display: r.display_phone_number, name: r.verified_name, token: encrypt(token), status: "Connected", lastError: "" }, { upsert: true });
  if (wabaId) await graph(`/${wabaId}/subscribed_apps`, { token, method: "POST" }).catch(() => {});
  await audit(org, "whatsapp.connected", { entity: "WhatsAppNumber", entityId: phoneNumberId, summary: r.display_phone_number, actor: user });
}

/* ---------- organic numbers ---------- */
const val = (data, name) => Number(data?.data?.find((d) => d.name === name)?.values?.slice(-1)[0]?.value) || 0;
// How long people watched a video (FR-MKT-ANL-01), in seconds
async function watchTime(platform, id, token) {
  if (platform === "Facebook") {
    const r = await graph(`/${id}/video_insights`, { token, params: { metric: "total_video_views,total_video_view_total_time,total_video_avg_time_watched" } }).catch(() => null);
    return r ? { videoViews: val(r, "total_video_views"), watchTimeSec: Math.round(val(r, "total_video_view_total_time") / 1000), avgWatchSec: Math.round(val(r, "total_video_avg_time_watched") / 100) / 10 } : {};
  }
  const r = await graph(`/${id}/insights`, { token, params: { metric: "views,ig_reels_video_view_total_time,ig_reels_avg_watch_time" } }).catch(() => null);
  return r ? { videoViews: val(r, "views"), watchTimeSec: Math.round(val(r, "ig_reels_video_view_total_time") / 1000), avgWatchSec: Math.round(val(r, "ig_reels_avg_watch_time") / 100) / 10 } : {};
}
async function syncOrganic(org) {
  const day = new Date().toISOString().slice(0, 10);
  const put = (level, metaId, accountId, d, set) => InsightSnapshot.updateOne({ organizationId: org, level, metaId, day: d, breakdown: "" }, { $set: { kind: "organic", accountId, source: "meta", verified: true, syncedAt: new Date(), ...set } }, { upsert: true });
  for (const a of await SocialAccount.find({ organizationId: org, status: "active" }).select("+accessToken")) {
    if (isDemo(a.accountId)) continue;
    if (a.capabilities?.insights && !a.capabilities.insights.ok) continue;
    const token = decrypt(a.accessToken);
    try {
      if (a.platform === "Facebook") {
        const r = await graph(`/${a.accountId}/insights`, { token, params: { metric: "page_impressions,page_impressions_unique,page_post_engagements,page_daily_follows_unique,page_views_total,page_video_views", period: "day" } });
        await put("page", a.accountId, a.accountId, day, { impressions: val(r, "page_impressions"), reach: val(r, "page_impressions_unique"), engagement: { reactions: val(r, "page_post_engagements"), followers: val(r, "page_daily_follows_unique"), profileVisits: val(r, "page_views_total"), videoViews: val(r, "page_video_views") } });
      } else {
        const r = await graph(`/${a.accountId}/insights`, { token, params: { metric: "reach,profile_views,website_clicks,follower_count", period: "day", metric_type: "time_series" } });
        await put("page", a.accountId, a.accountId, day, { reach: val(r, "reach"), engagement: { profileVisits: val(r, "profile_views"), websiteClicks: val(r, "website_clicks"), followers: val(r, "follower_count") } });
      }
      const posts = await ContentItem.find({ organizationId: org, "targets.accountId": a._id, "targets.status": "published", publishedAt: { $gte: new Date(Date.now() - 30 * 86400e3) } }).lean();
      for (const p of posts) {
        const t = p.targets.find((x) => x.accountId === a._id && x.postId);
        if (!t) continue;
        const r = a.platform === "Facebook" ? await graph(`/${t.postId}`, { token, params: { fields: "shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),insights.metric(post_impressions,post_impressions_unique)" } }).catch(() => null) : await graph(`/${t.postId}/insights`, { token, params: { metric: "reach,likes,comments,shares,saved" } }).catch(() => null);
        if (!r) continue;
        const e = a.platform === "Facebook" ? { reactions: r.reactions?.summary?.total_count || 0, comments: r.comments?.summary?.total_count || 0, shares: r.shares?.count || 0 } : { reactions: val(r, "likes"), comments: val(r, "comments"), shares: val(r, "shares"), saves: val(r, "saved") };
        if (t.mediaType === "video" || p.format === "reel") Object.assign(e, await watchTime(a.platform, t.postId, token));
        await put("post", t.postId, a.accountId, new Date(p.publishedAt).toISOString().slice(0, 10), { impressions: val(r.insights, "post_impressions"), reach: a.platform === "Facebook" ? val(r.insights, "post_impressions_unique") : val(r, "reach"), engagement: e });
      }
      a.lastSyncAt = new Date();
      await a.save();
    } catch (e) { a.lastError = e.message; a.health = stateOf(e.message); await a.save(); }
  }
}
async function syncAllOrganic() { for (const org of await runSystem(() => SocialAccount.distinct("organizationId", { status: "active" }))) await runTenant(org, () => syncOrganic(org)).catch((e) => console.warn("organic:", e.message)); }

// Lead Ads webhook of a Page (needs leads_retrieval)
async function subscribeLeads(org, page) {
  await graph(`/${page.accountId}/subscribed_apps`, { token: decrypt(page.accessToken), method: "POST", body: { subscribed_fields: ["messages", "messaging_postbacks", "message_echoes", "messaging_referrals", "feed", "leadgen", "mention"] } });
}
async function leadForms(org, page) {
  return graphAll(`/${page.accountId}/leadgen_forms`, { token: decrypt(page.accessToken), params: { fields: "id,name,status,leads_count,questions", limit: 50 } });
}

module.exports = { STATES, FIX, stateOf, capabilitiesFor, checkAccount, checkAll, health, saveConnection, connectWhatsApp, syncOrganic, syncAllOrganic, watchTime, subscribeLeads, leadForms, version: META.GRAPH_VERSION };
