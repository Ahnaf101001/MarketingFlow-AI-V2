// The Meta side of ads (services/ads.js decides, this file talks): targeting, creatives, previews, sync of ad sets and ads,
// audiences, pixels and Meta's own split tests. Nothing is made here without an approval from services/ads.js.
const { AdAccount, AdSet, Ad, Campaign, AudienceReference, PixelAsset, ConversionEvent, CreativeAsset, AdAccountSnapshot, AttributionConfig, LeadForm, SocialAccount } = require("../models");
const { graph, graphAll, isDemo, refuseDemo, GRAPH_VIDEO } = require("../lib/graph");
const { fail } = require("../lib/errors");
const outbound = require("../lib/outbound");
const storage = require("../platform/storage");
const creative = require("./creative");

const minor = (v) => Math.round(Number(v) * 100);

/* ---------- targeting (FR-MKT-ADS-05) ---------- */
const SEARCH = {
  interest: { type: "adinterest" }, locale: { type: "adlocale" }, city: { type: "adgeolocation", location_types: ["city"] }, region: { type: "adgeolocation", location_types: ["region"] },
  country: { type: "adgeolocation", location_types: ["country"] }, behaviour: { type: "adTargetingCategory", class: "behaviors" },
};
// Meta's own lists, so only things that exist can be chosen
async function search(token, kind, q) {
  const s = SEARCH[kind];
  if (!s) throw fail(400, `Search for: ${Object.keys(SEARCH).join(", ")}`);
  if (String(q || "").trim().length < 2 && kind !== "behaviour") throw fail(400, "Write at least two letters");
  const rows = (await graph("/search", { token, params: { ...s, q: String(q || "").slice(0, 80), limit: 25 } })).data || [];
  return rows.map((r) => ({ id: String(r.id ?? r.key), key: r.key ? String(r.key) : undefined, name: r.name, detail: [r.region, r.country_name, r.topic].filter(Boolean).join(", "), size: r.audience_size_upper_bound || r.audience_size || null }));
}
const asItems = (list) => [].concat(list || []).map((x) => (typeof x === "object" && x ? x : { name: String(x) })).filter((x) => x.id || x.key || String(x.name || "").trim());
// Names somebody typed get their Meta id; a name Meta doesn't know stops the creation instead of being left out silently
async function resolve(token, kind, list) {
  const out = [];
  for (const x of asItems(list)) {
    if (x.id || x.key) { out.push({ id: String(x.id || x.key), name: x.name || "", radius: x.radius }); continue; }
    if (/^\d+$/.test(x.name)) { out.push({ id: x.name, name: "" }); continue; }
    const found = await search(token, kind, x.name);
    const hit = found.find((f) => f.name.toLowerCase() === x.name.trim().toLowerCase()) || found[0];
    if (!hit) throw fail(400, `Meta does not know this ${kind}: "${x.name}"`);
    out.push({ id: hit.id, name: hit.name, radius: x.radius });
  }
  return out;
}
function placementSpec(p) {
  if (!p || p.automatic || !p.list?.length) return {};
  const out = { publisher_platforms: [], facebook_positions: [], instagram_positions: [], messenger_positions: [] };
  for (const x of p.list) { const [pub, ...rest] = x.split("_"); if (!out.publisher_platforms.includes(pub)) out.publisher_platforms.push(pub); const pos = { facebook_reels: "facebook_reels", instagram_reels: "reels", messenger_inbox: "messenger_home" }[x] || rest.join("_"); out[`${pub}_positions`].push(pos); }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v.length));
}
async function targeting(token, audience = {}, placements = null) {
  const a = audience;
  const [cities, regions, locales, interests, behaviours] = [await resolve(token, "city", a.cities), await resolve(token, "region", a.regions), await resolve(token, "locale", a.locales), await resolve(token, "interest", a.interests), await resolve(token, "behaviour", a.behaviours)];
  const places = cities.length || regions.length;
  const flexible = { ...(interests.length ? { interests: interests.map(({ id, name }) => ({ id, name })) } : {}), ...(behaviours.length ? { behaviors: behaviours.map(({ id, name }) => ({ id, name })) } : {}) };
  return {
    // a whole country together with a city of it would make the city meaningless
    geo_locations: { ...(places ? {} : { countries: a.countries?.length ? a.countries : ["BD"] }), ...(cities.length ? { cities: cities.map((c) => ({ key: c.id, ...(c.radius ? { radius: Math.max(1, Math.min(80, Number(c.radius))), distance_unit: "kilometer" } : {}) })) } : {}), ...(regions.length ? { regions: regions.map((r) => ({ key: r.id })) } : {}) },
    age_min: a.ageMin || 18, age_max: a.ageMax || 65,
    ...(locales.length ? { locales: locales.map((l) => Number(l.id)) } : {}),
    ...(Object.keys(flexible).length ? { flexible_spec: [flexible] } : {}),
    ...(a.customAudiences?.length ? { custom_audiences: a.customAudiences.map((id) => ({ id: String(id) })) } : {}),
    ...(a.excludedAudiences?.length ? { excluded_custom_audiences: a.excludedAudiences.map((id) => ({ id: String(id) })) } : {}),
    ...placementSpec(placements),
  };
}

