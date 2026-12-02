// The ONLY file that may talk to a paid AI service (SRS 11.7). scripts/check-paid-ai.js fails the build if another
// file does. Everything here is off until a Super Admin, with a fresh MFA code, makes an authorisation that has a
// reason, a scope, a monthly cap and an end date. Every call is written to the audit log and counted against the cap.
const { AiProvider, PaidApiAuthorisation, Organization } = require("../models");
const { openAiFormat } = require("./providers");
const { encrypt, decrypt } = require("../lib/crypto");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const { audit } = require("../platform/audit");

// Known OpenAI-compatible addresses (without /v1). Prices in taka per 1,000 tokens are typed in by the Super Admin.
const PRESETS = { openai: "https://api.openai.com", groq: "https://api.groq.com/openai", gemini: "https://generativelanguage.googleapis.com/v1beta/openai", anthropic: "https://api.anthropic.com", openrouter: "https://openrouter.ai/api" };

const month = () => new Date().toISOString().slice(0, 7);

async function activeAuthorisation(org, task) {
  return runSystem(async () => {
    const now = new Date();
    const rows = await PaidApiAuthorisation.find({ revokedAt: null, expiresAt: { $gt: now } }).lean();
    if (!rows.length) return null;
    const plan = (await Organization.findById(org).select("plan").lean())?.plan;
    for (const a of rows) {
      if (a.tasks.length && !a.tasks.includes(task)) continue;
      if (a.orgs.length && !a.orgs.includes(org)) continue;
      if (a.plans.length && !a.plans.includes(plan)) continue;
      if ((a.spent?.[month()] || 0) >= a.monthlyCap) continue; // cap reached: paid calls stop (AI-LOCK-03)
      const p = await AiProvider.findOne({ key: a.providerKey, paid: true, enabled: true }).select("+apiKey").lean();
      if (p?.apiKey) return { authorisation: a, provider: p };
    }
    return null;
  });
}

async function chat(org, task, { authorisation, provider }, modelName, params, costPer1k) {
  const key = decrypt(provider.apiKey);
  const adapter = openAiFormat((provider.baseUrl || PRESETS[provider.key] || "").replace(/\/(v1)?\/?$/, ""), "paid", { Authorization: `Bearer ${key}` });
  const estimate = ((JSON.stringify(params.messages).length / 3 + (params.maxTokens || 800)) / 1000) * costPer1k;
  // take the estimate off the cap first, so two calls at once can't go over it
  const field = `spent.${month()}`;
  const claimed = await runSystem(() => PaidApiAuthorisation.updateOne(
    { _id: authorisation._id, revokedAt: null, expiresAt: { $gt: new Date() }, $expr: { $lte: [{ $add: [{ $ifNull: [`$${field}`, 0] }, estimate] }, "$monthlyCap"] } },
    { $inc: { [field]: estimate } }));
  if (!claimed.modifiedCount) throw fail(402, "The paid AI budget for this month is used up");
  try {
    const r = await adapter.chat({ ...params, model: modelName });
    const cost = ((r.inputTokens + r.outputTokens) / 1000) * costPer1k;
    await runSystem(() => PaidApiAuthorisation.updateOne({ _id: authorisation._id }, { $inc: { [field]: cost - estimate } }));
    await audit(org, "ai.paid_call", { entity: "PaidApiAuthorisation", entityId: authorisation._id, summary: `${provider.key}/${modelName} ${task} cost ${cost.toFixed(4)}`, actorType: "ai" });
    return { ...r, cost };
  } catch (e) {
    await runSystem(() => PaidApiAuthorisation.updateOne({ _id: authorisation._id }, { $inc: { [field]: -estimate } }));
    throw e;
  }
}

async function saveProvider({ key, baseUrl, apiKey, enabled }) {
  if (!PRESETS[key] && !/^https:\/\//.test(baseUrl || "")) throw fail(400, "Choose a provider, or write its https address");
  return AiProvider.findOneAndUpdate({ key }, { key, kind: "paid", paid: true, baseUrl: baseUrl || PRESETS[key], enabled: !!enabled, ...(apiKey ? { apiKey: encrypt(apiKey) } : {}) }, { upsert: true, new: true });
}

module.exports = { PRESETS, activeAuthorisation, chat, saveProvider, month };
