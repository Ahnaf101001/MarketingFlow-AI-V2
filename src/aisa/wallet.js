// Prepaid BDT wallet and AI credits (DIT-AISA-SRS-001 M23, Section 11.1).
// Invariant kept by conditional atomic updates (never read-modify-write): posted ≥ held ≥ 0, so available never goes below 0.
// Ledger rows (aisa_wallet_entries) are append-only with a unique reference key: a retry or a duplicate callback is a no-op.
// Metering only: nothing here calls a paid provider. Paid AI stays off unless a Platform Admin opens the paid-AI lock (AI-00).
const crypto = require("crypto");
const { mongoose } = require("../models/_base");
const M = require("../models");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const { isDup, asPoisha, chargePoisha, tenantActive } = require("./util");
const audit = require("./audit");

const DUAL_APPROVAL_POISHA = Number(process.env.AISA_DUAL_APPROVAL_POISHA) || 100000; // ৳1,000 and above needs a second person

async function inTx(fn) {
  const s = await mongoose.startSession();
  try { let out; await s.withTransaction(async () => { out = await fn(s); }); return out; } finally { await s.endSession(); }
}

async function wallet(org, session = null) {
  const w = await M.AisaWallet.findOneAndUpdate({ organizationId: org, currency: "BDT" }, { $setOnInsert: { organizationId: org, currency: "BDT" } }, { upsert: true, new: true, session }).lean().catch(async (e) => {
    if (isDup(e)) return M.AisaWallet.findOne({ organizationId: org, currency: "BDT" }).session(session).lean();
    throw e;
  });
  return { ...w, availablePoisha: w.postedPoisha - w.heldPoisha, low: w.postedPoisha - w.heldPoisha < w.lowBalancePoisha };
}

// ---------- price books (global, immutable once effective) ----------
async function currentPriceBook(at = new Date()) {
  return runSystem(() => M.AisaPriceBook.findOne({ state: "effective", effectiveAt: { $lte: at } }).sort({ effectiveAt: -1, version: -1 }).lean());
}
async function createPriceBook({ fxRate, markup, effectiveAt, config = {} }, actorId) {
  return runSystem(async () => {
    const last = await M.AisaPriceBook.findOne().sort({ version: -1 }).select("version").lean();
    const when = effectiveAt ? new Date(effectiveAt) : new Date();
    if (Number.isNaN(when.getTime())) throw fail(400, "effectiveAt is not a valid UTC time", "INVALID");
    chargePoisha({ costUsd: "1", fxRate, markup }); // validates the decimals
    return M.AisaPriceBook.create({ version: (last?.version || 0) + 1, fxRate: String(fxRate), markup: String(markup), effectiveAt: when, config, state: "draft", authorId: actorId });
  });
}
// draft → effective, once. An effective book is never edited: a change is a new version (FR-M01-03)
async function publishPriceBook(id, actorId) {
  return runSystem(async () => {
    const pb = await M.AisaPriceBook.findOneAndUpdate({ _id: id, state: "draft" }, { $set: { state: "effective" } }, { new: true }).lean();
    if (!pb) throw fail(409, "Only a draft price book can be published; an effective one is immutable", "IMMUTABLE");
    await audit.platform(actorId, "price_book.published", `price_book:${pb.version}`, `effective ${pb.effectiveAt.toISOString()}`);
    return pb;
  });
}