/* ---------- creatives (FR-MKT-ADS-07): picture, video, carousel, with or without a lead form ---------- */
async function assetOf(org, id, kind) {
  const a = id ? await CreativeAsset.findOne({ _id: id, organizationId: org }).lean() : null;
  if (!a) throw fail(400, "Choose a file of the Creative Library");
  if (kind && a.kind !== kind) throw fail(400, `"${a.name}" is not a ${kind}`);
  const problems = creative.publishProblems(a);
  if (problems.length) throw fail(400, `"${a.name}" ${problems.join(", ")}`);
  return a;
}
async function uploadImage(org, token, act, assetId) {
  const a = await assetOf(org, assetId, "image");
  const r = await graph(`${act}/adimages`, { token, method: "POST", body: { bytes: (await storage.get(a.file, org)).toString("base64") } });
  return Object.values(r.images || {})[0]?.hash;
}
async function uploadVideo(org, token, act, assetId) {
  const a = await assetOf(org, assetId, "video");
  refuseDemo(token);
  await outbound.take("meta");
  const form = new FormData();
  form.append("name", a.name);
  form.append("source", new Blob([await storage.get(a.file, org)], { type: a.mimeType }), "video.mp4");
  const base = process.env.FB_GRAPH_URL ? `${process.env.FB_GRAPH_URL}/${GRAPH_VIDEO.split("/").pop()}` : GRAPH_VIDEO;
  const res = await fetch(`${base}${act}/advideos?access_token=${encodeURIComponent(token)}`, { method: "POST", body: form, signal: AbortSignal.timeout(180000) }).catch(() => { throw fail(502, "Could not reach Facebook"); });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw fail(502, json.error?.message || `Video upload failed (${res.status})`);
  // Meta prepares the video first; without a thumbnail the ad is refused
  for (let i = 0; i < 20; i++) {
    const v = await graph(`/${json.id}`, { token, params: { fields: "status,picture" } });
    const state = v.status?.video_status;
    if (state === "error") throw fail(502, "Meta could not read the video");
    if (state === "ready" || (!state && v.picture)) return { id: json.id, picture: v.picture };
    await new Promise((r) => setTimeout(r, process.env.FB_GRAPH_URL ? 50 : 3000));
  }
  throw fail(502, "Meta is still preparing the video. Try again in some minutes.");
}
const tracked = (link, params) => (params && /^https/.test(link || "") ? `${link}${link.includes("?") ? "&" : "?"}${params}` : link);
// The object_story_spec of an ad. up = { image(assetId) -> hash, video(assetId) -> {id, picture} }
async function storySpec(ad, up) {
  const messenger = ad.cta === "MESSAGE_PAGE";
  const link = tracked(ad.destinationUrl || (ad.leadFormId ? "http://fb.me/" : `https://m.me/${ad.pageId}`), ad.trackingParams);
  const cta = (to = link) => ({ type: ad.cta || "LEARN_MORE", value: ad.leadFormId ? { lead_gen_form_id: ad.leadFormId, link: to } : messenger ? { app_destination: "MESSENGER" } : { link: to } });
  const base = { page_id: ad.pageId, ...(ad.instagramId ? { instagram_user_id: ad.instagramId } : {}) };
  if (ad.format === "video") {
    const v = ad.assetId ? await up.video(ad.assetId) : { id: ad.videoMetaId, picture: ad.thumbnailUrl }; // imported from Meta: its own video
    return { ...base, video_data: { video_id: v.id, message: ad.primaryText, title: ad.headline, link_description: ad.description, ...(v.picture ? { image_url: v.picture } : {}), call_to_action: cta() } };
  }
  if (ad.format === "carousel") {
    const cards = [];
    for (const c of ad.cards || []) { const to = tracked(c.destinationUrl || ad.destinationUrl || link, ad.trackingParams); cards.push({ link: to, name: c.headline || ad.headline, description: c.description || "", image_hash: c.assetId ? await up.image(c.assetId) : c.imageHash, call_to_action: cta(to) }); }
    return { ...base, link_data: { message: ad.primaryText, link, child_attachments: cards, multi_share_optimized: true, multi_share_end_card: true, call_to_action: cta() } };
  }
  const hash = ad.assetId ? await up.image(ad.assetId) : ad.imageHash || null;
  return { ...base, link_data: { message: ad.primaryText, link, name: ad.headline, description: ad.description, ...(hash ? { image_hash: hash } : {}), call_to_action: cta() } };
}
async function createCreative(org, token, act, ad) {
  const spec = await storySpec(ad, { image: (id) => uploadImage(org, token, act, id), video: (id) => uploadVideo(org, token, act, id) });
  return (await graph(`${act}/adcreatives`, { token, method: "POST", body: { name: ad.name, object_story_spec: spec } })).id;
}
// What an ad needs for its format, before anything is sent
async function checkFormat(org, ad) {
  const FORMATS = ["image", "video", "carousel"];
  if (!FORMATS.includes(ad.format)) throw fail(400, `Format: ${FORMATS.join(", ")}`);
  if (ad.format === "video" && (ad.assetId || !ad.videoMetaId)) await assetOf(org, ad.assetId, "video");
  if (ad.format === "image" && ad.assetId) await assetOf(org, ad.assetId, "image");
  if (ad.format === "carousel") {
    if (!(ad.cards?.length >= 2 && ad.cards.length <= 10)) throw fail(400, "A carousel needs 2 to 10 cards");
    for (const c of ad.cards) { if (c.assetId || !c.imageHash) await assetOf(org, c.assetId, "image"); if (c.destinationUrl) { try { new URL(c.destinationUrl); } catch { throw fail(400, "A card has a broken address"); } } }
  }
  if (ad.leadFormId && !(await LeadForm.exists({ organizationId: org, formId: String(ad.leadFormId) }))) throw fail(400, "Choose one of your lead forms (Leads → Forms → Import)");
}

