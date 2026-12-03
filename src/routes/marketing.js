// Brands, content studio, creative library, ads, budgets, experiments, analytics, competitors, connection health
const express = require("express");
const multer = require("multer");
const M = require("../models");
const { handle, fail } = require("../lib/errors");
const { pick, escapeRegex } = require("../lib/utils");
const { crud } = require("../lib/crud");
const { tenantRoute } = require("../lib/tenant");
const { need, needAsset } = require("../platform/permissions");
const { audit } = require("../platform/audit");
const { emit } = require("../platform/events");
const storage = require("../platform/storage");
const { encrypt } = require("../lib/crypto");
const approvals = require("../platform/approvals");
const studio = require("../services/studio");
const creative = require("../services/creative");
const ads = require("../services/ads");
const experiments = require("../services/experiments");
const meta = require("../services/adsMeta");
const metrics = require("../services/metrics2");
const reports = require("../services/reports");
const social = require("../services/social");
const gateway = require("../ai/gateway");
const credits = require("../ai/credits");

const upload = [multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } }).single("file"), tenantRoute];
const own = (req, id) => ({ _id: id, organizationId: req.org });
const range = (q) => { if (q.from && q.to) { const from = new Date(q.from), to = new Date(new Date(q.to).getTime() + 86400e3); if (isNaN(from) || isNaN(to)) throw fail(400, "Choose the dates"); return { from, to }; } return metrics.period(Math.min(366, Math.max(1, Number(q.days) || 30))); };
async function feature(req, name) { const p = await credits.planOf(req.org); if (!p.features?.includes(name)) throw fail(402, `Your plan (${p.name}) does not include this`, "PLAN_LIMIT"); }