// ---------- reserve → settle / release / unknown ----------
// Reserve before a provider call: under a conditional update, available ≥ estimate, else refused (AC-M23-02).
async function reserve(org, { operationKey, estimatePoisha, modelKey = "", provider = "", kind = "text", runId = null }) {
  const amount = asPoisha(estimatePoisha);
  if (!operationKey) throw fail(400, "operationKey is required", "REQUIRED");
  if (!(await tenantActive(org))) throw fail(403, "This workspace is suspended: no new AI work", "TENANT_SUSPENDED"); // AC-M01-01
  const existing = await M.AisaUsageEvent.findOne({ organizationId: org, operationKey }).lean();
  if (existing) return existing; // the same call asked twice: one reservation
  const pb = await currentPriceBook();
  try {
    return await inTx(async (session) => {
      const w = await wallet(org, session);
      const ok = await M.AisaWallet.findOneAndUpdate(
        { _id: w._id, organizationId: org, paidCallsSuspended: false, $expr: { $gte: [{ $subtract: ["$postedPoisha", "$heldPoisha"] }, amount] } },
        { $inc: { heldPoisha: amount, revision: 1 } }, { new: true, session },
      ).lean();
      if (!ok) throw fail(402, w.paidCallsSuspended ? "Paid calls are suspended for this workspace pending review" : "Not enough AI credit: top up the wallet", w.paidCallsSuspended ? "BUDGET_SUSPENDED" : "INSUFFICIENT_FUNDS");
      const [ev] = await M.AisaUsageEvent.create([{ organizationId: org, operationKey, modelKey, provider, kind, runId, reservedPoisha: amount, priceBookId: pb?._id || null, status: "reserved" }], { session });
      await M.AisaWalletHold.create([{ organizationId: org, walletId: w._id, usageEventId: ev._id, amountPoisha: amount, state: "held" }], { session });
      return ev.toObject();
    });
  } catch (e) {
    if (isDup(e)) return M.AisaUsageEvent.findOne({ organizationId: org, operationKey }).lean();
    throw e;
  }
}

// Actual charge from usage and the price book stored at reservation time (a later revision never reprices it: AC-M01-03)
async function chargeFor(ev, { costUsd, actualPoisha }) {
  if (actualPoisha !== undefined && actualPoisha !== null) return asPoisha(actualPoisha);
  const pb = ev.priceBookId ? await runSystem(() => M.AisaPriceBook.findById(ev.priceBookId).lean()) : null;
  if (!pb) throw fail(422, "No price book was effective at reservation time", "NO_PRICE_BOOK");
  return chargePoisha({ costUsd: String(costUsd ?? "0"), fxRate: pb.fxRate, markup: pb.markup, fixedSurchargePoisha: pb.config?.fixedSurchargePoisha || 0, taxRate: pb.config?.taxRate || "0" });
}

async function settle(org, usageEventId, { costUsd = "0", actualPoisha, providerRequestId = null, inputTokens = 0, outputTokens = 0, cachedTokens = 0, from = ["held"] } = {}) {
  const ev = await M.AisaUsageEvent.findOne({ _id: usageEventId, organizationId: org }).lean();
  if (!ev) throw fail(404, "Usage event not found", "NOT_FOUND");
  if (ev.status === "settled") return ev; // once
  const charge = await chargeFor(ev, { costUsd, actualPoisha });
  return inTx(async (session) => {
    const hold = await M.AisaWalletHold.findOneAndUpdate({ organizationId: org, usageEventId: ev._id, state: { $in: from } }, { $set: { state: "settled" } }, { new: true, session }).lean();
    if (!hold) { const now = await M.AisaUsageEvent.findById(ev._id).session(session).lean(); if (now.status === "settled") return now; throw fail(409, `This charge is ${now.status}`, "INVALID_STATE"); }
    const w = await M.AisaWallet.findOne({ _id: hold.walletId, organizationId: org }).session(session).lean();
    const coverable = w.postedPoisha - (w.heldPoisha - hold.amountPoisha); // available after the hold is let go
    const debit = Math.min(charge, Math.max(coverable, 0));
    const capped = debit < charge;
    const after = await M.AisaWallet.findOneAndUpdate(
      { _id: w._id, organizationId: org, heldPoisha: { $gte: hold.amountPoisha }, $expr: { $gte: [{ $subtract: ["$postedPoisha", debit] }, { $subtract: ["$heldPoisha", hold.amountPoisha] }] } },
      { $inc: { heldPoisha: -hold.amountPoisha, postedPoisha: -debit, revision: 1 }, ...(capped ? { $set: { paidCallsSuspended: true } } : {}) }, { new: true, session },
    ).lean();
    if (!after) throw fail(409, "The wallet changed; try again", "WALLET_CONFLICT");
    if (debit > 0) await M.AisaWalletEntry.create([{ organizationId: org, walletId: w._id, entryType: "debit", amountPoisha: debit, referenceKey: `settle:${ev._id}`, priceBookId: ev.priceBookId, reason: capped ? `capped: actual ${charge}, variance ${charge - debit}` : "AI usage", balanceAfterPoisha: after.postedPoisha }], { session });
    return M.AisaUsageEvent.findOneAndUpdate({ _id: ev._id, organizationId: org }, { $set: { status: "settled", chargePoisha: debit, costUsd: String(costUsd), providerRequestId, inputTokens, outputTokens, cachedTokens } }, { new: true, session }).lean();
  });
}

