// Meta ads (SRS 7.8 - 7.10, 8). Everything is made as a draft here, approved by a person, created PAUSED at Meta, and
// activated only after a second approval. n8n never holds a token: every Meta call is in this backend.
const { AdAccount, Campaign, AdSet, Ad, MetaConnection, SocialAccount, CampaignChange, InsightSnapshot, BudgetPlan, Recommendation, Organization, CreativeAsset, AudienceReference, PixelAsset, ConversionEvent, Approval, BusinessPortfolio } = require("../models");
const { graph, graphAll } = require("../lib/graph");
const { decrypt, sha256 } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const M = require("../lib/money");
const { notify } = require("../lib/notify");
const { runSystem, runTenant } = require("../lib/tenant");
const { emit } = require("../platform/events");
const { audit } = require("../platform/audit");
const approvals = require("../platform/approvals");
const metrics = require("./metrics2");
const V = require("../ai/validate");
const gateway = require("../ai/gateway");
const studio = require("./studio");
const creative = require("./creative");
const time = require("../lib/time");
const meta = require("./adsMeta");

// Objectives of the current Marketing API (one place; Meta's older names are refused)
const OBJECTIVES = { OUTCOME_SALES: "Sales", OUTCOME_LEADS: "Leads", OUTCOME_TRAFFIC: "Traffic", OUTCOME_AWARENESS: "Awareness", OUTCOME_ENGAGEMENT: "Engagement", OUTCOME_APP_PROMOTION: "App promotion" };
const GOALS = { OUTCOME_SALES: ["OFFSITE_CONVERSIONS", "LINK_CLICKS", "LANDING_PAGE_VIEWS", "CONVERSATIONS"], OUTCOME_LEADS: ["LEAD_GENERATION", "OFFSITE_CONVERSIONS", "CONVERSATIONS"], OUTCOME_TRAFFIC: ["LINK_CLICKS", "LANDING_PAGE_VIEWS"], OUTCOME_AWARENESS: ["REACH", "IMPRESSIONS"], OUTCOME_ENGAGEMENT: ["POST_ENGAGEMENT", "CONVERSATIONS", "THRUPLAY"], OUTCOME_APP_PROMOTION: ["APP_INSTALLS"] };
const PLACEMENTS = ["facebook_feed", "facebook_story", "facebook_reels", "instagram_stream", "instagram_story", "instagram_reels", "messenger_inbox"];
const CTAS = ["LEARN_MORE", "SHOP_NOW", "MESSAGE_PAGE", "SIGN_UP", "CONTACT_US", "BOOK_TRAVEL", "GET_OFFER", "ORDER_NOW", "WHATSAPP_MESSAGE"];
const SPECIAL = ["CREDIT", "EMPLOYMENT", "HOUSING", "ISSUES_ELECTIONS_POLITICS", "FINANCIAL_PRODUCTS_SERVICES"];
const ACCOUNT_STATE = { 1: "Connected", 2: "Restricted", 3: "Action Required", 7: "Action Required", 8: "Action Required", 9: "Action Required", 100: "Disconnected", 101: "Disconnected" };

/* ---------- accounts ---------- */
async function tokenFor(org, account) {
  const c = await MetaConnection.findOne({ organizationId: org, ...(account?.connectionId ? { _id: account.connectionId } : {}) }).select("+token").lean();
  if (!c?.token) throw fail(400, "Connect Facebook with ads permission first (Setup → Connections)");
  return decrypt(c.token);
}
// What the person who connected may manage, nothing else (FR-MKT-ACC-02)
async function discover(org, connection, token) {
  const rows = await graphAll("/me/adaccounts", { token, params: { fields: "account_id,name,currency,timezone_name,account_status,disable_reason,spend_cap,business{id,name},user_tasks", limit: 100 } });
  for (const a of rows) await AdAccount.updateOne({ organizationId: org, accountId: String(a.account_id) }, { $set: { name: a.name, currency: a.currency, timezone: a.timezone_name, accountStatus: a.account_status, state: ACCOUNT_STATE[a.account_status] || "Provider Error", disableReason: a.disable_reason ? String(a.disable_reason) : "", access: a.user_tasks || [], connectionId: connection._id, businessId: a.business?.id || "", spendCap: Number(a.spend_cap || 0) / 100, lastSyncAt: new Date(), lastError: "" }, $setOnInsert: { selected: true } }, { upsert: true });
  return rows.length;
}
// The Business Portfolios the person may see (business_management): name and verification
async function discoverPortfolios(org, token) {
  const rows = await graphAll("/me/businesses", { token, params: { fields: "id,name,verification_status", limit: 100 } });
  for (const b of rows) await BusinessPortfolio.updateOne({ organizationId: org, businessId: b.id }, { name: b.name, verification: b.verification_status || "" }, { upsert: true });
  return rows.length;
}
// "Sync now": every Meta login of the shop is asked again for its ad accounts and portfolios (read only, nothing changes at Meta)
async function refreshAccounts(org) {
  const conns = await MetaConnection.find({ organizationId: org }).select("+token scopes name").lean();
  if (!conns.length) throw fail(400, "Connect Facebook with ads permission first");
  let accounts = 0, portfolios = 0; const problems = [];
  for (const c of conns) {
    const token = c.token ? decrypt(c.token) : null;
    if (!token) continue;
    try {
      if (c.scopes?.some((x) => x === "ads_read" || x === "ads_management")) accounts += await discover(org, c, token);
      if (c.scopes?.includes("business_management")) portfolios += await discoverPortfolios(org, token);
      await MetaConnection.updateOne({ _id: c._id, organizationId: org }, { lastCheckAt: new Date(), lastError: "" });
    } catch (e) {
      problems.push(`${c.name}: ${e.message}`);
      await MetaConnection.updateOne({ _id: c._id, organizationId: org }, { lastCheckAt: new Date(), lastError: e.message.slice(0, 300), ...(/token|session|expired/i.test(e.message) ? { status: "Token Expired" } : {}) });
    }
  }
  return { accounts, portfolios, problems };
}

