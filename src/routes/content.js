// Content Studio + Calendar: write posts (with AI help), schedule, publish now, retry.
const router = require("express").Router();
const { ContentItem, SocialAccount, MediaAsset, Product, Organization, Brand, Campaign, ContentPillar, User } = require("../models");
const { runSystem } = require("../lib/tenant");
const { handle, fail } = require("../lib/errors");
const { toList, escapeRegex } = require("../lib/utils");
const time = require("../lib/time");
const { cleanOffer, activeOffer, applyOffer, offerLabel } = require("../lib/offer");
const { productsIn } = require("../lib/productMatch");
const { removeMedia } = require("../services/tempMedia");
const { askAI } = require("../lib/ai");
const publisher = require("../services/publisher");
const flow = require("../services/contentFlow");
const { needAsset, need } = require("../platform/permissions");

const LOCKED = ["Publishing", "Published", "Partly published"];

async function findItem(req) {
  const item = await ContentItem.findOne({ _id: req.params.id, organizationId: req.org });
  if (!item) throw fail(404, "Post not found");
  return item;
}

async function targetsFor(org, accountIds = [], req = null) {
  if (req) for (const id of accountIds) needAsset(req, id); // access to a Page is given per person
  const accounts = await SocialAccount.find({ organizationId: org, _id: { $in: accountIds }, platform: { $in: ["Facebook", "Instagram"] } }).lean();
  return accounts.map((a) => ({ accountId: a._id, platform: a.platform, accountName: a.accountName }));
}

// Post offer from the editor: { kind, value, until, all, productIds }. No value = no offer.
function cleanPostOffer(b, tz) {
  const o = cleanOffer(b, tz);
  if (!o) return null;
  const productIds = Array.isArray(b.productIds) ? b.productIds.map(String).slice(0, 500) : [];
  const all = b.all !== false && b.all !== "false";
  if (!all && !productIds.length) throw fail(400, "Choose the products for the offer, or pick All products");
  return { ...o, all, productIds: all ? [] : productIds, appliedAt: null };
}

function cleanBody(b, tz) {
  return {
    title: String(b.title || "").trim().slice(0, 120),
    text: String(b.text || "").trim(),
    hashtags: toList(String(b.hashtags || "").replace(/\s+/g, ",")).map((h) => (h.startsWith("#") ? h : "#" + h)),
    ...(Array.isArray(b.mediaIds) ? { mediaIds: b.mediaIds.map(String) } : {}),
    ...(Array.isArray(b.assetIds) ? { assetIds: b.assetIds.map(String) } : {}),
    ...Object.fromEntries(["brandId", "campaignId", "pillarId", "briefId"].filter((k) => b[k] !== undefined).map((k) => [k, b[k] || null])),
    ...Object.fromEntries(["firstComment", "link", "format", "occasion"].filter((k) => b[k] !== undefined).map((k) => [k, String(b[k]).slice(0, 1000)])),
    ...(b.offer !== undefined ? { offer: cleanPostOffer(b.offer || {}, tz) } : {}),
  };
}

router.get("/", handle(async (req, res) => {
  const q = { organizationId: req.org };
  if (req.query.status) q.status = { $in: String(req.query.status).split(",") };
  for (const k of ["brandId", "campaignId", "pillarId", "ownerId"]) if (req.query[k]) q[k] = String(req.query[k]);
  if (req.query.accountId) q["targets.accountId"] = String(req.query.accountId);
  if (req.query.platform) q["targets.platform"] = String(req.query.platform);
  if (req.query.occasion) q.occasion = String(req.query.occasion);
  if (req.query.q) { const re = new RegExp(escapeRegex(String(req.query.q)), "i"); q.$or = [{ title: re }, { text: re }]; }
  if (req.query.from && req.query.to) q.scheduledAt = { $gte: new Date(req.query.from), $lt: new Date(req.query.to) };
  res.json(await ContentItem.find(q).sort({ updatedAt: -1 }).limit(300).lean());
}));

