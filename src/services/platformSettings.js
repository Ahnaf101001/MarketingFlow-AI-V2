// Settings of the whole platform, changed by the Super Admin (Admin → System settings). Saved in one Setting record.
// current() answers at once from memory (blockedReason needs that); a change reaches the other processes within 15 s.
const mongoose = require("mongoose");
const { Setting } = require("../models");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");

const ID = "platform";
const DEFAULTS = {
  currency: "BDT",
  trialDays: 14, // a new shop's free time, 0 = no end
  graceDays: 3, // a shop still works this long after its end date
  reminderDays: [7, 3, 1],
  invoiceDueDays: 7,
  sellerName: "MarketingFlow AI", sellerAddress: "", sellerEmail: "", sellerTaxId: "", // printed on invoices and receipts
  payTo: "", // how customers pay, e.g. the bKash number: shown on their Billing page
  requireAdminMfa: !require("../config").SANDBOX, // every Super Admin has to use two-step login (on by default outside the sandbox, SRS 15)
  aiTargetCost: 0, // alert above this self-hosted cost per request; 0 = AI_TARGET_COST_PER_REQUEST
};
let saved = {}, readAt = 0, reading = null;

function load() {
  return (reading ||= runSystem(() => Setting.findById(ID).lean()).then((s) => { saved = s?.value || {}; readAt = Date.now(); return { ...DEFAULTS, ...saved }; }).finally(() => { reading = null; }));
}
function current() {
  if (Date.now() - readAt > 15000 && mongoose.connection.readyState === 1) { readAt = Date.now(); load().catch((e) => console.warn("settings:", e.message)); }
  return { ...DEFAULTS, ...saved };
}

const whole = (v, name, lo, hi) => { const n = Number(v); if (v === "" || v === null || !Number.isInteger(n) || n < lo || n > hi) throw fail(400, `${name}: write a whole number from ${lo} to ${hi}`); return n; };
const text = (v, max) => String(v ?? "").trim().slice(0, max);
// Checks what was typed; only known settings are taken
function clean(b) {
  const out = {};
  if (b.currency !== undefined) { const c = text(b.currency, 5).toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw fail(400, "Currency: three letters like BDT"); out.currency = c; }
  if (b.trialDays !== undefined) out.trialDays = whole(b.trialDays, "Trial days", 0, 365);
  if (b.graceDays !== undefined) out.graceDays = whole(b.graceDays, "Grace days", 0, 90);
  if (b.invoiceDueDays !== undefined) out.invoiceDueDays = whole(b.invoiceDueDays, "Days to pay", 1, 90);
  if (b.reminderDays !== undefined) {
    const list = [...new Set([].concat(b.reminderDays).flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean).map((x) => whole(x, "Reminder days", 0, 365)))].sort((x, y) => y - x);
    if (!list.length || list.length > 10) throw fail(400, "Reminder days: 1 to 10 numbers like 7, 3, 1");
    out.reminderDays = list;
  }
  for (const [k, max] of [["sellerName", 120], ["sellerAddress", 300], ["sellerEmail", 120], ["sellerTaxId", 60], ["payTo", 500]]) if (b[k] !== undefined) out[k] = text(b[k], max);
  if (out.sellerName === "") throw fail(400, "Write the seller's name (printed on invoices)");
  if (b.requireAdminMfa !== undefined) out.requireAdminMfa = b.requireAdminMfa === true;
  if (b.aiTargetCost !== undefined) { const n = Number(b.aiTargetCost); if (!(n >= 0 && n <= 1e6)) throw fail(400, "Target cost: a number"); out.aiTargetCost = n; }
  return out;
}
async function save(body) {
  const before = await load();
  const after = { ...before, ...clean(body) };
  await runSystem(() => Setting.updateOne({ _id: ID }, { $set: { value: after } }, { upsert: true }));
  await load();
  return { before, after };
}

module.exports = { DEFAULTS, load, current, clean, save };