// The provider said there was no charge: the hold goes back
async function release(org, usageEventId, { from = ["held"] } = {}) {
  return inTx(async (session) => {
    const hold = await M.AisaWalletHold.findOneAndUpdate({ organizationId: org, usageEventId, state: { $in: from } }, { $set: { state: "released" } }, { new: true, session }).lean();
    if (!hold) return M.AisaUsageEvent.findOne({ _id: usageEventId, organizationId: org }).session(session).lean();
    await M.AisaWallet.updateOne({ _id: hold.walletId, organizationId: org, heldPoisha: { $gte: hold.amountPoisha } }, { $inc: { heldPoisha: -hold.amountPoisha, revision: 1 } }, { session });
    return M.AisaUsageEvent.findOneAndUpdate({ _id: usageEventId, organizationId: org }, { $set: { status: "released" } }, { new: true, session }).lean();
  });
}

// Outcome unknown (timeout after sending): keep the hold, no silent expiry and no blind replay (AC-M23-03)
async function markUnknown(org, usageEventId) {
  const hold = await M.AisaWalletHold.findOneAndUpdate({ organizationId: org, usageEventId, state: "held" }, { $set: { state: "pending_reconciliation" } }, { new: true }).lean();
  if (hold) await M.AisaUsageEvent.updateOne({ _id: usageEventId, organizationId: org }, { $set: { status: "pending_reconciliation" } });
  return M.AisaUsageEvent.findOne({ _id: usageEventId, organizationId: org }).lean();
}
// Reconciliation found the provider's answer: charged → settle once; not charged → release
async function resolveUnknown(org, usageEventId, { charged, costUsd, actualPoisha, providerRequestId }) {
  return charged ? settle(org, usageEventId, { costUsd, actualPoisha, providerRequestId, from: ["pending_reconciliation"] }) : release(org, usageEventId, { from: ["pending_reconciliation"] });
}

// ---------- top-up: pending never adds credit; a verified, signed callback credits once (AC-M23-01) ----------
async function createTopup(org, { amountPoisha, gateway = "sslcommerz", currency = "BDT" }) {
  const amount = asPoisha(amountPoisha);
  if (currency !== "BDT") throw fail(400, "Only BDT top-ups are accepted", "INVALID_CURRENCY");
  if (amount < 10000) throw fail(400, "The smallest top-up is ৳100 (10000 poisha)", "MIN_TOPUP");
  const w = await wallet(org);
  const ref = `TU-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`.toUpperCase();
  const t = await M.AisaTopup.create({ organizationId: org, walletId: w._id, gateway, gatewayOrderRef: ref, amountPoisha: amount, currency, state: "pending" });
  return { paymentId: t._id, state: t.state, gatewayOrderRef: ref, checkoutUrl: null, note: "No payment gateway is configured for wallet top-ups yet: a verified callback or an approved adjustment adds credit." };
}