/* ---------- preview ---------- */
const PREVIEW = { facebook_feed: "MOBILE_FEED_STANDARD", desktop_feed: "DESKTOP_FEED_STANDARD", facebook_story: "FACEBOOK_STORY_MOBILE", facebook_reels: "FACEBOOK_REELS_MOBILE", instagram_feed: "INSTAGRAM_STANDARD", instagram_story: "INSTAGRAM_STORY", instagram_reels: "INSTAGRAM_REELS", messenger: "MESSENGER_MOBILE_INBOX_MEDIA" };
async function preview(org, ad, account, tokenFor, format = "facebook_feed") {
  const page = await SocialAccount.findOne({ organizationId: org, platform: "Facebook", accountId: ad.pageId }).select("accountName avatar picture").lean();
  const local = { page: page?.accountName || "Page", text: ad.primaryText, headline: ad.headline, description: ad.description, cta: ad.cta, link: ad.destinationUrl, format: ad.format || "image", assetId: ad.assetId, cards: ad.cards || [], leadForm: !!ad.leadFormId };
  if (!account || isDemo(account.accountId) || account.state !== "Connected") return { local, formats: Object.keys(PREVIEW), note: "Our own preview: the ad account is not connected" };
  try {
    const token = await tokenFor(org, account), ad_format = PREVIEW[format] || PREVIEW.facebook_feed;
    const r = ad.metaId
      ? await graph(`/${ad.metaId}/previews`, { token, params: { ad_format } })
      : ad.creativeMetaId ? await graph(`/${ad.creativeMetaId}/previews`, { token, params: { ad_format } }) : null;
    const src = r?.data?.[0]?.body?.match(/src="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
    const ok = src && /^https:\/\/([\w-]+\.)*facebook\.com\//.test(src);
    return { local, formats: Object.keys(PREVIEW), iframe: ok ? src : null, note: ok ? "From Meta" : "Our own preview: Meta shows its preview after the ad is created (paused)" };
  } catch (e) { return { local, formats: Object.keys(PREVIEW), note: `Our own preview. Meta: ${e.message}` }; }
}

/* ---------- sync (FR-MKT-ADS-01) ---------- */
const own = (x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined));
function audienceFrom(t = {}) {
  const g = t.geo_locations || {}, f = (t.flexible_spec || [])[0] || {};
  return { countries: g.countries || [], cities: (g.cities || []).map((c) => ({ key: c.key, name: c.name, radius: c.radius })), regions: (g.regions || []).map((r) => ({ key: r.key, name: r.name })), ageMin: t.age_min || 18, ageMax: t.age_max || 65, locales: (t.locales || []).map(String), interests: (f.interests || []).map((i) => ({ id: i.id, name: i.name })), behaviours: (f.behaviors || []).map((i) => ({ id: i.id, name: i.name })), customAudiences: (t.custom_audiences || []).map((c) => c.id), excludedAudiences: (t.excluded_custom_audiences || []).map((c) => c.id), hypothesis: "" };
}
async function syncStructure(org, account, token) {
  const act = `/act_${account.accountId}`;
  for (const c of await graphAll(`${act}/campaigns`, { token, params: { fields: "id,name,objective,status,effective_status,buying_type,daily_budget,lifetime_budget,spend_cap,start_time,stop_time,special_ad_categories,issues_info", limit: 100 } })) {
    await Campaign.updateOne({ organizationId: org, metaId: c.id }, { $set: { name: c.name, objective: c.objective, status: String(c.status).toLowerCase(), effectiveStatus: c.effective_status, buyingType: c.buying_type, feedback: (c.issues_info || []).map((i) => i.error_summary).join("; "), ...(c.stop_time ? { endAt: c.stop_time } : {}) }, $setOnInsert: { adAccountId: account._id, source: "meta", currency: account.currency, budgetType: c.lifetime_budget ? "lifetime" : "daily", budget: Number(c.lifetime_budget || c.daily_budget || 0) / 100, startAt: c.start_time || null } }, { upsert: true });
  }
  const camps = new Map((await Campaign.find({ organizationId: org, adAccountId: account._id, metaId: { $ne: null } }).select("metaId").lean()).map((c) => [c.metaId, c._id]));
  for (const s of await graphAll(`${act}/adsets`, { token, params: { fields: "id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,optimization_goal,billing_event,bid_strategy,targeting,start_time,end_time,destination_type,issues_info", limit: 100 } }, 2000)) {
    const campaignId = camps.get(s.campaign_id);
    if (!campaignId) continue;
    await AdSet.updateOne({ organizationId: org, metaId: s.id }, { $set: own({ campaignId, name: s.name, status: String(s.status).toLowerCase(), effectiveStatus: s.effective_status, optimisationGoal: s.optimization_goal, billingEvent: s.billing_event, bidStrategy: s.bid_strategy, budgetType: s.lifetime_budget > 0 ? "lifetime" : "daily", budget: Number(s.lifetime_budget || s.daily_budget || 0) / 100, startAt: s.start_time || undefined, endAt: s.end_time || undefined, feedback: (s.issues_info || []).map((i) => i.error_summary).join("; ") }), $setOnInsert: { source: "meta", audience: audienceFrom(s.targeting), placements: { automatic: !s.targeting?.publisher_platforms, list: [] }, conversionLocation: s.destination_type || "WEBSITE" } }, { upsert: true });
  }
  const sets = new Map((await AdSet.find({ organizationId: org, campaignId: { $in: [...camps.values()] }, metaId: { $ne: null } }).select("metaId campaignId").lean()).map((s) => [s.metaId, s]));
  for (const a of await graphAll(`${act}/ads`, { token, params: { fields: "id,name,adset_id,status,effective_status,creative{id,object_type,title,body,call_to_action_type,object_story_spec,thumbnail_url},issues_info", limit: 100 } }, 3000)) {
    const s = sets.get(a.adset_id);
    if (!s) continue;
    const spec = a.creative?.object_story_spec || {}, d = spec.link_data || spec.video_data || {};
    await Ad.updateOne({ organizationId: org, metaId: a.id }, { $set: own({ adSetId: s._id, campaignId: s.campaignId, name: a.name, status: String(a.status).toLowerCase(), effectiveStatus: a.effective_status, creativeMetaId: a.creative?.id, thumbnailUrl: a.creative?.thumbnail_url, feedback: (a.issues_info || []).map((i) => i.error_summary).join("; ") }), $setOnInsert: { source: "meta", pageId: spec.page_id || "", instagramId: spec.instagram_user_id || "", primaryText: d.message || a.creative?.body || "", headline: d.name || d.title || a.creative?.title || "", description: d.description || d.link_description || "", cta: d.call_to_action?.type || a.creative?.call_to_action_type || "LEARN_MORE", destinationUrl: d.link || d.call_to_action?.value?.link || "", format: spec.video_data ? "video" : d.child_attachments ? "carousel" : "image", imageHash: d.image_hash || "", videoMetaId: spec.video_data?.video_id || "", cards: (d.child_attachments || []).map((c) => ({ imageHash: c.image_hash || "", headline: c.name, description: c.description, destinationUrl: c.link })), leadFormId: d.call_to_action?.value?.lead_gen_form_id || "" } }, { upsert: true });
  }
  return { campaigns: camps.size, adSets: sets.size };
}
// One row per account and day: state, limits and what was spent so far. It is never overwritten by a later day.
async function snapshot(org, account, token) {
  const a = await graph(`/act_${account.accountId}`, { token, params: { fields: "account_status,disable_reason,spend_cap,amount_spent,balance,currency,timezone_name,min_daily_budget" } });
  await AdAccountSnapshot.updateOne({ organizationId: org, adAccountId: account._id, day: new Date().toISOString().slice(0, 10) }, { $set: { accountStatus: a.account_status, state: account.state, disableReason: a.disable_reason ? String(a.disable_reason) : "", spendCap: Number(a.spend_cap || 0) / 100, amountSpent: Number(a.amount_spent || 0) / 100, balance: Number(a.balance || 0) / 100, currency: a.currency, timezone: a.timezone_name, at: new Date() } }, { upsert: true });
  await AdAccount.updateOne({ _id: account._id, organizationId: org }, { spendCap: Number(a.spend_cap || 0) / 100, accountStatus: a.account_status });
}

