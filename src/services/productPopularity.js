// Which products are popular, counted in code (FR-MKT-OPT-01): nothing here is guessed or ranked by an AI.
//   score = 10 × orders + 2 × pieces sold + 4 × chats + 3 × shares + 2 × comments + 1 × reactions + 0.5 × clicks
//           + 0.05 × video views (20 views = 1 point)
// Signals of the last `days` days (default 30), only of this workspace:
//   orders / pieces sold  – orders that were not cancelled, returned or left as a draft
//   chats                 – conversations with a customer message about the product (the products the chat was about,
//                           or the order the AI was collecting)
//   reactions, comments, shares, clicks, views – Meta's own counts of the posts that show the product (posts made here
//                           with the product, and every post, photo and video a product was found in by
//                           services/metaProductScan.js; these are the post's lifetime counts, not only `days`)
// The best `topN` products with at least `minScore` points get "Most popular" (default 3 points: 3 reactions, or one
// order, are enough on a small Page). "Trending": at least half of its orders and
// chats came in the last 7 days. popularityReasons shows the exact counts, e.g. "14 orders · 9 chats · 180 reactions".
// An optional short sentence for the owner comes from the self-hosted AI Gateway (report.narrative) when its gate is
// open, and only if every number in it is one of the counts.
const { Product, Order, Conversation, ContentItem, InsightSnapshot, Organization } = require("../models");
const { audit } = require("../platform/audit");

const WEIGHTS = { orders: 10, units: 2, chats: 4, shares: 3, comments: 2, reactions: 1, clicks: 0.5, views: 0.05 };
const LABELS = [["orders", "order", "orders"], ["units", "sold", "sold"], ["chats", "chat", "chats"], ["reactions", "reaction", "reactions"], ["comments", "comment", "comments"], ["shares", "share", "shares"], ["clicks", "click", "clicks"], ["views", "view", "views"]];
const NOT_SOLD = ["cancelled", "returned", "draft", "failed"];
const DEFAULTS = { days: 30, topN: 10, minScore: 3 };

async function settings(org) {
  const s = (await Organization.findById(org).select("popularity").lean())?.popularity || {};
  return { days: clamp(s.days, 7, 180, DEFAULTS.days), topN: clamp(s.topN, 1, 100, DEFAULTS.topN), minScore: clamp(s.minScore, 1, 10000, DEFAULTS.minScore) };
}
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : d; };
async function saveSettings(org, input = {}) {
  const s = { days: clamp(input.days, 7, 180, DEFAULTS.days), topN: clamp(input.topN, 1, 100, DEFAULTS.topN), minScore: clamp(input.minScore, 1, 10000, DEFAULTS.minScore) };
  await Organization.updateOne({ _id: org }, { $set: { popularity: s } });
  return s;
}

const blank = () => ({ orders: 0, units: 0, chats: 0, reactions: 0, comments: 0, shares: 0, clicks: 0, views: 0, recent: 0, all: 0 });
const scoreOf = (c) => Math.round(Object.entries(WEIGHTS).reduce((t, [k, w]) => t + w * (c[k] || 0), 0) * 10) / 10;
const reasonsOf = (c) => LABELS.filter(([k]) => c[k] > 0).map(([k, one, many]) => `${c[k].toLocaleString("en-US")} ${c[k] === 1 ? one : many}`).join(" · ");

// The counts of every product of this workspace (only products that have any)
async function counts(org, days) {
  const since = new Date(Date.now() - days * 86400e3), week = new Date(Date.now() - 7 * 86400e3);
  const ids = new Set((await Product.find({ organizationId: org, archived: { $ne: true } }).select("_id").lean()).map((p) => p._id));
  const m = new Map(), of = (id) => { if (!ids.has(id)) return null; if (!m.has(id)) m.set(id, blank()); return m.get(id); };

  // orders and pieces
  const orders = await Order.aggregate([
    { $match: { organizationId: org, createdAt: { $gte: since }, status: { $nin: NOT_SOLD } } },
    { $unwind: "$items" },
    { $group: { _id: { p: "$items.productId", o: "$_id" }, qty: { $sum: "$items.qty" }, at: { $max: "$createdAt" } } },
  ]);
  for (const o of orders) { const c = of(o._id.p); if (!c) continue; c.orders++; c.units += o.qty || 0; c.all++; if (o.at >= week) c.recent++; }

  // chats: one per conversation and product
  const convs = await Conversation.find({ organizationId: org, lastCustomerAt: { $gte: since } }).select("lastProductIds draft.items lastCustomerAt").lean();
  for (const v of convs) {
    for (const id of new Set([...(v.lastProductIds || []), ...((v.draft?.items || []).map((i) => i.productId))].filter(Boolean))) {
      const c = of(id); if (!c) continue; c.chats++; c.all++; if (v.lastCustomerAt >= week) c.recent++;
    }
  }

  // posts that show a product: made here with it, or the post a product was found in
  const postProducts = new Map(), add = (post, id) => { if (!post || !ids.has(id)) return; if (!postProducts.has(post)) postProducts.set(post, new Set()); postProducts.get(post).add(id); };
  for (const p of await ContentItem.find({ organizationId: org, "productIds.0": { $exists: true }, "targets.postId": { $ne: null } }).select("productIds targets.postId").lean()) for (const t of p.targets) for (const id of p.productIds) add(t.postId, id);
  for (const p of await Product.find({ organizationId: org, $or: [{ "metaSource.postId": { $nin: ["", null] } }, { "metaSource.postIds.0": { $exists: true } }] }).select("_id metaSource").lean()) {
    for (const post of new Set([p.metaSource.postId, ...(p.metaSource.postIds || [])])) add(post, p._id);
  }
  if (postProducts.size) {
    const latest = new Map();
    for (const s of await InsightSnapshot.find({ organizationId: org, level: "post", metaId: { $in: [...postProducts.keys()] } }).select("metaId engagement clicks syncedAt").lean()) {
      const prev = latest.get(s.metaId);
      if (!prev || (s.syncedAt || 0) > (prev.syncedAt || 0)) latest.set(s.metaId, s);
    }
    for (const [post, s] of latest) {
      const e = s.engagement || {};
      for (const id of postProducts.get(post)) {
        const c = of(id); if (!c) continue;
        c.reactions += Number(e.reactions) || 0; c.comments += Number(e.comments) || 0; c.shares += Number(e.shares) || 0; c.clicks += Number(s.clicks || e.clicks || e.websiteClicks) || 0; c.views += Number(e.views || e.videoViews) || 0;
      }
    }
  }
  return m;
}