const webhookSecret = () => process.env.AISA_PAYMENT_WEBHOOK_SECRET || "";
const signPayment = (body, secret = webhookSecret()) => crypto.createHmac("sha256", secret).update(typeof body === "string" ? body : JSON.stringify(body)).digest("hex");
// Raw body + signature. The amount, currency and reference must match the stored pending top-up.
async function paymentCallback(gateway, rawBody, signature) {
  const secret = webhookSecret();
  if (!secret) throw fail(503, "Payment callbacks are not configured", "NOT_CONFIGURED");
  const want = signPayment(rawBody, secret);
  const sig = String(signature || "");
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw fail(401, "Invalid signature", "BAD_SIGNATURE");
  let p; try { p = JSON.parse(String(rawBody)); } catch { throw fail(400, "Invalid body", "INVALID"); }
  return runSystem(async () => {
    const t = await M.AisaTopup.findOne({ gateway, gatewayOrderRef: String(p.gatewayOrderRef || "") }).lean();
    if (!t) throw fail(404, "Unknown payment reference", "NOT_FOUND");
    if (Number(p.amountPoisha) !== t.amountPoisha || String(p.currency || "BDT") !== t.currency) throw fail(422, "Amount or currency does not match the order", "MISMATCH");
    if (p.status !== "success") {
      await M.AisaTopup.updateOne({ _id: t._id, organizationId: t.organizationId, state: "pending" }, { $set: { state: "failed" } });
      return { state: "failed" };
    }
    return creditTopup(t, String(p.gatewayTxnId || ""));
  });
}
async function creditTopup(t, txnId) {
  const org = t.organizationId;
  try {
    return await inTx(async (session) => {
      const won = await M.AisaTopup.findOneAndUpdate({ _id: t._id, organizationId: org, state: "pending" }, { $set: { state: "verified", verifiedAt: new Date(), gatewayTxnId: txnId || null } }, { new: true, session }).lean();
      if (!won) return { state: (await M.AisaTopup.findById(t._id).session(session).lean()).state, duplicate: true };
      const after = await M.AisaWallet.findOneAndUpdate({ _id: t.walletId, organizationId: org }, { $inc: { postedPoisha: t.amountPoisha, revision: 1 } }, { new: true, session }).lean();
      await M.AisaWalletEntry.create([{ organizationId: org, walletId: t.walletId, entryType: "credit", amountPoisha: t.amountPoisha, referenceKey: `topup:${t._id}`, reason: `top-up ${t.gatewayOrderRef}`, balanceAfterPoisha: after.postedPoisha }], { session });
      return { state: "verified", credited: t.amountPoisha };
    });
  } catch (e) { if (isDup(e)) return { state: "verified", duplicate: true }; throw e; }
}