/* ---------- attribution settings ---------- */
const CLICK = [1, 7], VIEW = [0, 1];
async function attribution(org) {
  const c = await AttributionConfig.findOne({ organizationId: org }).lean();
  return { clickDays: 7, viewDays: 1, crmModel: "first", crmDays: 30, ...(c || {}) };
}
async function saveAttribution(org, b, user) {
  const set = { clickDays: Number(b.clickDays), viewDays: Number(b.viewDays), crmModel: String(b.crmModel || "first"), crmDays: Math.max(1, Math.min(180, Number(b.crmDays) || 30)), changedBy: user?.name || "" };
  if (!CLICK.includes(set.clickDays) || !VIEW.includes(set.viewDays)) throw fail(400, "Click: 1 or 7 days. View: 0 or 1 day.");
  if (!["first", "last", "linear"].includes(set.crmModel)) throw fail(400, "Model: first, last or linear");
  return AttributionConfig.findOneAndUpdate({ organizationId: org }, set, { upsert: true, new: true }).lean();
}
const windows = (a) => [`${a.clickDays}d_click`, ...(a.viewDays ? [`${a.viewDays}d_view`] : [])];
const attributionSpec = (a) => [{ event_type: "CLICK_THROUGH", window_days: a.clickDays }, ...(a.viewDays ? [{ event_type: "VIEW_THROUGH", window_days: a.viewDays }] : [])];

