// /api/v1/admin/aisa: Platform Admin (Super Admin) side of DIT-AISA-SRS-001: break-glass grants (M01), price books and the
// model allowlist (FR-M01-03), wallet adjustments with dual approval (M23), tenants with their wallets, the platform audit.
// requireAdmin runs before this router (server.js), so the context is system-wide; tenant chat stays closed without a grant.
const express = require("express");
const M = require("../models");
const { fail } = require("../lib/errors");
const { envelope: E, page, pick } = require("../aisa/util");
const grants = require("../aisa/grants");
const wallet = require("../aisa/wallet");
const agents = require("../aisa/agents");
const { runTenant } = require("../lib/tenant");

const router = express.Router();
const actor = (req) => req.user.id;

router.get("/tenants", E(async (req) => {
  const orgs = await M.Organization.find().select("name suspended createdAt kind").sort({ createdAt: -1 }).limit(Math.min(Number(req.query.limit) || 100, 500)).lean();
  const wallets = await M.AisaWallet.find({ organizationId: { $in: orgs.map((o) => o._id) } }).select("organizationId postedPoisha heldPoisha").lean();
  return orgs.map((o) => { const w = wallets.find((x) => x.organizationId === o._id); return { id: o._id, name: o.name, status: o.suspended ? "suspended" : "active", createdAt: o.createdAt, wallet: w ? { postedPoisha: w.postedPoisha, heldPoisha: w.heldPoisha } : null }; }); // no private content
}));

// ---------- break-glass ----------
router.get("/support-grants", E(async () => grants.list()));
router.post("/support-grants", E(async (req, res) => { res.status(201); return grants.request(pick(req.body, ["tenantId", "adminUserId", "caseRef", "reason", "scope", "hours"], ["tenantId", "caseRef", "reason", "scope"]), actor(req)); }));
router.post("/support-grants/:id/approve", E(async (req) => grants.decide(String(req.params.id), actor(req), true)));
router.post("/support-grants/:id/reject", E(async (req) => grants.decide(String(req.params.id), actor(req), false)));
router.post("/support-grants/:id/revoke", E(async (req) => grants.revoke(String(req.params.id), actor(req))));
// The only admin read of tenant chats: needs an approved, unexpired grant with conversations.read (AC-M01-02)
router.get("/tenants/:id/conversations", E(async (req) => {
  const tenantId = String(req.params.id);
  if (!(await M.Organization.exists({ _id: tenantId }))) throw fail(404, "Tenant not found");
  await grants.requireGrant(actor(req), tenantId, "conversations.read");
  return runTenant(tenantId, () => M.Conversation.find({ organizationId: tenantId }).select("customerName channel status lastMessage updatedAt").sort({ updatedAt: -1 }).limit(50).lean());
}));

// ---------- price books + model allowlist ----------
router.get("/price-books", E(async () => M.AisaPriceBook.find().sort({ version: -1 }).limit(50).lean()));
router.post("/price-books", E(async (req, res) => { res.status(201); return wallet.createPriceBook(pick(req.body, ["fxRate", "markup", "effectiveAt", "config"], ["fxRate", "markup"]), actor(req)); }));
router.post("/price-books/:id/publish", E(async (req) => wallet.publishPriceBook(String(req.params.id), actor(req))));
router.get("/models", E(async () => agents.listModels()));
router.post("/models/:id/enable", E(async (req) => agents.setModelEnabled(String(req.params.id), !!pick(req.body, ["enabled"]).enabled, actor(req))));

// ---------- wallet adjustments (reason, dual approval at or above the threshold, never an edit) ----------
router.get("/wallet-adjustments", E(async (req) => page(M.AisaAdjustment, req.query.state ? { state: String(req.query.state) } : {}, { limit: req.query.limit, cursor: req.query.cursor })));
router.post("/wallet-adjustments", E(async (req, res) => { const b = pick(req.body, ["tenantId", "amountPoisha", "reason"], ["tenantId", "amountPoisha", "reason"]); if (!(await M.Organization.exists({ _id: String(b.tenantId) }))) throw fail(404, "Tenant not found", "NOT_FOUND"); res.status(201); return wallet.requestAdjustment(String(b.tenantId), b, actor(req)); }));
router.post("/wallet-adjustments/:id/approve", E(async (req) => { const a = await M.AisaAdjustment.findById(String(req.params.id)).lean(); if (!a) throw fail(404, "Adjustment not found", "NOT_FOUND"); return wallet.approveAdjustment(a.organizationId, a._id, actor(req)); }));
router.post("/wallet-adjustments/:id/reject", E(async (req) => { const a = await M.AisaAdjustment.findById(String(req.params.id)).lean(); if (!a) throw fail(404, "Adjustment not found", "NOT_FOUND"); return wallet.rejectAdjustment(a.organizationId, a._id, actor(req)); }));
router.get("/tenants/:id/reconcile", E(async (req) => wallet.reconcile(String(req.params.id))));

router.get("/audit", E(async (req) => page(M.AisaPlatformAudit, {}, { limit: req.query.limit, cursor: req.query.cursor })));

module.exports = router;
