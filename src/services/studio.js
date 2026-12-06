// Content engine (SRS 7.3, 7.4): plans, captions, ad copy, scripts, rewrites. The model gets only approved facts
// (brand, products, approved offers), and every text is checked by code before anyone sees it.
const { Brand, Persona, ContentPillar, Offer, ContentBrief, ContentIdea, ContentVariant, ContentItem, StrategyDoc, HashtagSet, CopyTemplate, CreativeVariant, CreativeAsset, Product, Organization } = require("../models");
const { fail } = require("../lib/errors");
const { priceOf, fullPriceOf } = require("./stock");
const { activeOffer, offerLabel } = require("../lib/offer");
const gateway = require("../ai/gateway");
const V = require("../ai/validate");
const taxonomy = require("./taxonomy");
const time = require("../lib/time");

const FORMATS = { Facebook: ["text", "image", "carousel", "reel"], Instagram: ["image", "carousel", "reel"] }; // only what the API can publish
const SENSITIVE = /(religio|muslim|hindu|christian|ধর্ম|হিন্দু|মুসলিম|politic|রাজনী|caste|ethnic|race\b|sexual|gay|lesbian|disab|প্রতিবন্ধী|pregnan|গর্ভবতী|illness|diabet|রোগী|criminal|union member)/i;

async function brandOf(org, brandId) {
  return (brandId && (await Brand.findOne({ _id: brandId, organizationId: org }).lean())) || (await Brand.findOne({ organizationId: org, isDefault: true }).lean()) || (await Brand.findOne({ organizationId: org }).lean())
    || { name: (await Organization.findById(org).select("name").lean())?.name || "our shop", voice: { tone: "friendly", language: "bn", forbidden: [] }, prohibitedClaims: [] };
}
const liveOffers = (org) => { const now = new Date(); return Offer.find({ organizationId: org, status: "approved", $and: [{ $or: [{ startsAt: null }, { startsAt: { $lte: now } }] }, { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] }] }).lean(); };

// Everything the writer may say, and the list of amounts and claims that are allowed
async function facts(org, { brandId, productIds = [], offerId }) {
  const [brand, products, offers, form] = await Promise.all([brandOf(org, brandId), productIds.length ? Product.find({ organizationId: org, _id: { $in: productIds }, archived: { $ne: true } }).lean() : [], liveOffers(org), taxonomy.formFields(org)]);
  const offer = offerId ? offers.find((o) => o._id === offerId) : null;
  if (offerId && !offer) throw fail(400, "This offer is not approved or not running now");
  const sources = [], amounts = [], lines = [];
  for (const p of products) {
    const prices = [...new Set(p.variants.map((v) => priceOf(p, v)))].sort((a, b) => a - b);
    const full = [...new Set(p.variants.map((v) => fullPriceOf(p, v)))];
    const o = activeOffer(p);
    amounts.push(...prices, ...full, ...(o ? [o.value] : []));
    lines.push(`PRODUCT ${p.name}${p.nameBn ? ` / ${p.nameBn}` : ""}: price ${prices.map((x) => `৳${x}`).join(", ")}${o ? ` (offer ${offerLabel(o)}, normal ৳${full.join(", ৳")})` : ""}. ${[...taxonomy.aiFacts(form.fields, p.attributes), ...(p.info || []).map((i) => `${i.label}: ${i.value}`), p.description].filter(Boolean).join("; ").slice(0, 700)}`);
    sources.push(`product:${p._id}`);
  }
  if (offer) { lines.push(`OFFER ${offer.name}: ${offer.details}. Terms: ${offer.terms}. Valid ${offer.startsAt ? offer.startsAt.toISOString().slice(0, 10) : "now"} to ${offer.endsAt ? offer.endsAt.toISOString().slice(0, 10) : "further notice"}. Link: ${offer.landingUrl}`); amounts.push(...V.amountsIn(offer.details + offer.terms), ...V.percentsIn(offer.details + offer.terms)); sources.push(`offer:${offer._id}`); }
  const v = brand.voice || {};
  const brandText = `BRAND ${brand.name}. ${brand.description || ""} ${brand.serviceArea ? `Service area: ${brand.serviceArea}.` : ""} ${brand.contact ? `Contact: ${brand.contact}.` : ""} ${brand.website || ""}\nVOICE: ${v.tone || "friendly"}; emojis: ${v.emoji || "some"}; CTA style: ${v.ctaStyle || "direct"}${v.vocabulary?.length ? `; preferred words: ${[].concat(v.vocabulary).join(", ")}` : ""}${v.forbidden?.length ? `; NEVER use: ${[].concat(v.forbidden).join(", ")}` : ""}`;
  if (brand._id) sources.push(`brand:${brand._id}`);
  return { brand, text: [brandText, ...lines].join("\n"), amounts, sources, products, offer, tags: [...products.map((p) => `product:${p._id}`), `brand:${brand._id || "default"}`] };
}

