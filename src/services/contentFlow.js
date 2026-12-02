// The way of a post (SRS 7.1.2, 7.6): draft -> checks -> review -> approved -> scheduled -> published.
const { ContentItem, Organization, Product } = require("../models");
const { fail } = require("../lib/errors");
const crypto = require("crypto");
const studio = require("./studio");
const approvals = require("../platform/approvals");
const { productsIn } = require("../lib/productMatch");
const { priceOf, fullPriceOf } = require("./stock");
const { activeOffer } = require("../lib/offer");
const time = require("../lib/time");

const textOf = (i) => [i.text, (i.hashtags || []).join(" "), i.firstComment].filter(Boolean).join("\n");
const stamp = (i) => crypto.createHash("sha1").update(`${textOf(i)}|${(i.mediaIds || []).join()}|${(i.assetIds || []).join()}|${(i.targets || []).map((t) => t.accountId).join()}`).digest("hex");

// Brand, policy, link and price checks of a post somebody typed. Prices are only a hint here (the person may know more).
async function check(org, item) {
  const brand = await studio.brandOf(org, item.brandId);
  const products = productsIn(item.text, await Product.find({ organizationId: org, archived: { $ne: true } }).lean());
  const amounts = products.flatMap((p) => [...p.variants.flatMap((v) => [priceOf(p, v), fullPriceOf(p, v)]), ...(activeOffer(p) ? [activeOffer(p).value] : [])]);
  if (item.offer?.value) amounts.push(item.offer.value);
  const offers = await studio.liveOffers(org);
  const factsText = offers.map((o) => `${o.name} ${o.details} ${o.terms}`).join("\n");
  const out = studio.checkText(textOf(item), { brand, allowedAmounts: amounts, factsText, link: item.link, strictAmounts: products.length > 0 }).map((c) => (c.check === "amount is not in the approved facts" ? { ...c, level: "hint" } : c));
  return { checks: out, brand };
}

// Does this post need somebody's approval, and has it got it for exactly this version?
async function needsApproval(org, item) {
  const { checks, brand } = await check(org, item);
  const o = await Organization.findById(org).select("approvals agencyOrgId").lean();
  const blocked = checks.filter((c) => c.level === "block");
  const reasons = [];
  if (o?.approvals?.content) reasons.push("your workspace approves every post");
  if (brand.approvalChain?.length) reasons.push(`approval chain of ${brand.name}`);
  if (o?.agencyOrgId) reasons.push("client workspace");
  const claims = checks.filter((c) => c.level === "review" && /claim|guarantee/i.test(c.check));
  if (claims.length && o?.approvals?.regulatedClaims !== false) reasons.push(`claims that need a person: ${[...new Set(claims.map((c) => c.check))].join(", ")}`);
  return { checks, blocked, reasons, chain: brand.approvalChain || [], client: !!o?.agencyOrgId };
}

async function gate(org, item) {
  const n = await needsApproval(org, item);
  item.checks = n.checks;
  if (n.blocked.length) throw fail(400, `Can't be published: ${n.blocked.map((c) => `${c.check} (${c.detail})`).join("; ")}`, "CHECKS_FAILED");
  if (n.reasons.length && !(item.approvedAt && item.approvedStamp === stamp(item))) throw fail(409, `This post needs approval first (${n.reasons.join("; ")})`, "NEEDS_APPROVAL");
}

async function submit(org, item, user) {
  if (["Scheduled", "Publishing", "Published", "Partly published"].includes(item.status)) throw fail(400, `This post is ${item.status}`);
  const n = await needsApproval(org, item);
  item.checks = n.checks;
  if (n.blocked.length) { await item.save(); throw fail(400, `Fix first: ${n.blocked.map((c) => `${c.check} (${c.detail})`).join("; ")}`, "CHECKS_FAILED"); }
  const a = await approvals.request(org, { kind: "content", refId: item._id, title: `Post: ${item.title || item.text.slice(0, 50)}`, summary: item.text.slice(0, 280), after: { text: item.text, hashtags: item.hashtags, accounts: item.targets.map((t) => t.accountName), checks: n.checks }, needs: "content.approve", chain: n.chain, by: user, client: n.client });
  Object.assign(item, { status: "Needs Review", approvalId: a._id });
  await item.save();
  return item.toObject();
}
approvals.onDecision("content", {
  async approve(org, a, by) {
    const item = await ContentItem.findOne({ _id: a.refId, organizationId: org });
    if (!item) return;
    if (item.status !== "Needs Review") throw fail(409, "The post was changed after it was sent for approval. Its author has to send it again.");
    Object.assign(item, { status: "Approved", approvedBy: by, approvedAt: new Date(), approvedStamp: stamp(item) });
    await item.save();
  },
  reject: (org, a, by, note, decision) => ContentItem.updateOne({ _id: a.refId, organizationId: org, status: "Needs Review" }, { status: "Draft", approvedAt: null, lastError: `${decision === "changes" ? "Changes requested" : "Rejected"} by ${by}: ${note}` }),
});

// Every edit keeps the old version, and an approved post has to be approved again
function remember(item, by) {
  item.versions = [...(item.versions || []).slice(-19), { at: new Date(), by, text: item.text, hashtags: item.hashtags, title: item.title }];
  item.markModified("versions");
}
function afterEdit(item) {
  if (["Approved", "Needs Review"].includes(item.status) && item.approvedStamp !== stamp(item)) Object.assign(item, { status: "Draft", approvedAt: null, approvedBy: null });
}

// Two posts for one account close together, and quiet hours of the day
async function conflicts(org, item, when) {
  const ids = item.targets.map((t) => t.accountId);
  const near = await ContentItem.find({ organizationId: org, _id: { $ne: item._id }, status: "Scheduled", "targets.accountId": { $in: ids }, scheduledAt: { $gte: new Date(when - 2 * 3600e3), $lte: new Date(+when + 2 * 3600e3) } }).select("title scheduledAt").lean();
  const tz = await time.tzOf(org);
  const out = near.map((n) => `"${n.title}" is already planned at ${time.parts(n.scheduledAt, tz).hm}`);
  if (time.hour(when, tz) < 7) out.push("It is night for your customers (before 7:00)");
  const day = await ContentItem.countDocuments({ organizationId: org, _id: { $ne: item._id }, "targets.accountId": { $in: ids }, scheduledAt: { $gte: new Date(when - 12 * 3600e3), $lte: new Date(+when + 12 * 3600e3) }, status: { $in: ["Scheduled", "Published"] } });
  if (day >= 3) out.push("More than 3 posts for this account in one day: try 1-2");
  return out;
}

module.exports = { check, needsApproval, gate, submit, remember, afterEdit, conflicts, stamp };