// What Meta's codes mean, for people (FR-MKT-ACC-05): account_status and disable_reason of an ad account
const ACCOUNT_STATUS = { 1: "Active", 2: "Disabled by Meta", 3: "Unpaid balance: payment problem", 7: "Under risk review", 8: "Payment pending settlement", 9: "In grace period: payment due", 100: "Closing", 101: "Closed" };
const DISABLE_REASON = { 1: "Ads integrity policy", 2: "Intellectual property review", 3: "Payment risk", 4: "Account shut down", 5: "Ad review", 6: "Business integrity review", 7: "Permanently closed", 8: "Unused reseller account", 9: "Unused account" };
const TASKS = { MANAGE: "Manage", ADVERTISE: "Advertise", ANALYZE: "Analyse", DRAFT: "Draft" };
function accountView(a, portfolios = []) {
  const p = a.businessId ? portfolios.find((b) => b.businessId === a.businessId) : null;
  const problem = a.accountStatus != null && a.accountStatus !== 1;
  return {
    ...a,
    statusLabel: a.accountStatus == null ? "Not checked yet" : ACCOUNT_STATUS[a.accountStatus] || `Meta status ${a.accountStatus}`,
    disableLabel: a.disableReason && a.disableReason !== "0" ? DISABLE_REASON[a.disableReason] || `reason ${a.disableReason}` : "",
    paymentIssue: [3, 8, 9].includes(a.accountStatus),
    problem,
    portfolio: p ? { name: p.name, verification: p.verification || "" } : null,
    personal: !a.businessId,
    tasks: (a.access || []).map((t) => TASKS[t] || t),
    canSpend: !a.access?.length || a.access.some((t) => ["ADVERTISE", "MANAGE"].includes(t)),
  };
}
async function accountsView(org, assetIds) {
  const [rows, portfolios] = await Promise.all([AdAccount.find({ organizationId: org }).sort({ name: 1 }).lean(), BusinessPortfolio.find({ organizationId: org }).lean()]);
  return rows.filter((a) => !assetIds?.length || assetIds.includes(a._id)).map((a) => accountView(a, portfolios));
}
// Page permissions and ad permissions are separate grants at Meta: shown apart (FR-MKT-ACC-05, FR-MKT-ADS-01)
const PAGE_SCOPES = ["pages_show_list", "pages_messaging", "pages_read_engagement", "pages_manage_metadata", "pages_read_user_content", "pages_manage_posts", "pages_manage_engagement", "instagram_basic", "instagram_manage_messages", "instagram_manage_comments", "instagram_content_publish"];
const ADS_SCOPES = ["ads_read", "ads_management", "business_management", "read_insights", "leads_retrieval", "catalog_management"];
async function permissions(org) {
  const conns = await MetaConnection.find({ organizationId: org }).lean();
  return conns.map((c) => {
    const has = new Set(c.scopes || []);
    return {
      _id: c._id, name: c.name, status: c.status, expiresAt: c.expiresAt, lastCheckAt: c.lastCheckAt, lastError: c.lastError,
      page: PAGE_SCOPES.filter((x) => has.has(x)), ads: ADS_SCOPES.filter((x) => has.has(x)),
      missingAds: ["ads_read", "ads_management"].filter((x) => !has.has(x)), declined: c.declined || [],
    };
  });
}
async function accountOf(org, id) {
  const a = await AdAccount.findOne({ organizationId: org, $or: [{ _id: id }, { accountId: String(id) }] }).lean();
  if (!a) throw fail(404, "Ad account not found");
  if (!a.selected) throw fail(400, "This ad account is not selected");
  return a;
}
function usable(a) {
  if (a.state !== "Connected") throw fail(400, `The ad account is not usable: ${a.state}${a.disableReason ? ` (${a.disableReason})` : ""}. Open Meta Ads Manager to fix it.`);
  if (a.access?.length && !a.access.some((t) => ["ADVERTISE", "MANAGE"].includes(t))) throw fail(403, "The connected person may only look at this ad account");
}