// What the calendar can be filtered by
router.get("/filters", handle(async (req, res) => {
  const own = { organizationId: req.org };
  const [brands, campaigns, pillars, accounts, ids, occasions] = await Promise.all([Brand.find(own).select("name colors").lean(), Campaign.find({ ...own, status: { $ne: "deleted" } }).select("name startAt endAt status objective").sort({ updatedAt: -1 }).limit(100).lean(), ContentPillar.find(own).select("name").lean(), SocialAccount.find({ ...own, platform: { $in: ["Facebook", "Instagram"] } }).select("accountName platform").lean(), ContentItem.distinct("ownerId", own), ContentItem.distinct("occasion", own)]);
  const owners = await runSystem(() => User.find({ _id: { $in: ids.filter(Boolean) } }).select("name").lean());
  res.json({ brands, campaigns, pillars, accounts, owners, occasions: occasions.filter(Boolean), timezone: await time.tzOf(req.org), statuses: ["Draft", "Needs Review", "Approved", "Scheduled", "Publishing", "Published", "Partly published", "Failed", "Cancelled"] });
}));

router.get("/:id", handle(async (req, res) => {
  const item = await findItem(req);
  const media = await MediaAsset.find({ _id: { $in: item.mediaIds }, organizationId: req.org }).lean();
  res.json({ ...item.toJSON(), media });
}));

router.post("/", handle(async (req, res) => {
  const data = cleanBody(req.body, await time.tzOf(req.org));
  if (!data.text && !data.mediaIds?.length) throw fail(400, "Write a caption or add a photo");
  const item = await ContentItem.create({ ...data, title: data.title || data.text.slice(0, 60), organizationId: req.org, ownerId: req.user.id, targets: await targetsFor(req.org, req.body.accountIds, req) });
  item.checks = (await flow.check(req.org, item)).checks;
  await item.save();
  res.json(item);
}));

router.put("/:id", handle(async (req, res) => {
  const item = await findItem(req);
  if (LOCKED.includes(item.status)) throw fail(400, `This post is ${item.status} and can't be edited`);
  if (item.targets.some((t) => t.status === "on_facebook")) throw fail(400, "Facebook is keeping this post for its time. Press Unschedule first, then change it");
  flow.remember(item, req.user.name);
  Object.assign(item, cleanBody(req.body, await time.tzOf(req.org)));
  if (Array.isArray(req.body.accountIds)) item.targets = await targetsFor(req.org, req.body.accountIds, req);
  flow.afterEdit(item);
  item.checks = (await flow.check(req.org, item)).checks;
  await item.save();
  res.json(item);
}));

router.delete("/:id", handle(async (req, res) => {
  const item = await findItem(req);
  if (item.status === "Publishing") throw fail(400, "This post is being published right now");
  if (item.status === "Scheduled") await publisher.cancelOnFacebook(item);
  await removeMedia(req.org, item.mediaIds || []);
  await item.deleteOne();
  res.json({ ok: true });
}));

// { scheduledAt } -> Scheduled. Checks the post first so problems show now, not at publish time.
router.post("/:id/schedule", handle(async (req, res) => {
  const item = await findItem(req);
  need(req, "content.publish");
  for (const t of item.targets) needAsset(req, t.accountId);
  await flow.gate(req.org, item);
  if (LOCKED.includes(item.status)) throw fail(400, `This post is ${item.status}`);
  if (item.targets.some((t) => t.status === "on_facebook")) throw fail(400, "Facebook is keeping this post for its time. Press Unschedule first");
  const when = new Date(req.body.scheduledAt);
  if (isNaN(when)) throw fail(400, "Choose a date and time");
  if (when < Date.now() - 60e3) throw fail(400, "That time is in the past");
  const problems = await publisher.checkItem(item);
  if (problems.length) throw fail(400, problems.join(" · "));
  item.targets.forEach((t) => Object.assign(t, { status: "pending", attempts: 0, error: null }));
  await publisher.scheduleOnFacebook(item, when); // with photos: Facebook keeps its part; the files stay here only for Instagram
  item.scheduledAt = when;
  item.status = "Scheduled";
  await item.save();
  res.json({ ...item.toJSON(), warnings: await flow.conflicts(req.org, item, when) });
}));

router.post("/:id/unschedule", handle(async (req, res) => {
  const item = await findItem(req);
  if (item.status !== "Scheduled") throw fail(400, "Only scheduled posts can be unscheduled");
  await publisher.cancelOnFacebook(item); // photos that went only to Facebook are not kept: add them again before scheduling
  item.status = "Draft";
  await item.save();
  res.json(item);
}));

