// Orders (SRS 9.7): creating, pricing and moving through statuses. All money maths happens here, never in the AI.
const { Order, Product, Organization, Counter, Conversation, Promotion, TaxRule, PriceList, Customer, Segment, Branch } = require("../models");
const { randomToken, sha256 } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { normalizePhone, isValidPhone, taka } = require("../lib/utils");
const M = require("../lib/money");
const { notify } = require("../lib/notify");
const { findZone, canonicalDistrict } = require("../lib/places");
const { emit } = require("../platform/events");
const { audit } = require("../platform/audit");
const stock = require("./stock");
const messenger = require("./messenger");
const taxonomy = require("./taxonomy");
const time = require("../lib/time");

const STATUS_LABEL = { draft: "Draft", pending: "To call", confirmed: "Confirmed", processing: "Processing", packed: "Packed", shipped: "Shipped", partially_fulfilled: "Partly sent", delivered: "Delivered", completed: "Completed", on_hold: "On hold", returned: "Returned", cancelled: "Cancelled" };

// Which status can follow which (FR-COM-ORD-01)
const NEXT = {
  draft: ["pending", "cancelled"],
  pending: ["confirmed", "on_hold", "cancelled"],
  on_hold: ["pending", "confirmed", "cancelled"],
  confirmed: ["processing", "packed", "on_hold", "cancelled"],
  processing: ["packed", "on_hold", "cancelled"],
  packed: ["shipped", "partially_fulfilled", "cancelled"],
  partially_fulfilled: ["shipped", "delivered", "returned"],
  shipped: ["delivered", "returned"],
  delivered: ["completed", "returned"],
  completed: ["returned"],
  returned: [],
  cancelled: [],
};
const NOT_SENT = ["draft", "pending", "on_hold", "confirmed", "processing", "packed"];
const AFTER_CONFIRM = ["confirmed", "processing", "packed", "shipped", "partially_fulfilled", "delivered", "completed"];

const DEFAULTS = { reserveMinutes: 2880, deductAt: "confirm", highValueOver: 20000, codVerify: false, duplicateHours: 48, returnDays: 7, refundApproval: true, refundMfaOver: 5000, riskHold: ["High", "Critical"] };
async function policy(org) {
  const o = await Organization.findById(org).select("commerce zones orderPrefix ai currency name").lean();
  return { ...DEFAULTS, ...(o?.commerce || {}), org: o || {} };
}

// Messages the customer gets on Messenger / Instagram / WhatsApp / the website when the order moves.
// Meta only allows them within 24 hours of the customer's last message (message tags for later updates were
// switched off by Meta in 2026), so the order history says whether the customer got it.
const itemsText = (o) => o.items.map((i) => `• ${i.name}${i.variantName ? ` (${i.variantName})` : ""} × ${i.qty}`).join("\n");
const toPay = (o) => o.paymentMethod === "COD" && !o.paid;
const CUSTOMER_MESSAGE = {
  confirmed: (o, shop) => `✅ আপনার অর্ডার #${o.orderNo} কনফার্ম হয়েছে!\n${itemsText(o)}\nমোট: ${taka(o.total)}${toPay(o) ? " (ক্যাশ অন ডেলিভারি)" : ""}${shop.deliveryTime ? `\nডেলিভারি: ${shop.deliveryTime}` : ""}\nধন্যবাদ 🙏`,
  shipped: (o) => `🚚 আপনার অর্ডার #${o.orderNo} পাঠানো হয়েছে${o.courierName ? ` (${o.courierName})` : ""}।${o.trackingNo ? `\nট্র্যাকিং নম্বর: ${o.trackingNo}` : ""}${toPay(o) ? `\nপার্সেল নেওয়ার সময় ${taka(M.sub(o.total, o.paidAmount || 0))} দিতে হবে।` : ""}`,
  delivered: (o) => `📦 আপনার অর্ডার #${o.orderNo} ডেলিভারি হয়েছে। আমাদের সাথে কেনাকাটার জন্য ধন্যবাদ! কোনো সমস্যা হলে এখানেই জানাবেন 🙏`,
};