/* ---------- saved + lookalike audiences (FR-MKT-AUD-01) ---------- */
async function createSaved(org, row, account, token) {
  const made = await graph(`/act_${account.accountId}/saved_audiences`, { token, method: "POST", body: { name: row.name, targeting: await targeting(token, row.spec || {}) } });
  Object.assign(row, { metaId: made.id, uploadStatus: "created" });
}
async function createLookalike(org, row, account, token, { originId, country = "BD", ratio = 1 }) {
  const origin = await AudienceReference.findOne({ organizationId: org, _id: String(originId || "") }).lean();
  if (!origin?.metaId || origin.kind !== "custom") throw fail(400, "Choose a customer audience that is already at Meta");
  const r = Math.max(1, Math.min(10, Number(ratio) || 1)) / 100;
  const made = await graph(`/act_${account.accountId}/customaudiences`, { token, method: "POST", body: { name: row.name, subtype: "LOOKALIKE", origin_audience_id: origin.metaId, lookalike_spec: { type: "similarity", country: String(country).toUpperCase().slice(0, 2), ratio: r } } });
  Object.assign(row, { metaId: made.id, uploadStatus: "created", spec: { originId: origin._id, country, ratio: r } });
}
// How many people Meta thinks an audience reaches
async function estimate(org, account, token, audience) {
  const r = await graph(`/act_${account.accountId}/reachestimate`, { token, params: { targeting_spec: await targeting(token, audience) } });
  const d = r.data || r;
  return { low: d.users_lower_bound ?? null, high: d.users_upper_bound ?? null, ready: d.estimate_ready ?? true };
}