// Publish now, or retry the accounts that failed
router.post("/:id/submit", handle(async (req, res) => res.json(await flow.submit(req.org, await findItem(req), req.user))));
router.post("/:id/cancel", handle(async (req, res) => {
  const item = await findItem(req);
  if (LOCKED.includes(item.status)) throw fail(400, `This post is ${item.status}`);
  if (item.status === "Scheduled") await publisher.cancelOnFacebook(item);
  item.status = "Cancelled";
  await item.save();
  res.json(item);
}));
router.post("/:id/duplicate", handle(async (req, res) => {
  const { _id, createdAt, updatedAt, versions, approvalId, approvedBy, approvedAt, approvedStamp, publishedAt, scheduledAt, lastError, mediaIds, ...copy } = (await findItem(req)).toObject();
  res.json(await ContentItem.create({ ...copy, title: `${copy.title} (copy)`.slice(0, 120), status: "Draft", mediaIds: [], ownerId: req.user.id, targets: copy.targets.map((t) => ({ accountId: t.accountId, platform: t.platform, accountName: t.accountName })) }));
}));
router.post("/:id/restore/:n", handle(async (req, res) => {
  const item = await findItem(req);
  if (LOCKED.includes(item.status)) throw fail(400, `This post is ${item.status}`);
  const v = item.versions?.[Number(req.params.n)];
  if (!v) throw fail(404, "Version not found");
  flow.remember(item, req.user.name);
  Object.assign(item, { text: v.text, hashtags: v.hashtags, title: v.title || item.title });
  flow.afterEdit(item);
  await item.save();
  res.json(item);
}));
// Published by hand (a format the API doesn't offer): { permalink }
router.post("/:id/manual", handle(async (req, res) => {
  const item = await findItem(req);
  need(req, "content.publish");
  if (LOCKED.includes(item.status) && item.status !== "Partly published") throw fail(400, `This post is ${item.status}`);
  if (item.targets.some((t) => t.status === "on_facebook")) throw fail(400, "Facebook is keeping this post for its time. Press Unschedule first");
  await flow.gate(req.org, item);
  item.targets.forEach((t) => Object.assign(t, { status: "published", permalink: String(req.body.permalink || "").slice(0, 300), error: null }));
  Object.assign(item, { status: "Published", publishedAt: new Date(), manualReason: "published by hand" });
  item.markModified("targets");
  await item.save();
  res.json(item);
}));
// Many posts at once: { ids, start, everyHours }. Posts that go to several platforms must have been looked at (copyReviewed).
router.post("/posts/bulk", handle(async (req, res) => {
  const rows = await ContentItem.find({ organizationId: req.org, _id: { $in: [].concat(req.body.ids || []).map(String) } });
  const start = new Date(req.body.start), every = Math.max(1, Number(req.body.everyHours) || 24) * 3600e3;
  if (isNaN(start) || start < Date.now()) throw fail(400, "Choose a start in the future");
  if (rows.some((r) => new Set(r.targets.map((t) => t.platform)).size > 1) && !req.body.copyReviewed) throw fail(409, "Some posts go to Facebook and Instagram with the same text. Check the copy first.", "COPY_REVIEW");
  const out = [];
  for (const [i, item] of rows.entries()) {
    const when = new Date(+start + i * every);
    try {
      for (const t of item.targets) needAsset(req, t.accountId);
      if (LOCKED.includes(item.status) || item.targets.some((t) => t.status === "on_facebook")) throw fail(400, `"${item.title}" is already ${item.status}`); // never posted twice
      await flow.gate(req.org, item);
      const problems = await publisher.checkItem(item);
      if (problems.length) throw fail(400, problems.join(" · "));
      item.targets.forEach((t) => Object.assign(t, { status: "pending", attempts: 0, error: null }));
      await publisher.scheduleOnFacebook(item, when);
      Object.assign(item, { scheduledAt: when, status: "Scheduled" });
      await item.save();
      out.push({ id: item._id, ok: true, at: when });
    } catch (e) { out.push({ id: item._id, ok: false, error: e.message }); }
  }
  res.json(out);
}));