/* ---------- plan (drafts) ---------- */
const days = (c) => (c.startAt && c.endAt ? Math.max(1, Math.ceil((new Date(c.endAt) - new Date(c.startAt)) / 86400e3)) : 30);
const plannedSpend = (c) => (c.budgetType === "lifetime" ? Number(c.budget) : M.mul(c.budget, days(c))); // planned, not guaranteed (FR-MKT-ADS-06)
const nameFor = (c) => [OBJECTIVES[c.objective] || c.objective, c.outcome || c.brand || "", new Date(c.startAt || Date.now()).toISOString().slice(0, 10)].filter(Boolean).join(" | ");
function utm(c, a = {}) {
  const q = new URLSearchParams({ utm_source: c.utm?.source || "facebook", utm_medium: c.utm?.medium || "paid", utm_campaign: (c.utm?.campaign || c.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""), utm_content: (a.variantLabel || a.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_") });
  return q.toString();
}

async function saveCampaign(org, id, b, user) {
  const account = await accountOf(org, b.adAccountId);
  if (!OBJECTIVES[b.objective]) throw fail(400, `Choose an objective: ${Object.values(OBJECTIVES).join(", ")}`);
  const budget = Number(b.budget);
  if (!(budget > 0)) throw fail(400, "Write the budget");
  if (b.landingUrl) { try { new URL(b.landingUrl); } catch { throw fail(400, "The landing page address is not valid"); } }
  if (b.startAt && b.endAt && new Date(b.endAt) <= new Date(b.startAt)) throw fail(400, "The end must be after the start");
  if (b.budgetType === "lifetime" && !b.endAt) throw fail(400, "A lifetime budget needs an end date");
  const special = [].concat(b.specialCategories || []).filter((s) => SPECIAL.includes(s));
  const set = { adAccountId: account._id, brandId: b.brandId || null, objective: b.objective, outcome: String(b.outcome || ""), offerId: b.offerId || null, landingUrl: b.landingUrl || "", conversionEvent: b.conversionEvent || "", budgetType: b.budgetType === "lifetime" ? "lifetime" : "daily", budget, currency: account.currency || "BDT", spendCap: Number(b.spendCap) || 0, startAt: b.startAt || null, endAt: b.endAt || null, specialCategories: special, utm: b.utm || {}, optimisationMode: ["recommend", "approval", "guardrailed"].includes(b.optimisationMode) ? b.optimisationMode : "recommend", guardrails: b.guardrails || {} };
  set.name = String(b.name || "").trim() || nameFor(set);
  if (set.optimisationMode === "guardrailed") {
    const g = set.guardrails;
    if (!(g.maxDeltaPercent > 0 && g.maxDeltaPercent <= 50) || !(g.dailyCap > 0) || !g.until) throw fail(400, "Guardrailed automation needs a maximum change (up to 50%), a daily spend cap and an end date");
  }
  if (!id) return (await Campaign.create({ organizationId: org, ...set, createdBy: user.id })).toObject();
  const c = await Campaign.findOne({ _id: id, organizationId: org });
  if (!c) throw fail(404, "Campaign not found");
  if (c.metaId) throw fail(400, "This campaign is live at Meta: use \"Propose a change\"");
  Object.assign(c, set);
  if (c.status === "in_review") c.status = "draft"; // changed: it has to be sent for approval again
  await c.save();
  return c.toObject();
}
const backToDraft = (org, campaignId) => Campaign.updateOne({ _id: campaignId, organizationId: org, status: "in_review" }, { status: "draft" });

// cities, regions, languages, interests: a Meta id with a name, or only the name (looked up at Meta when it is created)
const items = (list) => [].concat(list || []).map((x) => (typeof x === "object" && x ? Object.fromEntries(["id", "key", "name", "radius"].filter((k) => x[k]).map((k) => [k, k === "radius" ? Number(x[k]) : String(x[k]).slice(0, 120)])) : { name: String(x).trim().slice(0, 120) })).filter((x) => x.id || x.key || x.name).slice(0, 50);
function cleanAudience(a = {}) {
  if (studio.SENSITIVE.test(JSON.stringify(a))) throw fail(400, "Targeting must not use sensitive or protected characteristics");
  return { countries: [].concat(a.countries || ["BD"]).filter(Boolean), cities: items(a.cities), regions: items(a.regions), ageMin: Math.max(18, Number(a.ageMin) || 18), ageMax: Math.min(65, Number(a.ageMax) || 65), locales: items(a.locales), interests: items(a.interests), behaviours: items(a.behaviours), customAudiences: [].concat(a.customAudiences || []).map(String).filter(Boolean), excludedAudiences: [].concat(a.excludedAudiences || []).map(String).filter(Boolean), hypothesis: String(a.hypothesis || "") };
}
async function saveAdSet(org, id, b) {
  const c = await Campaign.findOne({ _id: b.campaignId, organizationId: org }).lean();
  if (!c) throw fail(404, "Campaign not found");
  const goal = b.optimisationGoal || GOALS[c.objective][0];
  if (!GOALS[c.objective].includes(goal)) throw fail(400, `${OBJECTIVES[c.objective]} campaigns can optimise for: ${GOALS[c.objective].join(", ")}`);
  const audience = cleanAudience(b.audience);
  if (c.specialCategories.length && (audience.ageMin > 18 || audience.ageMax < 65)) throw fail(400, "Special ad categories can't use age limits");
  const set = { campaignId: c._id, name: String(b.name || `${c.name} · set`).slice(0, 120), budget: Number(b.budget) || 0, budgetType: b.budgetType || "daily", optimisationGoal: goal, billingEvent: "IMPRESSIONS", bidStrategy: b.bidStrategy || "LOWEST_COST_WITHOUT_CAP", audience, placements: { automatic: !b.placements?.length, list: [].concat(b.placements || []).filter((p) => PLACEMENTS.includes(p)) }, conversionLocation: b.conversionLocation || "WEBSITE", startAt: b.startAt || c.startAt, endAt: b.endAt || c.endAt };
  await backToDraft(org, c._id);
  if (!id) return (await AdSet.create({ organizationId: org, ...set })).toObject();
  const saved = await AdSet.findOneAndUpdate({ _id: id, organizationId: org, metaId: null }, set, { new: true }).lean();
  if (!saved) throw fail(400, "This ad set is live at Meta: use \"Propose a change\"");
  return saved;
}
async function saveAd(org, id, b) {
  const s = await AdSet.findOne({ _id: b.adSetId, organizationId: org }).lean();
  if (!s) throw fail(404, "Ad set not found");
  const c = await Campaign.findOne({ _id: s.campaignId, organizationId: org }).lean();
  if (!(await SocialAccount.exists({ organizationId: org, platform: "Facebook", accountId: String(b.pageId || "") }))) throw fail(400, "Choose one of your connected Pages");
  if (!CTAS.includes(b.cta || "LEARN_MORE")) throw fail(400, "Choose a button");
  const brand = await studio.brandOf(org, c.brandId);
  const checks = studio.checkText([b.primaryText, b.headline, b.description].join("\n"), { brand, strictAmounts: false });
  const blocked = checks.filter((x) => x.level === "block");
  if (blocked.length) throw fail(400, `Not allowed: ${blocked.map((x) => `${x.check} (${x.detail})`).join("; ")}`);
  if (b.assetId) { const a = await CreativeAsset.findOne({ _id: b.assetId, organizationId: org }).lean(); const p = a ? creative.publishProblems(a) : ["was not found"]; if (p.length) throw fail(400, `The creative ${p.join(", ")}`); }
  const cards = [].concat(b.cards || []).filter((x) => x && typeof x === "object").slice(0, 10).map((x) => ({ assetId: x.assetId || null, ...(x.imageHash ? { imageHash: String(x.imageHash) } : {}), headline: String(x.headline || "").slice(0, 255), description: String(x.description || "").slice(0, 255), destinationUrl: String(x.destinationUrl || "") }));
  const kind = { format: b.format || "image", assetId: b.assetId || null, cards: b.format === "carousel" ? cards : [], leadFormId: String(b.leadFormId || "") };
  await meta.checkFormat(org, kind);
  if (kind.leadFormId && c.objective !== "OUTCOME_LEADS") throw fail(400, "Lead forms need a campaign with the objective Leads");
  const set = { adSetId: s._id, campaignId: c._id, name: String(b.name || `${s.name} · ad`).slice(0, 120), pageId: String(b.pageId), instagramId: String(b.instagramId || ""), primaryText: String(b.primaryText || ""), headline: String(b.headline || "").slice(0, 255), description: String(b.description || "").slice(0, 255), cta: b.cta || "LEARN_MORE", destinationUrl: b.destinationUrl || c.landingUrl, ...kind, variantLabel: String(b.variantLabel || ""), trackingParams: "" };
  set.trackingParams = utm(c, set);
  if (!set.destinationUrl && !set.leadFormId && !["MESSAGE_PAGE", "WHATSAPP_MESSAGE"].includes(set.cta)) throw fail(400, "Write the page the ad opens");
  await backToDraft(org, c._id);
  const row = id ? await Ad.findOneAndUpdate({ _id: id, organizationId: org, metaId: null }, set, { new: true }).lean() : (await Ad.create({ organizationId: org, ...set })).toObject();
  if (!row) throw fail(400, "This ad is live at Meta and can't change here");
  return { ...row, checks };
}
async function tree(org, campaignId) {
  const c = await Campaign.findOne({ _id: campaignId, organizationId: org }).lean();
  if (!c) throw fail(404, "Campaign not found");
  const [sets, ads, account, changes] = await Promise.all([AdSet.find({ organizationId: org, campaignId }).lean(), Ad.find({ organizationId: org, campaignId }).lean(), AdAccount.findOne({ _id: c.adAccountId, organizationId: org }).lean(), (async () => CampaignChange.find({ organizationId: org, entityId: { $in: [campaignId, ...(await AdSet.distinct("_id", { organizationId: org, campaignId })), ...(await Ad.distinct("_id", { organizationId: org, campaignId }))] } }).sort({ createdAt: -1 }).limit(80).lean())()]);
  return { ...c, objectiveName: OBJECTIVES[c.objective], account, plannedSpend: plannedSpend(c), plannedNote: "Planned spend, not guaranteed delivery", adSets: sets.map((s) => ({ ...s, ads: ads.filter((a) => a.adSetId === s._id) })), changes };
}
function reviewProblems(t) {
  const p = [];
  if (!t.adSets.length) p.push("add an ad set");
  for (const s of t.adSets) if (!s.ads.length) p.push(`"${s.name}" has no ad`);
  if (t.account?.state !== "Connected") p.push(`ad account: ${t.account?.state || "missing"}`);
  if (t.objective === "OUTCOME_SALES" && t.adSets.some((s) => s.optimisationGoal === "OFFSITE_CONVERSIONS") && !t.conversionEvent) p.push("choose the conversion event");
  return p;
}

/* ---------- approval -> paused at Meta -> activation ---------- */
async function submit(org, campaignId, user) {
  const t = await tree(org, campaignId);
  const p = reviewProblems(t);
  if (p.length) throw fail(400, `Before it can be reviewed: ${p.join("; ")}`);
  await Campaign.updateOne({ _id: campaignId, organizationId: org }, { status: "in_review" });
  return approvals.request(org, { kind: "campaign_create", refId: campaignId, title: `Create campaign "${t.name}" (paused)`, summary: `${t.objectiveName} · ${t.budgetType} ${t.currency} ${t.budget} · planned ${t.currency} ${t.plannedSpend} · ${t.adSets.length} ad sets, ${t.adSets.reduce((n, s) => n + s.ads.length, 0)} ads`, after: { budget: t.budget, budgetType: t.budgetType, plannedSpend: t.plannedSpend, startAt: t.startAt, endAt: t.endAt, spendCap: t.spendCap }, amount: t.plannedSpend, needs: "ads.approve", by: user, client: !!(await Organization.findById(org).select("agencyOrgId").lean())?.agencyOrgId });
}
const minor = meta.minor;

// Creates what is missing at Meta, always PAUSED. Ids are saved after each call, so a retry never makes a second one.
async function createAtMeta(org, campaignId, by) {
  const t = await tree(org, campaignId);
  usable(t.account);
  const token = await tokenFor(org, t.account), act = `/act_${t.account.accountId}`;
  const post = (path, body) => graph(path, { token, method: "POST", body });
  let metaId = t.metaId;
  if (!metaId) {
    metaId = (await post(`${act}/campaigns`, { name: t.name, objective: t.objective, status: "PAUSED", buying_type: t.buyingType, special_ad_categories: t.specialCategories.length ? t.specialCategories : [], ...(t.spendCap ? { spend_cap: minor(t.spendCap) } : {}) })).id;
    await Campaign.updateOne({ _id: campaignId, organizationId: org }, { metaId, status: "paused" });
  }
  for (const s of t.adSets) {
    let setId = s.metaId;
    if (!setId) {
      const budget = s.budget || t.budget, type = s.budget ? s.budgetType : t.budgetType;
      setId = (await post(`${act}/adsets`, {
        name: s.name, campaign_id: metaId, status: "PAUSED", [`${type}_budget`]: minor(budget), billing_event: s.billingEvent, optimization_goal: s.optimisationGoal, bid_strategy: s.bidStrategy,
        targeting: await meta.targeting(token, s.audience, s.placements), ...(["OFFSITE_CONVERSIONS", "LEAD_GENERATION"].includes(s.optimisationGoal) ? { attribution_spec: meta.attributionSpec(await meta.attribution(org)) } : {}), ...(s.ads.some((a) => a.leadFormId) ? { destination_type: "ON_AD" } : {}), ...(s.bidAmount && s.bidStrategy !== "LOWEST_COST_WITHOUT_CAP" ? { bid_amount: minor(s.bidAmount) } : {}),
        ...(s.startAt ? { start_time: new Date(s.startAt).toISOString() } : {}), ...(s.endAt ? { end_time: new Date(s.endAt).toISOString() } : {}),
        ...(s.optimisationGoal === "OFFSITE_CONVERSIONS" && t.conversionEvent ? { promoted_object: { pixel_id: (await PixelAsset.findOne({ organizationId: org, adAccountId: t.account._id }).lean())?.pixelId, custom_event_type: t.conversionEvent } } : ["LEAD_GENERATION", "CONVERSATIONS", "POST_ENGAGEMENT"].includes(s.optimisationGoal) ? { promoted_object: { page_id: s.ads[0]?.pageId } } : {}),
      })).id;
      await AdSet.updateOne({ _id: s._id, organizationId: org }, { metaId: setId, status: "paused" });
    }
    for (const a of s.ads) {
      if (a.metaId) continue;
      let creativeId = a.creativeMetaId;
      if (!creativeId) {
        creativeId = await meta.createCreative(org, token, act, a);
        await Ad.updateOne({ _id: a._id, organizationId: org }, { creativeMetaId: creativeId });
      }
      const adId = (await post(`${act}/ads`, { name: a.name, adset_id: setId, creative: { creative_id: creativeId }, status: "PAUSED" })).id;
      await Ad.updateOne({ _id: a._id, organizationId: org }, { metaId: adId, status: "paused" });
    }
  }
  await log(org, "Campaign", campaignId, "create_paused", null, { metaId }, by);
  await notify(org, `Campaign created (paused): ${t.name}`, "Ask for activation when you are ready.", "ads");
}
const log = (org, entity, entityId, action, before, after, by, extra = {}) => CampaignChange.create({ organizationId: org, entity, entityId, action, before, after, by, ...extra });

async function requestActivation(org, campaignId, user) {
  const t = await tree(org, campaignId);
  if (!t.metaId) throw fail(400, "Create it at Meta first (paused)");
  return approvals.request(org, { kind: "campaign_activate", refId: campaignId, title: `Activate "${t.name}"`, summary: `Real money: ${t.budgetType} ${t.currency} ${t.budget}, planned ${t.currency} ${t.plannedSpend}`, before: { status: t.status }, after: { status: "active" }, amount: t.plannedSpend, needs: "ads.approve", by: user });
}
async function setStatus(org, campaignId, status, by, mode = "manual") {
  const c = await Campaign.findOne({ _id: campaignId, organizationId: org });
  if (!c?.metaId) throw fail(400, "This campaign is not at Meta yet");
  const account = await accountOf(org, c.adAccountId);
  if (status === "ACTIVE") usable(account);
  const token = await tokenFor(org, account);
  await graph(`/${c.metaId}`, { token, method: "POST", body: { status } });
  if (status === "ACTIVE") for (const [model, q] of [[AdSet, { campaignId }], [Ad, { campaignId }]]) for (const x of await model.find({ organizationId: org, ...q, metaId: { $ne: null } })) { await graph(`/${x.metaId}`, { token, method: "POST", body: { status } }); x.status = "active"; await x.save(); }
  const before = c.status;
  c.status = { ACTIVE: "active", PAUSED: "paused", DELETED: "deleted", ARCHIVED: "archived" }[status];
  await c.save();
  await log(org, "Campaign", campaignId, status.toLowerCase(), { status: before }, { status: c.status }, by, { mode });
  await audit(org, `campaign.${c.status}`, { entity: "Campaign", entityId: campaignId, summary: c.name, before: { status: before }, after: { status: c.status }, actor: by });
  return c.toObject();
}

// What may change on something live. Everything waits for approval; content of an ad makes a new creative.
const MODELS = { Campaign, AdSet, Ad };
const EDITABLE = {
  Campaign: ["name", "spendCap", "budget", "endAt"],
  AdSet: ["name", "budget", "startAt", "endAt", "audience", "placements", "bidStrategy", "bidAmount", "status"],
  Ad: ["name", "status", "primaryText", "headline", "description", "cta", "destinationUrl", "assetId", "format", "cards", "leadFormId"],
};
// A change of something live: before/after, then approval (FR-MKT-ADS-08, BUD-03)
async function proposeChange(org, { entity, entityId, changes, reason = "" }, user) {
  const model = MODELS[entity];
  const x = model && (await model.findOne({ _id: entityId, organizationId: org }).lean());
  if (!x) throw fail(404, "Not found");
  if (!x.metaId) throw fail(400, "Not at Meta yet: edit the draft");
  const allowed = EDITABLE[entity];
  const same = (a, b) => (a && typeof a === "object" && !(a instanceof Date) ? JSON.stringify(a) === JSON.stringify(b) : a instanceof Date || b instanceof Date ? +new Date(a || 0) === +new Date(b || 0) : String(a ?? "") === String(b ?? ""));
  const given = { ...(changes || {}) };
  if (given.audience !== undefined) { given.audience = cleanAudience({ ...(x.audience || {}), ...given.audience }); const c = await Campaign.findOne({ _id: x.campaignId, organizationId: org }).lean(); if (c.specialCategories.length && (given.audience.ageMin > 18 || given.audience.ageMax < 65)) throw fail(400, "Special ad categories can't use age limits"); }
  if (given.placements !== undefined) { const list = [].concat(given.placements?.list || given.placements || []).filter((p) => PLACEMENTS.includes(p)); given.placements = { automatic: !list.length, list }; }
  const after = Object.fromEntries(Object.entries(given).filter(([k, v]) => allowed.includes(k) && v !== undefined && v !== "" && !same(v, x[k])));
  if (!Object.keys(after).length) throw fail(400, `Nothing to change. These can change here: ${allowed.join(", ")}. For the rest use Meta Ads Manager.`);
  for (const k of ["budget", "spendCap", "bidAmount"]) if (after[k] !== undefined && !(Number(after[k]) > 0)) throw fail(400, `${k}: write an amount`);
  if (after.status && !["active", "paused"].includes(after.status)) throw fail(400, "Status: active or paused");
  if (after.cta && !CTAS.includes(after.cta)) throw fail(400, "Choose a button");
  if (after.startAt && x.startAt && new Date(x.startAt) < new Date()) throw fail(400, "It already started: the start can't change");
  if (entity === "Ad") {
    const brand = await studio.brandOf(org, (await Campaign.findOne({ _id: x.campaignId, organizationId: org }).lean())?.brandId);
    const blocked = studio.checkText([after.primaryText, after.headline, after.description].filter(Boolean).join("\n"), { brand, strictAmounts: false }).filter((y) => y.level === "block");
    if (blocked.length) throw fail(400, `Not allowed: ${blocked.map((y) => `${y.check} (${y.detail})`).join("; ")}`);
    await meta.checkFormat(org, { ...x, ...after });
  }
  const before = Object.fromEntries(Object.keys(after).map((k) => [k, x[k]]));
  const short = (v) => (v && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v).slice(0, 120) : v);
  return approvals.request(org, { kind: "ad_change", refId: `${entity}:${entityId}`, title: `Change ${x.name}`, summary: `${Object.keys(after).map((k) => `${k}: ${short(before[k])} → ${short(after[k])}`).join(", ")}${reason ? ` · ${reason}` : ""}`, before, after, amount: Number(after.budget || after.spendCap || 0), needs: "ads.approve", by: user });
}
async function applyChange(org, ref, after, by, extra = {}) {
  const [entity, id] = ref.split(":");
  const x = await MODELS[entity].findOne({ _id: id, organizationId: org });
  const c = entity === "Campaign" ? x : await Campaign.findOne({ _id: x.campaignId, organizationId: org });
  const account = await accountOf(org, c.adAccountId), token = await tokenFor(org, account);
  if (after.status === "active") usable(account);
  const body = {};
  const before = Object.fromEntries(Object.keys(after).map((k) => [k, x.toObject()[k]]));
  if (after.status) body.status = after.status.toUpperCase();
  if (after.audience || after.placements) body.targeting = await meta.targeting(token, after.audience || x.audience, after.placements || x.placements);
  if (after.bidStrategy) body.bid_strategy = after.bidStrategy;
  if (after.bidAmount) body.bid_amount = minor(after.bidAmount);
  if (after.startAt) body.start_time = new Date(after.startAt).toISOString();
  if (entity === "Ad" && ["primaryText", "headline", "description", "cta", "destinationUrl", "assetId", "format", "cards", "leadFormId"].some((k) => k in after)) {
    const creativeId = await meta.createCreative(org, token, `/act_${account.accountId}`, { ...x.toObject(), ...after });
    body.creative = { creative_id: creativeId };
    x.creativeMetaId = creativeId;
  }
  if (after.name) body.name = after.name;
  if (after.spendCap) body.spend_cap = minor(after.spendCap);
  if (after.budget) body[`${x.budgetType}_budget`] = minor(after.budget);
  if (after.endAt) body[entity === "Campaign" ? "stop_time" : "end_time"] = new Date(after.endAt).toISOString();
  await graph(`/${x.metaId}`, { token, method: "POST", body });
  Object.assign(x, after);
  for (const k of ["audience", "placements", "cards"]) if (k in after) x.markModified(k);
  await x.save();
  await log(org, entity, id, "change", before, after, by, extra);
}
approvals.onDecision("campaign_create", { approve: async (org, a, by) => {
  const c = await Campaign.findOne({ _id: a.refId, organizationId: org }).select("status metaId").lean();
  if (!c || (c.status !== "in_review" && !c.metaId)) throw fail(409, "The campaign was changed after it was sent for approval. It has to be sent again.");
  return createAtMeta(org, a.refId, by);
}, reject: (org, a, by, note) => Campaign.updateOne({ _id: a.refId, organizationId: org }, { status: "draft", feedback: note }) });
approvals.onDecision("campaign_activate", { approve: (org, a, by) => setStatus(org, a.refId, "ACTIVE", by) });
approvals.onDecision("ad_change", { approve: (org, a, by) => applyChange(org, a.refId, a.after, by, { approvalId: a._id }) });
approvals.onDecision("recommendation", { approve: async (org, a, by) => { if (a.after?.status === "PAUSED") await setStatus(org, a.refId, "PAUSED", by, "approval"); else if (a.after?.budget) await applyChange(org, a.before.ref, { budget: a.after.budget }, by, { approvalId: a._id, mode: "approval" }); await Recommendation.updateMany({ organizationId: org, approvalId: a._id }, { status: "applied" }); }, reject: (org, a) => Recommendation.updateMany({ organizationId: org, approvalId: a._id }, { status: "dismissed" }) });

async function rollback(org, changeId, by) {
  const ch = await CampaignChange.findOne({ _id: changeId, organizationId: org, rolledBack: false, $or: [{ action: "change" }, { entity: "Campaign", action: { $in: ["active", "paused"] } }] });
  if (!ch) throw fail(404, "This change can't be undone");
  // a paused campaign that is undone spends money again, so it goes the same way as every activation
  if (ch.action === "active") await setStatus(org, ch.entityId, "PAUSED", by, "rollback");
  else if (ch.action === "paused") throw fail(400, "Use \"Ask for activation\": spending money again needs approval");
  else await applyChange(org, `${ch.entity}:${ch.entityId}`, Object.fromEntries(Object.entries(ch.before || {}).filter(([, v]) => v !== undefined && v !== null && v !== "")), by, { mode: "rollback" });
  ch.rolledBack = true;
  await ch.save();
}

/* ---------- sync + insights ---------- */
const action = (list, types) => (list || []).filter((a) => types.includes(a.action_type)).reduce((n, a) => n + Number(a.value), 0);
const FIELDS = "campaign_id,adset_id,ad_id,campaign_name,spend,impressions,reach,clicks,inline_link_clicks,actions,action_values,account_currency,attribution_setting,date_start";
const syncStructure = meta.syncStructure;
async function syncInsights(org, accountId, { since, until } = {}) {
  const account = await accountOf(org, accountId);
  const token = await tokenFor(org, account);
  const from = since || metrics.ymd(Date.now() - 3 * 86400e3), to = until || metrics.ymd(Date.now());
  try {
    await syncStructure(org, account, token);
    await meta.snapshot(org, account, token).catch((e) => console.warn("ad account snapshot:", e.message));
    const att = await meta.attribution(org);
    const save = async (rows, level, breakdown) => {
      const local = new Map((await Campaign.find({ organizationId: org, adAccountId: account._id }).select("metaId").lean()).map((c) => [c.metaId, c._id]));
      for (const r of rows) {
        const b = breakdown ? `${breakdown}:${breakdown.split(",").map((k) => r[k]).join("/")}` : "";
        await InsightSnapshot.updateOne({ organizationId: org, level, metaId: r[`${level}_id`] || account.accountId, day: r.date_start, breakdown: b }, { $set: { campaignId: local.get(r.campaign_id) || r.campaign_id, adSetId: r.adset_id || "", adId: r.ad_id || "", adAccountId: account._id, kind: "paid", spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, reach: Number(r.reach) || 0, clicks: Number(r.clicks) || 0, linkClicks: Number(r.inline_link_clicks) || 0, landingViews: action(r.actions, ["landing_page_view"]), leads: action(r.actions, ["lead", "onsite_conversion.lead_grouped"]), purchases: action(r.actions, ["purchase", "omni_purchase"]), conversionValue: action(r.action_values, ["purchase", "omni_purchase"]), currency: r.account_currency, attribution: meta.windows(att).join("+") || r.attribution_setting || "default", source: "meta", verified: true, syncedAt: new Date() } }, { upsert: true });
      }
    };
    const range = { time_range: { since: from, until: to }, time_increment: 1, limit: 200, action_attribution_windows: meta.windows(att) };
    await save(await graphAll(`/act_${account.accountId}/insights`, { token, params: { level: "ad", fields: FIELDS, ...range } }, 5000), "ad", "");
    await save(await graphAll(`/act_${account.accountId}/insights`, { token, params: { level: "campaign", fields: FIELDS, breakdowns: "publisher_platform", ...range } }, 2000), "campaign", "publisher_platform");
    await AdAccount.updateOne({ _id: account._id, organizationId: org }, { lastSyncAt: new Date(), lastError: "", state: account.state === "Rate Limited" ? "Connected" : account.state });
  } catch (e) {
    await AdAccount.updateOne({ _id: account._id, organizationId: org }, { lastError: e.message, ...(/limit/i.test(e.message) ? { state: "Rate Limited" } : /token|session/i.test(e.message) ? { state: "Token Expired" } : /permission/i.test(e.message) ? { state: "Permission Missing" } : {}) });
    throw e;
  }
  await emit(org, "spend.synced", { adAccountId: account._id });
  await emit(org, "insights.synced", { adAccountId: account._id });
}
async function syncAll() {
  for (const a of await runSystem(() => AdAccount.find({ selected: true, state: { $in: ["Connected", "Rate Limited"] }, accountId: { $not: /^demo-/ } }).lean())) await runTenant(a.organizationId, () => syncInsights(a.organizationId, a._id)).catch((e) => console.warn("ads sync:", e.message));
  for (const c of await runSystem(() => Campaign.find({ status: "active", endAt: { $lt: new Date(), $ne: null } }).lean())) await runTenant(c.organizationId, async () => { await Campaign.updateOne({ _id: c._id, organizationId: c.organizationId }, { status: "ended" }); await emit(c.organizationId, "campaign.ended", { campaignId: c._id, name: c.name }, { id: `end:${c._id}` }); });
}

/* ---------- budgets (verified spend only) ---------- */
function bounds(plan, now = new Date()) {
  if (plan.period === "day") { const s = new Date(now); s.setUTCHours(0, 0, 0, 0); return [s, new Date(s.getTime() + 86400e3)]; }
  if (plan.period === "month") return [new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))];
  return [new Date(plan.createdAt), new Date(new Date(plan.createdAt).getTime() + 30 * 86400e3)];
}
async function spendOf(org, plan, from, to) {
  const q = { organizationId: org, kind: "paid", level: "ad", breakdown: "", verified: true, day: { $gte: metrics.ymd(from), $lt: metrics.ymd(to) } };
  if (plan.scope === "ad_account") q.adAccountId = plan.scopeId;
  if (plan.scope === "campaign") q.campaignId = plan.scopeId;
  if (plan.scope === "ad_set") q.adSetId = (await AdSet.findOne({ _id: plan.scopeId, organizationId: org }).lean())?.metaId || plan.scopeId;
  const [r] = await InsightSnapshot.aggregate([{ $match: q }, { $group: { _id: null, spend: { $sum: "$spend" }, syncedAt: { $max: "$syncedAt" } } }]);
  return { spend: M.add(r?.spend || 0), syncedAt: r?.syncedAt || null };
}
async function pacing(org, plan, now = new Date()) {
  const [from, to] = bounds(plan, now);
  const { spend, syncedAt } = await spendOf(org, plan, from, to);
  const elapsed = Math.min(1, Math.max(0.0001, (now - from) / (to - from)));
  const used = plan.amount ? Math.round((spend / plan.amount) * 1000) / 10 : 0;
  return { spend, used, elapsed: Math.round(elapsed * 1000) / 10, pacing: plan.amount ? Math.round((spend / (plan.amount * elapsed)) * 1000) / 10 : null, forecast: elapsed > 0.05 ? M.fromMinor(Math.round(M.toMinor(spend) / elapsed)) : null, forecastNote: "Estimate: today's rhythm until the end of the period", syncedAt, from, to };
}
async function checkBudgets(org) {
  const out = [];
  for (const plan of await BudgetPlan.find({ organizationId: org, active: true })) {
    const p = await pacing(org, plan);
    const key = p.from.toISOString().slice(0, 10);
    const done = plan.alerted?.[key] || [];
    const crossed = (plan.thresholds || []).filter((t) => p.used >= t && !done.includes(t));
    if (!crossed.length) continue;
    plan.alerted = { [key]: [...done, ...crossed] };
    plan.markModified("alerted");
    await plan.save();
    const top = Math.max(...crossed);
    await notify(org, `💸 ${plan.name}: ${top}% of the budget is spent`, `${plan.currency} ${p.spend} of ${plan.amount} (verified by Meta${p.syncedAt ? `, ${p.syncedAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""})`, "budget");
    if (top >= 100 && plan.emergencyPause) { // only when the shop switched it on
      const camps = await Campaign.find({ organizationId: org, status: "active", metaId: { $ne: null }, ...(plan.scope === "campaign" ? { _id: plan.scopeId } : plan.scope === "ad_account" ? { adAccountId: plan.scopeId } : {}) }).lean();
      for (const c of camps) await setStatus(org, c._id, "PAUSED", "emergency pause", "guardrail").catch((e) => notify(org, `Could not pause ${c.name}`, e.message, "ads"));
    }
    out.push({ plan: plan.name, threshold: top, ...p });
  }
  return out;
}

/* ---------- findings (rules) -> recommendations ---------- */
async function detect(org, { days: n = 14, targetCpl = 0 } = {}) {
  const now = metrics.period(n), mid = new Date(Date.now() - (n / 2) * 86400e3);
  const rows = await metrics.paid(org, { ...now, groupBy: "campaignId" });
  const found = [];
  const total = rows.reduce((a, r) => ({ spend: a.spend + r.spend, leads: a.leads + r.leads, clicks: a.clicks + r.clicks, impressions: a.impressions + r.impressions }), { spend: 0, leads: 0, clicks: 0, impressions: 0 });
  const avg = metrics.withMetrics({ ...total, reach: 0, purchases: 0, conversionValue: 0 });
  for (const r of rows) {
    const c = await Campaign.findOne({ organizationId: org, _id: r.key }).lean();
    if (!c) continue;
    const limits = ["Meta-reported numbers in its attribution window", ...(r.days < 5 ? ["less than 5 days of data"] : []), ...(r.impressions < 2000 ? ["few impressions"] : [])];
    const confidence = Math.max(20, Math.min(90, Math.round(30 + Math.min(40, r.impressions / 500) + Math.min(20, r.days * 2) - (limits.length - 1) * 10)));
    const add = (kind, title, evidence, more) => found.push({ campaign: c, kind, title, evidence, confidence, limitations: limits, ...more });
    const cplLimit = c.guardrails?.maxCpl || targetCpl || (avg.cpl ? avg.cpl * 1.6 : 0);
    if (r.cpl && cplLimit && r.cpl > cplLimit) add("cpl_high", `Cost per lead is ${r.cpl}, above ${Math.round(cplLimit * 100) / 100}`, { cpl: r.cpl, limit: cplLimit, spend: r.spend, leads: r.leads }, { impact: "high", effort: "medium", risk: "Pausing also stops the leads it brings", proposed: { status: "PAUSED" } });
    if (r.spend > 0 && r.spend >= (total.spend / Math.max(1, rows.length)) && r.leads + r.purchases === 0 && r.clicks > 30) add("spend_no_result", `${r.spend} spent without a lead or purchase`, { spend: r.spend, clicks: r.clicks, results: 0 }, { impact: "high", effort: "low", risk: "Results may be tracked late", proposed: { status: "PAUSED" } });
    const [a] = await metrics.paid(org, { from: now.from, to: mid, campaignId: r.key }), [b] = await metrics.paid(org, { from: mid, to: now.to, campaignId: r.key });
    if (a?.ctr && b?.ctr && b.frequency > 2.5 && b.ctr < a.ctr * 0.75) add("creative_fatigue", `Possible creative fatigue: CTR ${a.ctr}% → ${b.ctr}%, frequency ${b.frequency}`, { ctrBefore: a.ctr, ctrNow: b.ctr, frequency: b.frequency }, { impact: "medium", effort: "medium", risk: "A possibility, not proof", proposed: null });
    if (r.roas >= 3 && r.purchases >= 5) add("best_performer", `Works well: ROAS ${r.roas}`, { roas: r.roas, purchases: r.purchases, spend: r.spend }, { impact: "high", effort: "low", risk: "More budget can lower the ROAS", proposed: { budgetDelta: 20 } });
    // Too much money for what it brings, but not bad enough to stop it: a smaller budget (FR-MKT-OPT-02)
    const dear = r.cpl && avg.cpl && rows.length > 1 && r.cpl > avg.cpl * 1.25 && !(cplLimit && r.cpl > cplLimit);
    if (dear) add("decrease_budget", `Cost per lead ${r.cpl} is ${Math.round((r.cpl / avg.cpl - 1) * 100)}% above your average ${avg.cpl}`, { cpl: r.cpl, average: avg.cpl, spend: r.spend, leads: r.leads }, { impact: "medium", effort: "low", risk: "A smaller budget can also mean fewer leads", proposed: { budgetDelta: -20 } });
    else if (r.roas != null && r.roas < 1 && r.purchases >= 3 && r.spend > 0) add("decrease_budget", `ROAS ${r.roas}: it brings back less than it costs`, { roas: r.roas, spend: r.spend, value: r.conversionValue }, { impact: "high", effort: "low", risk: "Sales outside the attribution window are not counted", proposed: { budgetDelta: -20 } });
    else if (b?.frequency > 4 && !(a?.ctr && b?.ctr && b.ctr < a.ctr * 0.75)) add("decrease_budget", `The same people saw it ${b.frequency} times`, { frequency: b.frequency, spend: r.spend }, { impact: "medium", effort: "low", risk: "The audience may be too small for this budget", proposed: { budgetDelta: -20 } });
    if (avg.ctr && r.ctr && r.ctr < avg.ctr * 0.5 && r.impressions > 3000) add("underperforming", `CTR ${r.ctr}% is less than half of your average ${avg.ctr}%`, { ctr: r.ctr, average: avg.ctr }, { impact: "medium", effort: "medium", risk: "Different objectives have different CTR", proposed: { status: "PAUSED" } });
  }
  const out = [], currency = (await metrics.orgInfo(org))?.currency || "BDT";
  for (const f of found) {
    const dedupe = `${f.kind}:${f.campaign._id}`;
    if (await Recommendation.exists({ organizationId: org, dedupe, status: "open", createdAt: { $gte: new Date(Date.now() - 3 * 86400e3) } })) continue;
    const e = await gateway.run({ org, task: "ads.explain", validate: (d) => (V.wrongCurrency(d.text, currency).length ? [`all money is in ${currency}: write "${currency}", no other currency sign`] : []), user: `FINDING: ${f.title}\nNUMBERS: ${JSON.stringify(f.evidence)}\nCURRENCY OF ALL MONEY: ${currency}\nCAMPAIGN OBJECTIVE: ${OBJECTIVES[f.campaign.objective] || f.campaign.objective}\nPERIOD: last ${n} days`, degraded: () => ({ text: "" }) }).catch(() => null);
    const rec = await Recommendation.create({ organizationId: org, campaignId: f.campaign._id, entity: "Campaign", entityId: f.campaign._id, kind: f.kind, title: `${f.campaign.name}: ${f.title}`, evidence: f.evidence, period: { from: now.from, to: now.to, days: n }, confidence: f.confidence, risk: f.risk, limitations: f.limitations, impact: f.impact, effort: f.effort, narrative: e?.data?.text || "", proposed: f.proposed, dedupe });
    out.push(rec.toObject());
    await act(org, f.campaign, rec).catch((err) => console.warn("guardrail:", err.message));
  }
  return out;
}

const newBudget = (budget, delta) => (delta < 0 ? M.sub(budget, M.percent(budget, -delta)) : M.add(budget, M.percent(budget, delta)));
// What happens with a finding depends on the campaign's mode (7.9.3). "recommend" changes nothing.
async function act(org, c, rec) {
  if (!rec.proposed || c.optimisationMode === "recommend") return;
  const set = rec.proposed.budgetDelta ? await AdSet.findOne({ organizationId: org, campaignId: c._id, metaId: { $ne: null }, budget: { $gt: 0 } }).lean() : null;
  const after = rec.proposed.status ? { status: rec.proposed.status } : set ? { budget: newBudget(set.budget, rec.proposed.budgetDelta) } : null;
  if (!after) return;
  const before = { status: c.status, ...(set ? { budget: set.budget, ref: `AdSet:${set._id}` } : {}) };
  if (c.optimisationMode === "guardrailed" && guardOk(c, rec, set, after, new Date(), await time.tzOf(org))) {
    if (after.status) await setStatus(org, c._id, after.status, "guardrailed rule", "guardrail"); else await applyChange(org, `AdSet:${set._id}`, after, "guardrailed rule", { mode: "guardrail" });
    rec.status = "applied";
    await rec.save();
    await notify(org, `Guardrail applied: ${rec.title}`, JSON.stringify(after), "optimise");
    return;
  }
  const a = await approvals.request(org, { kind: "recommendation", refId: c._id, title: rec.title, summary: `${rec.risk}. Confidence ${rec.confidence}%`, before, after, amount: after.budget || 0, needs: "ads.approve" });
  rec.approvalId = a._id;
  await rec.save();
}
// Only bounded changes of allowlisted campaigns, inside the time window, never over the caps (FR-MKT-OPT-04)
function guardOk(c, rec, set, after, now = new Date(), tz = time.DEFAULT) {
  const g = c.guardrails || {};
  if (!g.enabled || !g.until || new Date(g.until) < now) return false;
  if (g.kinds?.length && !g.kinds.includes(rec.kind)) return false;
  const hour = time.hour(now, tz);
  if (g.fromHour != null && g.toHour != null && !(hour >= g.fromHour && hour < g.toHour)) return false;
  if (after.budget) {
    if (!g.allowIncrease && after.budget > set.budget) return false;
    if (Math.abs(after.budget - set.budget) / set.budget > (g.maxDeltaPercent || 0) / 100 + 1e-9) return false;
    if (after.budget > (g.dailyCap || 0)) return false;
  }
  return true;
}

/* ---------- audiences, conversions ---------- */
async function createAudience(org, b, user) {
  const account = await accountOf(org, b.adAccountId);
  if (!String(b.consentBasis || "").trim()) throw fail(400, "Write the consent basis (why you may use this data)");
  if (studio.SENSITIVE.test(JSON.stringify(b))) throw fail(400, "Audiences must not use sensitive or protected characteristics");
  const row = await AudienceReference.create({ organizationId: org, adAccountId: account._id, name: b.name, kind: b.kind === "custom" ? "custom" : b.kind === "lookalike" ? "lookalike" : "saved", source: b.source || "", consentBasis: b.consentBasis, retentionDays: Math.min(180, Number(b.retentionDays) || 180), spec: b.spec || {}, uploadStatus: "draft", createdBy: user.id });
  if (row.kind !== "custom") {
    // saved and lookalike audiences are made at Meta as well; when Meta refuses, nothing is kept here
    try {
      const token = await tokenFor(org, account);
      if (row.kind === "saved") { row.spec = cleanAudience(b.spec || {}); row.markModified("spec"); await meta.createSaved(org, row, account, token); } else await meta.createLookalike(org, row, account, token, b);
      await row.save();
      row.sizeEstimate = row.kind === "saved" ? await meta.estimate(org, account, token, row.spec).catch(() => null) : null;
      await row.save();
      return row.toObject();
    } catch (e) { await AudienceReference.deleteOne({ _id: row._id, organizationId: org }); throw e; }
  }
  const { segmentMembers, hasConsent } = require("./crm");
  const { Segment } = require("../models");
  const s = await Segment.findOne({ _id: b.segmentId, organizationId: org }).lean();
  if (!s) throw fail(400, "Choose a segment of your customers");
  const people = [];
  for (const c of await segmentMembers(org, s.rules, 10000)) if (c.phone && ((await hasConsent(org, c.phone, "ads")) || (await hasConsent(org, c.phone, "all")))) people.push(c.phone);
  if (people.length < 20) throw fail(400, `Only ${people.length} customers of this segment gave consent. Meta needs at least 20.`);
  const token = await tokenFor(org, account);
  const made = await graph(`/act_${account.accountId}/customaudiences`, { token, method: "POST", body: { name: row.name, subtype: "CUSTOM", customer_file_source: "USER_PROVIDED_ONLY", description: row.source } });
  const up = await graph(`/${made.id}/users`, { token, method: "POST", body: { payload: { schema: ["PHONE"], data: people.map((p) => [sha256(`88${p}`.replace(/^88\+/, "").replace(/\D/g, ""))]) } } });
  Object.assign(row, { metaId: made.id, uploadStatus: "uploaded", matched: { sent: up.num_received, invalid: up.num_invalid_entries } });
  await row.save();
  return row.toObject();
}

// Conversions API: server-side, hashed, only with consent, with an event id so Meta can remove doubles (FR-MKT-TRK-02)
async function sendConversion(org, { order, eventName = "Purchase" }) {
  const pixel = await PixelAsset.findOne({ organizationId: org, enabled: true }).select("+capiToken").lean();
  if (!pixel?.capiToken) return null;
  const { hasConsent } = require("./crm");
  if (!(await hasConsent(org, order.phone, "ads")) && !(await hasConsent(org, order.phone, "all"))) return { skipped: "no consent" };
  const eventId = `${eventName}-${order._id}`;
  let row;
  try { row = await ConversionEvent.create({ organizationId: org, pixelId: pixel.pixelId, eventName, eventId, orderId: order._id }); } catch (e) { if (e.code === 11000) return { skipped: "already sent" }; throw e; }
  try {
    await graph(`/${pixel.pixelId}/events`, { token: decrypt(pixel.capiToken), method: "POST", body: { data: [{ event_name: eventName, event_time: Math.floor(Date.now() / 1000), event_id: eventId, action_source: "system_generated", user_data: { ph: [sha256(`88${order.phone}`)], fn: [sha256(String(order.customerName).trim().toLowerCase().split(" ")[0])], country: [sha256("bd")] }, custom_data: { currency: order.currency || "BDT", value: order.total, order_id: order.orderNo } }] } });
    row.status = "sent";
    await PixelAsset.updateOne({ _id: pixel._id, organizationId: org }, { lastEventAt: new Date() });
  } catch (e) { row.status = "failed"; row.error = e.message; }
  await row.save();
  return row.toObject();
}

const pending = (org) => Approval.countDocuments({ organizationId: org, status: "pending", kind: { $in: ["campaign_create", "campaign_activate", "ad_change", "recommendation"] } });
module.exports = { ACCOUNT_STATUS, DISABLE_REASON, accountView, accountsView, permissions, refreshAccounts, discoverPortfolios, EDITABLE, newBudget, cleanAudience, usable, OBJECTIVES, GOALS, PLACEMENTS, CTAS, SPECIAL, discover, accountOf, tokenFor, plannedSpend, utm, saveCampaign, saveAdSet, saveAd, tree, reviewProblems, submit, createAtMeta, requestActivation, setStatus, proposeChange, applyChange, rollback, syncInsights, syncAll, pacing, checkBudgets, detect, guardOk, createAudience, sendConversion, pending };