/* ---------- /api/brand ---------- */
const brand = express.Router();
crud(brand, "/brands", M.Brand, { fields: ["name", "description", "website", "industry", "location", "serviceArea", "contact", "logoUrl", "colors", "voice", "prohibitedClaims", "approvalChain", "isDefault"], required: ["name"], before: async (d, req, old) => { if (d.logoUrl === undefined) return; const l = d.logoUrl = String(d.logoUrl || "").trim(); if (l && l !== old?.logoUrl && !/^\/photos\//.test(l) && !(/^[0-9a-f]{24}$/i.test(l) && (await M.CreativeAsset.exists({ _id: l, organizationId: req.org })))) throw fail(400, "Logo: paste the file id of a picture from the Library"); }, after: async (d, req) => { if (d.isDefault) await M.Brand.updateMany({ organizationId: req.org, _id: { $ne: d._id } }, { isDefault: false }); await gateway.invalidate(req.org, `brand:${d._id}`, "brand:default"); } });
crud(brand, "/personas", M.Persona, { fields: ["brandId", "name", "needs", "problems", "ageRange", "location", "language"], required: ["name"], before: (d) => studio.checkPersona(d) });
crud(brand, "/pillars", M.ContentPillar, { fields: ["brandId", "name", "kind", "share", "active"], required: ["name"] });
crud(brand, "/offers", M.Offer, { fields: ["brandId", "name", "details", "eligibility", "terms", "landingUrl", "startsAt", "endsAt"], required: ["name", "details"], before: (d, req, old) => { if (d.landingUrl) { try { new URL(d.landingUrl); } catch { throw fail(400, "The landing page address is not valid"); } } if (old) d.status = "draft"; } });
brand.post("/offers/:id/approve", handle(async (req, res) => { need(req, "content.approve"); const o = await M.Offer.findOneAndUpdate(own(req, req.params.id), { status: req.body.approve === false ? "rejected" : "approved", approvedBy: req.user.name }, { new: true }).lean(); if (!o) throw fail(404, "Offer not found"); await audit(req.org, `offer.${o.status}`, { entity: "Offer", entityId: o._id, summary: o.name, actor: req.user }); res.json(o); }));
crud(brand, "/hashtags", M.HashtagSet, { fields: ["name", "tags", "pillar"], required: ["name"] });
crud(brand, "/copy-templates", M.CopyTemplate, { fields: ["kind", "name", "text", "language", "platform", "goal", "active"], required: ["name", "text"] });

/* ---------- /api/marketing: strategy, briefs, ideas, writer ---------- */
const marketing = express.Router();
marketing.get("/strategy", handle(async (req, res) => res.json(await M.StrategyDoc.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(50).lean())));
marketing.post("/strategy", handle(async (req, res) => { need(req, "ai.use"); res.json(await studio.strategy(req.org, req.body, req.user)); }));
marketing.put("/strategy/:id", handle(async (req, res) => {
  const old = await M.StrategyDoc.findOne(own(req, req.params.id)).lean();
  if (!old) throw fail(404, "Not found");
  studio.checkPersona(req.body.body?.audience || "");
  res.json(await M.StrategyDoc.create({ organizationId: req.org, brandId: old.brandId, title: req.body.title || old.title, version: old.version + 1, parentId: old._id, body: req.body.body || old.body, source: "edited", createdBy: req.user.id }));
}));
marketing.post("/strategy/:id/adopt", handle(async (req, res) => { need(req, "content.approve"); if (!(await M.StrategyDoc.exists(own(req, req.params.id)))) throw fail(404, "Not found"); await M.StrategyDoc.updateMany({ organizationId: req.org, status: "adopted" }, { status: "replaced" }); res.json(await M.StrategyDoc.findOneAndUpdate(own(req, req.params.id), { status: "adopted", adoptedBy: req.user.name }, { new: true }).lean()); }));
crud(marketing, "/briefs", M.ContentBrief, { fields: ["brandId", "title", "goal", "platforms", "audience", "offerId", "productIds", "pillarId", "campaignId", "cta", "language", "tone", "from", "to"], required: ["title"], after: async (d, req) => { if (req.method === "POST") await emit(req.org, "brief.created", { briefId: d._id, title: d.title }, { id: `brief:${d._id}` }); } });
marketing.post("/briefs/:id/approve", handle(async (req, res) => { need(req, "content.approve"); const b = await M.ContentBrief.findOneAndUpdate(own(req, req.params.id), { status: "approved" }, { new: true }).lean(); if (!b) throw fail(404, "Brief not found"); await emit(req.org, "brief.approved", { briefId: b._id, title: b.title }, { id: `brief-ok:${b._id}` }); res.json(b); }));
marketing.get("/ideas", handle(async (req, res) => { const q = { organizationId: req.org }; if (req.query.from && req.query.to) q.date = { $gte: new Date(req.query.from), $lt: new Date(req.query.to) }; if (req.query.status) q.status = String(req.query.status); if (req.query.campaignId) q.campaignId = String(req.query.campaignId) === "none" ? null : String(req.query.campaignId); res.json(await M.ContentIdea.find(q).sort({ date: 1 }).limit(300).lean()); }));
// SRS 7.3 trending topics: counted from the shop's own messages, its products, the coming occasions and public searches
marketing.get("/trends", handle(async (req, res) => res.json(await require("../services/trends").trends(req.org, { withPublic: req.query.public !== "0" }))));
// a trend becomes an idea of the content plan (the person still writes and approves the post)
marketing.post("/trends/idea", handle(async (req, res) => { const topic = String(req.body.topic || "").trim().slice(0, 200); if (!topic) throw fail(400, "Choose a topic"); res.json(await M.ContentIdea.create({ organizationId: req.org, date: req.body.date ? new Date(req.body.date) : new Date(Date.now() + 86400e3), topic, hook: String(req.body.hook || ""), message: "", cta: "", funnel: "awareness", format: "image", pillar: "", direction: `Trend: ${String(req.body.why || "").slice(0, 200)}`, campaignId: null })); }));
marketing.post("/plan", handle(async (req, res) => { need(req, "ai.use"); if (req.body.campaignId && !(await M.Campaign.exists({ _id: String(req.body.campaignId), organizationId: req.org }))) throw fail(400, "Campaign not found"); res.json(await studio.plan(req.org, req.body)); }));
// an idea may belong to a campaign of this shop (FR-MKT-PLN-03): grouped and filtered with the posts of the campaign
async function ideaFields(req) {
  const d = pick(req.body, ["date", "topic", "hook", "message", "cta", "funnel", "format", "pillar", "direction", "status", "campaignId"]);
  if ("campaignId" in d) { d.campaignId = d.campaignId ? String(d.campaignId) : null; if (d.campaignId && !(await M.Campaign.exists({ _id: d.campaignId, organizationId: req.org }))) throw fail(400, "Campaign not found"); }
  return d;
}
marketing.put("/ideas/:id", handle(async (req, res) => { const i = await M.ContentIdea.findOneAndUpdate(own(req, req.params.id), await ideaFields(req), { new: true }).lean(); if (!i) throw fail(404, "Idea not found"); res.json(i); }));
marketing.post("/ideas/:id/duplicate", handle(async (req, res) => { const i = await M.ContentIdea.findOne(own(req, req.params.id)).lean(); if (!i) throw fail(404, "Idea not found"); const { _id, createdAt, updatedAt, ...c } = i; res.json(await M.ContentIdea.create({ ...c, contentId: null, status: "idea" })); }));
marketing.post("/ideas/:id/draft", handle(async (req, res) => {
  const i = await M.ContentIdea.findOne(own(req, req.params.id));
  if (!i) throw fail(404, "Idea not found");
  const item = await M.ContentItem.create({ organizationId: req.org, title: i.topic, text: [i.hook, i.message, i.cta].filter(Boolean).join("\n\n"), format: i.format, brandId: i.brandId, briefId: i.briefId, campaignId: i.campaignId || null, ownerId: req.user.id });
  Object.assign(i, { contentId: item._id, status: "drafted" }); await i.save();
  res.json(item);
}));
marketing.delete("/ideas/:id", handle(async (req, res) => { await M.ContentIdea.deleteOne(own(req, req.params.id)); res.json({ ok: true }); }));
marketing.post("/generate", handle(async (req, res) => { need(req, "ai.use"); res.json(await studio.generate(req.org, req.body)); }));
marketing.get("/variants", handle(async (req, res) => res.json(await M.ContentVariant.find({ organizationId: req.org, ...(req.query.kind ? { kind: String(req.query.kind) } : {}) }).sort({ createdAt: -1 }).limit(100).lean())));
marketing.post("/variants/:id/review", handle(async (req, res) => { need(req, "content.approve"); res.json(await M.ContentVariant.findOneAndUpdate(own(req, req.params.id), { needsReview: false, reviewedBy: req.user.name }, { new: true }).lean()); }));
// A text becomes a post draft. Texts with claims have to be reviewed first (FR-MKT-GEN-06).
marketing.post("/variants/:id/draft", handle(async (req, res) => {
  const v = await M.ContentVariant.findOne(own(req, req.params.id));
  if (!v) throw fail(404, "Not found");
  if (v.needsReview && !v.reviewedBy) throw fail(409, `A person has to review this text first: ${v.flags.map((f) => f.check).join(", ")}`, "NEEDS_REVIEW");
  const t = v.text;
  const item = await M.ContentItem.create({ organizationId: req.org, title: t.headline || t.hook || "Draft", text: t.caption || t.text || t.description || [t.hook, ...(t.scenes || []).map((s) => s.voiceOver)].filter(Boolean).join("\n"), hashtags: (t.hashtags || []).map((h) => (h.startsWith("#") ? h : `#${h}`)), firstComment: t.firstComment || "", briefId: v.briefId, ownerId: req.user.id });
  v.contentId = item._id; await v.save();
  res.json(item);
}));

/* ---------- /api/creative ---------- */
const creativeRoutes = express.Router();
creativeRoutes.get("/presets", handle(async (req, res) => { await creative.ensure(req.org); res.json({ presets: await creative.presetsOf(req.org), formats: Object.keys(creative.FORMATS), templates: await M.CreativeTemplate.find({ organizationId: req.org }).lean(), limits: creative.LIMITS }); }));
creativeRoutes.get("/assets", handle(async (req, res) => {
  const q = { organizationId: req.org, archived: req.query.archived === "1" };
  for (const k of ["brandId", "campaignId", "productId", "platform", "approval", "kind"]) if (req.query[k]) q[k] = String(req.query[k]);
  if (req.query.q) { const re = new RegExp(escapeRegex(req.query.q), "i"); q.$or = [{ name: re }, { tags: re }]; }
  res.json((await M.CreativeAsset.find(q).sort({ createdAt: -1 }).limit(200).lean()).map((a) => ({ ...a, problems: creative.publishProblems(a) })));
}));
creativeRoutes.post("/assets", upload, handle(async (req, res) => {
  if (!req.file) throw fail(400, "Choose a file");
  const b = req.body;
  res.json(await creative.store(req.org, req.file.buffer, req.file.mimetype, { name: b.name || req.file.originalname, brandId: b.brandId || null, campaignId: b.campaignId || null, productId: b.productId || null, platform: b.platform || "", tags: String(b.tags || "").split(",").map((t) => t.trim()).filter(Boolean), rights: { licence: b.licence || "", owner: b.owner || "", consent: b.consent || "", expiresAt: b.expiresAt ? new Date(b.expiresAt) : null }, ...(b.parentId ? { parentId: b.parentId, version: 1 + (await M.CreativeAsset.countDocuments({ organizationId: req.org, $or: [{ _id: b.parentId }, { parentId: b.parentId }] })) } : {}) }, req.user));
}));
creativeRoutes.put("/assets/:id", handle(async (req, res) => {
  const a = await M.CreativeAsset.findOne(own(req, req.params.id));
  if (!a) throw fail(404, "File not found");
  Object.assign(a, pick(req.body, ["name", "tags", "brandId", "campaignId", "productId", "platform", "archived", "prohibited"]));
  if (req.body.rights) { a.rights = { ...a.rights, ...pick(req.body.rights, ["licence", "owner", "consent", "expiresAt"]) }; a.approval = "pending"; a.markModified("rights"); }
  await a.save();
  res.json(a);
}));
creativeRoutes.post("/assets/:id/approval", handle(async (req, res) => {
  const a = await M.CreativeAsset.findOne(own(req, req.params.id));
  if (!a) throw fail(404, "File not found");
  if (req.body.approve && !a.rights?.licence) throw fail(400, "Write the licence (e.g. own photo) first");
  Object.assign(a, { approval: req.body.approve ? "approved" : "rejected", approvedBy: req.user.name });
  await a.save();
  await audit(req.org, `asset.${a.approval}`, { entity: "CreativeAsset", entityId: a._id, summary: a.name, actor: req.user });
  res.json(a);
}));
// All versions of one file, newest first (a resized copy is a version too)
creativeRoutes.get("/assets/:id/versions", handle(async (req, res) => {
  let root = await M.CreativeAsset.findOne(own(req, req.params.id)).lean();
  if (!root) throw fail(404, "File not found");
  for (let i = 0; i < 20 && root.parentId; i++) { const up = await M.CreativeAsset.findOne(own(req, root.parentId)).lean(); if (!up) break; root = up; }
  const out = [root];
  for (let level = [root._id], i = 0; level.length && i < 20; i++) { const kids = await M.CreativeAsset.find({ organizationId: req.org, parentId: { $in: level } }).lean(); out.push(...kids); level = kids.map((k) => k._id); }
  res.json(out.sort((a, b) => b.version - a.version || new Date(b.createdAt) - new Date(a.createdAt)));
}));
creativeRoutes.post("/assets/:id/resize", handle(async (req, res) => res.json(await creative.resize(req.org, req.params.id, req.body, req.user))));
creativeRoutes.get("/assets/:id/file", handle(async (req, res) => { const a = await M.CreativeAsset.findOne(own(req, req.params.id)).lean(); if (!a) throw fail(404, "File not found"); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Cache-Control", "private, max-age=3600"); res.type(a.mimeType).send(await storage.get(a.file)); }));
creativeRoutes.post("/make", handle(async (req, res) => res.json(await creative.make(req.org, req.body, req.user))));
creativeRoutes.get("/variants", handle(async (req, res) => res.json(await M.CreativeVariant.find({ organizationId: req.org, ...(["pending", "approved", "rejected"].includes(req.query.approval) ? { approval: req.query.approval } : {}), ...(req.query.campaignId ? { campaignId: String(req.query.campaignId) } : {}) }).sort({ createdAt: -1 }).limit(200).lean())));
creativeRoutes.post("/variants/:id/decide", handle(async (req, res) => { need(req, "media.approve"); const v = await studio.decideVariant(req.org, req.params.id, { approve: req.body.approve === true, note: req.body.note }, req.user); await audit(req.org, `variant.${v.approval}`, { entity: "CreativeVariant", entityId: v._id, summary: `${v.group} ${v.label}`, actor: req.user }); res.json(v); }));
creativeRoutes.post("/variants/generate", handle(async (req, res) => { need(req, "ai.use"); res.json(await studio.adVariants(req.org, req.body, req.user)); }));
crud(creativeRoutes, "/sizes", M.CreativePreset, { fields: ["key", "name", "width", "height", "safeTop", "safeBottom", "format", "active"], required: ["key", "name"], before: (d) => creative.checkPreset(d) });
crud(creativeRoutes, "/templates", M.CreativeTemplate, { fields: ["key", "name", "svg", "slots"], required: ["key", "name", "svg"], before: (d) => d.svg && creative.checkTemplate(d.svg) });

/* ---------- /api/ads ---------- */
const adsRoutes = express.Router();
const inPlan = (name) => handle(async (req, res, next) => { await feature(req, name); next(); });
adsRoutes.use(inPlan("ads"));
adsRoutes.get("/options", (req, res) => res.json({ editable: ads.EDITABLE, previews: Object.keys(meta.PREVIEW), formats: ["image", "video", "carousel"], objectives: ads.OBJECTIVES, goals: ads.GOALS, placements: ads.PLACEMENTS, ctas: ads.CTAS, special: ads.SPECIAL }));
// ad accounts with Meta's status in words, the owning Business Portfolio and the person's role on each (FR-MKT-ACC-05)
adsRoutes.get("/accounts", handle(async (req, res) => res.json(await ads.accountsView(req.org, req.assetIds))));
adsRoutes.get("/permissions", handle(async (req, res) => res.json(await ads.permissions(req.org))));
adsRoutes.post("/accounts/refresh", handle(async (req, res) => { need(req, "accounts.edit"); res.json(await ads.refreshAccounts(req.org)); }));
adsRoutes.put("/accounts/:id", handle(async (req, res) => { need(req, "accounts.edit"); res.json(await M.AdAccount.findOneAndUpdate(own(req, req.params.id), { selected: !!req.body.selected }, { new: true }).lean()); }));
adsRoutes.get("/accounts/:id/history", handle(async (req, res) => { needAsset(req, req.params.id); res.json(await M.AdAccountSnapshot.find({ organizationId: req.org, adAccountId: req.params.id }).sort({ day: -1 }).limit(120).lean()); }));
const acct = async (req, id) => { needAsset(req, id); const a = await ads.accountOf(req.org, id); return { a, token: await ads.tokenFor(req.org, a) }; };
adsRoutes.get("/search", handle(async (req, res) => { const { token } = await acct(req, String(req.query.adAccountId || "")); res.json(await meta.search(token, String(req.query.kind || ""), req.query.q)); }));
adsRoutes.post("/estimate", handle(async (req, res) => { const { a, token } = await acct(req, String(req.body.adAccountId || "")); res.json(await meta.estimate(req.org, a, token, ads.cleanAudience(req.body.audience || {}))); }));
adsRoutes.get("/businesses", handle(async (req, res) => { const [rows, accounts, pages] = await Promise.all([M.BusinessPortfolio.find({ organizationId: req.org }).lean(), M.AdAccount.find({ organizationId: req.org }).select("name accountId businessId state selected").lean(), M.SocialAccount.find({ organizationId: req.org }).select("accountName platform businessId").lean()]); res.json(rows.map((b) => ({ ...b, adAccounts: accounts.filter((a) => a.businessId === b.businessId), pages: pages.filter((p) => p.businessId === b.businessId) }))); }));
adsRoutes.get("/attribution", handle(async (req, res) => res.json(await meta.attribution(req.org))));
adsRoutes.put("/attribution", handle(async (req, res) => { need(req, "ads.approve"); const r = await meta.saveAttribution(req.org, req.body, req.user); await audit(req.org, "ads.attribution", { entity: "AttributionConfig", entityId: r._id, actor: req.user, after: r }); res.json(r); }));
adsRoutes.get("/ads/:id/preview", handle(async (req, res) => { const c = await campOf(req, M.Ad, req.params.id); const ad = await M.Ad.findOne(own(req, req.params.id)).lean(); res.json(await meta.preview(req.org, ad, await M.AdAccount.findOne({ _id: c.adAccountId, organizationId: req.org }).lean(), ads.tokenFor, String(req.query.format || ""))); }));
adsRoutes.post("/accounts/:id/pixels", handle(async (req, res) => { need(req, "accounts.edit"); const { a, token } = await acct(req, req.params.id); res.json({ found: await meta.discoverPixels(req.org, a, token) }); }));
adsRoutes.post("/pixels/:id/diagnose", handle(async (req, res) => { const p = await M.PixelAsset.findOne(own(req, req.params.id)).select("+capiToken").lean(); if (!p) throw fail(404, "Pixel not found"); const a = p.adAccountId && (await M.AdAccount.findOne({ organizationId: req.org, $or: [{ _id: p.adAccountId }, { accountId: p.adAccountId }] }).lean()); const token = a ? await ads.tokenFor(req.org, a).catch(() => null) : null; res.json(await meta.diagnosePixel(req.org, p, token)); }));
adsRoutes.post("/accounts/:id/sync", handle(async (req, res) => { needAsset(req, req.params.id); await ads.syncInsights(req.org, req.params.id, req.body); res.json({ ok: true }); }));
adsRoutes.get("/campaigns", handle(async (req, res) => {
  const q = { organizationId: req.org, ...(req.query.status ? { status: String(req.query.status) } : {}), ...(req.query.adAccountId ? { adAccountId: String(req.query.adAccountId) } : req.assetIds?.length ? { adAccountId: { $in: req.assetIds } } : {}) };
  const rows = await M.Campaign.find(q).sort({ updatedAt: -1 }).limit(300).lean();
  const nums = await metrics.paid(req.org, { ...range(req.query), groupBy: "campaignId" });
  res.json(rows.map((c) => ({ ...c, objectiveName: ads.OBJECTIVES[c.objective] || c.objective, plannedSpend: ads.plannedSpend(c), numbers: nums.find((n) => n.key === c._id) || null })));
}));
const camp = async (req, id) => { const c = await M.Campaign.findOne(own(req, id)).lean(); if (!c) throw fail(404, "Campaign not found"); needAsset(req, c.adAccountId); return c; };
adsRoutes.get("/campaigns/:id", handle(async (req, res) => { await camp(req, req.params.id); res.json(await ads.tree(req.org, req.params.id)); }));
adsRoutes.post("/campaigns", handle(async (req, res) => { needAsset(req, req.body.adAccountId); res.json(await ads.saveCampaign(req.org, null, req.body, req.user)); }));
adsRoutes.put("/campaigns/:id", handle(async (req, res) => { await camp(req, req.params.id); res.json(await ads.saveCampaign(req.org, req.params.id, req.body, req.user)); }));
adsRoutes.post("/campaigns/:id/duplicate", handle(async (req, res) => {
  const t = await (async () => { await camp(req, req.params.id); return ads.tree(req.org, req.params.id); })();
  const strip = ({ _id, createdAt, updatedAt, metaId, creativeMetaId, ...x }) => ({ ...x, status: "draft", feedback: "" });
  const c = await M.Campaign.create({ ...pick(strip(t), Object.keys(M.Campaign.schema.paths)), name: `${t.name} (copy)`, organizationId: req.org, source: "local", effectiveStatus: "" });
  for (const s of t.adSets) { const set = await M.AdSet.create({ ...pick(strip(s), Object.keys(M.AdSet.schema.paths)), campaignId: c._id }); for (const a of s.ads) await M.Ad.create({ ...pick(strip(a), Object.keys(M.Ad.schema.paths)), campaignId: c._id, adSetId: set._id }); }
  res.json(c);
}));
adsRoutes.post("/adsets", handle(async (req, res) => { await camp(req, req.body.campaignId); res.json(await ads.saveAdSet(req.org, null, req.body)); }));
// the thing that is changed decides about the rights, not what the request says
const campOf = async (req, model, id) => { const x = await model.findOne(own(req, id)).lean(); if (!x) throw fail(404, "Not found"); return camp(req, x.campaignId); };
adsRoutes.put("/adsets/:id", handle(async (req, res) => { await campOf(req, M.AdSet, req.params.id); await camp(req, req.body.campaignId); res.json(await ads.saveAdSet(req.org, req.params.id, req.body)); }));
adsRoutes.post("/ads", handle(async (req, res) => { needAsset(req, req.body.pageId); res.json(await ads.saveAd(req.org, null, req.body)); }));
adsRoutes.put("/ads/:id", handle(async (req, res) => { await campOf(req, M.Ad, req.params.id); res.json(await ads.saveAd(req.org, req.params.id, req.body)); }));
adsRoutes.delete("/drafts/:kind/:id", handle(async (req, res) => { const m = { campaign: M.Campaign, adset: M.AdSet, ad: M.Ad }[req.params.kind]; if (!m) throw fail(404, "Not found"); await (req.params.kind === "campaign" ? camp(req, req.params.id) : campOf(req, m, req.params.id)); const r = await m.deleteOne({ ...own(req, req.params.id), metaId: null }); if (!r.deletedCount) throw fail(400, "Only drafts can be deleted here"); if (req.params.kind === "campaign") { await M.AdSet.deleteMany({ organizationId: req.org, campaignId: req.params.id }); await M.Ad.deleteMany({ organizationId: req.org, campaignId: req.params.id }); } res.json({ ok: true }); }));
adsRoutes.post("/campaigns/:id/submit", handle(async (req, res) => { await camp(req, req.params.id); res.json(await ads.submit(req.org, req.params.id, req.user)); }));
adsRoutes.post("/campaigns/:id/activate", handle(async (req, res) => { await camp(req, req.params.id); res.json(await ads.requestActivation(req.org, req.params.id, req.user)); }));
adsRoutes.post("/campaigns/:id/pause", handle(async (req, res) => { await camp(req, req.params.id); if (!req.body.confirm) throw fail(409, "Confirm that you want to pause this campaign", "CONFIRM"); res.json(await ads.setStatus(req.org, req.params.id, "PAUSED", req.user.name)); }));
adsRoutes.post("/campaigns/:id/delete", handle(async (req, res) => { await camp(req, req.params.id); need(req, "ads.approve"); if (req.body.confirm !== "DELETE") throw fail(409, "Type DELETE to confirm", "CONFIRM"); res.json(await ads.setStatus(req.org, req.params.id, "DELETED", req.user.name)); }));
adsRoutes.post("/changes", handle(async (req, res) => { await (req.body.entity === "AdSet" ? campOf(req, M.AdSet, req.body.entityId) : req.body.entity === "Ad" ? campOf(req, M.Ad, req.body.entityId) : camp(req, req.body.entityId)); res.json(await ads.proposeChange(req.org, req.body, req.user)); }));
adsRoutes.post("/changes/:id/rollback", handle(async (req, res) => { need(req, "ads.approve"); await ads.rollback(req.org, req.params.id, req.user.name); res.json({ ok: true }); }));
adsRoutes.get("/recommendations", handle(async (req, res) => res.json(await M.Recommendation.find({ organizationId: req.org, ...(req.query.all ? {} : { status: "open" }) }).sort({ createdAt: -1 }).limit(100).lean())));
adsRoutes.post("/recommendations/detect", handle(async (req, res) => res.json(await ads.detect(req.org, { days: Number(req.body.days) || 14, targetCpl: Number(req.body.targetCpl) || 0 }))));
adsRoutes.post("/recommendations/:id/:action", handle(async (req, res) => {
  const r = await M.Recommendation.findOne(own(req, req.params.id));
  if (!r) throw fail(404, "Not found");
  if (req.params.action === "dismiss") { r.status = "dismissed"; await r.save(); return res.json(r); }
  if (!r.proposed) throw fail(400, "There is nothing to apply: this is advice");
  const c = await camp(req, r.entityId);
  const set = r.proposed.budgetDelta ? await M.AdSet.findOne({ organizationId: req.org, campaignId: c._id, metaId: { $ne: null }, budget: { $gt: 0 } }).lean() : null;
  if (r.proposed.budgetDelta && !set) throw fail(400, "The budget of this campaign is not on an ad set: change it in Meta Ads Manager");
  const after = set ? { budget: ads.newBudget(set.budget, r.proposed.budgetDelta) } : { status: r.proposed.status };
  const a = await approvals.request(req.org, { kind: "recommendation", refId: c._id, title: r.title, summary: r.risk, before: { status: c.status, ...(set ? { budget: set.budget, ref: `AdSet:${set._id}` } : {}) }, after, amount: after.budget || 0, needs: "ads.approve", by: req.user });
  Object.assign(r, { status: "in_review", approvalId: a._id }); await r.save();
  res.json(r);
}));
adsRoutes.get("/audiences", handle(async (req, res) => res.json(await M.AudienceReference.find({ organizationId: req.org }).lean())));
adsRoutes.post("/audiences", handle(async (req, res) => { need(req, "ads.approve"); res.json(await ads.createAudience(req.org, req.body, req.user)); }));
adsRoutes.get("/pixels", handle(async (req, res) => res.json({ pixels: await M.PixelAsset.find({ organizationId: req.org }).lean(), events: await M.ConversionEvent.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(50).lean(), guide: ["Add the pixel id of your dataset (Events Manager)", "Paste a Conversions API token to send purchases from the server", "Purchases are sent once per order, only for customers with consent, with hashed data"] })));
adsRoutes.post("/pixels", handle(async (req, res) => { need(req, "accounts.edit"); if (!/^\d{6,}$/.test(String(req.body.pixelId || ""))) throw fail(400, "Write the pixel / dataset id"); const p = await M.PixelAsset.findOneAndUpdate({ organizationId: req.org, pixelId: String(req.body.pixelId) }, { name: req.body.name || "", adAccountId: req.body.adAccountId || "", enabled: req.body.enabled !== false, ...(req.body.token ? { capiToken: encrypt(req.body.token) } : {}) }, { upsert: true, new: true }).lean(); res.json({ ...p, capiToken: undefined }); }));
adsRoutes.post("/utm", (req, res) => { try { const u = new URL(req.body.url); for (const [k, v] of new URLSearchParams(ads.utm({ name: req.body.campaign, utm: req.body }, { variantLabel: req.body.content }))) if (v) u.searchParams.set(k, v); res.json({ url: u.href }); } catch { res.status(400).json({ error: "The address is not valid" }); } });

/* ---------- /api/budget ---------- */
const budget = express.Router();
crud(budget, "/plans", M.BudgetPlan, { fields: ["name", "scope", "scopeId", "period", "amount", "thresholds", "emergencyPause", "active"], required: ["name"], before: (d) => { if (d.amount !== undefined && !(Number(d.amount) > 0)) throw fail(400, "Write the budget"); if (d.thresholds) d.thresholds = [].concat(d.thresholds).map(Number).filter((n) => n > 0 && n <= 200).sort((a, b) => a - b); } });
budget.get("/", handle(async (req, res) => { const plans = await M.BudgetPlan.find({ organizationId: req.org }).lean(); const p = range(req.query); res.json({ plans: await Promise.all(plans.map(async (x) => ({ ...x, now: await ads.pacing(req.org, x) }))), days: await metrics.paid(req.org, { ...p, groupBy: "day" }), byCampaign: await metrics.paid(req.org, { ...p, groupBy: "campaignId" }), byAccount: await metrics.paid(req.org, { ...p, groupBy: "adAccountId" }) }); }));
budget.post("/check", handle(async (req, res) => res.json(await ads.checkBudgets(req.org))));

/* ---------- /api/experiments ---------- */
const exp = express.Router();
exp.use(inPlan("experiments"));
crud(exp, "/", M.Experiment, { fields: ["name", "hypothesis", "objective", "kind", "metric", "splitMethod", "variants", "minSample", "startAt", "endAt", "native", "learnings"], required: ["name"], before: (d, req, old) => { if (old?.status === "finished" && !("learnings" in d)) throw fail(400, "Finished experiments can't change"); if (d.metric && !experiments.METRIC[d.metric]) throw fail(400, "Unknown metric"); if (d.learnings && old && !old.result) throw fail(400, "Evaluate it first"); if ("learnings" in d) need(req, "content.approve"); } });
exp.post("/:id/start", handle(async (req, res) => { const e = await M.Experiment.findOne(own(req, req.params.id)).lean(); if (e?.native) need(req, "ads.approve"); res.json(await experiments.start(req.org, req.params.id)); }));
exp.get("/:id/warnings", handle(async (req, res) => { const e = await M.Experiment.findOne(own(req, req.params.id)).lean(); if (!e) throw fail(404, "Experiment not found"); res.json(await experiments.warnings(req.org, e)); }));
exp.post("/:id/evaluate", handle(async (req, res) => res.json(await experiments.evaluate(req.org, req.params.id))));

/* ---------- /api/analytics ---------- */
const analytics = express.Router();
// Brand, Page, Instagram, ad account, campaign, pillar and post (FR-MKT-ANL-04) -> what the numbers are taken from.
// f = paid numbers, o = organic numbers
async function analyticsFilter(req) {
  const q = req.query, f = {}, o = {}, applied = {};
  for (const k of ["brandId", "accountId", "adAccountId", "campaignId", "pillarId", "contentId", "creativeId"]) if (q[k]) applied[k] = String(q[k]);
  if (applied.adAccountId) { needAsset(req, applied.adAccountId); f.adAccountId = applied.adAccountId; }
  if (applied.campaignId) f.campaignId = applied.campaignId;
  else if (applied.brandId) f.campaignIds = await M.Campaign.distinct("_id", { organizationId: req.org, brandId: applied.brandId });
  if (applied.accountId) { needAsset(req, applied.accountId); const a = await M.SocialAccount.findOne({ organizationId: req.org, $or: [{ _id: applied.accountId }, { accountId: applied.accountId }] }).select("accountId").lean(); o.accountId = a?.accountId || applied.accountId; }
  const posts = {};
  // one creative: the ads and the posts that use this file of the Creative Library
  if (applied.creativeId) {
    const ads = await M.Ad.find({ organizationId: req.org, assetId: applied.creativeId }).select("metaId").lean();
    f.adIds = ads.flatMap((a) => [a._id, a.metaId].filter(Boolean));
    posts.assetIds = applied.creativeId;
  }
  if (applied.contentId) posts._id = applied.contentId;
  if (applied.pillarId) posts.pillarId = applied.pillarId;
  if (applied.brandId) posts.brandId = applied.brandId;
  if (applied.campaignId) posts.campaignId = applied.campaignId;
  if (Object.keys(posts).length) o.objectIds = await M.ContentItem.distinct("targets.postId", { organizationId: req.org, ...posts, "targets.postId": { $ne: null } });
  // a post or a pillar has no paid numbers of its own unless it belongs to a campaign
  if ((applied.contentId || applied.pillarId) && !f.campaignId) { const ids = await M.ContentItem.distinct("campaignId", { organizationId: req.org, ...posts, campaignId: { $ne: null } }); f.campaignIds = f.campaignIds ? f.campaignIds.filter((x) => ids.includes(x)) : ids; }
  return { f, o, applied };
}
analytics.get("/filters", handle(async (req, res) => {
  const own = { organizationId: req.org };
  const used = [...(await M.Ad.distinct("assetId", { ...own, assetId: { $ne: null } })), ...(await M.ContentItem.distinct("assetIds", { ...own, "targets.postId": { $ne: null } }))];
  const [creatives, brands, accounts, adAccounts, campaigns, pillars, posts] = await Promise.all([M.CreativeAsset.find({ ...own, _id: { $in: used } }).select("name").sort({ updatedAt: -1 }).limit(150).lean(), M.Brand.find(own).select("name").lean(), M.SocialAccount.find({ ...own, platform: { $in: ["Facebook", "Instagram"] } }).select("accountName platform").lean(), M.AdAccount.find(own).select("name").lean(), M.Campaign.find({ ...own, status: { $ne: "deleted" } }).select("name").sort({ updatedAt: -1 }).limit(150).lean(), M.ContentPillar.find(own).select("name").lean(), M.ContentItem.find({ ...own, "targets.postId": { $ne: null } }).select("title text publishedAt").sort({ publishedAt: -1 }).limit(100).lean()]);
  const mine = (list) => list.filter((x) => !req.assetIds?.length || req.assetIds.includes(x._id));
  res.json({ creatives, brands, pages: mine(accounts).filter((a) => a.platform === "Facebook"), instagram: mine(accounts).filter((a) => a.platform === "Instagram"), adAccounts: mine(adAccounts), campaigns, pillars, posts: posts.map((x) => ({ _id: x._id, name: x.title || x.text.slice(0, 50) })) });
}));
analytics.get("/", handle(async (req, res) => {
  const p = range(req.query), { f, o, applied } = await analyticsFilter(req);
  const [paid, paidDays, campaigns, creatives, organic, organicDays, sales, customers, profit, attributed, definitions] = await Promise.all([metrics.compare(metrics.paid, req.org, { ...p, ...f }), metrics.paid(req.org, { ...p, ...f, groupBy: "day" }), metrics.paid(req.org, { ...p, ...f, groupBy: "campaignId" }), metrics.paid(req.org, { ...p, ...f, groupBy: "adId" }), metrics.organic(req.org, { ...p, ...o }), metrics.organic(req.org, { ...p, ...o, groupBy: "day" }), metrics.compare(metrics.sales, req.org, p), metrics.customers(req.org, p), metrics.profitability(req.org, p), metrics.attributed(req.org, p), M.MetricDefinition.find().lean()]);
  const names = new Map((await M.Campaign.find({ organizationId: req.org }).select("name").lean()).map((c) => [c._id, c.name]));
  const byCreative = await metrics.byCreative(req.org, p, { f, o });
  const flat = { ...(paid.now[0] || {}), revenue: sales.now.revenue, orders: sales.now.orders, leads: customers.leads };
  res.json({ period: p, filter: applied, paid: { now: paid.now[0] || null, before: paid.before[0] || null, days: paidDays, campaigns: campaigns.map((c) => ({ ...c, name: names.get(c.key) || c.key })), creatives: creatives.slice(0, 20), byCreative: byCreative.slice(0, 50) }, organic: { now: organic[0] || null, days: organicDays }, sales, customers, profit, crmAttributed: attributed, targets: await metrics.targets(req.org, flat), anomalies: [...metrics.anomalies(paidDays, ["spend", "clicks", "leads"]), ...metrics.anomalies(sales.now.days, ["orders", "revenue"])], definitions, labels: { paid: "Reported by Meta, in its attribution window", crm: "From your own orders and leads", freshness: paid.now[0]?.syncedAt || null } });
}));
analytics.get("/reports", handle(async (req, res) => res.json(await M.Report.find({ organizationId: req.org }).select("-data").sort({ createdAt: -1 }).limit(60).lean())));
analytics.post("/reports", handle(async (req, res) => res.json(await reports.create(req.org, req.body, req.user))));
analytics.get("/reports/:id", handle(async (req, res) => { const r = await M.Report.findOne(own(req, req.params.id)).lean(); if (!r) throw fail(404, "Report not found"); res.json(r); }));
analytics.get("/reports/:id/export", handle(async (req, res) => { const x = await reports.exportReport(req.org, req.params.id, String(req.query.format || "pdf")); await audit(req.org, "report.exported", { entity: "Report", entityId: req.params.id, actor: req.user, summary: x.name }); res.setHeader("Content-Type", x.type); res.setHeader("Content-Disposition", `attachment; filename="${x.name}"`); res.send(x.body); }));
crud(analytics, "/schedules", M.ReportSchedule, { fields: ["name", "cadence", "kind", "recipients", "active"], required: ["name"], before: (d) => { if (d.recipients?.some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) throw fail(400, "Write valid email addresses"); } });
crud(analytics, "/targets", M.KpiTarget, { fields: ["metric", "target", "direction", "period"], required: ["metric"] });

/* ---------- /api/competitors ---------- */
const comp = express.Router();
comp.use(inPlan("competitors"));
crud(comp, "/", M.Competitor, { fields: ["name", "urls", "notes", "active"], required: ["name"], before: (d) => { if (d.urls?.some((u) => !/^https?:\/\//.test(u))) throw fail(400, "Write public addresses like https://…"); } });
comp.post("/:id/capture", handle(async (req, res) => res.json(await reports.capture(req.org, req.params.id))));
comp.get("/:id/captures", handle(async (req, res) => res.json(await M.CompetitorCapture.find({ organizationId: req.org, competitorId: req.params.id }).sort({ capturedAt: -1 }).limit(50).lean())));
comp.post("/:id/summary", handle(async (req, res) => res.json(await reports.competitorSummary(req.org, req.params.id))));

/* ---------- added to /api/accounts ---------- */
const health = express.Router();
health.get("/health", handle(async (req, res) => res.json({ ...(await social.health(req.org)), matrix: await M.CapabilityMatrix.find().lean() })));
health.post("/health/check", handle(async (req, res) => res.json(await social.checkAll(req.org))));
health.post("/whatsapp", handle(async (req, res) => { await social.connectWhatsApp(req.org, req.body, req.user); res.json({ ok: true }); }));
health.delete("/whatsapp/:id", handle(async (req, res) => { await M.WhatsAppNumber.deleteOne(own(req, req.params.id)); await audit(req.org, "whatsapp.disconnected", { entityId: req.params.id, actor: req.user }); res.json({ ok: true }); }));
health.post("/organic/sync", handle(async (req, res) => { await social.syncOrganic(req.org); res.json({ ok: true }); }));

module.exports = { brand, marketing, creativeRoutes, adsRoutes, budget, exp, analytics, comp, health };
