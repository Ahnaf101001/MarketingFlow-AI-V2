// Safe workflow builder (DIT-AISA-SRS-001 M20). A workflow is a small graph of allowlisted node types; no code, SQL or URL.
// Validation: one trigger, known node types, edges to existing nodes, acyclic, bounded size, references in the same tenant (AC-M20-01).
// Execution: one run per (version, event key) and one step per (run, node), so a replayed event does each side effect once
// (AC-M20-02). A paused workflow does nothing more, also inside a run that already started (AC-M20-03).
const M = require("../models");
const { fail } = require("../lib/errors");
const { opKey, isDup } = require("./util");
const audit = require("./audit");

const NODE_TYPES = ["trigger", "filter", "condition", "delay", "tag", "assign", "approved_reply", "followup", "handoff", "draft_order", "draft_booking"];
const SIDE_EFFECTS = new Set(["tag", "assign", "approved_reply", "followup", "handoff", "draft_order", "draft_booking"]);
const TRIGGERS = ["message.received", "order.created", "order.delivered", "comment.received", "lead.created", "booking.confirmed", "conversation.idle"];
const MAX_NODES = 40;
const FORBIDDEN_KEYS = /^(code|script|sql|query|url|http|webhook|eval|function|command)$/i;
const OPS = { eq: (a, b) => a === b, ne: (a, b) => a !== b, contains: (a, b) => String(a ?? "").toLowerCase().includes(String(b).toLowerCase()), gt: (a, b) => Number(a) > Number(b), lt: (a, b) => Number(a) < Number(b), exists: (a) => a !== undefined && a !== null && a !== "" };
const FIELDS = ["text", "channel", "total", "status", "language", "tag", "source"]; // what conditions may read of an event

async function validate(org, graph) {
  const problems = [];
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [], edges = Array.isArray(graph?.edges) ? graph.edges : [];
  if (!nodes.length) problems.push("Add at least a trigger node");
  if (nodes.length > MAX_NODES) problems.push(`At most ${MAX_NODES} nodes`);
  const ids = new Set();
  for (const n of nodes) {
    if (!n || typeof n.id !== "string" || !n.id) { problems.push("Every node needs an id"); continue; }
    if (ids.has(n.id)) problems.push(`Duplicate node id ${n.id}`);
    ids.add(n.id);
    if (!NODE_TYPES.includes(n.type)) problems.push(`Node ${n.id}: type "${n.type}" is not allowed`);
    const deep = (o, d = 0) => o && typeof o === "object" && d < 6 && Object.entries(o).some(([k, v]) => FORBIDDEN_KEYS.test(k) || deep(v, d + 1));
    if (deep(n.config)) problems.push(`Node ${n.id}: code, SQL or URL settings are not allowed`);
  }
  const triggers = nodes.filter((n) => n.type === "trigger");
  if (triggers.length !== 1) problems.push("Exactly one trigger node is needed");
  else if (!TRIGGERS.includes(triggers[0].config?.event)) problems.push(`The trigger must be one of: ${TRIGGERS.join(", ")}`);
  for (const e of edges) if (!ids.has(e?.from) || !ids.has(e?.to)) problems.push(`Edge ${e?.from} → ${e?.to} points to a missing node`);
  // acyclic: depth-first search with colours
  const out = new Map([...ids].map((i) => [i, edges.filter((e) => e.from === i).map((e) => e.to)]));
  const colour = new Map();
  const visit = (i) => { if (colour.get(i) === 1) return true; if (colour.get(i) === 2) return false; colour.set(i, 1); for (const j of out.get(i) || []) if (ids.has(j) && visit(j)) return true; colour.set(i, 2); return false; };
  if ([...ids].some((i) => visit(i))) problems.push("The workflow has a cycle");
  for (const n of nodes) {
    const c = n.config || {};
    if (n.type === "condition" || n.type === "filter") { if (!FIELDS.includes(c.field) || !OPS[c.op]) problems.push(`Node ${n.id}: choose a field (${FIELDS.join(", ")}) and an operator`); }
    if (n.type === "delay" && !(Number.isInteger(c.minutes) && c.minutes >= 1 && c.minutes <= 7 * 1440)) problems.push(`Node ${n.id}: delay is 1 minute to 7 days`);
    // references must exist in THIS tenant (a cross-tenant id is just "not found")
    if (n.type === "tag" && !(c.tagId && (await M.AisaTag.exists({ organizationId: org, _id: String(c.tagId) })))) problems.push(`Node ${n.id}: tag not found in this workspace`);
    if (n.type === "approved_reply") { const t = c.templateId ? await M.AisaChannelTemplate.findOne({ organizationId: org, _id: String(c.templateId) }).lean() : null; if (!t) problems.push(`Node ${n.id}: template not found in this workspace`); else if (t.approvalState !== "approved") problems.push(`Node ${n.id}: template is not approved`); }
    if (n.type === "followup" && !(c.ruleId && (await M.AisaFollowupRule.exists({ organizationId: org, _id: String(c.ruleId) })))) problems.push(`Node ${n.id}: follow-up rule not found in this workspace`);
    if (n.type === "assign" && c.userId) { const u = await M.User.exists({ _id: String(c.userId), organizationId: org }); const m = u ? true : await M.Membership.exists({ organizationId: org, userId: String(c.userId), status: "active" }); if (!m) problems.push(`Node ${n.id}: that person is not in this workspace`); }
  }
  return problems;
}