// Counts, scores and tags every product of the workspace. Products without a signal are set back to 0.
async function refresh(org, { explain = false, by = null } = {}) {
  const cfg = await settings(org);
  const m = await counts(org, cfg.days);
  const scored = [...m].map(([id, c]) => ({ id, c, score: scoreOf(c), reasons: reasonsOf(c) })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = new Set(scored.filter((x) => x.score >= cfg.minScore).slice(0, cfg.topN).map((x) => x.id));
  const trending = new Set(scored.filter((x) => !top.has(x.id) && x.score >= cfg.minScore && x.c.all >= 2 && x.c.recent * 2 >= x.c.all).map((x) => x.id));
  const now = new Date();
  await Product.updateMany({ organizationId: org, $or: [{ isPopular: true }, { popularityScore: { $gt: 0 } }], _id: { $nin: scored.map((x) => x.id) } }, { $set: { isPopular: false, popularityTag: "", popularityScore: 0, popularityReasons: "", popularityUpdatedAt: now } });
  if (scored.length) {
    await Product.bulkWrite(scored.map((x) => ({ updateOne: { filter: { _id: x.id, organizationId: org }, update: { $set: {
      isPopular: top.has(x.id) || trending.has(x.id), popularityTag: top.has(x.id) ? "Most popular" : trending.has(x.id) ? "Trending" : "", popularityScore: x.score, popularityReasons: x.reasons, popularityUpdatedAt: now,
    } } } })), { ordered: false });
  }
  const result = { products: scored.length, popular: top.size, trending: trending.size, settings: cfg, top: scored.filter((x) => top.has(x.id)).slice(0, 5).map((x) => ({ id: x.id, score: x.score, reasons: x.reasons })), at: now };
  if (explain && result.top.length) result.note = await explainTop(org, result.top);
  await audit(org, "product.popularity", { entity: "product", summary: `Popularity counted: ${result.popular} most popular, ${result.trending} trending, ${result.products} products with signals (last ${cfg.days} days)`, after: { popular: result.popular, trending: result.trending, products: result.products, ...cfg }, actor: by });
  return result;
}

// One or two plain sentences about the top products, only with the counts given (the AI never makes a number up)
async function explainTop(org, top) {
  const names = new Map((await Product.find({ organizationId: org, _id: { $in: top.map((t) => t.id) } }).select("name").lean()).map((p) => [p._id, p.name]));
  const facts = top.map((t) => `${names.get(t.id) || "Product"}: ${t.reasons}`).join("\n");
  const V = require("../ai/validate");
  const allowed = new Set(V.numbersIn(facts));
  try {
    const r = await require("../ai/gateway").run({
      org, task: "report.narrative", user: `Why are these the most popular products? Two short sentences for the shop owner.\n${facts}`, maxTokens: 160,
      validate: (d) => { const text = typeof d === "string" ? d : d?.text || ""; const bad = V.numbersIn(text).filter((n) => !allowed.has(n)); return bad.length ? [`numbers not in the counts: ${bad.join(", ")}`] : []; },
      degraded: () => null,
    });
    if (r.degraded) return "";
    return String(r.text || (typeof r.data === "string" ? r.data : r.data?.text || "")).slice(0, 400);
  } catch { return ""; }
}

async function list(org) {
  const cfg = await settings(org);
  const rows = await Product.find({ organizationId: org, isPopular: true }).select("name popularityTag popularityScore popularityReasons popularityUpdatedAt").sort({ popularityScore: -1 }).limit(100).lean();
  return { settings: cfg, weights: WEIGHTS, products: rows, updatedAt: rows[0]?.popularityUpdatedAt || null };
}

module.exports = { WEIGHTS, DEFAULTS, settings, saveSettings, refresh, list, counts, _test: { scoreOf, reasonsOf } };