// Links, dates, spelling of brand, claims, assets: the same checks for AI text and typed text (7.1.2 step 5)
function checkText(text, { brand, allowedAmounts = [], factsText = "", link = "", offer = null, strictAmounts = true }) {
  const out = [];
  for (const c of V.claimsIn(text, { allowed: factsText, forbidden: brand?.voice?.forbidden, prohibited: brand?.prohibitedClaims })) out.push({ level: c.level, check: c.label, detail: c.text });
  if (strictAmounts) for (const n of V.ungrounded(text, allowedAmounts).slice(0, 5)) out.push({ level: "block", check: "amount is not in the approved facts", detail: String(n) });
  for (const u of String(text).match(/https?:\/\/[^\s)]+/gi) || []) { try { const x = new URL(u); if (x.protocol !== "https:") out.push({ level: "review", check: "link is not https", detail: u }); if (/bit\.ly|tinyurl|t\.co\//i.test(x.hostname)) out.push({ level: "review", check: "short link", detail: u }); } catch { out.push({ level: "block", check: "broken link", detail: u }); } }
  if (link) { try { new URL(link); } catch { out.push({ level: "block", check: "broken link", detail: link }); } }
  if (offer?.endsAt && new Date(offer.endsAt) < new Date()) out.push({ level: "block", check: "offer is over", detail: offer.name });
  if (/(.)\1{5,}/u.test(text)) out.push({ level: "review", check: "repeated letters", detail: "" });
  if ((String(text).match(/#/g) || []).length > 30) out.push({ level: "block", check: "more than 30 hashtags", detail: "" });
  if (String(text).replace(/[^A-Z]/g, "").length > 40 && /[A-Z\s!]{30,}/.test(text)) out.push({ level: "review", check: "too many capital letters", detail: "" });
  return out;
}

/* ---------- generation ---------- */
const KINDS = { caption: "content.caption", ad: "content.ad", script: "content.script", product: "content.product", rewrite: "content.rewrite", translate: "content.translate" };

// The shop's own library: a template of this kind and language, for this platform and goal when it says so
async function libraryTemplate(org, kind, { platform, language, goal = "" }) {
  if (!["caption", "ad"].includes(kind)) return null;
  const rows = await CopyTemplate.find({ organizationId: org, kind, language, active: { $ne: false }, platform: { $in: ["", null, platform] }, goal: { $in: ["", null, goal] } }).sort({ uses: 1, updatedAt: -1 }).lean();
  return rows.sort((a, b) => (b.platform ? 1 : 0) + (b.goal ? 1 : 0) - (a.platform ? 1 : 0) - (a.goal ? 1 : 0))[0] || null;
}

// A template filled with facts: used when no model runs, and for hashtags / CTAs before any model is asked (FR-MKT-GEN-08)
async function templated(org, kind, f, { platform, language }) {
  const t = await libraryTemplate(org, kind, { platform, language }) || (await CopyTemplate.findOne({ organizationId: org, kind: kind === "ad" ? "ad" : "caption", language: { $in: [language, "bn"] }, active: { $ne: false } }).lean());
  const p = f.products[0];
  const price = p ? `৳${Math.min(...p.variants.map((v) => priceOf(p, v)))}` : "";
  const fill = (s) => s.replace(/\{product\}/g, p?.name || f.brand.name).replace(/\{price\}/g, price).replace(/\{brand\}/g, f.brand.name).replace(/\{offer\}/g, f.offer?.name || "").replace(/\{cta\}/g, "ইনবক্সে অর্ডার করুন");
  const body = fill(t?.text || (language === "en" ? "{product} is here{price_part}. Message {brand} to order." : "{product} এখন পাওয়া যাচ্ছে{price_part}। অর্ডার করতে {brand}-কে ইনবক্স করুন।").replace("{price_part}", price ? ` · ${price}` : ""));
  if (kind === "ad") return { variants: [{ label: "Template", primaryText: body, headline: (p?.name || f.brand.name).slice(0, 40), description: price, cta: "MESSAGE_PAGE" }], landingCopy: body, missing: [] };
  if (kind === "script") return { hook: p?.name || f.brand.name, scenes: [{ seconds: 3, shot: "Product close-up", onScreen: p?.name || "", voiceOver: body }, { seconds: 4, shot: "In use", onScreen: price, voiceOver: "" }], cta: "ইনবক্স করুন", missing: [] };
  if (kind === "product") return { description: body, bullets: taxonomy.aiFacts([], {}), missing: [] };
  if (["rewrite", "translate"].includes(kind)) throw fail(503, "The AI is not available right now. Nothing was charged.", "AI_DOWN");
  return { headline: p?.name || f.brand.name, caption: body, shortCopy: body.slice(0, 120), cta: "ইনবক্স করুন", hashtags: await hashtags(org), firstComment: "", missing: [], platform };
}
async function hashtags(org, pillar) {
  const s = (await HashtagSet.findOne({ organizationId: org, ...(pillar ? { pillar } : {}) }).sort({ updatedAt: -1 }).lean()) || (await HashtagSet.findOne({ organizationId: org }).lean());
  return s?.tags || [];
}

async function generate(org, input) {
  const kind = KINDS[input.kind] ? input.kind : "caption";
  const language = ["bn", "en", "banglish"].includes(input.language) ? input.language : "bn";
  const platform = input.platform || "Facebook";
  const f = await facts(org, input);
  const ask = kind === "rewrite" || kind === "translate"
    ? `Instruction: ${kind === "translate" ? `translate to ${language}` : `${input.instruction || "make it clearer"}; tone: ${input.tone || f.brand.voice?.tone}; length: ${input.length || "same"}`}\nLANGUAGE: ${language}\n${V.untrusted(input.text, "text")}`
    : `${f.text}\n\nTASK: ${kind} for ${platform}. LANGUAGE: ${language}. TONE: ${input.tone || f.brand.voice?.tone || "friendly"}. LENGTH: ${input.length || "medium"}.\nGOAL: ${input.goal || "sales"}. AUDIENCE: ${input.audience || "general"}. CTA: ${input.cta || "message to order"}.${input.topic ? `\nTOPIC: ${V.untrusted(input.topic, "topic")}` : ""}${platform === "Instagram" ? "\nInstagram: first line is the hook, no links in the text, up to 10 hashtags." : "\nFacebook: conversational, at most 4 hashtags."}`;
  if (kind === "rewrite" || kind === "translate") { if (String(input.text || "").trim().length < 3) throw fail(400, "Write the text first"); }
  // Libraries before the model (FR-MKT-GEN-08): a request without special wishes is answered from the shop's own template
  const plain = !input.topic && !input.instruction && !input.fresh && input.mode !== "ai" && f.products.length > 0;
  const own = plain ? await libraryTemplate(org, kind, { platform, language, goal: input.goal || "" }) : null;
  const setTags = ["caption"].includes(kind) ? await hashtags(org, input.pillar) : [];
  const allowed = [...f.amounts, ...V.amountsIn(input.text || ""), ...V.percentsIn(input.text || "")];
  const r = await gateway.run({
    org, task: KINDS[kind], user: ask, language: ["script"].includes(kind) ? "any" : language, brand: f.brand, factsText: f.text + (input.text || ""), grounding: allowed, fresh: !!input.fresh, cacheTags: f.tags,
    rule: own ? async () => { await CopyTemplate.updateOne({ _id: own._id, organizationId: org }, { $inc: { uses: 1 } }, { timestamps: false }); return templated(org, kind, f, { platform, language }); } : undefined,
    checkText: (d) => { const { missing, hashtags: _h, cta: _c, label: _l, ...rest } = d; return rest; },
    degraded: () => templated(org, kind, f, { platform, language }),
  });
  // Hashtags of the library come first; the model's own only fill up what the platform allows
  if (kind === "caption" && setTags.length) r.data = { ...r.data, hashtags: [...new Set([...setTags, ...(r.data.hashtags || [])].map((h) => (String(h).startsWith("#") ? String(h) : `#${h}`)))].slice(0, platform === "Instagram" ? 10 : 4) };
  if (r.data.missing?.some((m) => String(m).trim().length > 3) && !f.products.length && kind === "product") throw fail(400, `The writer needs: ${r.data.missing.filter(Boolean).join("; ")}`, "NEED_INFO");
  const texts = V.textsOf(r.data).join("\n");
  const flags = checkText(texts, { brand: f.brand, allowedAmounts: allowed, factsText: f.text, offer: f.offer, strictAmounts: kind !== "translate" });
  const needsReview = flags.some((x) => x.level === "review" || x.level === "block");
  const row = await ContentVariant.create({ organizationId: org, briefId: input.briefId || null, kind, platform, language, text: r.data, sources: f.sources, flags, needsReview, model: r.model, label: input.label || "" });
  return { id: row._id, kind, platform, language, data: r.data, flags, needsReview, sources: f.sources, missing: (r.data.missing || []).filter((m) => String(m).trim().length > 3), model: r.model, source: r.cache === "rule" ? "library" : r.cache === "hit" ? "cache" : r.degraded ? "template" : "ai", cached: r.cache === "hit", degraded: !!r.degraded };
}

// Several ad texts and several designs for one test (WF-MKT-003, FR-MKT-CRE-06): every one waits for its own approval
async function adVariants(org, input, user) {
  const g = await generate(org, { ...input, kind: "ad" });
  const group = `${input.label || "Variants"} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  const rows = [];
  for (const [i, v] of (g.data.variants || []).slice(0, 4).entries()) rows.push(await CreativeVariant.create({ organizationId: org, kind: "copy", group, label: v.label || `Text ${String.fromCharCode(65 + i)}`, copy: v, campaignId: input.campaignId || null, contentVariantId: g.id, hypothesis: String(input.hypothesis || v.label || ""), createdBy: user?.id || null }));
  if (input.templates?.length || input.presets?.length) {
    const creative = require("./creative");
    for (const templateKey of [].concat(input.templates?.length ? input.templates : ["product_focus"]).slice(0, 4)) {
      const made = await creative.make(org, { templateKey, presets: input.presets?.length ? input.presets : ["square"], brandId: input.brandId, productId: input.productIds?.[0], campaignId: input.campaignId, label: input.label, hypothesis: input.hypothesis, copy: {}, group }, user);
      rows.push(...made);
    }
  }
  return { group, variants: rows, copy: g };
}
// One decision per variant; texts with unproved claims need the claim review first
async function decideVariant(org, id, { approve, note = "" }, user) {
  const v = await CreativeVariant.findOne({ _id: id, organizationId: org });
  if (!v) throw fail(404, "Variant not found");
  if (!approve && !String(note).trim()) throw fail(400, "Write why it is rejected");
  if (approve && v.contentVariantId) { const t = await ContentVariant.findOne({ _id: v.contentVariantId, organizationId: org }).lean(); if (t?.needsReview && !t.reviewedBy) throw fail(409, `A person has to review this text first: ${(t.flags || []).map((f) => f.check).join(", ")}`, "NEEDS_REVIEW"); }
  if (approve && v.assetId) { const a = await CreativeAsset.findOne({ _id: v.assetId, organizationId: org }); if (a && a.approval !== "approved") { if (!a.rights?.licence) throw fail(400, "Write the licence of the picture first"); Object.assign(a, { approval: "approved", approvedBy: user.name }); await a.save(); } }
  Object.assign(v, { approval: approve ? "approved" : "rejected", approvedBy: user.name, approvedAt: new Date(), note: String(note).slice(0, 300) });
  await v.save();
  return v.toObject();
}

/* ---------- planning ---------- */
const keyOf = (t) => new Set(String(t).toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length > 3));
function overlap(topic, recent) {
  const a = keyOf(topic);
  for (const r of recent) {
    const b = keyOf(r.text);
    const shared = [...a].filter((w) => b.has(w)).length;
    if (a.size && shared / Math.min(a.size, Math.max(1, b.size)) > 0.6) return { with: r.title, at: r.at };
  }
  return null;
}

async function plan(org, { brandId, briefId, campaignId, from, days = 7, perWeek = 5, goal = "sales", platforms = ["Facebook"], language = "bn", productIds = [] }) {
  const whole = (v, low, high, what) => { const x = Math.round(Number(v)); if (!(x >= low && x <= high)) throw fail(400, `${what}: ${low} to ${high}`); return x; };
  days = whole(days, 1, 60, "Days"); perWeek = whole(perWeek, 1, 21, "Posts per week");
  const start = from ? new Date(from) : new Date();
  if (Number.isNaN(+start)) throw fail(400, "The start date is not a date");
  platforms = [].concat(platforms || []); productIds = [].concat(productIds || []);
  const f = await facts(org, { brandId, productIds });
  const [pillars, personas, posts] = await Promise.all([ContentPillar.find({ organizationId: org, active: true }).lean(), Persona.find({ organizationId: org }).lean(), ContentItem.find({ organizationId: org }).select("title text createdAt").sort({ createdAt: -1 }).limit(30).lean()]);
  const recent = posts.map((p) => ({ title: p.title || p.text.slice(0, 60), text: `${p.title} ${p.text}`, at: p.createdAt }));
  const formats = [...new Set(platforms.flatMap((p) => FORMATS[p] || FORMATS.Facebook))];
  const n = Math.max(1, Math.min(90, Math.round((days / 7) * perWeek))); // a month of daily posts is fine (FR-MKT-PLN-01)
  const funnel = ["awareness", "consideration", "conversion", "retention"];
  const fallback = (count = n, first = 0) => ({ ideas: Array.from({ length: count }, (_, k) => { const i = first + k; const pl = pillars[i % Math.max(1, pillars.length)]; const p = f.products[i % Math.max(1, f.products.length)]; return { day: Math.floor((i * days) / n) + 1, topic: `${pl?.name || "product"}: ${p?.name || f.brand.name}`, hook: p?.name || f.brand.name, message: p ? `${p.name} ৳${priceOf(p, p.variants[0])}` : "", cta: "ইনবক্স করুন", funnel: funnel[i % 4], format: formats[i % formats.length], pillar: pl?.name || "product", direction: "Use the product photo with the brand template" }; }) });
  // A model writes a few ideas at a time; each part knows the topics of the parts before it
  // The seller waits for the answer: the model has 3 minutes for the whole plan, then the remaining parts come from the
  // template (a 30-day plan on a 4 GB card, with a rejected part asked again, took more than 5 minutes and the request failed)
  const PART = 8, all = [], deadline = Date.now() + 180e3;
  let degraded = false;
  for (let first = 0; first < n; first += PART) {
    degraded ||= deadline - Date.now() < 15e3;
    const count = Math.min(PART, n - first), dayFrom = Math.floor((first * days) / n) + 1, dayTo = Math.max(dayFrom, Math.floor(((first + count) * days) / n));
    const before = [...all.map((i) => i.topic), ...recent.slice(0, 12).map((x) => x.title)].slice(0, 24);
    const r = degraded ? { data: fallback(count, first) } : await gateway.run({
    org, task: "content.plan", maxTokens: 600 + count * 300, timeoutMs: 240e3, deadline, brand: f.brand, factsText: f.text, grounding: f.amounts, cacheTags: f.tags, fresh: true,
    user: `${f.text}\nGOAL: ${goal}. DAYS: ${days === 1 ? 1 : `${dayFrom} to ${dayTo}`} (the field "day" is a number in this range). IDEAS: ${count}. LANGUAGE of hook, message and CTA: ${language}.\nALLOWED FORMATS: ${formats.join(", ")}\nPILLARS: ${pillars.map((p) => `${p.name} ${p.share}%`).join(", ")}\nAUDIENCES: ${personas.map((p) => `${p.name}: ${String(p.needs || "").replace(/(under|below|within)?\s*(৳|tk\.?|bdt)?\s*[\d০-৯][\d০-৯,.]*\s*(taka|tk|টাকা)?/gi, " ").trim()}`).join("; ") || "general"}\nRECENT TOPICS (don't repeat): ${before.join("; ")}`,
    validate: (d) => (Array.isArray(d.ideas) && d.ideas.length ? [] : ["ideas is empty"]), degraded: () => fallback(count, first),
    });
    degraded ||= !!r.degraded; // no model now: the rest comes from the template as well, without waiting
    const part = r.data.ideas.slice(0, count).map((i) => ({ ...i, day: Math.max(dayFrom, Math.min(dayTo, Math.round(Number(i.day) || dayFrom))) }));
    all.push(...part, ...(part.length < count ? fallback(count - part.length, first + part.length).ideas : []));
  }
  const ideas = [];
  const tz = await time.tzOf(org);
  for (const i of all) {
    const day = Math.max(1, Math.min(days, Math.round(Number(i.day) || 1)));
    const when = time.at(time.addDays(time.ymd(start, tz), day - 1), "19:00", tz);
    ideas.push(await ContentIdea.create({ organizationId: org, briefId: briefId || null, brandId: brandId || null, campaignId: campaignId || null, date: when, topic: String(i.topic || "").slice(0, 200) || "Idea", hook: String(i.hook || ""), message: String(i.message || ""), cta: String(i.cta || ""), funnel: funnel.includes(i.funnel) ? i.funnel : "awareness", format: formats.includes(i.format) ? i.format : formats[0], pillar: String(i.pillar || ""), direction: String(i.direction || ""), overlap: overlap(`${i.topic} ${i.message}`, recent) }));
  }
  return { ideas, degraded };
}

async function strategy(org, { brandId, goal = "grow sales", period = "3 months" }, user) {
  const f = await facts(org, { brandId });
  const config = (await require("../models").TenantConfiguration.findOne({ organizationId: org }).lean()) || {};
  const r = await gateway.run({
    org, task: "content.strategy", brand: f.brand, factsText: f.text, fresh: true,
    user: `${f.text}\nBUSINESS: ${config.subcategoryKey || ""} ${[].concat(config.businessModels || []).join(", ")}\nGOAL: ${goal}. PERIOD: ${period}. MARKET: Bangladesh.`,
    validate: (d) => { const bad = V.textsOf(d.audience || []).filter((a) => SENSITIVE.test(a)); return bad.length ? ["audience must not use sensitive or protected characteristics"] : []; },
    degraded: () => ({ summary: `Plan for ${f.brand.name}: ${goal}.`, goals: [goal], audience: ["Customers who already bought", "People near your branches"], pillars: (config.marketing?.pillars || []).map(([k]) => k), channels: config.integration?.channels || ["Facebook"], frequency: "5 posts a week", seasonal: ["Eid", "Pohela Boishakh", "Winter"], measures: ["Reach", "Messages", "Orders", "ROAS"] }),
  });
  const last = await StrategyDoc.findOne({ organizationId: org, brandId: brandId || null }).sort({ version: -1 }).lean();
  return StrategyDoc.create({ organizationId: org, brandId: brandId || null, title: `Strategy: ${goal}`, version: (last?.version || 0) + 1, parentId: last?._id || null, body: r.data, source: r.degraded ? "template" : "ai", createdBy: user?.id });
}
const checkPersona = (p) => { if (SENSITIVE.test(V.textsOf(p).join(" "))) throw fail(400, "Audiences must not use sensitive or protected characteristics (religion, politics, health, ethnicity…)"); };

module.exports = { FORMATS, KINDS, SENSITIVE, brandOf, facts, liveOffers, checkText, generate, adVariants, decideVariant, libraryTemplate, hashtags, plan, strategy, checkPersona, overlap, briefsDue: (org) => ContentBrief.find({ organizationId: org, status: "approved" }).lean() };