async function create(org, { name, graph }, actorId) {
  if (!String(name || "").trim()) throw fail(400, "Name the workflow", "REQUIRED");
  return (await M.AisaWorkflow.create({ organizationId: org, createdBy: actorId, name: String(name).trim().slice(0, 80), draft: graph || { nodes: [{ id: "t", type: "trigger", config: { event: "message.received" } }], edges: [] } })).toObject();
}
async function saveDraft(org, id, { graph, expectedRevision }) {
  const w = await M.AisaWorkflow.findOne({ _id: id, organizationId: org }).lean();
  if (!w) throw fail(404, "Workflow not found", "NOT_FOUND");
  const out = await M.AisaWorkflow.findOneAndUpdate({ _id: id, organizationId: org, revision: Number(expectedRevision ?? w.revision) }, { $set: { draft: graph }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!out) throw fail(409, "Someone else changed this workflow; reload", "REVISION_CONFLICT");
  return out;
}
async function publish(org, id, actorId) {
  const w = await M.AisaWorkflow.findOne({ _id: id, organizationId: org }).lean();
  if (!w) throw fail(404, "Workflow not found", "NOT_FOUND");
  const problems = await validate(org, w.draft);
  if (problems.length) throw Object.assign(fail(422, `Publishing is blocked: ${problems.join("; ")}`, "INVALID_GRAPH"), { fieldErrors: { graph: problems.join("; ") } });
  const last = await M.AisaWorkflowVersion.findOne({ organizationId: org, workflowId: id }).sort({ versionNo: -1 }).lean();
  const v = await M.AisaWorkflowVersion.create({ organizationId: org, workflowId: id, versionNo: (last?.versionNo || 0) + 1, graph: w.draft, trigger: w.draft.nodes.find((n) => n.type === "trigger").config.event });
  const out = await M.AisaWorkflow.findOneAndUpdate({ _id: id, organizationId: org }, { $set: { activeVersionId: v._id, enabled: true }, $inc: { revision: 1 } }, { new: true }).lean();
  await audit.tenant(org, { actorId, action: "workflow.published", entityType: "workflow", entityId: id, after: { versionNo: v.versionNo } });
  return { workflow: out, version: v.toObject() };
}
async function setEnabled(org, id, enabled, actorId) {
  const w = await M.AisaWorkflow.findOneAndUpdate({ _id: id, organizationId: org, ...(enabled ? { activeVersionId: { $ne: null } } : {}) }, { $set: { enabled: !!enabled } }, { new: true }).lean();
  if (!w) throw fail(enabled ? 422 : 404, enabled ? "Publish the workflow first" : "Workflow not found", enabled ? "NOT_PUBLISHED" : "NOT_FOUND");
  if (!enabled) await M.AisaWorkflowRun.updateMany({ organizationId: org, workflowVersionId: w.activeVersionId, state: "running" }, { $set: { state: "stopped" } });
  await audit.tenant(org, { actorId, action: enabled ? "workflow.resumed" : "workflow.paused", entityType: "workflow", entityId: id });
  return w;
}

// The default side effects: all inside the tenant, all through existing safe services
const EFFECTS = {
  async tag(org, c, ev) { if (ev.conversationId) await M.AisaEntityTag.updateOne({ organizationId: org, tagId: String(c.tagId), entityType: "conversation", entityId: String(ev.conversationId) }, { $setOnInsert: { organizationId: org, tagId: String(c.tagId), entityType: "conversation", entityId: String(ev.conversationId) } }, { upsert: true }); return { tagged: !!ev.conversationId }; },
  async assign(org, c, ev) { if (ev.conversationId) await M.Conversation.updateOne({ _id: String(ev.conversationId), organizationId: org }, { $set: { assignedTo: c.userId || null } }, { timestamps: false }); return { assigned: c.userId || null }; },
  async approved_reply(org, c, ev, key) { await M.AisaOutbox.create({ organizationId: org, eventType: "message.send", aggregateType: "conversation", aggregateId: ev.conversationId || null, payload: { templateId: c.templateId }, operationKey: key, sequence: require("./realtime").seq() }).catch((e) => { if (!isDup(e)) throw e; }); return { queued: true }; },
  async followup(org, c, ev) { if (!ev.conversationId) return { skipped: "no conversation" }; const f = await require("./followups").schedule(org, { ruleId: c.ruleId, conversationId: ev.conversationId, triggerKey: `wf:${ev.key}` }); return { followupId: f._id }; },
  async handoff(org, c, ev) { if (!ev.conversationId) return { skipped: "no conversation" }; const g = await require("./generation").bump(org, ev.conversationId, "HUMAN_PENDING"); await M.Conversation.updateOne({ _id: String(ev.conversationId), organizationId: org }, { $set: { aiPaused: true, status: "needs_human", handoffReason: String(c.reason || "workflow") } }, { timestamps: false }); return { generation: g }; },
  async draft_order(org, c, ev, key) { await M.AisaOutbox.create({ organizationId: org, eventType: "order.draft_suggested", aggregateType: "conversation", aggregateId: ev.conversationId || null, payload: {}, operationKey: key, sequence: require("./realtime").seq() }).catch((e) => { if (!isDup(e)) throw e; }); return { suggested: true }; },
  async draft_booking(org, c, ev, key) { await M.AisaOutbox.create({ organizationId: org, eventType: "booking.draft_suggested", aggregateType: "conversation", aggregateId: ev.conversationId || null, payload: { serviceId: c.serviceId || null }, operationKey: key, sequence: require("./realtime").seq() }).catch((e) => { if (!isDup(e)) throw e; }); return { suggested: true }; },
};

function nextNodes(graph, node, branch) {
  return (graph.edges || []).filter((e) => e.from === node.id && (branch === undefined || e.label === undefined || String(e.label) === String(branch))).map((e) => graph.nodes.find((n) => n.id === e.to)).filter(Boolean);
}

// event = { key, type, conversationId?, data: { text, channel, total, … } }. dryRun: a trace with no side effect (synthetic test).
async function execute(org, versionOrGraph, event, { dryRun = false, workflowId = null, effects = EFFECTS, resumeRun = null } = {}) {
  const graph = versionOrGraph.graph || versionOrGraph;
  let run = resumeRun;
  if (!dryRun && !run) {
    try { run = (await M.AisaWorkflowRun.create({ organizationId: org, workflowVersionId: versionOrGraph._id, eventKey: String(event.key), state: "running", cursor: { queue: [graph.nodes.find((n) => n.type === "trigger").id] } })).toObject(); }
    catch (e) { if (isDup(e)) return { replayed: true, run: await M.AisaWorkflowRun.findOne({ organizationId: org, workflowVersionId: versionOrGraph._id, eventKey: String(event.key) }).lean() }; throw e; }
  }
  const trace = [...(run?.trace || [])];
  const queue = [...(run?.cursor?.queue || [graph.nodes.find((n) => n.type === "trigger").id])];
  let steps = 0;
  while (queue.length && steps++ < MAX_NODES * 2) {
    const nextId = queue.shift();
    const node = graph.nodes.find((n) => n.id === nextId);
    if (!node) continue;
    const c = node.config || {};
    if (node.type === "trigger") { if (c.event !== event.type) { trace.push({ node: node.id, result: "not this trigger" }); break; } queue.push(...nextNodes(graph, node).map((n) => n.id)); trace.push({ node: node.id, result: "matched" }); continue; }
    if (node.type === "filter" || node.type === "condition") {
      const pass = OPS[c.op](event.data?.[c.field], c.value);
      trace.push({ node: node.id, result: pass });
      if (node.type === "filter" && !pass) continue;
      queue.push(...nextNodes(graph, node, node.type === "condition" ? pass : undefined).map((n) => n.id));
      continue;
    }
    if (node.type === "delay" && !dryRun) {
      const rest = [...nextNodes(graph, node).map((n) => n.id), ...queue];
      trace.push({ node: node.id, result: `wait ${c.minutes} min` });
      await M.AisaWorkflowRun.updateOne({ _id: run._id, organizationId: org }, { $set: { cursor: { queue: rest, event: { type: event.type, conversationId: event.conversationId || null, data: event.data || {} } }, trace, nextRunAt: new Date(Date.now() + c.minutes * 60000) } });
      return { run: { ...run, state: "running" }, trace, waiting: true };
    }
    if (node.type === "delay") { trace.push({ node: node.id, result: `would wait ${c.minutes} min` }); queue.push(...nextNodes(graph, node).map((n) => n.id)); continue; }
    if (SIDE_EFFECTS.has(node.type)) {
      if (dryRun) { trace.push({ node: node.id, result: `would ${node.type}` }); queue.push(...nextNodes(graph, node).map((n) => n.id)); continue; }
      // paused meanwhile → stop before the side effect (AC-M20-03)
      const live = workflowId ? await M.AisaWorkflow.findOne({ _id: workflowId, organizationId: org }).select("enabled activeVersionId").lean() : { enabled: true };
      if (!live?.enabled) { trace.push({ node: node.id, result: "stopped: workflow paused" }); await M.AisaWorkflowRun.updateOne({ _id: run._id, organizationId: org }, { $set: { state: "stopped", trace } }); return { run: { ...run, state: "stopped" }, trace }; }
      const key = opKey(org, run._id, node.id);
      try {
        await M.AisaWorkflowStep.create({ organizationId: org, workflowRunId: run._id, nodeId: node.id, operationKey: key, state: "done" });
      } catch (e) { if (isDup(e)) { trace.push({ node: node.id, result: "already done" }); queue.push(...nextNodes(graph, node).map((n) => n.id)); continue; } throw e; }
      try {
        const output = await effects[node.type](org, c, event, key);
        await M.AisaWorkflowStep.updateOne({ organizationId: org, operationKey: key }, { $set: { output } });
        trace.push({ node: node.id, result: node.type, output });
      } catch (e) {
        await M.AisaWorkflowStep.updateOne({ organizationId: org, operationKey: key }, { $set: { state: "failed", output: { error: String(e.message).slice(0, 200) } } });
        await M.AisaWorkflowRun.updateOne({ _id: run._id, organizationId: org }, { $set: { state: "failed", trace: [...trace, { node: node.id, error: String(e.message).slice(0, 200) }] } });
        return { run: { ...run, state: "failed" }, trace };
      }
      queue.push(...nextNodes(graph, node).map((n) => n.id));
    }
  }
  if (!dryRun) await M.AisaWorkflowRun.updateOne({ _id: run._id, organizationId: org }, { $set: { state: "completed", trace, cursor: {}, nextRunAt: null } });
  return { run: dryRun ? { state: "dry_run" } : { ...run, state: "completed" }, trace };
}

// Live events → every enabled workflow whose active version listens to this event type
async function dispatch(org, event) {
  const flows = await M.AisaWorkflow.find({ organizationId: org, enabled: true, activeVersionId: { $ne: null } }).lean();
  const out = [];
  for (const w of flows) {
    const v = await M.AisaWorkflowVersion.findOne({ _id: w.activeVersionId, organizationId: org }).lean();
    if (v?.trigger === event.type) out.push(await execute(org, v, event, { workflowId: w._id }).catch((e) => ({ error: e.message })));
  }
  return out;
}

// Runs waiting after a delay node continue here (worker)
async function resumeDue(org) {
  const due = await M.AisaWorkflowRun.find({ organizationId: org, state: "running", nextRunAt: { $lte: new Date() } }).limit(50).lean();
  for (const r of due) {
    const v = await M.AisaWorkflowVersion.findOne({ _id: r.workflowVersionId, organizationId: org }).lean();
    const w = v ? await M.AisaWorkflow.findOne({ _id: v.workflowId, organizationId: org }).lean() : null;
    if (!v || !w?.enabled || String(w.activeVersionId) !== String(v._id)) { await M.AisaWorkflowRun.updateOne({ _id: r._id, organizationId: org }, { $set: { state: "stopped" } }); continue; }
    await M.AisaWorkflowRun.updateOne({ _id: r._id, organizationId: org }, { $set: { nextRunAt: null } });
    await execute(org, v, { key: r.eventKey, ...(r.cursor?.event || {}) }, { workflowId: w._id, resumeRun: r }).catch((e) => console.warn("workflow resume:", e.message));
  }
  return due.length;
}

module.exports = { NODE_TYPES, TRIGGERS, validate, create, saveDraft, publish, setEnabled, execute, dispatch, resumeDue, EFFECTS };