router.post("/:id/publish", handle(async (req, res) => {
  const item = await findItem(req);
  for (const t of item.targets) needAsset(req, t.accountId);
  await flow.gate(req.org, item);
  if (["Publishing", "Published"].includes(item.status)) throw fail(400, `This post is already ${item.status}`);
  const problems = await publisher.checkItem(item);
  if (problems.length) throw fail(400, problems.join(" · "));
  item.targets.forEach((t) => { if (t.status !== "published") Object.assign(t, { status: "pending", attempts: 0, error: null }); });
  Object.assign(item, { status: "Scheduled", scheduledAt: new Date(), nextTryAt: null, lockedUntil: null });
  await item.save();
  await publisher.publishDuePosts();
  res.json(await ContentItem.findById(item._id).lean());
}));

// Calendar drag & drop: move the date only
router.post("/:id/move", handle(async (req, res) => {
  const item = await findItem(req);
  if (LOCKED.includes(item.status)) throw fail(400, `This post is ${item.status}`);
  const when = new Date(req.body.scheduledAt);
  if (isNaN(when)) throw fail(400, "Invalid date");
  // the person confirms the new time in the shop's timezone, not in the one of their computer
  const tz = await time.tzOf(req.org);
  if (item.status === "Scheduled" && req.body.timezone !== tz) throw fail(409, `Confirm the time zone: ${tz}`, "CONFIRM_TIMEZONE");
  if (item.status === "Scheduled" && when < Date.now()) throw fail(400, "A scheduled post can't move into the past");
  if (item.status === "Scheduled") await publisher.moveOnFacebook(item, when);
  item.scheduledAt = when;
  await item.save();
  res.json({ ...item.toJSON(), warnings: await flow.conflicts(req.org, item, when) });
}));

// AI writer: { topic, language: "bn" | "en", productId? }
// The shop only writes what the post is about. The AI picks the style itself (offer / product / normal post),
// and products named in the topic are found automatically, with their real price and running offer.
const STYLES = `Pick the style from the brief:
- about a discount, sale or offer -> an offer post (mention only offers given in the input)
- about one or more products -> a product post (hook, key benefits, who it is for, the price, call to action)
- anything else -> a Facebook post (strong first line, short paragraphs, a few emojis, one call to action)`;

const productLine = (p, tz) => {
  const offer = activeOffer(p);
  const until = offer?.until ? ` until ${new Date(offer.until).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: tz })}` : "";
  const price = offer ? `now ৳${applyOffer(p.price, offer)} (${offerLabel(offer)}${until}, normal price ৳${p.price})` : `৳${p.price}`;
  const details = (p.info || []).filter((i) => i.value).map((i) => (i.label ? `${i.label}: ${i.value}` : i.value)).join(", ");
  const options = (p.variants || []).map((v) => v.name).filter((n) => n && n !== "Default").join(", ");
  return `- ${p.name}: ${price}${options ? ` | options: ${options}` : ""}${details ? ` | ${details}` : ""}${p.description ? ` | ${String(p.description).slice(0, 200)}` : ""}`;
};

router.post("/ai-write", handle(async (req, res) => {
  const { topic = "", productId, language = "bn" } = req.body;
  if (!String(topic).trim() && !productId) throw fail(400, "Write what the post is about, e.g. \"Eid collection arrived\"");
  const [org, products] = await Promise.all([
    Organization.findById(req.org).select("name ai").lean(),
    Product.find({ organizationId: req.org, archived: { $ne: true } }).lean(),
  ]);
  const picked = productId ? products.filter((p) => String(p._id) === String(productId)) : productsIn(topic, products);
  const lang = { bn: "Bangla", en: "English", mixed: "Bangla mixed with common English words" }[language] || "Bangla";
  const tz = await time.tzOf(req.org);
  const out = await askAI({
    task: "content.caption", checkClaims: true, fresh: true,
    system: `You write social media posts for a Bangladeshi online shop. Write 3 different versions of a post. ${STYLES}
Language: ${lang}. Use only facts from the input: never invent prices, discounts or delivery promises. Return JSON: {"versions":[{"text":"","hashtags":["#tag"]}]}`,
    user: `SHOP: ${org?.name || ""}\nSHOP INFO: ${org?.ai?.knowledge?.slice(0, 1500) || "-"}\n${picked.length ? `PRODUCTS:\n${picked.map((p) => productLine(p, tz)).join("\n")}\n` : ""}BRIEF: ${topic || "-"}`,
    temperature: 0.8,
  });
  res.json((out.versions || []).map((v) => ({ text: String(v.text || ""), hashtags: (v.hashtags || []).map((h) => (String(h).startsWith("#") ? h : "#" + h)) })));
}));

module.exports = router;