/* ---------- pixels (FR-MKT-TRK-01) ---------- */
async function discoverPixels(org, account, token) {
  const rows = await graphAll(`/act_${account.accountId}/adspixels`, { token, params: { fields: "id,name,last_fired_time,is_unavailable,enable_automatic_matching,data_use_setting", limit: 50 } });
  for (const p of rows) await PixelAsset.updateOne({ organizationId: org, pixelId: String(p.id) }, { $set: { name: p.name, adAccountId: account._id, lastFiredAt: p.last_fired_time || null, unavailable: !!p.is_unavailable, automaticMatching: !!p.enable_automatic_matching }, $setOnInsert: { enabled: false } }, { upsert: true });
  return rows.length;
}
async function diagnosePixel(org, pixel, token) {
  const out = [];
  const add = (level, text, hint = "") => out.push({ level, text, hint });
  let events = {};
  if (token && !isDemo(pixel.pixelId)) {
    try {
      const r = await graph(`/${pixel.pixelId}/stats`, { token, params: { aggregation: "event", start_time: Math.floor(Date.now() / 1000) - 7 * 86400 } });
      for (const row of r.data || []) for (const e of row.data || []) events[e.value] = (events[e.value] || 0) + Number(e.count || 0);
      if (!events.PageView) add("warn", "No PageView in 7 days", "Put the pixel code on every page of the website");
      if (!events.Purchase) add("warn", "No Purchase in 7 days", "Send purchases from the website, or with a Conversions API token from here");
    } catch (e) { add("error", `Meta: ${e.message}`); }
    try { for (const c of (await graph(`/${pixel.pixelId}/da_checks`, { token })).data || []) if (c.result === "failed") add("warn", c.title || c.key, c.description || ""); } catch { /* not every pixel has these checks */ }
  }
  if (pixel.unavailable) add("error", "Meta says this pixel is not available");
  if (pixel.lastFiredAt && Date.now() - new Date(pixel.lastFiredAt) > 86400e3) add("warn", "The pixel did not fire in the last 24 hours");
  if (!pixel.capiToken) add("info", "No Conversions API token", "Server events are missing when a browser blocks the pixel");
  const failed = await ConversionEvent.countDocuments({ organizationId: org, pixelId: pixel.pixelId, status: "failed", createdAt: { $gte: new Date(Date.now() - 7 * 86400e3) } });
  const sent = await ConversionEvent.countDocuments({ organizationId: org, pixelId: pixel.pixelId, status: "sent", createdAt: { $gte: new Date(Date.now() - 7 * 86400e3) } });
  if (failed) add("error", `${failed} server events failed in 7 days`, "Look at the events below");
  if (!out.length) add("ok", "Everything looks right");
  await PixelAsset.updateOne({ _id: pixel._id, organizationId: org }, { diagnostics: out, diagnosedAt: new Date(), eventCounts: events });
  return { diagnostics: out, events, server: { sent, failed } };
}

/* ---------- Meta's own split test (FR-MKT-EXP-02) ---------- */
async function createSplit(org, account, token, { name, hypothesis, startAt, endAt, cells }) {
  if (!account.businessId) throw fail(400, "Meta split tests need an ad account of a Business Portfolio");
  if (!endAt || new Date(endAt) <= new Date(startAt || Date.now())) throw fail(400, "A Meta split test needs an end date");
  const share = Math.floor(100 / cells.length);
  return graph(`/${account.businessId}/ad_studies`, { token, method: "POST", body: { name, description: String(hypothesis || "").slice(0, 500), type: "SPLIT_TEST", start_time: Math.floor(new Date(startAt || Date.now() + 600e3) / 1000), end_time: Math.floor(new Date(endAt) / 1000), cells: cells.map((c, i) => ({ name: c.label, treatment_percentage: i === cells.length - 1 ? 100 - share * (cells.length - 1) : share, adsets: [c.adSetMetaId] })) } });
}

module.exports = { SEARCH, search, resolve, targeting, placementSpec, minor, storySpec, createCreative, checkFormat, preview, PREVIEW, audienceFrom, syncStructure, snapshot, attribution, saveAttribution, windows, attributionSpec, createSaved, createLookalike, estimate, discoverPixels, diagnosePixel, createSplit };