// Same phone + same products in an order that is still going = probably ordered twice (FR-COM-ORD-03)
const ACTIVE = ["pending", "on_hold", "confirmed", "processing", "packed", "shipped"];
const itemsKey = (items) => items.map((i) => `${i.productId}:${i.variantId || ""}`).sort().join("|");
async function findDouble(org, phone, lines, hours) {
  const recent = await Order.find({ organizationId: org, phone, status: { $in: ACTIVE }, createdAt: { $gte: new Date(Date.now() - hours * 3600e3) } })
    .select("orderNo items createdAt").sort({ createdAt: -1 }).lean();
  return recent.find((o) => itemsKey(o.items) === itemsKey(lines)) || null;
}
const localTime = (d, tz) => time.show(d, tz, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

async function nextOrderNo(org) {
  const c = await Counter.findOneAndUpdate({ _id: `order:${org}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const o = await Organization.findById(org).select("orderPrefix").lean();
  return `${o?.orderPrefix || "ORD-"}${100000 + c.seq}`;
}

/* ---------- prices ---------- */
// Wholesale / special price lists (FR-COM-CAT-01): the best row whose minimum quantity is reached
async function priceLists(org, tier) {
  const lists = await PriceList.find({ organizationId: org, active: true, kind: { $in: [tier || "retail", "all"] } }).lean();
  return (productId, variantId, qty) => {
    const rows = lists.flatMap((l) => l.rows || []).filter((r) => r.productId === productId && (!r.variantId || r.variantId === variantId) && qty >= (Number(r.minQty) || 1));
    return rows.length ? Math.min(...rows.map((r) => Number(r.price))) : null;
  };
}

// A promotion code, or the best automatic one. Returns { promotion, amount } or null.
async function findPromotion(org, { code, subtotal, phone, aiOnly = false }) {
  const now = new Date();
  const q = { organizationId: org, status: "active", $and: [{ $or: [{ startsAt: null }, { startsAt: { $lte: now } }] }, { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] }] };
  if (code) q.code = String(code).trim().toUpperCase(); else if (!aiOnly) return null;
  if (aiOnly) q.aiMayOffer = true;
  const customer = phone ? await Customer.findOne({ organizationId: org, phone }).lean() : null;
  let best = null;
  for (const p of await Promotion.find(q).lean()) {
    if (M.cmp(subtotal, p.minSubtotal || 0) < 0) continue;
    if (p.usageLimit && p.uses >= p.usageLimit) continue;
    if (p.perCustomer && phone && (await Order.countDocuments({ organizationId: org, phone, promoCode: p.code, status: { $ne: "cancelled" } })) >= p.perCustomer) continue;
    if (p.segment && !(customer && (await inSegment(org, p.segment, customer)))) continue;
    let amount = p.kind === "percent" ? M.percent(subtotal, p.value) : p.value;
    if (p.maxDiscount) amount = M.clamp(amount, 0, p.maxDiscount);
    amount = M.clamp(amount, 0, subtotal);
    if (!best || amount > best.amount) best = { promotion: p, amount };
  }
  if (code && !best) throw fail(400, "This code can't be used for this order");
  return best;
}
async function inSegment(org, name, customer) {
  const s = await Segment.findOne({ organizationId: org, name }).lean();
  return s ? require("./crm").matchesSegment(customer, s.rules) : false;
}

// Prices, delivery fee, tax and total for a list of items + address. Used by the order form preview too.
// urgency: { text, asked } -> quoteEngine.evaluateOrderPriority adds the shop's fast-delivery surcharge to the delivery fee
async function priceOrder(org, { items = [], address, district, discount = 0, promoCode = "", phone = "", tier = "", aiOnly = false, autoPromo = false, mode = "delivery", redeemPoints = 0, urgency = null }) {
  const products = await Product.find({ organizationId: org, _id: { $in: items.map((i) => String(i.productId)) } }).lean();
  const priceFor = await priceLists(org, tier);
  const lines = await stock.withBundles(org, items.map((i) => stock.resolveLine(products, i, { priceFor })));
  const subtotal = lines.reduce((sum, l) => M.add(sum, M.mul(l.price, l.qty)), 0);
  const [org_, rules] = await Promise.all([Organization.findById(org).select("zones currency commerce").lean(), TaxRule.find({ organizationId: org, active: true }).lean()]);
  const zone = findZone(org_?.zones, { address, district });
  const deliveryFee = mode !== "delivery" ? 0 : zone.freeOver && subtotal >= zone.freeOver ? 0 : zone.fee; // pickup and digital: no courier
  const promo = promoCode || autoPromo ? await findPromotion(org, { code: promoCode, subtotal, phone, aiOnly: aiOnly || (autoPromo && !promoCode) }) : null;
  const loyalty = redeemPoints > 0 ? await loyaltyValue(org, phone, redeemPoints, subtotal) : { points: 0, amount: 0 };
  const disc = M.clamp(M.add(Number(discount) || 0, promo?.amount || 0, loyalty.amount), 0, subtotal);

  // VAT: per rule, on the lines it covers, after their share of the discount. Inclusive rules are only shown.
  const weights = lines.map((l) => M.toMinor(M.mul(l.price, l.qty)));
  const shares = M.split(disc, weights);
  const taxLines = rules.map((r) => {
    const base = lines.reduce((s, l, i) => (!r.category || r.category === l.taxCategory ? M.add(s, M.sub(M.mul(l.price, l.qty), shares[i])) : s), 0);
    const amount = r.inclusive ? M.fromMinor(Math.round((M.toMinor(base) * r.percent) / (100 + r.percent))) : M.percent(base, r.percent);
    return { name: r.name, percent: r.percent, base, amount, inclusive: !!r.inclusive };
  }).filter((t) => t.amount > 0);
  const tax = taxLines.filter((t) => !t.inclusive).reduce((s, t) => M.add(s, t.amount), 0);
  const before = M.sub(M.add(subtotal, deliveryFee, tax), disc);
  const urgent = require("./quoteEngine").evaluateOrderPriority({ text: urgency?.text || "", asked: !!urgency?.asked, total: before, zone: zone.zone, district: zone.district || district, address }, org_ || {});
  const expressSurcharge = mode === "delivery" ? urgent.surcharge : 0;
  return { loyalty, lines, subtotal, standardDelivery: deliveryFee, expressSurcharge, deliveryFee: M.add(deliveryFee, expressSurcharge), discount: disc, promo, promoCode: promo?.promotion.code || "", tax, taxLines, currency: org_?.currency || "BDT", total: M.add(before, expressSurcharge), zone, urgency: urgent, weightKg: lines.reduce((s, l) => s + l.weightKg * l.qty, 0) };
}

// SRS 9.13: points -> money. Only points the customer has, at the shop's value, at most maxPercent of the items.
async function loyaltyValue(org, phone, wanted, subtotal) {
  const o = (await Organization.findById(org).select("loyalty").lean())?.loyalty || {};
  if (o.enabled === false) throw fail(400, "Loyalty points are switched off for this shop");
  const c = phone ? await Customer.findOne({ organizationId: org, phone, mergedInto: null }).select("loyaltyPoints").lean() : null;
  const have = c?.loyaltyPoints || 0, value = Number(o.pointValue) || 1, maxPercent = Math.min(100, Number(o.maxPercent ?? 20));
  if (!have) throw fail(400, "This customer has no loyalty points");
  const cap = M.percent(subtotal, maxPercent);
  const points = Math.min(Math.floor(Number(wanted) || 0), have, Math.floor(M.toMinor(cap) / M.toMinor(value)));
  return { points: Math.max(0, points), amount: M.mul(value, Math.max(0, points)), customerId: c._id };
}
const giveBackPoints = (org, order) => (order.loyaltyPointsUsed && order.customerId ? Customer.updateOne({ _id: order.customerId, organizationId: org }, { $inc: { loyaltyPoints: order.loyaltyPointsUsed, loyaltyRedeemed: -order.loyaltyPointsUsed } }) : null);

/* ---------- create ---------- */
// input: { customerName, phone, address, district, items:[{productId, variantId, qty}], paymentMethod, discount, promoCode, notes,
//          source, conversationId, psid, idemKey, allowDouble, branchId, warehouseId, attribution }
async function createOrder(org, input, by) {
  if (input.idemKey) {
    const existing = await Order.findOne({ organizationId: org, idemKey: input.idemKey });
    if (existing) return existing;
  }
  const rules = await policy(org);
  const phone = normalizePhone(input.phone);
  const customerName = String(input.customerName || "").trim();
  const mode = ["pickup", "digital"].includes(input.fulfilment) ? input.fulfilment : "delivery";
  const branch = mode === "pickup" ? await Branch.findOne({ _id: String(input.pickupBranchId || ""), organizationId: org, active: { $ne: false } }).lean() : null;
  if (mode === "pickup" && !branch) throw fail(400, "Choose the branch where the customer collects the order");
  const address = String(input.address || "").trim() || (mode === "pickup" ? `Collect at ${branch.name}${branch.address ? `, ${branch.address}` : ""}` : mode === "digital" ? "Digital delivery" : "");
  if (!customerName) throw fail(400, "Customer name is required");
  if (!isValidPhone(phone)) throw fail(400, "Enter a valid phone number like 01712345678");
  if (address.length < 6) throw fail(400, "Write the full delivery address");
  if (!input.items?.length) throw fail(400, "Add at least one product");

  // The AI may never give discounts of its own; only approved promotions (FR-COM-SA-03)
  const manual = input.source === "manual" || !input.source;
  const price = await priceOrder(org, { items: input.items, address, district: input.district || branch?.district, discount: manual ? input.discount : 0, promoCode: input.promoCode, phone, tier: input.tier, aiOnly: !manual && !!input.promoCode, mode, redeemPoints: Number(input.redeemPoints) || 0, urgency: { text: input.urgencyText || "", asked: input.deliverySpeed === "express" || input.urgent === true } });
  if (mode === "digital") {
    const prods = await Product.find({ organizationId: org, _id: { $in: price.lines.map((l) => l.productId) } }).select("name digital").lean();
    const not = prods.filter((x) => !x.digital?.url && !x.digital?.fileKey);
    if (not.length || prods.length !== new Set(price.lines.map((l) => l.productId)).size) throw fail(400, `Only digital products can be sent as a download: ${not.map((x) => x.name).join(", ") || "a product is missing"}`);
  }

  // Regulated products (prescription, pharmacist): the order can't be confirmed before the rule is met (FR-DYN-02)
  const blocks = await taxonomy.orderBlocks(org, price.lines.map((l) => l.productId), phone);

  // Ordered twice? The shop is asked first ("create anyway?"); orders from chats are only marked, the shop sees it on the call
  const double = await findDouble(org, phone, price.lines, rules.duplicateHours);
  if (double && manual && !input.allowDouble) {
    throw fail(409, `${customerName} (${phone}) already has an order with the same products: #${double.orderNo} (${localTime(double.createdAt, await time.tzOf(org))}).`, "DOUBLE_ORDER");
  }

  const orderNo = await nextOrderNo(org);
  // the points are taken first; if the order fails they go back
  if (price.loyalty.points) {
    const took = await Customer.updateOne({ _id: price.loyalty.customerId, organizationId: org, loyaltyPoints: { $gte: price.loyalty.points } }, { $inc: { loyaltyPoints: -price.loyalty.points, loyaltyRedeemed: price.loyalty.points } });
    if (!took.modifiedCount) throw fail(409, "The customer's points changed meanwhile: try again");
  }
  const back = () => (price.loyalty.points ? Customer.updateOne({ _id: price.loyalty.customerId, organizationId: org }, { $inc: { loyaltyPoints: price.loyalty.points, loyaltyRedeemed: -price.loyalty.points } }) : null);
  const held = await stock.reserveAll(org, price.lines, { orderNo, minutes: rules.reserveMinutes, warehouseId: input.warehouseId || null });
  if (!held.ok) {
    await back();
    const line = held.line || price.lines[0];
    throw fail(409, `Not enough stock for ${line.label || line.name}${line.variantName ? " · " + line.variantName : ""}`, "NO_STOCK");
  }

  let order;
  try {
    const customer = await require("./crm").fromOrder(org, { name: customerName, phone, address, district: price.zone.district, psid: input.psid, conversationId: input.conversationId, source: input.source || "manual" });
    order = await Order.create({
      organizationId: org, orderNo, status: "pending", stockState: "reserved", reserveUntil: rules.reserveMinutes ? new Date(Date.now() + rules.reserveMinutes * 60e3) : null,
      customerName, phone, address, district: price.zone.district, zone: price.zone.zone, customerId: customer?._id || null, branchId: input.branchId || null, warehouseId: input.warehouseId || null,
      items: price.lines.map(({ available, always, taxCategory, weightKg, ...l }) => l),
      fulfilment: { mode, branchId: branch?._id || null }, loyaltyPointsUsed: price.loyalty.points, loyaltyDiscount: price.loyalty.amount,
      priority: price.urgency.priority, deliverySpeed: mode === "delivery" ? price.urgency.deliverySpeed : "standard", expressSurcharge: price.expressSurcharge, urgency: price.urgency.tier === "URGENT_EXPRESS" ? { tier: price.urgency.tier, signals: price.urgency.signals, reason: price.urgency.reason, zoneClass: price.urgency.zoneClass, vip: price.urgency.vip } : null,
      clientIp: input.clientIp ? String(input.clientIp).slice(0, 64) : null,
      subtotal: price.subtotal, deliveryFee: price.deliveryFee, discount: price.discount, promoCode: price.promoCode, tax: price.tax, taxLines: price.taxLines, currency: price.currency, total: price.total, weightKg: price.weightKg,
      paymentMethod: ["COD", "bKash", "Nagad", "Card", "Bank transfer"].includes(input.paymentMethod) ? input.paymentMethod : "COD",
      source: input.source || "manual", conversationId: input.conversationId || null, psid: input.psid || null, idemKey: input.idemKey || null, attribution: input.attribution || customer?.touches?.[0] || null,
      duplicateOf: double?.orderNo || null, duplicateOfId: double?._id || null,
      notes: String(input.notes || "").slice(0, 1000),
      holdReason: blocks.length ? blocks.map((b) => `${b.name} ${b.reason}`).join("; ") : "",
      history: [{ status: "pending", by, note: double ? `Order created · ⚠️ maybe the same as #${double.orderNo}` : "Order created" }],
    });
  } catch (e) {
    await stock.release(org, price.lines, orderNo);
    await back();
    if (e.code === 11000 && input.idemKey) return Order.findOne({ organizationId: org, idemKey: input.idemKey }); // the same cart was sent twice at once
    throw e;
  }
  if (price.promo) await Promotion.updateOne({ _id: price.promo.promotion._id, organizationId: org }, { $inc: { uses: 1 } });

  // Risk score, then the things that need a person: a hold, or an approval for a high value
  const risk = await require("./risk").assess(org, order).catch((e) => { console.warn("risk:", e.message); return null; });
  if (risk) order.risk = { score: risk.score, level: risk.level, factors: risk.factors, assessmentId: risk._id };
  // Fake-order guard: worked out in code before anything is confirmed or sent to a courier
  const R = require("./risk");
  const fraud = await R.scoreOrderFraud(org, order, { ip: input.clientIp || "" }).then((f) => R.applyFraud(org, order, f, { assessmentId: risk?._id || null })).catch((e) => { console.warn("fraud:", e.message); return null; });
  const hold = [];
  if (fraud && order.suspected_fake) hold.push(`Suspected fake order (${fraud.level}, ${fraud.score}): ${fraud.reasonFactors.slice(0, 3).map((f) => f.reason).join("; ")}`);
  if (risk && rules.riskHold.includes(risk.level)) hold.push(`${risk.level} risk (${risk.score}): waiting for review`);
  if (rules.highValueOver && M.cmp(order.total, rules.highValueOver) > 0) {
    const approval = await require("../platform/approvals").request(org, { kind: "order_high_value", refId: order._id, title: `High-value order #${orderNo}`, summary: `${customerName} · ${taka(order.total)}`, amount: order.total, needs: "orders.approve" });
    order.approvalId = approval._id;
    hold.push(`Total is above ${taka(rules.highValueOver)}: waiting for approval`);
  }
  if (blocks.length) hold.push(order.holdReason);
  if (hold.length) {
    order.status = "on_hold";
    order.holdReason = hold.join(" · ");
    order.history.push({ status: "on_hold", by: "system", note: order.holdReason });
    order.reserveUntil = null; // a person decides, so the time doesn't run
  }
  await order.save();
  // the held units have no deadline either while a person decides (the reservation rows said "expired" otherwise)
  if (order.status === "on_hold") await require("../models").StockReservation.updateMany({ organizationId: org, orderNo: order.orderNo, status: "held" }, { $set: { expiresAt: null } }).catch(() => {});

  if (order.status === "on_hold") {
    await notify(org, order.suspected_fake ? `🚫 Suspected fake order #${orderNo}` : `⏸ Order #${orderNo} is on hold`, order.holdReason, "risk");
    await emit(org, "order.held", { orderId: order._id, orderNo, level: order.suspected_fake ? order.fraud.level : risk?.level, reason: order.holdReason }, { id: `held:${order._id}` });
  } else if (!manual) {
    await notify(org, `🛒 New order #${orderNo} · ${taka(order.total)}`, `${customerName}: ${order.items.map((i) => `${i.name}${i.variantName ? ` (${i.variantName})` : ""} ×${i.qty}`).join(", ")}. Call to confirm.`, "orders?status=pending");
  }
  if (order.priority === "urgent" && !order.suspected_fake) await require("./notifications").urgentOrder(org, order).catch((e) => console.warn("urgent:", e.message));
  await emit(org, "order.created", { orderId: order._id, orderNo, total: order.total, source: order.source, priority: order.priority, fraudLevel: order.fraud?.level || "LOW" }, { id: `created:${order._id}` });
  // MEDIUM risk: a person verifies first, so the order is not confirmed by itself
  if (order.status === "pending" && input.confirmed && !order.requires_verification && !(rules.codVerify && order.paymentMethod === "COD")) return changeStatus(org, order._id, "confirmed", { by, quiet: true, tell: false });
  return order;
}

/* ---------- status ---------- */
// What stops an order from being confirmed. A person with the right permission can release a hold (routes/orders.js).
async function confirmProblems(org, order, rules) {
  const out = [];
  const blocks = await taxonomy.orderBlocks(org, order.items.map((i) => i.productId), order.phone);
  out.push(...blocks.map((b) => `${b.name} ${b.reason}`));
  if (order.approvalId) {
    const { Approval } = require("../models");
    const a = await Approval.findOne({ _id: order.approvalId, organizationId: org }).lean();
    if (a?.status === "pending") out.push("the high-value order is not approved yet");
    if (a?.status === "rejected") out.push("the high-value order was rejected");
  }
  if (order.risk && rules.riskHold.includes(order.risk.level)) {
    const { RiskAssessment } = require("../models");
    const r = await RiskAssessment.findOne({ _id: order.risk.assessmentId, organizationId: org }).lean();
    if (r && r.decision !== "release") out.push(`${order.risk.level} risk needs a review first`);
  }
  if (require("./risk").fraudBlocks(order)) out.push(`suspected fake order (${order.fraud?.level || "HIGH"}) needs a review in the Risk Center first`);
  if (rules.codVerify && order.paymentMethod === "COD" && !order.codVerified) out.push("cash on delivery is not verified yet (call the customer, then press Verified)");
  return out;
}

// Takes the stock out of the shop when the policy says so
async function deductIfDue(org, order, moment, rules) {
  if (order.stockState !== "reserved") return;
  const due = moment === "ship" || rules.deductAt === moment || (moment === "paid" && rules.deductAt === "confirm" && AFTER_CONFIRM.includes(order.status));
  if (!due) return;
  const claimed = await Order.updateOne({ _id: order._id, organizationId: org, stockState: "reserved" }, { $set: { stockState: "deducted", reserveUntil: null } });
  if (!claimed.modifiedCount) return;
  order.stockState = "deducted";
  order.reserveUntil = null;
  await stock.deduct(org, order.items.filter((l) => l.variantId).map((l) => l.toObject?.() || l), order.orderNo, moment === "ship" ? "order_ship" : "order_deduct");
}

// Moves an order to a new status and updates stock. options: { by, note, courierName, trackingNo, items, force }
async function changeStatus(org, orderId, to, options = {}) {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  const from = order.status;
  if (!(NEXT[from] || []).includes(to)) throw fail(400, `Can't change ${STATUS_LABEL[from] || from} to ${STATUS_LABEL[to] || to}`);
  if (to === "cancelled" && !String(options.note || "").trim()) throw fail(400, "Write why the order is cancelled");
  if (to === "on_hold" && !String(options.note || "").trim()) throw fail(400, "Write why the order is on hold");
  const rules = await policy(org);
  if (to === "confirmed") {
    const problems = await confirmProblems(org, order, rules);
    if (problems.length) throw fail(409, `Can't confirm yet: ${problems.join("; ")}`, "ORDER_BLOCKED");
  }

  // Claim the change first, so two clicks can't apply it twice
  const claimed = await Order.updateOne({ _id: order._id, organizationId: org, status: from }, { $set: { status: to } });
  if (!claimed.modifiedCount) throw fail(409, "This order was just changed. Refresh and try again.");
  order.status = to;

  const lines = order.items.filter((l) => l.variantId).map((l) => l.toObject?.() || l);
  if (to === "cancelled") await giveBackPoints(org, order);
  if (to === "cancelled" && NOT_SENT.includes(from)) {
    if (order.stockState === "reserved") await stock.release(org, lines, order.orderNo);
    else if (order.stockState === "deducted") await stock.restore(org, lines, order.orderNo, order.warehouseId);
    order.stockState = "released";
  }
  if (to === "confirmed") await deductIfDue(org, order, "confirm", rules);
  if (["shipped", "partially_fulfilled"].includes(to)) await deductIfDue(org, order, "ship", rules);
  // A parcel that comes back is inspected before it can be sold again (9.8 rules 4 and 5)
  if (to === "returned" && !options.inspected) {
    for (const l of lines.flatMap(stock.partsOf)) await stock.moveUnsellable(org, l, "quarantine", l.qty, { orderNo: order.orderNo, reason: "return_received", warehouseId: order.warehouseId, by: options.by });
    await require("./returns").openForOrder(org, order, { by: options.by, reason: options.note || "Parcel came back" });
  }
  if (["shipped", "partially_fulfilled"].includes(to)) {
    if (options.courierName) order.courierName = String(options.courierName).slice(0, 60);
    if (options.trackingNo) order.trackingNo = String(options.trackingNo).slice(0, 60);
    if (to === "partially_fulfilled") order.fulfilled = (options.items || []).map((i) => ({ variantId: i.variantId, qty: Number(i.qty) || 0 }));
  }
  if (to === "delivered") {
    order.deliveredAt = new Date();
    if (order.paymentMethod === "COD" && !order.paid) await require("./payments").recordCod(org, order, options.by || "system"); // the courier collected it
  }
  if (to === "completed") order.completedAt = new Date();
  if (from === "on_hold" && to !== "cancelled") order.holdReason = "";
  if (to === "on_hold") order.holdReason = String(options.note).slice(0, 300);
  order.history.push({ status: to, by: options.by || "system", note: options.note || "" });
  const saved = await saveStatus(order);
  if (to === "cancelled" || to === "returned" || to === "delivered" || to === "completed") await require("./crm").recount(org, order.phone).catch((e) => console.warn("crm:", e.message));
  // Order AI step 9: the chat stops asking about a shipped / delivered / cancelled order; a person who confirms approves it
  await require("./orderAi").statusChanged(org, order, to).catch((e) => console.warn("orderAi session:", e.message));
  if (to === "confirmed" && options.by && !/^(AI|system|dispatch|workflow)$/i.test(options.by) && !order.approvedBy) await Order.updateOne({ _id: order._id, organizationId: org }, { $set: { approvedBy: String(options.by).slice(0, 80) } }).catch(() => {});

  // Message the customer, and write in the history whether it reached them
  const told = options.tell === false ? null : await tellCustomer(org, order, to);
  if (told) await Order.updateOne({ _id: order._id, organizationId: org }, { $set: { [`history.${saved.history.length - 1}.note`]: [options.note, told.note].filter(Boolean).join(" · ") } });
  // Confirmed: create it on the shop's website too (WooCommerce / Shopify), when one is connected
  if (to === "confirmed") await require("./storeSync").pushOrder(org, order).catch((e) => console.warn("website order:", e.message));
  await audit(org, `order.${to}`, { entity: "Order", entityId: order._id, summary: `#${order.orderNo}: ${from} → ${to}`, before: { status: from }, after: { status: to, note: options.note }, actor: options.by });
  const EVENT = { confirmed: "order.confirmed", shipped: "order.shipped", delivered: "order.delivered", cancelled: "order.cancelled", completed: "order.completed", returned: "order.returned" };
  if (EVENT[to]) await emit(org, EVENT[to], { orderId: order._id, orderNo: order.orderNo, phone: order.phone, total: order.total, conversationId: order.conversationId, told: told?.sent || false }, { id: `${to}:${order._id}` });
  return { ...saved, told };
}
// Walks an order forward through the allowed steps (pickup and digital orders have no courier)
async function advanceTo(org, orderId, target, options) {
  const path = ["pending", "confirmed", "packed", "shipped", "delivered"];
  for (let i = 0; i < 6; i++) {
    const o = await Order.findOne({ _id: orderId, organizationId: org }).select("status").lean();
    if (!o || o.status === target || !path.includes(o.status)) return o;
    await changeStatus(org, orderId, path[path.indexOf(o.status) + 1], options);
  }
  return null;
}
// SRS 9.10 branch collection: ready -> the customer gets a code; collected with that code
async function readyForPickup(org, orderId, by) {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  if (order.fulfilment?.mode !== "pickup") throw fail(400, "This order is not collected at a branch");
  if (!["confirmed", "processing", "packed"].includes(order.status)) throw fail(400, "Confirm the order first");
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await Order.updateOne({ _id: orderId, organizationId: org }, { $set: { "fulfilment.pickupCode": code, "fulfilment.readyAt": new Date() } });
  if (order.status !== "packed") await advanceTo(org, orderId, "packed", { by, note: "Ready for collection", tell: false });
  const branch = await Branch.findOne({ _id: order.fulfilment.branchId, organizationId: org }).lean();
  const conv = order.conversationId ? await Conversation.findOne({ _id: order.conversationId, organizationId: org }) : null;
  if (conv && messenger.canReply(conv)) { await messenger.reply(org, conv, "ai", `Your order #${order.orderNo} is ready at ${branch?.name || "our shop"}${branch?.address ? `, ${branch.address}` : ""}. Collection code: ${code}`); await conv.save(); }
  return { ...(await Order.findOne({ _id: orderId, organizationId: org }).lean()), pickupCode: code };
}
async function collect(org, orderId, code, by) {
  const order = await Order.findOne({ _id: orderId, organizationId: org }).lean();
  if (!order) throw fail(404, "Order not found");
  if (order.fulfilment?.mode !== "pickup" || !order.fulfilment.pickupCode) throw fail(400, "Mark the order as ready for collection first");
  if (String(code || "").trim() !== order.fulfilment.pickupCode) throw fail(400, "Wrong collection code");
  await Order.updateOne({ _id: orderId, organizationId: org }, { $set: { "fulfilment.collectedAt": new Date() } });
  return advanceTo(org, orderId, "delivered", { by, note: "Collected at the branch", courierName: "Branch collection" });
}
// SRS 9.10 digital products: after a verified payment the customer gets a link for 7 days (/d/<token>)
async function deliverDigital(org, orderId, by = "system") {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  if (order.fulfilment?.mode !== "digital") throw fail(400, "This order has no digital products");
  if (!order.paid) throw fail(400, "Digital products are sent after the payment is verified");
  const token = randomToken(24);
  await Order.updateOne({ _id: orderId, organizationId: org }, { $set: { "fulfilment.digitalTokenHash": sha256(token), "fulfilment.digitalExpiresAt": new Date(Date.now() + 7 * 86400e3), "fulfilment.digitalSentAt": new Date() } });
  const link = `${require("../config").PUBLIC_BASE_URL || ""}/d/${token}`;
  const conv = order.conversationId ? await Conversation.findOne({ _id: order.conversationId, organizationId: org }) : null;
  let sent = false;
  if (conv && messenger.canReply(conv)) { const m = await messenger.reply(org, conv, "ai", `Thank you! Your download for order #${order.orderNo}: ${link} (valid for 7 days)`); await conv.save(); sent = !m.error; }
  if (!sent) await notify(org, `Send the download of #${order.orderNo}`, `The customer could not be messaged. Send this link: ${link}`, "orders");
  await advanceTo(org, orderId, "delivered", { by, note: sent ? "Download link sent" : "Download link made: send it to the customer", courierName: "Digital", tell: false });
  return { link, sent };
}
async function digitalFiles(token) {
  const order = await Order.findOne({ "fulfilment.digitalTokenHash": sha256(String(token || "")) }).lean();
  if (!order || !order.fulfilment.digitalExpiresAt || order.fulfilment.digitalExpiresAt < new Date()) return null;
  const prods = await Product.find({ organizationId: order.organizationId, _id: { $in: order.items.map((i) => i.productId) } }).select("name digital").lean();
  return { order, files: prods.filter((p) => p.digital).map((p) => ({ name: p.name, url: p.digital.url, fileKey: p.digital.fileKey, note: p.digital.note })) };
}

async function saveStatus(order) {
  order.markModified("history");
  await order.save();
  return order.toObject();
}

// Returns null when there is nothing to send (no chat with this customer), otherwise { sent, note }
async function tellCustomer(org, order, status) {
  if (!CUSTOMER_MESSAGE[status] || !order.conversationId) return null;
  const conv = await Conversation.findOne({ _id: order.conversationId, organizationId: org });
  if (!conv) return null;
  if (!messenger.canReply(conv)) return { sent: false, note: "customer not messaged: no message from them in the last 24 hours" };
  const shop = (await Organization.findById(org).select("ai").lean())?.ai || {};
  const msg = await messenger.reply(org, conv, "ai", CUSTOMER_MESSAGE[status](order, shop));
  await conv.save();
  return msg.error ? { sent: false, note: `customer not messaged: ${msg.error}` } : { sent: true, note: `💬 customer told on ${conv.channel}` };
}

// Change customer details / items / notes. Anything that changes the total is calculated again (only before packing).
async function editOrder(org, orderId, changes, by = "") {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  const early = ["draft", "pending", "on_hold", "confirmed", "processing"].includes(order.status);
  if ("notes" in changes) order.notes = String(changes.notes || "").slice(0, 1000);
  if ("paymentMethod" in changes && ["COD", "bKash", "Nagad", "Card", "Bank transfer"].includes(changes.paymentMethod)) order.paymentMethod = changes.paymentMethod;
  const details = ["customerName", "phone", "address", "district", "discount", "items", "promoCode"].filter((k) => k in changes);
  if (details.length && !early) throw fail(400, "Customer details can only change before the order is packed");
  if (changes.customerName) order.customerName = String(changes.customerName).trim();
  if (changes.phone) {
    const p = normalizePhone(changes.phone);
    if (!isValidPhone(p)) throw fail(400, "Invalid phone number");
    order.phone = p;
  }
  if (changes.items) {
    if (order.stockState !== "reserved") throw fail(400, "The products can't change after the stock was taken out. Cancel and make a new order.");
    if (!changes.items.length) throw fail(400, "Add at least one product");
  }
  if (changes.address || changes.district || "discount" in changes || "promoCode" in changes || changes.items) {
    if (changes.address) order.address = String(changes.address).trim();
    const items = changes.items || order.items.map((i) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty }));
    const own = "discount" in changes ? Number(changes.discount) || 0 : order.promoCode ? 0 : order.discount;
    const price = await priceOrder(org, { items, address: order.address, district: canonicalDistrict(changes.district) || order.district, discount: own, promoCode: "promoCode" in changes ? changes.promoCode : order.promoCode, phone: order.phone, urgency: { asked: order.deliverySpeed === "express" && (!order.urgency?.vip || order.expressSurcharge > 0) } }); // the surcharge the customer asked for stays
    if (changes.items) {
      // the new lines are held first, so the customer never loses the units in between
      const rules = await policy(org);
      const temp = `${order.orderNo}#${Date.now()}`;
      await stock.release(org, order.items.map((l) => l.toObject()), order.orderNo);
      const held = await stock.reserveAll(org, price.lines, { orderNo: temp, orderId: order._id, minutes: rules.reserveMinutes, warehouseId: order.warehouseId });
      if (!held.ok) {
        await stock.reserveAll(org, order.items.map((l) => l.toObject()), { orderNo: order.orderNo, orderId: order._id, minutes: rules.reserveMinutes });
        throw fail(409, `Not enough stock for ${held.line?.label || "one of the products"}`, "NO_STOCK");
      }
      const { StockReservation } = require("../models");
      await StockReservation.updateMany({ organizationId: org, orderNo: temp }, { orderNo: order.orderNo });
      order.items = price.lines.map(({ available, always, taxCategory, weightKg, ...l }) => l);
    }
    Object.assign(order, { district: price.zone.district, zone: price.zone.zone, subtotal: price.subtotal, deliveryFee: price.deliveryFee, discount: price.discount, promoCode: price.promoCode, tax: price.tax, taxLines: price.taxLines, total: price.total, weightKg: price.weightKg, expressSurcharge: price.expressSurcharge });
    order.history.push({ status: order.status, by, note: `Order changed: total ${taka(price.total)}` });
  }
  // A cheap order made expensive needs the same approval as an expensive one
  const limit = (await policy(org)).highValueOver;
  if (early && details.length && limit && M.cmp(order.total, limit) > 0) {
    const { Approval } = require("../models");
    const known = order.approvalId ? await Approval.findOne({ _id: order.approvalId, organizationId: org }).lean() : null;
    if (!known || known.status === "rejected" || M.cmp(order.total, known.amount || 0) > 0) {
      const approval = await require("../platform/approvals").request(org, { kind: "order_high_value", refId: order._id, title: `High-value order #${order.orderNo}`, summary: `${order.customerName} · ${taka(order.total)} (changed by ${by || "staff"})`, amount: order.total, needs: "orders.approve" });
      order.approvalId = approval._id;
      if (order.status !== "draft") Object.assign(order, { status: "on_hold", holdReason: `Total is above ${taka(limit)}: waiting for approval`, reserveUntil: null });
      if (order.status === "on_hold") await require("../models").StockReservation.updateMany({ organizationId: org, orderNo: order.orderNo, status: "held" }, { $set: { expiresAt: null } }).catch(() => {});
      order.history.push({ status: order.status, by: "system", note: `Total is above ${taka(limit)}: waiting for approval` });
    }
  }
  await order.save();
  if ("paid" in changes) await require("./payments").setPaidByHand(org, order, !!changes.paid, by);
  return Order.findOne({ _id: order._id, organizationId: org }).lean();
}

