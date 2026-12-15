// AI Agent Builder (DIT-AISA-SRS-001 M04): named drafts, validation, immutable published versions, an atomic active pointer,
// rollback to any published version, per-channel enablement and a playground that can't send or commit (AC-M04-01..03).
const M = require("../models");
const { fail } = require("../lib/errors");
const { runSystem } = require("../lib/tenant");
const { sha256 } = require("./util");
const audit = require("./audit");
const { TOOL_NAMES } = require("./tools");

const LANGS = ["bn", "en", "mixed"];
const TONES = ["friendly", "formal", "concise", "warm"];
const CHANNELS = ["messenger", "instagram", "whatsapp", "website", "comments"];
const SECRETISH = /(api[_-]?key|password|secret|token|bearer\s+[a-z0-9]|sk-[a-z0-9]{8,}|\b01[3-9]\d{8}\b|\b\d{13,19}\b)/i;

// Self-hosted models are allowed by default; paid ones are listed but stay disabled until a Platform Admin opens the paid-AI lock
const DEFAULT_MODELS = [
  { provider: "ollama", modelKey: "qwen3:4b-instruct-2507-q4_K_M", capability: { text: true, tools: true, vision: false, audio: false, embeddings: false }, enabled: true, paid: false },
  { provider: "ollama", modelKey: "bge-m3", capability: { text: false, tools: false, vision: false, audio: false, embeddings: true }, enabled: true, paid: false },
  { provider: "llamacpp", modelKey: "local-default", capability: { text: true, tools: true, vision: false, audio: false, embeddings: false }, enabled: true, paid: false },
  { provider: "openrouter", modelKey: "openrouter/auto", capability: { text: true, tools: true, vision: true, audio: false, embeddings: false }, enabled: false, paid: true, providerKeyRef: "OPENROUTER (paid-AI lock)" },
];
async function seedModels() {
  await runSystem(async () => {
    for (const m of DEFAULT_MODELS) await M.AisaModel.updateOne({ provider: m.provider, modelKey: m.modelKey }, { $setOnInsert: m }, { upsert: true }).catch(() => {});
  });
}
const listModels = () => runSystem(() => M.AisaModel.find().sort({ paid: 1, provider: 1 }).lean());
// A paid model can be enabled only while the platform's paid-AI lock has an approved authorisation (AI-00 stays on by default)
async function setModelEnabled(id, enabled, actorId) {
  return runSystem(async () => {
    const m = await M.AisaModel.findById(id).lean();
    if (!m) throw fail(404, "Model not found", "NOT_FOUND");
    if (enabled && m.paid) {
      const open = await M.PaidApiAuthorisation.exists({ status: { $in: ["approved", "active"] }, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).catch(() => null);
      if (!open) throw fail(409, "Paid AI is locked: approve a paid-AI authorisation first (Super Admin → AI → Paid-AI lock)", "PAID_AI_LOCKED");
    }
    const out = await M.AisaModel.findByIdAndUpdate(id, { $set: { enabled: !!enabled } }, { new: true }).lean();
    await audit.platform(actorId, enabled ? "model.enabled" : "model.disabled", `model:${m.provider}/${m.modelKey}`, "");
    return out;
  });
}

const DEFAULT_CONFIG = {
  persona: "Helpful shop assistant", language: "bn", tone: "friendly", greeting: "আসসালামু আলাইকুম! কীভাবে সাহায্য করতে পারি?",
  businessHours: { timezone: "Asia/Dhaka", open: "09:00", close: "22:00", days: [0, 1, 2, 3, 4, 5, 6] },
  escalation: { lowConfidence: 0.45, maxFailedAnswers: 2, keywords: ["human", "মানুষ", "complaint", "অভিযোগ"] },
  allowedChannels: ["messenger"], allowedTools: ["search_products", "get_variant", "search_knowledge", "quote_delivery", "draft_order", "confirm_order", "get_order_status", "create_lead", "request_handoff"],
  allowedCategories: [], instructions: { dos: [], donts: [] }, modelKey: "qwen3:4b-instruct-2507-q4_K_M", knowledgeSourceIds: [],
  limits: { maxToolRounds: 3, maxResponseChars: 900, maxSpendPoishaPerRun: 500 },
};

// Every problem that blocks publishing, with the field it belongs to ("why blocked")
async function validate(org, config) {
  const c = config || {}, problems = [];
  if (!LANGS.includes(c.language)) problems.push({ field: "language", message: `Language must be one of ${LANGS.join(", ")}` });
  if (c.tone && !TONES.includes(c.tone)) problems.push({ field: "tone", message: `Tone must be one of ${TONES.join(", ")}` });
  if (!String(c.persona || "").trim()) problems.push({ field: "persona", message: "Persona is required" });
  const tools = [].concat(c.allowedTools || []);
  const unknown = tools.filter((t) => !TOOL_NAMES.includes(t));
  if (unknown.length) problems.push({ field: "allowedTools", message: `Not an allowlisted tool: ${unknown.join(", ")}` });
  const ch = [].concat(c.allowedChannels || []);
  if (!ch.length || ch.some((x) => !CHANNELS.includes(x))) problems.push({ field: "allowedChannels", message: `Choose channels from ${CHANNELS.join(", ")}` });
  const lim = c.limits || {};
  if (!(Number.isInteger(lim.maxToolRounds) && lim.maxToolRounds >= 0 && lim.maxToolRounds <= 5)) problems.push({ field: "limits.maxToolRounds", message: "Tool rounds must be a whole number from 0 to 5" });
  if (!(Number.isInteger(lim.maxResponseChars) && lim.maxResponseChars >= 80 && lim.maxResponseChars <= 4000)) problems.push({ field: "limits.maxResponseChars", message: "Response length must be 80–4000 characters" });
  if (!(Number.isInteger(lim.maxSpendPoishaPerRun) && lim.maxSpendPoishaPerRun >= 0)) problems.push({ field: "limits.maxSpendPoishaPerRun", message: "Spend limit is whole poisha" });
  const text = JSON.stringify([c.persona, c.greeting, c.instructions]);
  if (SECRETISH.test(text)) problems.push({ field: "instructions", message: "Instructions must not contain secrets, keys, phone or card numbers" });
  const model = c.modelKey ? await runSystem(() => M.AisaModel.findOne({ modelKey: c.modelKey }).lean()) : null;
  if (!model) problems.push({ field: "modelKey", message: "Choose a model from the allowlist" });
  else {
    if (!model.enabled) problems.push({ field: "modelKey", message: model.paid ? "This paid model is locked (paid AI is off)" : "This model is disabled by the platform" });
    if (!model.capability?.text) problems.push({ field: "modelKey", message: "This model can't write chat answers" });
    if (tools.length && !model.capability?.tools) problems.push({ field: "modelKey", message: "This model does not support tool calling; remove tools or choose another model" });
  }
  for (const id of [].concat(c.knowledgeSourceIds || [])) {
    const ready = await M.AisaKnowledgeVersion.exists({ organizationId: org, sourceId: String(id), status: "ready", approvedAt: { $ne: null } });
    const legacy = ready ? true : await M.KnowledgeSource.exists({ organizationId: org, _id: String(id) });
    if (!ready && !legacy) problems.push({ field: "knowledgeSourceIds", message: `Knowledge source ${id} is not approved and ready` });
  }
  return problems;
}

// Onboarding gate (AC-M02-02): an unverified or incomplete workspace can't publish a live agent
async function readiness(org) {
  const o = await runSystem(() => M.Organization.findById(org).lean());
  const blocks = [];
  if (!o) blocks.push("Workspace not found");
  else {
    if (o.suspended) blocks.push("The workspace is suspended");
    if (!String(o.name || "").trim() || o.name === "My business") blocks.push("Add the business name in Settings");
    const owner = await runSystem(() => M.User.findOne({ organizationId: org }).select("emailVerified emailVerifiedAt verifiedAt").lean());
    if (owner && owner.emailVerified === false) blocks.push("Verify the owner's email address");
  }
  return blocks;
}

async function create(org, { name, config = {} }, actorId) {
  if (!String(name || "").trim()) throw fail(400, "Name the agent", "REQUIRED");
  const a = await M.AisaAgent.create({ organizationId: org, createdBy: actorId, name: String(name).trim().slice(0, 80), draft: { ...DEFAULT_CONFIG, ...config }, revision: 0 });
  return a.toObject();
}
async function get(org, id) {
  const a = await M.AisaAgent.findOne({ _id: id, organizationId: org }).lean();
  if (!a) throw fail(404, "Agent not found", "NOT_FOUND");
  return a;
}
// Draft edits check the revision the editor saw (optimistic concurrency)
async function saveDraft(org, id, { config, expectedRevision }, actorId) {
  const a = await get(org, id);
  const merged = { ...DEFAULT_CONFIG, ...a.draft, ...(config || {}) };
  const out = await M.AisaAgent.findOneAndUpdate({ _id: id, organizationId: org, revision: Number(expectedRevision ?? a.revision) }, { $set: { draft: merged }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!out) throw fail(409, "Someone else changed this agent; reload and try again", "REVISION_CONFLICT");
  await audit.tenant(org, { actorId, action: "agent.draft_saved", entityType: "agent", entityId: id });
  return out;
}

// Publish: validate, write an immutable version, then switch the active pointer only if the revision is unchanged (AC-M04-03)
async function publish(org, id, { expectedRevision }, actorId) {
  const a = await get(org, id);
  if (expectedRevision !== undefined && Number(expectedRevision) !== a.revision) throw fail(409, "Someone else changed this agent; reload and try again", "REVISION_CONFLICT");
  const problems = [...(await validate(org, a.draft)).map((p) => ({ ...p })), ...(await readiness(org)).map((m) => ({ field: "workspace", message: m }))];
  if (problems.length) throw Object.assign(fail(422, `Publishing is blocked: ${problems.map((p) => p.message).join("; ")}`, "PUBLISH_BLOCKED"), { fieldErrors: Object.fromEntries(problems.map((p) => [p.field, p.message])) });
  const last = await M.AisaAgentVersion.findOne({ organizationId: org, agentId: id }).sort({ versionNo: -1 }).select("versionNo").lean();
  let v;
  try { v = await M.AisaAgentVersion.create({ organizationId: org, agentId: id, versionNo: (last?.versionNo || 0) + 1, config: a.draft, modelKey: a.draft.modelKey, authorId: actorId, checksum: sha256(a.draft) }); }
  catch (e) { if (require("./util").isDup(e)) throw fail(409, "Someone else published this agent at the same time; reload", "REVISION_CONFLICT"); throw e; }
  const out = await M.AisaAgent.findOneAndUpdate({ _id: id, organizationId: org, revision: a.revision }, { $set: { activeVersionId: v._id }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!out) throw fail(409, "Someone else published or changed this agent at the same time; reload", "REVISION_CONFLICT"); // the version row stays, unused
  await audit.tenant(org, { actorId, action: "agent.published", entityType: "agent", entityId: id, after: { versionNo: v.versionNo } });
  return { agent: out, version: v.toObject() };
}

// Rollback: the active pointer goes back to an earlier published version; its exact settings become the draft again
async function rollback(org, id, { versionId, expectedRevision }, actorId) {
  const a = await get(org, id);
  const v = await M.AisaAgentVersion.findOne({ _id: versionId, organizationId: org, agentId: id }).lean();
  if (!v) throw fail(404, "Version not found", "NOT_FOUND");
  const out = await M.AisaAgent.findOneAndUpdate({ _id: id, organizationId: org, revision: Number(expectedRevision ?? a.revision) }, { $set: { activeVersionId: v._id, draft: v.config }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!out) throw fail(409, "Someone else changed this agent; reload and try again", "REVISION_CONFLICT");
  await audit.tenant(org, { actorId, action: "agent.rolled_back", entityType: "agent", entityId: id, after: { versionNo: v.versionNo } });
  return { agent: out, version: v };
}

const versions = (org, id) => M.AisaAgentVersion.find({ organizationId: org, agentId: id }).sort({ versionNo: -1 }).lean();

async function setChannel(org, id, channel, enabled, actorId) {
  if (!CHANNELS.includes(channel)) throw fail(400, "Unknown channel", "INVALID");
  const a = await get(org, id);
  if (enabled && !a.activeVersionId) throw fail(422, "Publish the agent before enabling it on a channel", "NOT_PUBLISHED");
  const row = await M.AisaAgentChannel.findOneAndUpdate({ organizationId: org, channel }, { $set: { agentId: id, enabled: !!enabled } }, { upsert: true, new: true }).lean();
  await M.AisaAgent.updateOne({ _id: id, organizationId: org }, { $set: { enabled: !!enabled || (await M.AisaAgentChannel.exists({ organizationId: org, agentId: id, enabled: true })) !== null } });
  await audit.tenant(org, { actorId, action: enabled ? "agent.channel_enabled" : "agent.channel_disabled", entityType: "agent", entityId: id, after: { channel } });
  return row;
}

// The version that answers on a channel right now (null = no published agent enabled there)
async function activeFor(org, channel) {
  const link = await M.AisaAgentChannel.findOne({ organizationId: org, channel, enabled: true }).lean();
  if (!link) return null;
  const a = await M.AisaAgent.findOne({ _id: link.agentId, organizationId: org }).lean();
  return a?.activeVersionId ? M.AisaAgentVersion.findOne({ _id: a.activeVersionId, organizationId: org }).lean() : null;
}

// Playground: tools run in "playground" mode: reads are real, every side effect is mocked; nothing is sent or created (AC-M04-01)
async function playground(org, id, { message, toolCalls = [] }) {
  const a = await get(org, id);
  const tools = require("./tools");
  const results = [];
  for (const call of [].concat(toolCalls).slice(0, a.draft?.limits?.maxToolRounds ?? 3)) {
    if (!(a.draft.allowedTools || []).includes(call.name)) { results.push({ name: call.name, result: { ok: false, data: null, code: "TOOL_NOT_ALLOWED", retryable: false } }); continue; }
    results.push({ name: call.name, result: await tools.run(call.name, call.args || {}, { org, conversationId: null, actorId: "playground", generation: 0, playground: true }) });
  }
  return { label: "Playground: test only, nothing was sent and no order or booking was created", message: String(message || "").slice(0, 1000), results, usage: { label: "sandbox", chargedPoisha: 0 } };
}

module.exports = { DEFAULT_CONFIG, DEFAULT_MODELS, LANGS, CHANNELS, seedModels, listModels, setModelEnabled, validate, readiness, create, get, saveDraft, publish, rollback, versions, setChannel, activeFor, playground };
