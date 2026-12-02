// Numbers for the Overview page. Days are counted in the shop's timezone.
const { ContentItem, AdAccount, LeadSubmission, Order, Conversation, Message, Product, Comment, SocialAccount, Organization } = require("../models");
const { DAY } = require("../lib/utils");
const time = require("../lib/time");

const NOT_COUNTED = ["cancelled"];

function periodRange(period, tz) {
  const day = time.today(tz);
  const days = { today: 1, "7d": 7, "30d": 30 }[period] || 1;
  const from = time.midnight(time.addDays(day, 1 - days), tz);
  const to = time.midnight(time.addDays(day, 1), tz);
  return { from, to, prevFrom: new Date(from - days * DAY), prevTo: from };
}

const change = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);

async function orderTotals(org, from, to) {
  const groups = await Order.aggregate([
    { $match: { organizationId: org, createdAt: { $gte: from, $lt: to }, status: { $nin: NOT_COUNTED } } },
    { $group: { _id: "$source", n: { $sum: 1 }, revenue: { $sum: "$total" } } },
  ]);
  const sum = (field, rows = groups) => rows.reduce((s, g) => s + g[field], 0);
  return { count: sum("n"), revenue: sum("revenue"), ai: sum("n", groups.filter((g) => g._id !== "manual")) };
}

// What the AI did in the period: the value the shop gets from MarketingFlow.
// Time saved = about 1.5 minutes per chat reply and 1 minute per comment reply a person didn't have to write.
async function aiWork(org, from, to) {
  const [rows, comments] = await Promise.all([
    Message.aggregate([{ $match: { organizationId: org, at: { $gte: from, $lt: to }, from: "ai", channel: { $ne: "Simulator" } } }, { $group: { _id: "$conversationId", n: { $sum: 1 } } }]),
    Comment.countDocuments({ organizationId: org, status: "replied", updatedAt: { $gte: from, $lt: to } }),
  ]);
  const replies = rows.reduce((s, r) => s + r.n, 0), chats = rows.length;
  return { replies, chats, comments, minutesSaved: Math.round(replies * 1.5 + comments) };
}

// Sales of the last 7 days, one number per day (for the little chart)
async function last7Days(org, tz) {
  const day0 = time.addDays(time.today(tz), -6);
  const from = time.midnight(day0, tz);
  const orders = await Order.find({ organizationId: org, createdAt: { $gte: from }, status: { $nin: NOT_COUNTED } }).select("total createdAt").lean();
  return Array.from({ length: 7 }, (_, i) => {
    const ymd = time.addDays(day0, i);
    const day = orders.filter((o) => time.ymd(o.createdAt, tz) === ymd);
    return { day: ymd, revenue: day.reduce((s, o) => s + o.total, 0), orders: day.length };
  });
}

// First steps for a new shop. The Overview page shows them until all are done.
async function setupSteps(org, productCount) {
  const [page, shop, chat] = await Promise.all([
    SocialAccount.exists({ organizationId: org, platform: "Facebook" }),
    Organization.findById(org).select("ai").lean(),
    Conversation.exists({ organizationId: org }),
  ]);
  return { page: !!page, products: productCount > 0, knowledge: !!shop?.ai?.knowledge?.trim(), chat: !!chat };
}

// The three cards about marketing: how the posts did, what the ads cost, how many leads came
async function marketingCards(org, r) {
  const m2 = require("./metrics2");
  const before = { from: r.prevFrom, to: r.prevTo }, now = { from: r.from, to: r.to };
  const one = async (p) => { const [[ads], posts, leads, qualified, published] = await Promise.all([m2.paid(org, p), m2.organic(org, p), LeadSubmission.countDocuments({ organizationId: org, createdAt: { $gte: p.from, $lt: p.to } }), LeadSubmission.countDocuments({ organizationId: org, createdAt: { $gte: p.from, $lt: p.to }, $or: [{ intent: "hot" }, { score: { $gte: 60 } }] }), ContentItem.countDocuments({ organizationId: org, publishedAt: { $gte: p.from, $lt: p.to } })]); return { ads, posts: posts[0], leads, qualified, published }; };
  const [a, b, connected] = await Promise.all([one(now), one(before), AdAccount.exists({ organizationId: org })]);
  return {
    content: { published: a.published, reach: a.posts?.reach || 0, reachChange: change(a.posts?.reach || 0, b.posts?.reach || 0), engagementRate: a.posts?.engagementRate ?? null, formula: a.posts?.engagementFormula || "" },
    spend: { connected: !!connected, total: a.ads?.spend || 0, change: change(a.ads?.spend || 0, b.ads?.spend || 0), cpl: a.ads?.cpl ?? null, roas: a.ads?.roas ?? null },
    leads: { total: a.leads, change: change(a.leads, b.leads), qualified: a.qualified },
  };
}

async function overview(org, period = "today") {
  const tz = await time.tzOf(org);
  const r = periodRange(period, tz);
  const [now, before, toPack, openChats, needsHuman, newComments, products, recent, ai, week, toCall] = await Promise.all([
    orderTotals(org, r.from, r.to),
    orderTotals(org, r.prevFrom, r.prevTo),
    Order.countDocuments({ organizationId: org, status: { $in: ["pending", "confirmed", "processing"] } }),
    Conversation.countDocuments({ organizationId: org, status: { $ne: "closed" } }),
    Conversation.countDocuments({ organizationId: org, status: "needs_human" }),
    Comment.countDocuments({ organizationId: org, status: { $in: ["needs_human", "approval"] } }),
    Product.find({ organizationId: org, archived: { $ne: true } }).select("name lowStockAt variants alwaysAvailable").lean(),
    Order.find({ organizationId: org }).sort({ createdAt: -1 }).limit(8).lean(),
    aiWork(org, r.from, r.to),
    last7Days(org, tz),
    Order.countDocuments({ organizationId: org, status: "pending" }),
  ]);
  const marketing = await marketingCards(org, r);
  const lowStock = products.filter((p) => !p.alwaysAvailable && p.variants.reduce((s, v) => s + v.available, 0) <= (p.lowStockAt ?? 5));
  return {
    period,
    setup: await setupSteps(org, products.length),
    sales: { revenue: now.revenue, revenueChange: change(now.revenue, before.revenue), orders: now.count, ordersChange: change(now.count, before.count), aiOrders: now.ai },
    todo: { toPack, toCall, needsHuman, newComments, lowStock: lowStock.length },
    openChats,
    lowStock: lowStock.slice(0, 5).map((p) => ({ id: p._id, name: p.name, available: p.variants.reduce((s, v) => s + v.available, 0) })),
    recentOrders: recent, marketing,
    ai: { ...ai, orders: now.ai },
    week,
  };
}

module.exports = { overview };