// "Called, no answer": the order stays "To call", we count the tries so the shop knows when to give up
async function noAnswer(org, id, by) {
  const order = await Order.findOne({ _id: id, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  if (order.status !== "pending") throw fail(400, "This order is already confirmed or closed");
  order.callTries = (order.callTries || 0) + 1;
  order.lastCallAt = new Date();
  order.history.push({ status: "pending", note: `Called, no answer (${order.callTries})`, by });
  await order.save();
  return order.toObject();
}

async function verifyCod(org, id, by) {
  const order = await Order.findOne({ _id: id, organizationId: org });
  if (!order) throw fail(404, "Order not found");
  order.codVerified = true;
  if (order.requires_verification && !order.suspected_fake) order.requires_verification = false; // MEDIUM risk: the call was the verification
  order.history.push({ status: order.status, by, note: "☎️ COD verified with the customer" });
  await order.save();
  return order.toObject();
}

// A hold ends: a reviewer released it, the approval came, the prescription was verified
async function tryRelease(org, orderId, by, note) {
  const order = await Order.findOne({ _id: orderId, organizationId: org });
  if (!order || order.status !== "on_hold") return null;
  const rules = await policy(org);
  const left = (await confirmProblems(org, order, rules)).filter((p) => !/COD|cash on delivery/i.test(p));
  if (left.length) { order.holdReason = left.join(" · "); order.history.push({ status: "on_hold", by, note }); await order.save(); return order.toObject(); }
  await Order.updateOne({ _id: order._id, organizationId: org, stockState: "reserved" }, { $set: { reserveUntil: rules.reserveMinutes ? new Date(Date.now() + rules.reserveMinutes * 60e3) : null } });
  return changeStatus(org, orderId, "pending", { by, note, tell: false });
}

// Delivered orders are completed when the return time is over
async function completeOld() {
  const { runSystem, runTenant } = require("../lib/tenant");
  const orgs = await runSystem(() => Organization.find({}).select("commerce.returnDays").lean());
  let n = 0;
  for (const o of orgs) n += await runTenant(o._id, async () => {
    const due = await Order.find({ organizationId: o._id, status: "delivered", deliveredAt: { $lt: new Date(Date.now() - ((o.commerce?.returnDays ?? 7) + 1) * 86400e3), $ne: null } }).select("_id").limit(200).lean();
    for (const d of due) await changeStatus(o._id, d._id, "completed", { by: "system", note: "Return time is over", tell: false }).catch(() => {});
    return due.length;
  });
  return n;
}

async function invoiceNo(org, order) {
  if (order.invoiceNo) return order.invoiceNo;
  const c = await Counter.findOneAndUpdate({ _id: `invoice:${org}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const n = `INV-${new Date().getFullYear()}-${String(c.seq).padStart(5, "0")}`;
  await Order.updateOne({ _id: order._id, organizationId: org, invoiceNo: { $in: ["", null] } }, { invoiceNo: n });
  return (await Order.findOne({ _id: order._id, organizationId: org }).select("invoiceNo").lean()).invoiceNo;
}

module.exports = { readyForPickup, collect, deliverDigital, digitalFiles, loyaltyValue, advanceTo, STATUS_LABEL, NEXT, ACTIVE, AFTER_CONFIRM, policy, priceOrder, findPromotion, createOrder, changeStatus, editOrder, noAnswer, verifyCod, deductIfDue, tryRelease, completeOld, invoiceNo, findDouble };
