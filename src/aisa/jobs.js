// Timers of the DIT-AISA-SRS-001 layer (run by src/jobs.js in system context): due follow-ups, workflow runs waiting after a
// delay, expired booking holds, the daily wallet reconciliation. Each one only touches workspaces that use the feature.
const M = require("../models");
const { runTenant } = require("../lib/tenant");

const orgsWith = async (Model, filter) => (await Model.distinct("organizationId", filter)).map(String);

async function followupsDue() {
  const followups = require("./followups"), messenger = require("../services/messenger");
  for (const org of await orgsWith(M.AisaFollowup, { state: "scheduled", runAt: { $lte: new Date() } })) {
    await runTenant(org, () => followups.runDue(org, async (conv, text) => { const m = await messenger.reply(org, conv, "ai", text); await conv.save(); if (m.error) throw new Error(m.error); return m; })).catch((e) => console.warn(`followups ${org}:`, e.message));
  }
}
async function workflowsDue() {
  const wf = require("./workflows");
  for (const org of await orgsWith(M.AisaWorkflowRun, { state: "running", nextRunAt: { $lte: new Date() } })) await runTenant(org, () => wf.resumeDue(org)).catch((e) => console.warn(`workflows ${org}:`, e.message));
}
async function expireHolds() {
  const booking = require("./booking");
  for (const org of await orgsWith(M.AisaBooking, { status: "hold", expiresAt: { $lte: new Date() } })) await runTenant(org, () => booking.expireHolds(org)).catch((e) => console.warn(`holds ${org}:`, e.message));
}
async function reconcileWallets() {
  const wallet = require("./wallet"), audit = require("./audit");
  for (const org of await orgsWith(M.AisaWallet, {})) {
    const r = await runTenant(org, () => wallet.reconcile(org)).catch(() => null);
    if (r && !r.ok) await audit.platform(null, "wallet.reconcile.variance", `tenant:${org}`, `posted ${r.postedVariance}, held ${r.heldVariance}`, r);
  }
}

module.exports = { followupsDue, workflowsDue, expireHolds, reconcileWallets };