// ---------- adjustments: reason + permission; a second, different approver at or above the threshold; never edits a row ----------
async function requestAdjustment(org, { amountPoisha, reason }, actorId) {
  const amount = asPoisha(amountPoisha, { allowNegative: true });
  if (!amount) throw fail(400, "The amount can't be 0", "INVALID_AMOUNT");
  if (!String(reason || "").trim()) throw fail(400, "A reason is required", "REQUIRED");
  const w = await wallet(org);
  const needsSecond = Math.abs(amount) >= DUAL_APPROVAL_POISHA || amount < 0;
  const a = await M.AisaAdjustment.create({ organizationId: org, walletId: w._id, amountPoisha: amount, reason: String(reason).slice(0, 500), requestedBy: actorId, needsSecondApprover: needsSecond });
  await audit.platform(actorId, "wallet.adjustment.requested", `${org}:adjustment:${a._id}`, reason);
  return a.toObject();
}
async function approveAdjustment(org, id, approverId) {
  const a = await M.AisaAdjustment.findOne({ _id: id, organizationId: org }).lean();
  if (!a) throw fail(404, "Adjustment not found", "NOT_FOUND");
  if (a.state !== "pending") throw fail(409, `This adjustment is ${a.state}`, "INVALID_STATE");
  if (a.needsSecondApprover && approverId === a.requestedBy) throw fail(403, "A different person must approve this adjustment", "DUAL_APPROVAL");
  const out = await inTx(async (session) => {
    const won = await M.AisaAdjustment.findOneAndUpdate({ _id: id, organizationId: org, state: "pending" }, { $set: { state: "applied", approvedBy: approverId } }, { new: true, session }).lean();
    if (!won) throw fail(409, "Already decided", "INVALID_STATE");
    const amt = a.amountPoisha;
    const cond = amt < 0 ? { $expr: { $gte: [{ $subtract: ["$postedPoisha", "$heldPoisha"] }, -amt] } } : {};
    const after = await M.AisaWallet.findOneAndUpdate({ _id: a.walletId, organizationId: org, ...cond }, { $inc: { postedPoisha: amt, revision: 1 } }, { new: true, session }).lean();
    if (!after) throw fail(409, "Not enough available balance for this reversal", "INSUFFICIENT_FUNDS");
    await M.AisaWalletEntry.create([{ organizationId: org, walletId: a.walletId, entryType: amt > 0 ? "adjustment_credit" : "adjustment_debit", amountPoisha: Math.abs(amt), referenceKey: `adjustment:${a._id}`, actorId: approverId, reason: a.reason, balanceAfterPoisha: after.postedPoisha }], { session });
    return won;
  });
  await audit.platform(approverId, "wallet.adjustment.applied", `${org}:adjustment:${a._id}`, a.reason);
  return out;
}
async function rejectAdjustment(org, id, actorId) {
  const a = await M.AisaAdjustment.findOneAndUpdate({ _id: id, organizationId: org, state: "pending" }, { $set: { state: "rejected", approvedBy: actorId } }, { new: true }).lean();
  if (!a) throw fail(409, "Not pending", "INVALID_STATE");
  await audit.platform(actorId, "wallet.adjustment.rejected", `${org}:adjustment:${a._id}`, a.reason);
  return a;
}

// ---------- daily reconciliation: ledger sum = posted, open holds = held ----------
async function reconcile(org) {
  const w = await wallet(org);
  const [sum] = await M.AisaWalletEntry.aggregate([{ $match: { organizationId: org, walletId: w._id } }, { $group: { _id: null, credit: { $sum: { $cond: [{ $in: ["$entryType", ["credit", "refund", "adjustment_credit", "reversal"]] }, "$amountPoisha", 0] } }, debit: { $sum: { $cond: [{ $in: ["$entryType", ["debit", "adjustment_debit"]] }, "$amountPoisha", 0] } } } }]);
  const [held] = await M.AisaWalletHold.aggregate([{ $match: { organizationId: org, walletId: w._id, state: { $in: ["held", "pending_reconciliation"] } } }, { $group: { _id: null, n: { $sum: "$amountPoisha" }, unknown: { $sum: { $cond: [{ $eq: ["$state", "pending_reconciliation"] }, 1, 0] } } } }]);
  const ledger = (sum?.credit || 0) - (sum?.debit || 0);
  return { postedPoisha: w.postedPoisha, ledgerPoisha: ledger, postedVariance: w.postedPoisha - ledger, heldPoisha: w.heldPoisha, openHoldsPoisha: held?.n || 0, heldVariance: w.heldPoisha - (held?.n || 0), pendingReconciliation: held?.unknown || 0, ok: w.postedPoisha === ledger && w.heldPoisha === (held?.n || 0) };
}

module.exports = { wallet, reserve, settle, release, markUnknown, resolveUnknown, createTopup, paymentCallback, signPayment, creditTopup, requestAdjustment, approveAdjustment, rejectAdjustment, reconcile, currentPriceBook, createPriceBook, publishPriceBook, DUAL_APPROVAL_POISHA, inTx };
